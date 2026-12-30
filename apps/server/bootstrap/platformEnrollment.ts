import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { AgentConsoleError, AGENT_CONSOLE_SERVICES, type AgentConsoleService, type AgentConsoleJson } from '../../../packages/core/contracts/agentConsole.js'
import type { SqlDatabase } from '../../../packages/core/contracts/persistence.js'
import type { PlatformAuthority } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { pairedDeviceStore, type EnrollmentRecord } from '../../../packages/core/storage-sql/execution/infrastructure/deviceEnrollment.js'
import type { createPlatformDevices } from './platformDevices.js'

const digest = (s: string) => createHash('sha256').update(s).digest()
const matches = (sha: string, text: string) => timingSafeEqual(Buffer.from(sha, 'hex'), digest(text))
const invalid = (): never => { throw new AgentConsoleError('invalid_request') }
const forbidden = (): never => { throw new AgentConsoleError('forbidden') }
const conflict = (): never => { throw new AgentConsoleError('conflict') }
const unavailable = (): never => { throw new AgentConsoleError('unavailable') }
function record(data: AgentConsoleJson, names: string[]) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== names.length ||
      names.some(name => !Object.hasOwn(data,name))) return invalid()
  return data as Record<string, AgentConsoleJson>
}

type Ticket = { hash: string; expiresAt: number; kind: EnrollmentRecord['kind']; preauthorized: boolean; upgrade?: true }
type Options = {
  db: SqlDatabase; auth: PlatformAuthority; devices: ReturnType<typeof createPlatformDevices>
  current(): boolean; selfId: string; publicOrigin: string | undefined
  allowInsecureHttp?: boolean | (() => boolean)
  getPublicOrigin?: () => string | undefined
}

export async function platformEnrollment({ db, auth, devices, current, selfId, publicOrigin, allowInsecureHttp = false, getPublicOrigin }: Options) {
  const store = pairedDeviceStore(db, auth.scope)
  const owner = [auth.scope.tenantId, auth.scope.ownerUserId] as const
  // Only the digest of a 3 minute invitation is retained. Restart invalidates unclaimed invitations.
  const tickets = new Map<string, Ticket>()
  const issuance: number[] = []
  let nextWindow = 0, calls = 0
  const insecureHttp = () => (typeof allowInsecureHttp === 'function' ? allowInsecureHttp() : allowInsecureHttp === true)
  let boundEndpoint: string | undefined
  function parseOrigin(raw: string | undefined): string | undefined {
    if (!raw) return undefined
    let origin: URL
    try { origin = new URL(raw) } catch { return undefined }
    const loopbackHttp = origin.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(origin.hostname)
    const explicitHttp = insecureHttp() && origin.protocol === 'http:' && Boolean(origin.hostname)
    if (origin.origin !== raw || (origin.protocol !== 'https:' && !loopbackHttp && !explicitHttp)) return undefined
    return origin.origin
  }
  if (publicOrigin && !getPublicOrigin && !parseOrigin(publicOrigin)) return unavailable()
  const resolveEndpoint = () => {
    const configured = getPublicOrigin ? getPublicOrigin() : publicOrigin
    if (configured) return parseOrigin(configured)
    return boundEndpoint
  }
  const register = (row: EnrollmentRecord) => {
    const { deviceId, tokenSha256, name, platform, kind, createdAt } = row
    devices.addPaired({ deviceId, tokenSha256, name, platform, kind, createdAt }, row.preauthorized)
  }
  for (const row of await store.list()) {
    if (devices.isStatic(row.deviceId,row.tokenSha256) || row.deviceId === selfId) throw new Error('Conflicting paired device')
    if (row.status === 'approved') register(row)
  }
  function issue(body: AgentConsoleJson) {
    const { kind, preauthorizeLinux } = record(body,['kind','preauthorizeLinux'])
    if ((kind !== 'Desktop' && kind !== 'HostAgent') || typeof preauthorizeLinux !== 'boolean' ||
        (preauthorizeLinux && kind !== 'HostAgent')) return invalid()
    const now = Date.now()
    while (issuance.length && issuance[0]! <= now - 60000) issuance.shift()
    for (const [id, row] of tickets) if (row.expiresAt <= now) tickets.delete(id)
    const endpoint = resolveEndpoint()
    if (!endpoint || issuance.length >= 20 || !current()) return unavailable()
    issuance.push(now)
    const bootstrap = { version: 2, hub: endpoint, invitationId: randomUUID(), secret: randomBytes(32).toString('base64url'), expiresAt: now + 180000 }
    tickets.set(bootstrap.invitationId, { hash: digest(bootstrap.secret).toString('hex'), kind,
      expiresAt: bootstrap.expiresAt, preauthorized: preauthorizeLinux })
    const bundle = Buffer.from(JSON.stringify(bootstrap)).toString('base64url')
    const insecureFlag = insecureHttp() && endpoint.startsWith('http://') ? ' --allow-insecure-http' : ''
    return { bootstrap, bundle, deepLink: 'shiloh://enroll?bundle=' + bundle,
      ...(preauthorizeLinux ? { command: "node scripts/host-agent.mjs" + insecureFlag + " --enroll-stdin <<'SHILOH'\n" + bundle + "\nSHILOH" } : {}) }
  }
  const upgradeReady = () => {
    const endpoint = resolveEndpoint()
    return current() && (endpoint?.startsWith('https:') === true ||
      (insecureHttp() && endpoint?.startsWith('http:') === true))
  }
  async function issueUpgrade() {
    if (!upgradeReady()) return unavailable()
    const { bootstrap, bundle } = issue({kind: 'HostAgent', preauthorizeLinux: true})
    const ticket = tickets.get(bootstrap.invitationId)
    if (!ticket) return unavailable()
    ticket.upgrade = true
    try {
      await db.execute('INSERT INTO node_operations (tenant_id,owner_user_id,actor_user_id,record_id,state_code,revision_no,updated_ms,payload_json) VALUES (?,?,?,?,?,?,?,?)',
        [...owner, auth.scope.actorUserId, upgradeKey(bootstrap.invitationId), 'upgrade_issued', 1, Date.now(),
          JSON.stringify({ expiresAt: ticket.expiresAt })])
    } catch (error) {
      tickets.delete(bootstrap.invitationId)
      throw error
    }
    return { invitationId: bootstrap.invitationId, bundle }
  }
  type UpgradeLink = { state_code: string; payload_json: string }
  const upgradeKey = (invitationId: string) => 'upgrade-' + invitationId
  async function upgradeStatus(invitationId: string): Promise<'pending' | 'online' | 'expired' | 'revoked'> {
    const link = await db.one<UpgradeLink>('SELECT state_code,payload_json FROM node_operations WHERE tenant_id=? AND owner_user_id=? AND record_id=?',
      [...owner, upgradeKey(invitationId)])
    if (!link || link.state_code === 'upgrade_issued') return (tickets.get(invitationId)?.expiresAt ?? 0) > Date.now() ? 'pending' : 'expired'
    if (link.state_code !== 'upgrade_claimed') return 'revoked'
    const { deviceId } = JSON.parse(link.payload_json) as { deviceId: string }
    const row = await store.read(deviceId)
    if (!row || row.status !== 'approved' || !row.preauthorized || row.kind !== 'HostAgent' || row.platform !== 'linux') return 'revoked'
    const connected = devices.nodesList().nodes.find(item => item.deviceId === deviceId && item.online)
    const capabilities = connected?.capabilities ?? []
    return capabilities.length === 2 && ['device.status', 'task.receipt'].every(id =>
      capabilities.some(item => item.id === id && item.riskTier === 'L0_READ')) ? 'online' : 'pending'
  }
  async function revokeUpgrade(invitationId: string) {
    tickets.delete(invitationId)
    const deviceId = await db.transaction(async tx => {
      const link = await tx.one<UpgradeLink>('SELECT state_code,payload_json FROM node_operations WHERE tenant_id=? AND owner_user_id=? AND record_id=?' + tx.forUpdate,
        [...owner, upgradeKey(invitationId)])
      if (!link || !['upgrade_issued', 'upgrade_claimed'].includes(link.state_code)) return
      const { deviceId } = JSON.parse(link.payload_json) as { deviceId?: string }
      if (deviceId && link.state_code === 'upgrade_claimed') {
        const row = await store.read(deviceId, tx)
        if (row?.preauthorized && row.kind === 'HostAgent') {
          row.status = 'revoked'
          await store.update(tx, row)
        }
      }
      await tx.execute('UPDATE node_operations SET state_code=?,updated_ms=?,revision_no=revision_no+1 WHERE tenant_id=? AND owner_user_id=? AND record_id=?',
        ['upgrade_revoked', Date.now(), ...owner, upgradeKey(invitationId)])
      return deviceId
    }, { mode: 'write' })
    if (deviceId) devices.removePaired(deviceId)
  }
  async function claim(data: AgentConsoleJson) {
    const { invitationId, secret, name, platform, tokenSha256 } = record(data,['invitationId','secret','name','platform','tokenSha256'])
    if (typeof invitationId !== 'string' || typeof secret !== 'string' || !/^[a-zA-Z0-9_-]{43}$/u.test(secret) ||
        typeof name !== 'string' || !/^[\p{L}\p{N}_. -]{1,64}$/u.test(name) || !name.trim() ||
        (platform !== 'windows' && platform !== 'linux' && platform !== 'macos') ||
        typeof tokenSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(tokenSha256)) return invalid()
    const ticket = tickets.get(invitationId)
    if (!ticket || !matches(ticket.hash, secret) || ticket.expiresAt <= Date.now() ||
        (ticket.preauthorized && platform !== 'linux')) return forbidden()
    tickets.delete(invitationId)
    const deviceId = 'node-' + randomUUID()
    const verificationCode = randomInt(1000000).toString().padStart(6,'0')
    const row: EnrollmentRecord = { deviceId, tokenSha256, platform, name: name.trim(), kind:ticket.kind, createdAt:Date.now(),
      expiresAt:ticket.expiresAt, preauthorized:ticket.preauthorized, status:ticket.preauthorized?'approved':'pending',
      ...(!ticket.preauthorized ? { verificationCode } : {}) }
    await db.transaction(async tx => {
      // Serialize simultaneous claims under the already-provisioned owner, including on remote databases.
      const ownerRow = await tx.one('SELECT user_id FROM platform_users WHERE tenant_id=? AND owner_user_id=? AND user_id=?' + tx.forUpdate,
        [auth.scope.tenantId,auth.scope.ownerUserId,auth.scope.ownerUserId])
      if (!ownerRow || devices.isStatic(deviceId,tokenSha256) || (await store.list(tx)).some(other => other.tokenSha256 === tokenSha256)) return conflict()
      if (!current() || ticket.expiresAt <= Date.now()) return forbidden()
      if (ticket.upgrade) {
        const updated = await tx.execute('UPDATE node_operations SET state_code=?,updated_ms=?,revision_no=revision_no+1,payload_json=? WHERE tenant_id=? AND owner_user_id=? AND record_id=? AND state_code=?',
          ['upgrade_claimed', Date.now(), JSON.stringify({ deviceId }), ...owner, upgradeKey(invitationId), 'upgrade_issued'])
        if (updated !== 1) return forbidden()
      }
      await store.insert(tx,row)
    })
    if (ticket.preauthorized) register(row)
    return { deviceId, verificationCode, status:row.status }
  }
  async function list(container: boolean) {
    const rows = await store.list()
    const result = devices.enrollmentList({ deviceId:selfId, kind:'HubSelfNode', name:selfId, environment:container?'container':'process' })
    const links = new Map(result.devices.map(row => [row.deviceId,row.online]))
    const dynamic = new Set(rows.map(row => row.deviceId))
    const endpoint = resolveEndpoint()
    const rawDownloadBase = process.env.SHILOH_DESKTOP_DOWNLOAD_BASE_URL?.trim().replace(/\/+$/u, '')
    const desktopDownloadBaseUrl = rawDownloadBase && (/^\/[a-zA-Z0-9._/-]*$/u.test(rawDownloadBase) || /^https:\/\/[^\s]+$/u.test(rawDownloadBase))
      ? rawDownloadBase
      : undefined
    return { ...result, ...(endpoint ? { endpoint } : {}), ...(insecureHttp() ? { allowInsecureHttp: true } : {}),
      ...(desktopDownloadBaseUrl ? { desktopDownloadBaseUrl } : {}), devices: [
      ...rows.map(({deviceId,kind,platform,name,createdAt,expiresAt,status,verificationCode}) =>
        ({deviceId,kind,platform,name,createdAt,expiresAt,status,online:links.get(deviceId) === true,...(verificationCode?{verificationCode}:{})})),
      ...result.devices.filter(row => !dynamic.has(row.deviceId)).map(row => ({ ...row, configurationManaged: true })),
    ] }
  }
  function services(container: boolean): AgentConsoleService[] {
    return AGENT_CONSOLE_SERVICES.filter(s => s.operation.startsWith('enrollment.')).map(service => ({
      ...service, maxBodyBytes: 2048,
      async handle(req,guard) {
        if (guard.principal.via !== 'session') return forbidden()
        const actor = await auth.authenticatedOwner('console',guard.principal.id,guard.signal)
        await auth.authorize(actor, service.method === 'GET' ? 'read' : 'administer',{kind:'device',id:selfId})
        guard.ensureCurrent()
        if (service.operation === 'enrollment.list') return {kind:'json', value: await list(container) as AgentConsoleJson}
        if (service.operation === 'enrollment.invite') {
          const { bundle: _bundle, ...invitation } = issue(req.body)
          return {kind:'json', value:invitation}
        }
        if (service.operation !== 'enrollment.decision') return forbidden()
        const approval = req.body && typeof req.body === 'object' && 'decision' in req.body && req.body.decision === 'approve'
        const {deviceId,decision,verificationCode} = record(req.body,['deviceId','decision',...(approval ? ['verificationCode'] : [])])
        if (typeof deviceId !== 'string' || !['approve','deny','revoke'].includes(String(decision)) || typeof decision !== 'string') return invalid()
        const row = await db.transaction(async tx => {
          await auth.assertCurrent(tx, actor)
          const row = await store.read(deviceId,tx)
          if (!row || row.status !== (decision==='revoke'?'approved':'pending') ||
              decision === 'approve' && (!row.verificationCode || row.verificationCode !== verificationCode)) return conflict()
          guard.ensureCurrent()
          row.status = decision==='approve' ? 'approved' : decision==='deny' ? 'denied' : 'revoked'
          delete row.verificationCode
          await store.update(tx,row)
          return row
        })
        if (row.status === 'approved') register(row)
        if (row.status === 'revoked') devices.removePaired(row.deviceId)
        return {kind:'json',value:{status:row.status}}
      },
    }))
  }
  return {
    services,
    secure: (req: IncomingMessage) => devices.secure(req),
    issueUpgrade, upgradeReady, upgradeStatus, revokeUpgrade,
    bind(host: string, port: number) {
      if (['127.0.0.1','::1'].includes(host)) boundEndpoint = 'http://' + (host === '::1' ? '[::1]' : host) + ':' + port
    },
    async receive(route:string, req:IncomingMessage, data:AgentConsoleJson): Promise<AgentConsoleJson> {
      const endpoint = resolveEndpoint()
      const viaHttpsProxy = Boolean(endpoint?.startsWith('https://') && req.headers['x-forwarded-proto'] === 'https')
      if (!current() || !endpoint || !devices.secure(req) || req.headers.origin || req.headers.cookie || req.headers['x-console-token'] ||
          (!viaHttpsProxy && (req.headers.forwarded || req.headers['x-forwarded-proto'] || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'])) ||
          req.headers.host !== new URL(endpoint).host) return forbidden()
      const now = Date.now()
      if (now >= nextWindow) { calls = 0; nextWindow = now + 60000 }
      if (++calls > 120) return unavailable()
      if (route === '/device/v2/enroll' && !req.headers.authorization) return claim(data)
      if (route !== '/device/v2/enrollment-status') return forbidden()
      const {deviceId} = record(data,['deviceId'])
      const token = /^Bearer ([a-zA-Z0-9_-]{43})$/u.exec(req.headers.authorization ?? '')?.[1]
      if (!token || typeof deviceId !== 'string') return forbidden()
      const row = await store.read(deviceId)
      if (!row || !matches(row.tokenSha256,token)) return forbidden()
      return {status:row.status}
    },
  }
}
