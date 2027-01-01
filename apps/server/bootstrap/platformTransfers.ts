import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { BlockList } from 'node:net'
import { join } from 'node:path'
import { AgentConsoleError, type AgentConsoleGuard, type AgentConsoleJson } from '../../../packages/core/contracts/agentConsole.js'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import { ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import {
  createLocalObjectStore, LocalObjectStoreError, type LocalObjectMetadata, type LocalObjectRequest,
} from '../../../packages/core/control-plane/transfers/localObjectStore.js'
import { platformRecords } from '../../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'
import { allowedAddress, validPublicDns, type DirectEndpoint, type DirectHeader } from './directTls.js'

type Device = { deviceId: string; name?: string; kind?: string }
type Options = {
  db: SqlDatabase; scope: DataScope; directory: string; signal: AbortSignal
  env: NodeJS.ProcessEnv; allowsText(text: string): boolean; now?(): number
  devices: {
    secure(request: IncomingMessage): boolean
    authenticate(deviceId: string, token: string): boolean
    status(): Device[]
    nodesList?(): { nodes: Device[] }
    enrollmentList?(self: { deviceId: string; name: string; kind: 'HubSelfNode'; environment: 'process' }): { devices: Device[] }
    transferAllowed?(deviceId: string): boolean
  }
}
type Transport = {
  req: IncomingMessage; res: ServerResponse; path: string; guard: AgentConsoleGuard; consoleId?: string
  read(limit: number): Promise<Record<string, AgentConsoleJson>>
  reply(value: AgentConsoleJson): void
}
type Route = { fingerprint: string; endpoints: DirectEndpoint[]; generation: string; seen: number }
type Transfer = {
  source: string; target: string; purpose: 'probe' | 'file'; size: number; sha256: string; expires: number
  sourceRoute?: string; targetRoute?: string; pin?: string; ticketHash?: string; objectId?: string
}
type ObjectRecord = { expires: number; uploader: string; transferId?: string }
type Clip = { seq: number; entryId: string; deviceId: string; sourceApp: string; text: string | null; createdAt: number }
type Clipboard = { cursor: number; entries: Clip[] }

const directLimit = 2 * 1024 ** 3
const hubLimit = 50 * 1024 ** 2
const retention = 7 * 86_400_000
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
const HASH = /^[a-f0-9]{64}$/u
const DEVICE = /^[A-Za-z0-9_-]{1,128}$/u
const SECRET = /^[A-Za-z0-9_-]{43}$/u
const FILE = /^\/files\/([a-f0-9-]{36})$/u
const priority = { lan: 0, mesh: 1, public: 2 }
const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8)
loopback.addAddress('::1', 'ipv6')
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const recordId = (type: 'route' | 'pin' | 'transfer' | 'object', key: string) => 'xf:' + type + ':' + (type === 'route' ? sha(key) : key)
function fail(status = 403): never { throw new LocalObjectStoreError(status, 'transfer-denied') }
function exact(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
      !keys.every(key => Object.hasOwn(value, key))) fail(400)
}
function shares(expected: string, actual: string) {
  return expected.length === actual.length && timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
}
function endpoint(value: unknown, publicEnabled: boolean): DirectEndpoint {
  exact(value, ['kind', 'host', 'port'])
  const { kind, host, port } = value
  if ((kind !== 'lan' && kind !== 'mesh' && kind !== 'public') || typeof host !== 'string' ||
      host.length > 253 || !host || host.includes('%') || typeof port !== 'number' ||
      !Number.isInteger(port) || port < 1024 || port > 65535) fail(400)
  if (kind === 'public') {
    if (!publicEnabled || !(allowedAddress(host, true) || validPublicDns(host))) fail()
  } else if (!allowedAddress(host, false) || loopback.check(host, host.includes(':') ? 'ipv6' : 'ipv4')) fail()
  return { kind, host: host.toLowerCase(), port }
}
function disposition(filename: string) {
  const normalized = filename.normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/gu, '_')
    .replace(/^[. ]+|[. ]+$/gu, '').replace(/^(?:con|aux|prn|nul|lpt[1-9]|com[1-9])(?=\.|$)/iu, '_$&')
  const name = Array.from(normalized).slice(0, 180).join('') || 'download'
  const ascii = name.replace(/[^a-zA-Z0-9._ -]/gu, '_')
  return "attachment; filename=\"" + ascii + "\"; filename*=UTF-8''" +
    encodeURIComponent(name).replace(/['()*]/gu, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
}

export function createPlatformTransfers(options: Options) {
  const { db, scope, devices, signal, allowsText, now = Date.now } = options
  const maxBytes = options.env.SHILOH_DIRECT_MAX_BYTES === undefined ? directLimit : Number(options.env.SHILOH_DIRECT_MAX_BYTES)
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 ** 3) throw new Error('Invalid direct file limit')
  const root = join(options.directory, 'platform-transfers', sha(JSON.stringify([scope.tenantId, scope.ownerUserId])))
  const records = platformRecords(db, scope, 'attachment_records')
  let objectStore: ReturnType<typeof createLocalObjectStore> | undefined
  const documents = new ScopedDocuments(db, scope)
  const objects = () => objectStore ??= createLocalObjectStore({
    root: join(root, 'objects'), now, maxFileBytes: hubLimit,
    // File visibility also requires a matching SQL record and recipient.
    relayAllowed: (_object, _transfer, source, target) => available(source) && available(target),
  })
  const rates = new Map<string, { until: number; count: number }>()
  let busy = 0, activeRequests = 0
  let stopped = false
  let nextSweep = 0
  let sweepTask: Promise<void> | undefined

  function peers() {
    const enrolled = devices.enrollmentList?.({ deviceId: '-', name: '-', kind: 'HubSelfNode', environment: 'process' }).devices
    const metadata = new Map((enrolled ?? devices.nodesList?.().nodes ?? []).map(node => [node.deviceId, node]))
    return devices.status().filter(device => (metadata.get(device.deviceId)?.kind ?? device.kind) !== 'HostAgent' && DEVICE.test(device.deviceId) &&
      devices.transferAllowed?.(device.deviceId) !== false).map(device => ({
        deviceId: device.deviceId, name: metadata.get(device.deviceId)?.name ?? device.name ?? device.deviceId,
      }))
  }

  function available(deviceId: string) { return peers().some(device => device.deviceId === deviceId) }

  function admit(id: string) {
    const at = now()
    let bucket = rates.get(id)
    if (!bucket || bucket.until <= at) {
      for (const [actor, entry] of rates) if (entry.until <= at) rates.delete(actor)
      if (rates.size >= 1024) fail(429)
      bucket = { until: at + 60_000, count: 0 }
      rates.set(id, bucket)
    }
    if (++bucket.count > 180) fail(429)
  }

  function sweep() {
    if (stopped || now() < nextSweep) return sweepTask
    if (sweepTask) return sweepTask
    nextSweep = now() + 60_000
    objectStore?.sweep()
    sweepTask = (async () => {
      const history = [
        ['xf:issued', 120_000], ['xf:streaming', 3_600_000], ['xf:relay', 180_000], ['xf:probe', 120_000],
        ['xf:relayed', retention], ['xf:sealed', retention], ['xf:delivered', retention],
        ['xf:pending-object', 180_000], ['xf:ready-object', retention],
      ] as const
      // Platform record timestamps are set by the SQL store clock.
      for (const [state, ttl] of history) {
        await db.execute('DELETE FROM attachment_records WHERE tenant_id=? AND owner_user_id=? AND state_code=? AND updated_ms<?',
          [scope.tenantId, scope.ownerUserId, state, Date.now() - ttl])
      }
    })().finally(() => { sweepTask = undefined })
    return sweepTask
  }

  async function operation(actor: string, body: Record<string, AgentConsoleJson>, active: () => void) {
    const known = peers()
    const at = now()
    const recent = (route?: Route) => !!route && route.seen <= at && route.seen + 150_000 > at
    const requireDevice = (id: unknown): string => {
      const peer = known.find(device => device.deviceId === id)
      if (!peer) fail()
      return peer.deviceId
    }
    requireDevice(actor)
    const readRoute = (sql: SqlExecutor, id: string, lock = false) =>
      platformRecords(sql, scope, 'attachment_records').get<Route>(recordId('route', id), lock)
    if (body.action === 'peers') {
      exact(body, ['action'])
      const list = await Promise.all(known.filter(device => device.deviceId !== actor).slice(0, 256).map(async device => {
        const candidate = (await readRoute(db, device.deviceId))?.value
        const online = recent(candidate)
        return { ...device, online, fingerprint: online ? candidate!.fingerprint : null, endpoints: online ? candidate!.endpoints : [] }
      }))
      return { peers: list, maxBytes }
    }
    return db.transaction(async sql => {
      const table = platformRecords(sql, scope, 'attachment_records')
      if (body.action === 'register') {
        exact(body, ['action', 'fingerprint', 'publicEnabled', 'endpoints'])
        const { fingerprint, publicEnabled, endpoints } = body
        if (typeof fingerprint !== 'string' || !HASH.test(fingerprint) || typeof publicEnabled !== 'boolean' ||
            !Array.isArray(endpoints) || endpoints.length > 8 || !allowsText(JSON.stringify(endpoints))) fail(400)
        const candidates = endpoints.map(item => endpoint(item, publicEnabled)).sort((a, b) => priority[a.kind] - priority[b.kind])
        if (new Set(candidates.map(candidate => JSON.stringify([candidate.host, candidate.port]))).size !== candidates.length) fail(400)
        const pinId = recordId('pin', fingerprint)
        const old = await readRoute(sql, actor, true)
        if (old && old.value.fingerprint !== fingerprint) fail()
        const binding = await table.get<{ deviceId: string }>(pinId, true)
        if (binding && binding.value.deviceId !== actor) fail()
        active()
        if (!binding) await table.put(pinId, 'xf:pin', { deviceId: actor })
        const same = old && JSON.stringify(old.value.endpoints) === JSON.stringify(candidates)
        await table.put(recordId('route', actor), 'xf:route', {
          fingerprint, endpoints: candidates, generation: same ? old.value.generation : randomBytes(16).toString('hex'), seen: at,
        } satisfies Route, old?.revision)
        return { ok: true }
      }
      const readTransfer = async (id: unknown) => {
        if (typeof id !== 'string' || !UUID.test(id)) fail(400)
        return table.get<Transfer>(recordId('transfer', id), true)
      }
      if (body.action === 'redeem') {
        exact(body, ['action', 'header', 'peerFingerprint'])
        const header = body.header
        exact(header, ['ticket', 'transferId', 'fromDeviceId', 'toDeviceId', 'sha256', 'size', 'purpose'])
        const prior = await readTransfer(header.transferId)
        const value = prior?.value
        if (!prior || !value || prior.state !== 'xf:issued' || value.expires <= at || value.target !== actor ||
            header.toDeviceId !== actor || header.fromDeviceId !== value.source || header.purpose !== value.purpose ||
            header.size !== value.size || header.sha256 !== value.sha256 || value.pin !== body.peerFingerprint ||
            typeof header.ticket !== 'string' || !SECRET.test(header.ticket) || !value.ticketHash ||
            !shares(value.ticketHash, sha(header.ticket))) fail()
        requireDevice(value.source)
        const source = (await readRoute(sql, value.source))?.value
        const target = (await readRoute(sql, actor))?.value
        if (!source || !target || !recent(source) || !recent(target) || source.generation !== value.sourceRoute ||
            target.generation !== value.targetRoute || source.fingerprint !== value.pin) fail()
        const probe = value.purpose === 'probe'
        active()
        const { ticketHash: _spent, ...used } = value
        await table.put(prior.id, probe ? 'xf:probe' : 'xf:streaming',
          { ...used, expires: at + (probe ? 30_000 : 3_600_000) }, prior.revision)
        return { ok: true }
      }

      const { transferId, size, sha256 } = body
      if (typeof transferId !== 'string' || !UUID.test(transferId) || typeof sha256 !== 'string' || !HASH.test(sha256) ||
          typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) fail(400)
      const prior = await readTransfer(transferId)
      if (prior && (prior.value.size !== size || prior.value.sha256 !== sha256 || prior.value.expires <= at)) fail()
      if (body.action === 'seal' || body.action === 'receipt') {
        exact(body, ['action', 'transferId', 'sha256', 'size'])
        if (!prior || prior.value.target !== actor || prior.value.purpose !== 'file') fail()
        requireDevice(prior.value.source)
        if (prior.state === 'xf:delivered' || body.action === 'seal' && prior.state === 'xf:sealed') return { ok: true }
        if (body.action === 'seal' ? !['xf:streaming', 'xf:relayed'].includes(prior.state) : prior.state !== 'xf:sealed') fail(409)
        active()
        await table.put(prior.id, body.action === 'seal' ? 'xf:sealed' : 'xf:delivered',
          { ...prior.value, expires: at + retention }, prior.revision)
        return { ok: true }
      }
      const targetId = requireDevice(body.toDeviceId)
      if (actor === targetId || prior && (prior.value.source !== actor || prior.value.target !== targetId)) fail()
      const key = recordId('transfer', transferId)
      if (!prior) {
        const count = await sql.one<{ count: number | string }>(
          'SELECT COUNT(*) count FROM attachment_records WHERE tenant_id=? AND owner_user_id=? AND state_code IN (?,?,?,?,?,?,?)',
          [scope.tenantId, scope.ownerUserId, 'xf:issued', 'xf:streaming', 'xf:relay', 'xf:probe', 'xf:relayed', 'xf:sealed', 'xf:delivered'])
        if (Number(count?.count) >= 32_768) fail(429)
      }
      if (body.action === 'issue') {
        exact(body, ['action', 'purpose', 'toDeviceId', 'sha256', 'size', 'transferId'])
        const { purpose } = body
        if (purpose !== 'file' && purpose !== 'probe' || purpose === 'probe' && (size !== 0 || sha256 !== '0'.repeat(64))) fail(400)
        if (size > maxBytes) fail(413)
        const source = (await readRoute(sql, actor))?.value
        const target = (await readRoute(sql, targetId))?.value
        if (prior || !source || !target || !recent(source) || !recent(target) || target.endpoints.length === 0) fail(409)
        const ticket = randomBytes(32).toString('base64url'), expiresAt = at + 30_000
        const header: DirectHeader = { ticket, transferId, fromDeviceId: actor, toDeviceId: targetId, sha256, size, purpose }
        active()
        await table.put(key, 'xf:issued', {
          source: actor, target: targetId, purpose, size, sha256, expires: expiresAt, ticketHash: sha(ticket),
          sourceRoute: source.generation, targetRoute: target.generation, pin: source.fingerprint,
        } satisfies Transfer)
        return { header, expiresAt, peerFingerprint: target.fingerprint }
      }
      if (body.action !== 'fallback') fail(400)
      exact(body, ['action', 'transferId', 'toDeviceId', 'sha256', 'size'])
      if (prior && prior.value.purpose !== 'file') fail()
      if (prior && ['xf:sealed', 'xf:delivered', 'xf:relayed'].includes(prior.state)) return { status: prior.state.slice(3) }
      if (size > Math.min(hubLimit, maxBytes)) fail(413)
      if (prior && !['xf:issued', 'xf:streaming'].includes(prior.state)) fail(409)
      active()
      const ticket = objects().issue({ ...scope, deviceId: actor }, {
        operation: 'upload', name: transferId + '.bin', size, sha256, recipient: targetId, transferId,
      })
      const expires = at + 180_000
      await table.put(key, 'xf:relay', { source: actor, target: targetId, purpose: 'file', size, sha256,
        expires, objectId: ticket.objectId } satisfies Transfer, prior?.revision)
      await table.put(recordId('object', ticket.objectId), 'xf:pending-object', {
        uploader: actor, expires, transferId,
      } satisfies ObjectRecord)
      return { status: 'relay', ...ticket }
    }, { signal, mode: 'write' })
  }

  const clipboardAutoId = (id: string) => 'xf:clipboard-auto:' + sha(id)

  async function clipboardRequest(id: string, web: boolean, body: Record<string, AgentConsoleJson>, active: () => void) {
    return db.transaction(async sql => {
      const table = platformRecords(sql, scope, 'attachment_records')
      const autoKey = clipboardAutoId(id)
      const auto = web ? undefined : await table.get(autoKey, true)
      if (body.action === 'setAuto') {
        exact(body, ['action', 'enabled'])
        if (web || typeof body.enabled !== 'boolean') fail()
        active()
        if (body.enabled && !auto) await table.put(autoKey, 'xf:clipboard-auto', { deviceId: id })
        if (!body.enabled && auto) await table.remove(auto.id, auto.revision)
        return { ok: true }
      }
      const stored = await documents.read<Clipboard>('preferences', 'clipboard', sql)
      const state = stored?.value ?? { cursor: 0, entries: [] }
      const timestamp = now()
      const cutoff = timestamp - retention
      state.entries = state.entries.filter(item => item.text !== null || item.createdAt > cutoff)
      let expired = false
      for (const entry of state.entries) {
        if (entry.text !== null && entry.createdAt <= cutoff) {
          entry.text = null
          entry.sourceApp = ''
          entry.createdAt = timestamp
          entry.seq = ++state.cursor
          expired = true
        }
      }
      const save = async () => {
        active()
        while (state.entries.length > 128 || Buffer.byteLength(JSON.stringify(state)) > 950 * 1024) state.entries.shift()
        await documents.save('preferences', 'clipboard', state, stored?.revision ?? 0, sql)
      }
      if (body.action === 'pull') {
        exact(body, ['action', 'cursor'])
        const cursor = body.cursor
        if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) fail(400)
        if (cursor > state.cursor) fail(409)
        if (expired) {
          state.entries.sort((a, b) => a.seq - b.seq)
          await save()
        }
        const changes = state.entries.filter(item => item.seq > cursor)
        const page = changes.slice(0, 12)
        const more = changes.length > page.length
        return {
          cursor: more ? page.at(-1)!.seq : state.cursor, more, auto: !!auto,
          entries: page.filter(item => item.text !== null).map(({ seq: _sequence, ...entry }) => entry),
          tombstones: page.filter(item => item.text === null).map(item => item.entryId),
        }
      }
      if ((body.action !== 'publish' && body.action !== 'delete') ||
          typeof body.entryId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(body.entryId)) fail(400)
      const entryId = body.entryId.toLowerCase()
      const existing = state.entries.find(item => item.entryId === entryId)
      if (body.action === 'publish') {
        exact(body, ['action', 'entryId', 'sourceApp', 'text', 'mode'])
        const { sourceApp, text, mode } = body
        if (typeof sourceApp !== 'string' || !sourceApp.trim() || Buffer.byteLength(sourceApp) > 128 ||
            /[\x00-\x1f\x7f]|1password|onepassword|bitwarden|keepass|lastpass|dashlane|nordpass|proton[\s._-]*pass|roboform|enpass|password/iu.test(sourceApp.normalize('NFKC')) ||
            typeof text !== 'string' || !text || text.includes('\0') || Buffer.byteLength(text) > 256 * 1024 ||
            (mode !== 'manual' && mode !== 'auto')) fail(400)
        if ((mode === 'auto' && !auto) || !allowsText(text) ||
            /-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[baprs]-)[\w-]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|\b(?:bearer|basic)\s+[a-z0-9+/._=-]{8,}|\b(?:password|passwd|pwd|secret|(?:access|refresh)[ _-]?token|api[ _-]?key)\s*["']?\s*[:=]\s*\S+|[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/@:]+:[^\s/@]+@/iu.test(text)) fail()
        if (existing) {
          if (existing.text !== null && (existing.sourceApp !== sourceApp || existing.text !== text ||
              (!web && existing.deviceId !== id))) fail(409)
          return { ok: true }
        }
        state.entries.push({ seq: ++state.cursor, entryId, deviceId: id, sourceApp, text, createdAt: timestamp })
      } else {
        exact(body, ['action', 'entryId'])
        if (existing?.text === null) return { ok: true }
        state.entries = state.entries.filter(item => item.entryId !== entryId)
        state.entries.push({ seq: ++state.cursor, entryId, deviceId: id, sourceApp: '', text: null, createdAt: timestamp })
      }
      state.entries.sort((a, b) => a.seq - b.seq)
      await save()
      return { ok: true }
    }, { signal, mode: 'write' })
  }

  async function visible(object: LocalObjectMetadata, recipient: string) {
    const row = await records.get<ObjectRecord>(recordId('object', object.objectId))
    if (!row || row.state !== 'xf:ready-object' || row.value.expires <= now() || object.transferId !== row.value.transferId) return false
    if (!object.transferId) return true
    const prior = await records.get<Transfer>(recordId('transfer', object.transferId))
    return !!prior && prior.value.objectId === object.objectId && prior.value.source === row.value.uploader &&
      prior.value.target === recipient && prior.value.expires > now() && ['xf:relayed', 'xf:sealed'].includes(prior.state) &&
      available(prior.value.source) && available(prior.value.target)
  }

  async function run(input: Transport) {
    const { req, res, guard, path, consoleId, reply, read } = input
    const web = consoleId !== undefined
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(req.headers.authorization ?? '')?.[1]
    const id = web ? 'console-' + sha(consoleId) : req.headers['x-shiloh-device']
    if (typeof id !== 'string' || !DEVICE.test(id) || req.headers['content-encoding'] ||
        (!web && (!devices.secure(req) || !token || req.headers.origin || req.headers.cookie || req.headers['x-console-token'])) ||
        (web && (req.headers.authorization || req.headers['x-shiloh-device']))) fail()
    const actor = { ...scope, deviceId: id }
    const active = () => {
      guard.ensureCurrent()
      if (stopped || signal.aborted || res.destroyed || !web && (!available(id) || !devices.authenticate(id, token!))) fail()
    }
    function checked(value: unknown) {
      const raw = JSON.stringify(value)
      if ((token && raw.includes(token)) || !allowsText(raw)) fail()
    }
    function send(value: unknown) { active(); checked(value); reply(value as AgentConsoleJson) }
    active()
    admit(id)
    await sweep()
    active()
    if (path === '/direct' && req.method === 'POST') {
      if (web) fail()
      const body = await read(8192)
      active()
      checked(body)
      return send(await operation(id, body, active))
    }
    if (path === '/clipboard' && req.method === 'POST') {
      const body = await read(6 * 256 * 1024 + 2048)
      active()
      if (body.action === 'publish') {
        checked(body)
        if (body.mode === 'auto' && (web || /^(?:unknown|shiloh desktop)$/iu.test(String(body.sourceApp)))) fail()
      }
      return send(await clipboardRequest(id, web, body, active))
    }
    const list = async () => {
      const known: LocalObjectMetadata[] = []
      for (const object of objects().list(actor)) if (await visible(object, id)) known.push(object)
      return known
    }
    const get = async (id: string) => {
      const object = objects().list(actor).find(item => item.objectId === id)
      if (!object || !await visible(object, actor.deviceId)) fail(404)
      return object
    }
    if (path === '/files' && req.method === 'GET') return send({ objects: await list() })
    if (path === '/files/ticket' && req.method === 'POST') {
      const body = await read(4096)
      active()
      const { operation, objectId, name, size, sha256 } = body
      if (operation === 'upload') {
        exact(body, ['operation', 'name', 'size', 'sha256'])
        if (typeof name !== 'string' || Buffer.from(name).toString() !== name ||
            typeof size !== 'number' || typeof sha256 !== 'string' || !HASH.test(sha256)) fail(400)
        checked(name)
        const ticket = objects().issue(actor, { operation, name, size, sha256 })
        await records.put(recordId('object', ticket.objectId), 'xf:pending-object', {
          uploader: id, expires: ticket.expiresAt + 120_000,
        } satisfies ObjectRecord)
        return send(ticket)
      }
      exact(body, ['operation', 'objectId'])
      if ((operation !== 'download' && operation !== 'delete') || typeof objectId !== 'string' || !UUID.test(objectId)) fail(400)
      await get(objectId)
      active()
      return send(objects().issue(actor, { operation, objectId } satisfies LocalObjectRequest))
    }
    const objectId = FILE.exec(path)?.[1], ticket = req.headers['x-shiloh-ticket']
    if (!objectId || !UUID.test(objectId) || typeof ticket !== 'string' || !SECRET.test(ticket)) fail()
    if (req.method === 'DELETE') {
      await get(objectId)
      active()
      objects().remove(actor, objectId, ticket)
      const row = await records.get<ObjectRecord>(recordId('object', objectId))
      if (row) await records.remove(row.id, row.revision)
      return send({ ok: true })
    }
    if (req.method !== 'PUT' && req.method !== 'GET') fail(400)
    if (busy >= 12) fail(429)
    busy += 1
    const timer = setTimeout(() => res.destroy(), 120_000)
    timer.unref()
    try {
      if (req.method === 'PUT') {
        if (req.headers['content-type'] !== 'application/octet-stream' ||
            !/^\d{1,9}$/u.test(req.headers['content-length'] ?? '') || req.headers['transfer-encoding']) fail(400)
        const key = recordId('object', objectId)
        const object = await records.get<ObjectRecord>(key)
        if (!object || object.state !== 'xf:pending-object' || object.value.uploader !== id || object.value.expires <= now()) fail()
        const transferId = object.value.transferId
        const relay = transferId ? await records.get<Transfer>(recordId('transfer', transferId)) : undefined
        if (transferId && (!relay || relay.state !== 'xf:relay' || relay.value.objectId !== objectId ||
            relay.value.source !== id || relay.value.expires <= now() || Number(req.headers['content-length']) !== relay.value.size)) fail()
        const verify = () => {
          active()
          if (relay && (relay.value.expires <= now() || !available(relay.value.target))) fail()
        }
        const uploaded = await objects().upload(actor, objectId, ticket, req.iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>, verify)
        await db.transaction(async sql => {
          const table = platformRecords(sql, scope, 'attachment_records')
          if (relay) {
            const latest = await table.get<Transfer>(relay.id, true)
            if (!latest || latest.revision !== relay.revision) fail(409)
            verify()
            await table.put(relay.id, 'xf:relayed', { ...latest.value, expires: now() + retention }, relay.revision)
          }
          verify()
          await table.put(key, 'xf:ready-object', { ...object.value, expires: uploaded.expiresAt }, object.revision)
        }, { signal, mode: 'write' })
        return send(uploaded)
      }
      const object = await get(objectId)
      checked(object.name)
      active()
      const { size, stream } = objects().download(actor, objectId, ticket, active)
      res.writeHead(200, {
        'content-type': 'application/octet-stream', 'content-disposition': disposition(object.name), 'content-length': size,
        'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'same-origin', 'referrer-policy': 'no-referrer',
      })
      for await (const chunk of stream) {
        active()
        if (!res.write(chunk)) await once(res, 'drain', { signal: guard.signal })
      }
      active()
      res.end()
    } finally { clearTimeout(timer); busy -= 1 }
  }

  function close() {
    if (stopped) return
    stopped = true
    signal.removeEventListener('abort', close)
    objectStore?.close()
    rates.clear()
  }
  signal.addEventListener('abort', close, { once: true })
  if (signal.aborted) close()
  return {
    active: () => activeRequests > 0,
    async handle(input: Transport) {
      activeRequests++
      try { await run(input) }
      catch (error) {
        if (!input.req.complete) input.req.resume()
        if (input.res.headersSent || error instanceof AgentConsoleError) throw error
        const status = error instanceof LocalObjectStoreError ? error.status : (error as { statusCode?: number })?.statusCode
        const codes: Record<number, string> = { 400: 'invalid_request', 403: 'forbidden', 404: 'not_found', 409: 'conflict',
          413: 'body_too_large', 422: 'integrity_mismatch', 429: 'transfer_busy', 507: 'insufficient_storage' }
        if (!status || !codes[status]) throw new AgentConsoleError('unavailable')
        input.res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        input.res.end(JSON.stringify({ error: codes[status] }))
      } finally { activeRequests-- }
    },
    async revoke(deviceId: string) {
      const row = await records.get(clipboardAutoId(deviceId))
      if (row) await records.remove(row.id, row.revision)
    },
    sweep,
    close,
  }
}
