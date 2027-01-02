import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { AgentConsoleError, AGENT_CONSOLE_SERVICES, type AgentConsoleService, type AgentConsoleJson } from '../../../packages/core/contracts/agentConsole.js'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import { hasCapability, type PlatformAuthority } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { pairedDeviceDirectory, pairedDeviceStore, type EnrollmentRecord } from '../../../packages/core/storage-sql/execution/infrastructure/deviceEnrollment.js'
import type { createPlatformDevices } from './platformDevices.js'

const digest = (s: string) => createHash('sha256').update(s).digest()
const matches = (sha: string, text: string) => /^[a-f0-9]{64}$/u.test(sha) && timingSafeEqual(Buffer.from(sha, 'hex'), digest(text))
const invalid = (): never => { throw new AgentConsoleError('invalid_request') }
const forbidden = (): never => { throw new AgentConsoleError('forbidden') }
const conflict = (): never => { throw new AgentConsoleError('conflict') }
const unavailable = (): never => { throw new AgentConsoleError('unavailable') }
function record(data: AgentConsoleJson, names: string[]) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== names.length ||
      names.some(name => !Object.hasOwn(data,name))) return invalid()
  return data as Record<string, AgentConsoleJson>
}

type Issuer = Pick<AuthorizationContext, 'tenantId' | 'ownerUserId' | 'actorUserId' | 'agentId' | 'role' |
  'trustDomain' | 'policyRevision' | 'grantGeneration' | 'capabilities' | 'deviceAcl'>
type Ticket = {
  hash: string; expiresAt: number; kind: EnrollmentRecord['kind']; preauthorized: boolean
  actor: Issuer; upgrade?: true
}
type TicketRow = { actor_user_id: string; revision_no: number | string; payload_json: string; updated_ms: number | string }
const ticketLifetime = 180_000

function issuer(actor: AuthorizationContext): Issuer {
  const { tenantId, ownerUserId, actorUserId, agentId, role, trustDomain, policyRevision, grantGeneration, capabilities, deviceAcl } = actor
  return { tenantId, ownerUserId, actorUserId, agentId, role, trustDomain, policyRevision, grantGeneration,
    ...(capabilities ? { capabilities } : {}), ...(deviceAcl ? { deviceAcl } : {}) }
}

function sameIssuer(saved: Issuer, current: AuthorizationContext) {
  return saved.tenantId === current.tenantId && saved.ownerUserId === current.ownerUserId && saved.actorUserId === current.actorUserId &&
    saved.agentId === current.agentId && saved.role === current.role && saved.trustDomain === current.trustDomain &&
    saved.policyRevision === current.policyRevision && saved.grantGeneration === current.grantGeneration &&
    (current.role !== 'member' || JSON.stringify(saved.capabilities) === JSON.stringify(current.capabilities) &&
      JSON.stringify(saved.deviceAcl) === JSON.stringify(current.deviceAcl))
}

function decodeTicket(row: TicketRow | undefined): Ticket | undefined {
  if (!row) return
  let ticket: Ticket
  try { ticket = JSON.parse(row.payload_json) as Ticket } catch { return }
  const issuedAt = Number(row.updated_ms)
  if (ticket?.actor?.actorUserId !== row.actor_user_id || !Number.isSafeInteger(issuedAt) || issuedAt <= 0 ||
      !Number.isSafeInteger(ticket.expiresAt) || issuedAt + ticketLifetime !== ticket.expiresAt ||
      typeof ticket.hash !== 'string' || !/^[a-f0-9]{64}$/u.test(ticket.hash) ||
      (ticket.kind !== 'Desktop' && ticket.kind !== 'HostAgent') || typeof ticket.preauthorized !== 'boolean' ||
      (ticket.preauthorized && ticket.kind !== 'HostAgent') ||
      (ticket.upgrade !== undefined && (ticket.upgrade !== true || !ticket.preauthorized || ticket.kind !== 'HostAgent'))) return
  return ticket
}
type Options = {
  db: SqlDatabase; auth: PlatformAuthority; devices: ReturnType<typeof createPlatformDevices>
  current(): boolean; selfId: string; publicOrigin: string | undefined
  allowInsecureHttp?: boolean | (() => boolean)
  getPublicOrigin?: () => string | undefined
  onRevoke?: (userId: string, deviceId: string) => Promise<void>
}

export async function platformEnrollment({
  db, auth, devices, current, selfId, publicOrigin, allowInsecureHttp = false, getPublicOrigin, onRevoke,
}: Options) {
  const { tenantId, ownerUserId: directoryOwner } = auth.rootScope
  const directory = pairedDeviceDirectory(db, tenantId)
  const enrollmentSignal = new AbortController().signal
  const ticketScope = [tenantId, directoryOwner, 'enrollment_ticket'] as const
  const ticketPartition = 'tenant_id=? AND owner_user_id=? AND document_kind=?'
  const issuance = new Map<string, number[]>()
  const registrations = new Map<string, Promise<void>>()
  const revoking = new Set<string>()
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
  const register = (row: EnrollmentRecord, userId: string) => {
    const { deviceId, tokenSha256, name, platform, kind, createdAt } = row
    devices.addPaired({ deviceId, tokenSha256, name, platform, kind, createdAt }, row.preauthorized, userId, row.upgrade)
  }
  const knownIds = new Set([selfId])
  const knownTokens = new Set<string>()
  const registered = new Set<string>()
  const owners = new Set<string>()
  for (const { userId, record: row } of await directory.list()) {
    if (devices.isStatic(row.deviceId,row.tokenSha256) || knownIds.has(row.deviceId) || knownTokens.has(row.tokenSha256)) {
      throw new Error('Conflicting paired device')
    }
    knownIds.add(row.deviceId)
    knownTokens.add(row.tokenSha256)
    if (row.status === 'approved') {
      if (!owners.has(userId)) {
        owners.add(userId)
        const actor = await auth.forUser(userId).authenticatedOwner('device', userId, enrollmentSignal).catch(() => undefined)
        if (!actor) devices.suspendUser(userId)
        else devices.resumeUser(userId, hasCapability(actor,'personal.devices'), hasCapability(actor,'host.ssh'))
      }
      register(row, userId)
      registered.add(row.deviceId)
    }
  }

  // Read the committed state in order when local approval and revocation finish on different SQL connections.
  function syncRegistration(deviceId: string, revoked = false) {
    if (revoked) {
      revoking.add(deviceId)
      if (registered.delete(deviceId)) devices.removePaired(deviceId)
    }
    const previous = registrations.get(deviceId)
    const task = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (revoking.has(deviceId)) return
      const found = await directory.read(deviceId)
      if (revoking.has(deviceId)) return
      if (found?.record.status === 'approved') {
        if (!registered.has(deviceId)) {
          register(found.record, found.userId)
          registered.add(deviceId)
        }
      } else if (registered.delete(deviceId)) devices.removePaired(deviceId)
    }).finally(() => {
      if (registrations.get(deviceId) === task) {
        registrations.delete(deviceId)
        revoking.delete(deviceId)
      }
    })
    registrations.set(deviceId, task)
    return task
  }

  function validActor(actor: AuthorizationContext) {
    return actor.tenantId === tenantId && actor.ownerUserId === actor.actorUserId &&
      !actor.signal.aborted
  }
  async function assertCurrent(tx: SqlExecutor, actor: AuthorizationContext, capability?: 'host.ssh' | 'personal.devices') {
    if (!current() || !validActor(actor) || capability && !hasCapability(actor, capability)) return forbidden()
    try {
      if (actor.actorUserId === auth.scope.ownerUserId) await auth.assertCurrent(tx, actor)
      else await auth.forUser(actor.actorUserId).assertCurrent(tx, actor)
    }
    catch { return forbidden() }
  }

  async function lockDirectory(tx: SqlExecutor) {
    // Serialize invitation capacity and physical identities across all users in this directory.
    const row = await tx.one('SELECT user_id FROM platform_users WHERE tenant_id=? AND owner_user_id=? AND user_id=?' + tx.forUpdate,
      [tenantId, directoryOwner, directoryOwner])
    if (!row) return forbidden()
  }

  function readTicket(tx: SqlExecutor, invitationId: string) {
    return tx.one<TicketRow>('SELECT actor_user_id,revision_no,payload_json,updated_ms FROM platform_documents WHERE ' +
      ticketPartition + ' AND document_id=?' + tx.forUpdate, [...ticketScope, invitationId])
  }

  function deleteTicket(tx: SqlExecutor, invitationId: string, row: TicketRow) {
    return tx.execute('DELETE FROM platform_documents WHERE ' + ticketPartition + ' AND document_id=? AND actor_user_id=? AND revision_no=?',
      [...ticketScope, invitationId, row.actor_user_id, row.revision_no])
  }

  const upgradeReady = (actor?: AuthorizationContext) => {
    const endpoint = resolveEndpoint()
    return (!actor || validActor(actor) && hasCapability(actor,'host.ssh')) && current() && (endpoint?.startsWith('https:') === true ||
      (insecureHttp() && endpoint?.startsWith('http:') === true))
  }
  const ownerKeys = (actor: AuthorizationContext) => [actor.tenantId, actor.ownerUserId]
  const upgradeKey = (invitationId: string) => 'upgrade-' + invitationId

  async function issue(actor: AuthorizationContext, body: AgentConsoleJson, upgrade = false) {
    const { kind, preauthorizeLinux } = record(body,['kind','preauthorizeLinux'])
    if ((kind !== 'Desktop' && kind !== 'HostAgent') || typeof preauthorizeLinux !== 'boolean' ||
        (preauthorizeLinux && kind !== 'HostAgent')) return invalid()
    const bootstrap = await db.transaction(async tx => {
      await lockDirectory(tx)
      await assertCurrent(tx, actor, upgrade ? 'host.ssh' : 'personal.devices')
      const endpoint = resolveEndpoint()
      if (!endpoint || upgrade && !upgradeReady(actor)) return unavailable()
      const now = Date.now()
      for (const [userId, times] of issuance) {
        while (times.length && times[0]! <= now - 60000) times.shift()
        if (!times.length) issuance.delete(userId)
      }
      const times = issuance.get(actor.actorUserId) ?? []
      if (times.length >= 20) return unavailable()
      // updated_ms is the issuance time, so the fixed TTL can be applied with portable SQL.
      await tx.execute('DELETE FROM platform_documents WHERE ' + ticketPartition + ' AND updated_ms<=?',
        [...ticketScope, now - ticketLifetime])
      const count = await tx.one<{ total: number | string }>('SELECT COUNT(*) AS total FROM platform_documents WHERE ' + ticketPartition, ticketScope)
      if (!count || Number(count.total) >= 4096 || !current()) return unavailable()
      const invitation = { version: 2, hub: endpoint, invitationId: randomUUID(), secret: randomBytes(32).toString('base64url'),
        expiresAt: now + ticketLifetime }
      const ticket: Ticket = { hash: digest(invitation.secret).toString('hex'), expiresAt: invitation.expiresAt,
        kind, preauthorized: preauthorizeLinux, actor: issuer(actor), ...(upgrade ? { upgrade: true } : {}) }
      await tx.execute('INSERT INTO platform_documents (tenant_id,owner_user_id,document_kind,document_id,actor_user_id,revision_no,payload_json,updated_ms) VALUES (?,?,?,?,?,1,?,?)',
        [...ticketScope, invitation.invitationId, actor.actorUserId, JSON.stringify(ticket), now])
      if (upgrade) {
        await tx.execute('INSERT INTO node_operations (tenant_id,owner_user_id,actor_user_id,record_id,state_code,revision_no,updated_ms,payload_json) VALUES (?,?,?,?,?,?,?,?)',
          [...ownerKeys(actor), actor.actorUserId, upgradeKey(invitation.invitationId), 'upgrade_issued', 1, now,
            JSON.stringify({ expiresAt: invitation.expiresAt })])
      }
      if (!validActor(actor) || !current()) return forbidden()
      times.push(now)
      issuance.set(actor.actorUserId, times)
      return invitation
    }, { mode: 'write' })
    const bundle = Buffer.from(JSON.stringify(bootstrap)).toString('base64url')
    const insecureFlag = insecureHttp() && bootstrap.hub.startsWith('http://') ? ' --allow-insecure-http' : ''
    return { bootstrap, bundle, deepLink: 'shiloh://enroll?bundle=' + bundle,
      ...(preauthorizeLinux ? { command: "node scripts/host-agent.mjs" + insecureFlag + " --enroll-stdin <<'HESPERA'\n" + bundle + "\nHESPERA" } : {}) }
  }

  async function issueUpgrade(actor: AuthorizationContext) {
    if (!upgradeReady(actor)) return unavailable()
    const { bootstrap, bundle } = await issue(actor, {kind: 'HostAgent', preauthorizeLinux: true}, true)
    return { invitationId: bootstrap.invitationId, bundle }
  }
  type UpgradeLink = { state_code: string; payload_json: string }

  function readUpgrade(tx: SqlExecutor, actor: AuthorizationContext, invitationId: string) {
    return tx.one<UpgradeLink>('SELECT state_code,payload_json FROM node_operations WHERE tenant_id=? AND owner_user_id=? AND record_id=?' + tx.forUpdate,
      [...ownerKeys(actor), upgradeKey(invitationId)])
  }

  async function upgradeStatus(actor: AuthorizationContext, invitationId: string): Promise<'pending' | 'online' | 'expired' | 'revoked'> {
    const status = await db.transaction(async tx => {
      await lockDirectory(tx)
      const stored = await readTicket(tx, invitationId)
      await assertCurrent(tx, actor, 'host.ssh')
      const link = await readUpgrade(tx, actor, invitationId)
      if (!link) return 'expired'
      if (link.state_code === 'upgrade_issued') {
        const ticket = decodeTicket(stored)
        return ticket?.upgrade && sameIssuer(ticket.actor, actor) && ticket.expiresAt > Date.now() ? 'pending' : 'expired'
      }
      if (link.state_code !== 'upgrade_claimed') return 'revoked'
      const { deviceId } = JSON.parse(link.payload_json) as { deviceId: string }
      const row = await pairedDeviceStore(db, actor).read(deviceId, tx)
      if (!row || row.status !== 'approved' || !row.preauthorized || row.kind !== 'HostAgent' || row.platform !== 'linux') return 'revoked'
      return { deviceId }
    })
    if (typeof status === 'string') return status
    const connected = devices.nodesList().nodes.find(item => item.deviceId === status.deviceId && item.online)
    const capabilities = connected?.capabilities ?? []
    return capabilities.length === 2 && ['device.status', 'task.receipt'].every(id =>
      capabilities.some(item => item.id === id && item.riskTier === 'L0_READ')) ? 'online' : 'pending'
  }
  async function revokeUpgrade(actor: AuthorizationContext, invitationId: string) {
    const store = pairedDeviceStore(db, actor)
    const deviceId = await db.transaction(async tx => {
      await lockDirectory(tx)
      const stored = await readTicket(tx, invitationId)
      await assertCurrent(tx, actor, 'host.ssh')
      const owner = ownerKeys(actor)
      const link = await readUpgrade(tx, actor, invitationId)
      if (!link || !['upgrade_issued', 'upgrade_claimed'].includes(link.state_code)) return
      const { deviceId } = JSON.parse(link.payload_json) as { deviceId?: string }
      if (stored?.actor_user_id === actor.actorUserId) {
        if (await deleteTicket(tx, invitationId, stored) !== 1) return conflict()
      }
      if (deviceId && link.state_code === 'upgrade_claimed') {
        const row = await store.read(deviceId, tx)
        if (row?.status === 'approved' && row.preauthorized && row.kind === 'HostAgent') {
          row.status = 'revoked'
          await store.update(tx, row)
        }
      }
      await tx.execute('UPDATE node_operations SET state_code=?,updated_ms=?,revision_no=revision_no+1 WHERE tenant_id=? AND owner_user_id=? AND record_id=?',
        ['upgrade_revoked', Date.now(), ...owner, upgradeKey(invitationId)])
      return deviceId
    }, { mode: 'write' })
    if (deviceId) {
      await syncRegistration(deviceId, true)
      await onRevoke?.(actor.actorUserId, deviceId)
    }
  }
  async function claim(data: AgentConsoleJson) {
    const { invitationId, secret, name, platform, tokenSha256 } = record(data,['invitationId','secret','name','platform','tokenSha256'])
    if (typeof invitationId !== 'string' || typeof secret !== 'string' || !/^[a-zA-Z0-9_-]{43}$/u.test(secret) ||
        typeof name !== 'string' || !/^[\p{L}\p{N}_. -]{1,64}$/u.test(name) || !name.trim() ||
        (platform !== 'windows' && platform !== 'linux' && platform !== 'macos') ||
        typeof tokenSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(tokenSha256)) return invalid()
    const deviceId = 'node-' + randomUUID()
    const verificationCode = randomInt(1000000).toString().padStart(6,'0')
    const row = await db.transaction(async tx => {
      await lockDirectory(tx)
      const stored = await readTicket(tx, invitationId)
      if (!stored) return forbidden()
      const ticket = decodeTicket(stored)
      if (!ticket || !matches(ticket.hash, secret) || ticket.expiresAt <= Date.now() ||
          (ticket.preauthorized && platform !== 'linux')) return forbidden()
      const actor: AuthorizationContext = { ...ticket.actor, principalId: ticket.actor.actorUserId,
        source: 'device', signal: enrollmentSignal }
      await assertCurrent(tx, actor, ticket.upgrade ? 'host.ssh' : 'personal.devices')
      if (deviceId === selfId || devices.isStatic(deviceId,tokenSha256) ||
          (await directory.list(tx)).some(({ record: other }) => other.deviceId === deviceId || other.tokenSha256 === tokenSha256)) return conflict()
      const now = Date.now()
      if (!current() || ticket.expiresAt <= now || await deleteTicket(tx, invitationId, stored) !== 1) return forbidden()
      if (ticket.upgrade) {
        const updated = await tx.execute('UPDATE node_operations SET state_code=?,updated_ms=?,revision_no=revision_no+1,payload_json=? WHERE tenant_id=? AND owner_user_id=? AND record_id=? AND state_code=?',
          ['upgrade_claimed', now, JSON.stringify({ deviceId }), ...ownerKeys(actor), upgradeKey(invitationId), 'upgrade_issued'])
        if (updated !== 1) return forbidden()
      }
      const row: EnrollmentRecord = { deviceId, tokenSha256, platform, name: name.trim(), kind:ticket.kind, createdAt:now,
        expiresAt:ticket.expiresAt, preauthorized:ticket.preauthorized, status:ticket.preauthorized?'approved':'pending',
        ...(ticket.upgrade ? { upgrade: true } : {}),
        ...(!ticket.preauthorized ? { verificationCode } : {}) }
      await pairedDeviceStore(db, actor).insert(tx, row)
      return row
    }, { mode: 'write' })
    if (row.preauthorized) await syncRegistration(row.deviceId)
    return { deviceId, verificationCode, status:row.status }
  }
  async function list(actor: AuthorizationContext, container: boolean) {
    const rows = await db.transaction(async tx => {
      await assertCurrent(tx, actor)
      return hasCapability(actor,'personal.devices') ? pairedDeviceStore(db, actor).list(tx) : []
    })
    const { self, devices: visibleDevices, managedBy } = devices.forActor(actor)
      .enrollmentList({ deviceId:selfId, kind:'HubSelfNode', name:selfId, environment:container?'container':'process' })
    const showSelf = hasCapability(actor,'host.manage') || actor.deviceAcl?.[selfId]?.includes('read') === true
    const links = new Map(visibleDevices.map(row => [row.deviceId,row.online]))
    const dynamic = new Set(rows.map(row => row.deviceId))
    const endpoint = resolveEndpoint()
    const rawDownloadBase = process.env.SHILOH_DESKTOP_DOWNLOAD_BASE_URL?.trim().replace(/\/+$/u, '')
    const desktopDownloadBaseUrl = rawDownloadBase && (/^\/[a-zA-Z0-9._/-]*$/u.test(rawDownloadBase) || /^https:\/\/[^\s]+$/u.test(rawDownloadBase))
      ? rawDownloadBase
      : undefined
    return { managedBy, ...(showSelf ? { self } : {}), ...(endpoint ? { endpoint } : {}), ...(insecureHttp() ? { allowInsecureHttp: true } : {}),
      ...(desktopDownloadBaseUrl ? { desktopDownloadBaseUrl } : {}), devices: [
      ...rows.map(({deviceId,kind,platform,name,createdAt,expiresAt,status,verificationCode}) =>
        ({deviceId,kind,platform,name,createdAt,expiresAt,status,online:links.get(deviceId) === true,...(verificationCode?{verificationCode}:{})})),
      ...visibleDevices.filter(row => !dynamic.has(row.deviceId)).map(row => ({ ...row, configurationManaged: true })),
    ] }
  }
  function services(authority: PlatformAuthority, bound: AuthorizationContext | undefined, container: boolean): AgentConsoleService[] {
    return AGENT_CONSOLE_SERVICES.filter(s => s.operation.startsWith('enrollment.')).map(service => ({
      ...service, maxBodyBytes: 2048,
      async handle(req,guard) {
        if (guard.principal.via !== 'session') return forbidden()
        const actor = await authority.authenticatedOwner('console',guard.principal.id,guard.signal).catch(() => forbidden())
        if (!validActor(actor) || bound && (actor.tenantId !== bound.tenantId || actor.actorUserId !== bound.actorUserId ||
            actor.policyRevision !== bound.policyRevision || actor.grantGeneration !== bound.grantGeneration)) return forbidden()
        guard.ensureCurrent()
        if (service.operation === 'enrollment.list') return {kind:'json', value: await list(actor, container) as AgentConsoleJson}
        if (service.operation === 'enrollment.invite') {
          const { bundle: _bundle, ...invitation } = await issue(actor, req.body)
          return {kind:'json', value:invitation}
        }
        if (service.operation !== 'enrollment.decision') return forbidden()
        const approval = req.body && typeof req.body === 'object' && 'decision' in req.body && req.body.decision === 'approve'
        const {deviceId,decision,verificationCode} = record(req.body,['deviceId','decision',...(approval ? ['verificationCode'] : [])])
        if (typeof deviceId !== 'string' || !['approve','deny','revoke'].includes(String(decision)) || typeof decision !== 'string') return invalid()
        const store = pairedDeviceStore(db, actor)
        const row = await db.transaction(async tx => {
          await assertCurrent(tx, actor, 'personal.devices')
          const row = await store.read(deviceId,tx)
          if (!row || row.status !== (decision==='revoke'?'approved':'pending') ||
              decision === 'approve' && (!row.verificationCode || row.verificationCode !== verificationCode)) return conflict()
          guard.ensureCurrent()
          row.status = decision==='approve' ? 'approved' : decision==='deny' ? 'denied' : 'revoked'
          delete row.verificationCode
          await store.update(tx,row)
          return row
        })
        if (row.status === 'approved' || row.status === 'revoked') await syncRegistration(row.deviceId, row.status === 'revoked')
        if (row.status === 'revoked') await onRevoke?.(actor.actorUserId, row.deviceId)
        return {kind:'json',value:{status:row.status}}
      },
    }))
  }

  function view(bound?: AuthorizationContext) {
    const authority = bound ? auth.forUser(bound.actorUserId) : auth
    const actor = () => bound ?? authority.authenticatedOwner('scheduler', authority.scope.actorUserId, enrollmentSignal)
    return {
      services: (container: boolean) => services(authority, bound, container),
      upgradeReady: () => upgradeReady(bound),
      issueUpgrade: async () => issueUpgrade(await actor()),
      upgradeStatus: async (invitationId: string) => upgradeStatus(await actor(), invitationId),
      revokeUpgrade: async (invitationId: string) => revokeUpgrade(await actor(), invitationId),
    }
  }

  return {
    ...view(),
    forActor: (actor: AuthorizationContext) => view(actor),
    secure: (req: IncomingMessage) => devices.secure(req),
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
      const found = await directory.read(deviceId)
      if (!found || !matches(found.record.tokenSha256,token)) return forbidden()
      const actor = await auth.forUser(found.userId).authenticatedOwner('device', deviceId, enrollmentSignal).catch(() => forbidden())
      if (!hasCapability(actor, found.record.upgrade ? 'host.ssh' : 'personal.devices')) return forbidden()
      return {status:found.record.status}
    },
  }
}
