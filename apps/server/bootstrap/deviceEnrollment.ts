import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import type { TLSSocket } from 'node:tls'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError, type AgentConsoleJson, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const loopback = (s: string | undefined) => ['127.0.0.1','::1','[::1]','::ffff:127.0.0.1','localhost'].includes(s ?? '')
const fail = (code: 'invalid_request' | 'forbidden' | 'conflict' | 'unavailable' = 'invalid_request'): never => { throw new AgentConsoleError(code) }
function matches(stored: unknown, value: string) {
  return typeof stored === 'string' && stored.length === 64 &&
    timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(sha(value), 'hex'))
}
function fields(data: AgentConsoleJson, allowed: string[]) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== allowed.length ||
      allowed.some(field => !Object.hasOwn(data, field))) return fail()
  return data as Record<string, AgentConsoleJson>
}

export function enrollmentOrigin(value: string): string {
  const u = new URL(value)
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash || !u.hostname ||
      (u.protocol !== 'https:' && (u.protocol !== 'http:' || !loopback(u.hostname)))) {
    throw new Error('Enrollment requires a verified HTTPS origin or a loopback endpoint')
  }
  return u.origin
}

export function selectEnrollmentOrigin(canonical?: string, proxy?: string, consoleOrigin?: string, lan: string[] = []) {
  if (canonical) return enrollmentOrigin(canonical)
  if (proxy) {
    const origin = enrollmentOrigin(proxy)
    if (!origin.startsWith('https:')) throw new Error('TLS proxy required')
    return origin
  }
  for (const value of [consoleOrigin, ...lan]) {
    if (value) try { return enrollmentOrigin(value) } catch { /* continue to a usable endpoint */ }
  }
  return undefined
}

type Options = {
  database: DatabaseSync; tenantId: string; ownerUserId: string; deviceId: string
  now(): number; env: Readonly<Record<string, string | undefined>>
  profileReport?(id:string,data:Record<string,AgentConsoleJson>):AgentConsoleJson
  online(): string[]; disconnect(deviceId: string): void
}
interface DeviceRow {
  deviceId: string; name: string; kind: string; platform: string; status: string
  expiresAt: number; verificationCode: string | null; createdAt: number; preauthorized: number; tokenHash: string | null
}

export function createDeviceEnrollment({ database: db, tenantId, ownerUserId, deviceId: selfId, env, now, online, disconnect, profileReport }: Options) {
  const environment = existsSync('/.dockerenv') || existsSync('/run/.containerenv') || !!env.container ? 'container' : 'process'
  const self = { deviceId: selfId, name: 'Hub', environment, kind: 'HubSelfNode' } as const
  const scope = [tenantId, ownerUserId] as const
  db.prepare('INSERT INTO hub_self_nodes VALUES (?,?,?,?,?) ON CONFLICT(tenant_id,owner_user_id) DO UPDATE SET environment=excluded.environment,started_at=excluded.started_at WHERE device_id=excluded.device_id')
    .run(...scope, selfId, environment, now())
  if (!db.prepare('SELECT 1 FROM hub_self_nodes WHERE tenant_id=? AND owner_user_id=? AND device_id=?').get(...scope, selfId)) {
    throw new Error('Self node identity mismatch')
  }
  const proxy = env.SHILOH_TRUSTED_PROXY_ORIGIN?.trim()
  const canonical = env.SHILOH_PUBLIC_ORIGIN?.trim()
  if (proxy) {
    selectEnrollmentOrigin(undefined, proxy)
    if (!isIP(env.SHILOH_TRUSTED_PROXY_IP?.trim() ?? '')) throw new Error('An explicit trusted proxy IP is required')
    if (canonical && new URL(canonical).origin !== new URL(proxy).origin) throw new Error('Enrollment proxy host mismatch')
  }
  let endpoint = selectEnrollmentOrigin(canonical, proxy)
  const rowSql = 'SELECT d.device_id AS deviceId,d.name,d.platform,d.status,d.token_hash AS tokenHash,' +
    'd.verification_code AS verificationCode,d.created_at AS createdAt,i.kind,i.expires_at AS expiresAt,i.preauthorized ' +
    'FROM enrolled_devices d JOIN device_invitations i ON d.invitation_id=i.id WHERE d.tenant_id=? AND d.owner_user_id=?'
  const get = (id: string) => db.prepare(rowSql + ' AND d.device_id=?').get(...scope, id) as unknown as DeviceRow | undefined
  function expire() {
    const at = now()
    db.prepare("UPDATE enrolled_devices SET status='expired', verification_code=NULL, decided_at=? WHERE status='pending' AND invitation_id IN (SELECT id FROM device_invitations WHERE expires_at<=?)").run(at,at)
    db.prepare('UPDATE device_invitations SET secret_hash=NULL WHERE expires_at<=? AND secret_hash IS NOT NULL').run(at)
    db.prepare("UPDATE enrolled_devices SET token_hash=NULL WHERE decided_at<? AND status IN ('expired','denied','revoked')").run(at-600_000)
    db.prepare('DELETE FROM device_invitations WHERE claimed_at IS NULL AND expires_at<?').run(at-86_400_000)
  }
  function list() {
    expire()
    const connected = new Set(online())
    const rows = db.prepare(rowSql + ' ORDER BY d.created_at DESC').all(...scope) as unknown as DeviceRow[]
    return { self, ...(endpoint ? { endpoint } : {}), devices: rows.map(row => ({
      deviceId: row.deviceId, kind: row.kind, name: row.name, platform: row.platform, status: row.status,
      expiresAt: row.expiresAt, createdAt: row.createdAt, online: row.status === 'approved' && connected.has(row.deviceId),
      ...(row.status === 'pending' && row.verificationCode ? { verificationCode: row.verificationCode } : {}),
    })) }
  }
  function issue(data: AgentConsoleJson) {
    const { kind, preauthorizeLinux } = fields(data, ['kind','preauthorizeLinux'])
    if ((kind !== 'Desktop' && kind !== 'HostAgent') || typeof preauthorizeLinux !== 'boolean' ||
        (preauthorizeLinux && kind !== 'HostAgent')) return fail()
    if (!endpoint) return fail('unavailable')
    expire()
    const at = now()
    if (Number(db.prepare('SELECT count(*) AS n FROM device_invitations WHERE tenant_id=? AND owner_user_id=? AND created_at>?')
      .get(...scope, at-60_000)?.n) >= 20) return fail('unavailable')
    const bootstrap = { version: 2, hub: endpoint, invitationId: randomUUID(), secret: randomBytes(32).toString('base64url'), expiresAt: at+180_000 }
    db.prepare('INSERT INTO device_invitations VALUES (?,?,?,?,?,?,?,?,NULL)')
      .run(bootstrap.invitationId,...scope,sha(bootstrap.secret),kind,Number(preauthorizeLinux),at,bootstrap.expiresAt)
    const bundle = Buffer.from(JSON.stringify(bootstrap)).toString('base64url')
    return { bootstrap, deepLink: 'shiloh://enroll?bundle=' + bundle,
      ...(preauthorizeLinux ? { command: "node scripts/host-agent.mjs --enroll-stdin <<'HESPERA'\n" + bundle + "\nHESPERA" } : {}) }
  }
  function decide(data: AgentConsoleJson) {
    const approval = data && typeof data === 'object' && 'decision' in data && data.decision === 'approve'
    const { deviceId, decision, verificationCode } = fields(data, ['deviceId','decision',...approval ? ['verificationCode'] : []])
    if (typeof deviceId !== 'string' || !['approve','deny','revoke'].includes(String(decision)) || typeof decision !== 'string') return fail()
    const status = approval ? 'approved' : decision === 'deny' ? 'denied' : 'revoked'
    expire()
    runSqliteTransaction(db, () => {
      const row = get(deviceId)
      if (!row || row.status !== (decision === 'revoke' ? 'approved' : 'pending') ||
          (approval && (typeof verificationCode !== 'string' || row.verificationCode !== verificationCode || row.expiresAt <= now()))) {
        return fail('conflict')
      }
      const at = now()
      db.prepare('UPDATE enrolled_devices SET status=?,decided_at=?,verification_code=NULL WHERE device_id=?').run(status,at,deviceId)
      if (decision !== 'revoke') return
      db.prepare('DELETE FROM direct_devices WHERE tenant_id=? AND owner_user_id=? AND device_id=?').run(...scope,deviceId)
      db.prepare(`UPDATE direct_transfers SET status='revoked',ticket_hash=NULL WHERE tenant_id=? AND owner_user_id=?
        AND (sender=? OR recipient=?) AND status NOT IN ('delivered','sealed')`).run(...scope,deviceId,deviceId)
      const byDevice = "json_extract(authority,'$[0]')=? AND json_extract(authority,'$[1]')=? AND json_extract(workspace,'$[1]')=?"
      db.prepare('UPDATE external_session_consent SET generation=generation+1,content=0,model=0,expires_at=0 WHERE '+byDevice)
        .run(...scope,deviceId)
      db.prepare('DELETE FROM external_sessions WHERE '+byDevice).run(...scope,deviceId)
      db.prepare("UPDATE execution_approvals SET status='cancelled',decided_at=? WHERE tenant_id=? AND owner_user_id=? AND status='pending' AND task_id IN (SELECT task_id FROM execution_tasks WHERE tenant_id=? AND owner_user_id=? AND device_id=?)")
        .run(at,...scope,...scope,deviceId)
      db.prepare("UPDATE executions SET status='unknown',finished_at=? WHERE tenant_id=? AND owner_user_id=? AND status IN ('queued','running') AND execution_id IN (SELECT execution_id FROM execution_leases WHERE tenant_id=? AND owner_user_id=? AND device_id=?)")
        .run(at,...scope,...scope,deviceId)
      db.prepare('UPDATE execution_leases SET revoked_at=? WHERE tenant_id=? AND owner_user_id=? AND device_id=? AND revoked_at IS NULL')
        .run(at,...scope,deviceId)
    })
    if (decision === 'revoke') disconnect(deviceId)
    return { status }
  }

  function claim(data: AgentConsoleJson) {
    const { invitationId, secret, tokenSha256, platform, name } = fields(data, ['invitationId','secret','tokenSha256','platform','name'])
    if (typeof invitationId !== 'string' || typeof secret !== 'string' || !/^[a-zA-Z0-9_-]{43}$/u.test(secret) ||
        typeof tokenSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(tokenSha256) || typeof platform !== 'string' ||
        !['windows','macos','linux'].includes(platform) || typeof name !== 'string' || !/^[\p{L}\p{N}_. -]{1,64}$/u.test(name) || !name.trim()) return fail()
    return runSqliteTransaction(db, () => {
      const at = now()
      const invite = db.prepare('SELECT * FROM device_invitations WHERE id=? AND tenant_id=? AND owner_user_id=? AND claimed_at IS NULL AND expires_at>?')
        .get(invitationId,...scope,at)
      if (!invite || !matches(invite.secret_hash, secret) || (invite.preauthorized && platform !== 'linux')) return fail('forbidden')
      if (db.prepare('SELECT 1 FROM enrolled_devices WHERE token_hash=?').get(tokenSha256)) return fail('conflict')
      const verificationCode = randomInt(1_000_000).toString().padStart(6,'0')
      // A signed upgrade owns exactly one invitation and reuses the logical node ID.
      const upgrade = db.prepare('SELECT device_id,state FROM ssh_nodes WHERE tenant_id=? AND owner_user_id=? AND invitation_id=?')
        .get(...scope,invitationId)
      if (upgrade && (upgrade.state !== 'active' || !invite.preauthorized || invite.kind !== 'HostAgent')) return fail('forbidden')
      const deviceId = upgrade ? String(upgrade.device_id) : 'node-' + randomUUID()
      const status = invite.preauthorized ? 'approved' : 'pending'
      db.prepare('UPDATE device_invitations SET claimed_at=?,secret_hash=NULL WHERE id=?').run(at,invitationId)
      db.prepare('INSERT INTO enrolled_devices VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(deviceId,...scope,invitationId,tokenSha256,
        platform,name.trim(),invite.preauthorized ? null : verificationCode,status,at,invite.preauthorized ? at : null)
      return { deviceId, status, verificationCode }
    })
  }
  const limits = new Map<string, { start: number; calls: number }>()
  const services: AgentConsoleService[] = AGENT_CONSOLE_SERVICES.filter(s => s.operation.startsWith('enrollment.')).map(service => ({
    ...service,
    async handle(request, context) {
      context.ensureCurrent()
      const value = service.operation === 'enrollment.list' ? list() : service.operation === 'enrollment.invite' ? issue(request.body) : decide(request.body)
      return { kind: 'json', value }
    },
  }))
  return {
    services, self, list,
    revokeUpgrade(id:string) {
      if(get(id)?.status==='approved') decide({decision:'revoke',deviceId:id})
    },
    upgradeOrigin: () => endpoint,
    issueUpgrade() {
      const invitation = issue({ kind:'HostAgent', preauthorizeLinux:true })
      return { id: invitation.bootstrap.invitationId, bundle: Buffer.from(JSON.stringify(invitation.bootstrap)).toString('base64url') }
    },
    bind(host: string, port: number) {
      const address = host.includes(':') ? '[' + host + ']' : host
      const candidates = Object.values(networkInterfaces()).flatMap(rows => rows ?? []).filter(r => !r.internal && r.family === 'IPv4')
      endpoint = selectEnrollmentOrigin(canonical, proxy, loopback(host) ? 'http://' + address + ':' + port : undefined,
        candidates.flatMap(r => {
          const candidate = env.SHILOH_LAN_TLS_ORIGIN
          if (!candidate || new URL(candidate).hostname !== r.address) return []
          return [candidate]
        }))
    },
    authenticate(id: string, token: string): boolean | undefined {
      const row = get(id)
      if (!row) return undefined
      return row.status === 'approved' && token.length === 43 && matches(row.tokenHash, token)
    },
    allows(id: string, capability: string) {
      const row = get(id)
      return !row || (row.status === 'approved' && (!row.preauthorized || ['device.status','task.receipt'].includes(capability)))
    },
    secure(req: IncomingMessage, consoleSession = false) {
      const host = req.headers.host
      if (!host || (!consoleSession && (req.headers.origin || req.headers.cookie))) return false
      if (proxy && req.socket.remoteAddress === env.SHILOH_TRUSTED_PROXY_IP?.trim() && req.headers['x-forwarded-proto'] === 'https' &&
          host === new URL(proxy).host && req.headers['x-forwarded-host'] === host) return true
      if ((req.socket as TLSSocket).encrypted) return host === new URL(endpoint ?? 'https://localhost').host
      return loopback(req.socket.remoteAddress) && loopback(req.socket.localAddress) && !req.headers.forwarded &&
        !req.headers['x-forwarded-for'] && !req.headers['x-forwarded-proto'] && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/iu.test(host)
    },
    receive(path: string, req: IncomingMessage, data: AgentConsoleJson): AgentConsoleJson {
      const peer = req.socket.remoteAddress ?? ''
      if (!this.secure(req) || req.headers.origin || req.headers.cookie || req.headers['x-console-token']) return fail('forbidden')
      const at = now()
      if (limits.size >= 1024) for (const [addr, row] of limits) if (at-row.start >= 60_000) limits.delete(addr)
      const row = limits.get(peer)
      if (!row || at-row.start >= 60_000) {
        if (limits.size >= 1024) return fail('unavailable')
        limits.set(peer,{ start: at, calls: 1 })
      } else if (++row.calls > 120) return fail('unavailable')
      expire()
      if (path === '/device/v2/enroll' && !req.headers.authorization) return claim(data)
      const report = path === '/device/v2/profiles/report'
      if (!report && path !== '/device/v2/enrollment-status') return fail()
      const body = fields(data,report ? ['deviceId','version','provider','processState','configState'] : ['deviceId'])
      const { deviceId } = body
      const token = /^Bearer ([\w-]{43})$/u.exec(req.headers.authorization ?? '')?.[1]
      const device = typeof deviceId === 'string' ? get(deviceId) : undefined
      if (!token || !device || !matches(device.tokenHash,token)) return fail('forbidden')
      if (report) {
        if (!profileReport || device.status!=='approved' || device.preauthorized) return fail('forbidden')
        return profileReport(device.deviceId,body)
      }
      return { status: device.status }
    },
  }
}
