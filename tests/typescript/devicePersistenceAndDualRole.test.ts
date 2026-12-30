import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { DeviceGatewayFrame, DeviceInteractiveInboundFrame, DeviceTransportConnection } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { CrossDeviceTaskRecord, DeviceUpdateRecord, PersistedDeviceRecord } from '../../packages/core/contracts/deviceOta.js'
import { parseDeviceGatewayFrame } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createWsDeviceServer } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceServer.js'
import { createWsDeviceClientTransport } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { createSqliteDeviceStores, openSqliteDeviceStores } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDeviceStore.js'
import { applyUnifiedSqliteMigrations, UNIFIED_SQLITE_MIGRATIONS } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'

const desktop = { deviceId: 'desktop-01', name: 'Desktop', platform: 'windows_pc', ownerUserId: 'owner-01' } as const
const nas = { ...desktop, deviceId: 'nas-01', name: 'Storage Node', platform: 'nas' } as const
const registryRecord: PersistedDeviceRecord = {
  ...desktop, sessionTokenHashHex: 'ab'.repeat(32), version: '1.0.0', lastSeenAt: 100, createdAt: 100, updatedAt: 100,
  revokedAt: null,
}
const otaUpdate: DeviceUpdateRecord = {
  updateId: 'update-01', deviceId: nas.deviceId, ownerUserId: desktop.ownerUserId, fromVersion: '1.0.0', targetVersion: '2.0.0',
  releaseId: 'release-02', status: 'queued', createdAt: 100, updatedAt: 100,
}
const crossDeviceTask: CrossDeviceTaskRecord = {
  taskId: 'task-01', ownerUserId: desktop.ownerUserId, sourceDeviceId: desktop.deviceId, targetDeviceId: nas.deviceId,
  title: 'Check disk usage', instruction: 'Report the remaining free space.', status: 'queued', createdAt: 100, updatedAt: 100,
}

const interactiveFrames = [
  { type: 'client_prompt', requestId: 'request-01', prompt: 'Check the storage node.\nReport disk usage.', sessionId: 'session-01', targetDeviceId: nas.deviceId },
  { type: 'task_submit', taskId: crossDeviceTask.taskId, title: crossDeviceTask.title, instruction: crossDeviceTask.instruction, targetDeviceId: nas.deviceId, priority: 'high' },
  { type: 'update_status', updateId: otaUpdate.updateId, phase: 'verifying', version: '1.0.0', detail: '', ts: 300 },
] as const satisfies readonly DeviceInteractiveInboundFrame[]

const release = {
  targetVersion: otaUpdate.targetVersion, releaseId: otaUpdate.releaseId, sha256: 'aB'.repeat(32),
  downloadPath: '/api/device-releases/release-02.tar.gz', sizeBytes: 1024,
}
const downlinkFrames = [
  { type: 'ui_notify', notificationId: 'notice-01', title: 'Storage', message: 'Disk check started', severity: 'info', mood: 'busy', ttlMs: 5_000 },
  { type: 'task_progress', taskId: crossDeviceTask.taskId, status: 'running', summary: 'Checking disk', targetDeviceId: nas.deviceId, sourceDeviceId: desktop.deviceId, updatedAt: 300 },
  { type: 'presence_hint', state: 'working', detail: 'Checking disk', ts: 300 },
  { type: 'update_available', ...release, mandatory: false },
  { type: 'update_command', ...release, updateId: otaUpdate.updateId, otaToken: 'update-ticket' },
] as const satisfies readonly DeviceGatewayFrame[]

function hello(token: string, version = '1.0.0'): Extract<DeviceGatewayFrame, { type: 'auth_hello' }> {
  return { type: 'auth_hello', deviceId: desktop.deviceId, token, version, capabilities: [] }
}

function recordingTransport(onSend?: (frame: DeviceGatewayFrame) => void) {
  const frames: DeviceGatewayFrame[] = []
  return {
    frames,
    send(frame: DeviceGatewayFrame) { onSend?.(frame); frames.push(frame) },
    close() {},
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

test('migrations v2 and v3 upgrade an existing unified database and reapply idempotently', t => {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  t.after(() => db.close())
  const [initial] = UNIFIED_SQLITE_MIGRATIONS
  assert.ok(initial && initial.version === 1)
  db.exec(initial.sql)
  db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)')
  db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(initial.version, initial.name, 100)
  db.prepare(`
    INSERT INTO working_sessions (scope_key, trust_domain, agent_id, scope_kind, scope_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run('legacy-session', 'owner', 'shiloh', 'owner', desktop.ownerUserId, 100, 100)

  assert.equal(applyUnifiedSqliteMigrations(db, 200), 30)
  const { registry, updates, tasks } = createSqliteDeviceStores(db)
  registry.upsert(registryRecord)
  updates.create(otaUpdate)
  tasks.create(crossDeviceTask)

  assert.equal(applyUnifiedSqliteMigrations(db, 300), 30)
  assert.deepEqual(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all().map(row => ({ ...row })), [
    { version: 1, name: initial.name, applied_at: 100 },
    { version: 2, name: 'phase6b_device_registry_ota_and_tasks', applied_at: 200 },
    { version: 3, name: 'long_term_memories_fts5', applied_at: 200 },
    { version: 4, name: 'qq_message_processing', applied_at: 200 },
    { version: 5, name: 'owner_turn_requests', applied_at: 200 },
    { version: 6, name: 'living_memory_open_loops_journal_vibe', applied_at: 200 },
    { version: 7, name: 'shiloh_inner_state', applied_at: 200 },
    { version: 8, name: 'device_task_leases_and_env_snapshots', applied_at: 200 },
    { version: 9, name: 'commitment_execution_routes_and_lease_fences', applied_at: 200 },
    { version: 10, name: 'memory_scope_boundaries_and_deletion_generations', applied_at: 200 },
    { version: 11, name: 'execution_authority_event_delivery_artifact_and_plugin_storage', applied_at: 200 },
    { version: 12, name: 'host_plugin_audit', applied_at: 200 },
    { version: 13, name: 'device_enrollment', applied_at: 200 },
    { version: 14, name: 'external_session_jobs', applied_at: 200 },
    { version: 15, name: 'quota_governance', applied_at: 200 },
    { version: 16, name: 'ephemeral_owner_cleanup', applied_at: 200 },
    { version: 17, name: 'task_branches_and_review', applied_at: 200 },
    { version: 18, name: 'automation_authority', applied_at: 200 },
    { version: 19, name: 'pinned_ssh_nodes', applied_at: 200 },
    { version: 20, name: 'direct_transfers', applied_at: 200 },
    { version: 21, name: 'phase2_workspace', applied_at: 200 },
    { version: 22, name: 'phase2_accountpool', applied_at: 200 },
    { version: 23, name: 'phase2_idlequota', applied_at: 200 },
    { version: 24, name: 'phase2_experience', applied_at: 200 },
    { version: 25, name: 'phase2_notifications', applied_at: 200 },
    { version: 26, name: 'phase2_channels', applied_at: 200 },
    { version: 27, name: 'drop_shiloh_journal_entries', applied_at: 200 },
    { version: 28, name: 'drop_shiloh_open_loops', applied_at: 200 },
    { version: 29, name: 'qq_group_governance', applied_at: 200 },
    { version: 30, name: 'reliable_owner_delivery', applied_at: 200 },
  ])
  assert.equal(db.prepare('SELECT scope_key FROM working_sessions').get()?.scope_key, 'legacy-session')
  assert.deepEqual(registry.get(desktop.deviceId), registryRecord)
  assert.deepEqual(updates.get(otaUpdate.updateId), otaUpdate)
  assert.deepEqual(tasks.get(crossDeviceTask.taskId), crossDeviceTask)
})

test('registry upserts devices, filters active owners, records activity and revokes once', t => {
  const { registry, close } = openSqliteDeviceStores()
  t.after(close)
  const other = { ...registryRecord, ...nas, ownerUserId: "another owner's account" }
  assert.equal(registry.get(desktop.deviceId), null)
  registry.upsert(registryRecord)
  registry.upsert(other)
  const rotated = { ...registryRecord, sessionTokenHashHex: 'cd'.repeat(32), updatedAt: 120 }
  registry.upsert({ ...rotated, createdAt: 120 })
  assert.deepEqual(registry.listActive(other.ownerUserId), [other])
  assert.deepEqual(registry.listActive(desktop.ownerUserId), [rotated])
  assert.equal(registry.listActive().length, 2)

  registry.updateLastSeen(desktop.deviceId, '1.1.0', 130)
  assert.deepEqual(registry.get(desktop.deviceId), { ...rotated, version: '1.1.0', lastSeenAt: 130, updatedAt: 130 })
  assert.equal(registry.markRevoked(desktop.deviceId, 140), true)
  assert.equal(registry.markRevoked(desktop.deviceId, 150), false)
  registry.updateLastSeen(desktop.deviceId, '1.2.0', 150)
  assert.deepEqual(registry.get(desktop.deviceId), {
    ...rotated, version: '1.1.0', lastSeenAt: 130, updatedAt: 140, revokedAt: 140,
  })
  assert.equal(registry.markRevoked('missing-01', 150), false)
  assert.deepEqual(registry.listActive(), [other])
})

test('OTA updates persist transitions and list by owner and device in update order', t => {
  const { updates, close } = openSqliteDeviceStores()
  t.after(close)
  const onDesktop = { ...otaUpdate, updateId: 'update-02', deviceId: desktop.deviceId, updatedAt: 110 }
  const otherOwner = { ...otaUpdate, updateId: 'update-03', ownerUserId: 'owner-02', updatedAt: 120 }
  assert.equal(updates.get(otaUpdate.updateId), null)
  assert.equal(updates.updateStatus(otaUpdate.updateId, 'failed', 'Missing update', 130), false)
  for (const record of [otaUpdate, onDesktop, otherOwner]) updates.create(record)
  assert.equal(updates.updateStatus(otaUpdate.updateId, 'downloading', 'Started', 130), true)
  const downloading = { ...otaUpdate, status: 'downloading', detail: 'Started', updatedAt: 130 }
  assert.deepEqual(updates.list({ ownerUserId: otaUpdate.ownerUserId }), [downloading, onDesktop])
  assert.deepEqual(updates.list({ deviceId: nas.deviceId }), [downloading, otherOwner])
  assert.deepEqual(updates.list({ ownerUserId: otaUpdate.ownerUserId, deviceId: nas.deviceId }), [downloading])
  assert.equal(updates.updateStatus(otaUpdate.updateId, 'succeeded', undefined, 140), true)
  assert.deepEqual(updates.get(otaUpdate.updateId), { ...otaUpdate, status: 'succeeded', updatedAt: 140 })
})

test('cross-device tasks persist transitions and match either device within an owner filter', t => {
  const { tasks, close } = openSqliteDeviceStores()
  t.after(close)
  const reverse = { ...crossDeviceTask, taskId: 'task-02', sourceDeviceId: nas.deviceId, targetDeviceId: desktop.deviceId, updatedAt: 110 }
  const otherOwner = { ...crossDeviceTask, taskId: 'task-03', ownerUserId: 'owner-02', updatedAt: 120 }
  assert.equal(tasks.get(crossDeviceTask.taskId), null)
  assert.equal(tasks.updateStatus(crossDeviceTask.taskId, 'failed', 'Missing task', 130), false)
  for (const record of [crossDeviceTask, reverse, otherOwner]) tasks.create(record)
  assert.equal(tasks.updateStatus(crossDeviceTask.taskId, 'completed', '20 GB free', 130), true)
  const completed = { ...crossDeviceTask, status: 'completed', resultSummary: '20 GB free', updatedAt: 130 }
  assert.deepEqual(tasks.list({ ownerUserId: desktop.ownerUserId, deviceId: nas.deviceId }), [completed, reverse])
  assert.deepEqual(tasks.list({ deviceId: nas.deviceId }), [completed, otherOwner, reverse])
  assert.deepEqual(tasks.list({ deviceId: 'missing-01' }), [])
  assert.equal(tasks.updateStatus(reverse.taskId, 'running', undefined, 140), true)
  assert.deepEqual(tasks.get(reverse.taskId), { ...reverse, status: 'running', updatedAt: 140 })
})

test('update and task lists default to 50 and clamp limits to 1 through 200', t => {
  const { updates, tasks, close } = openSqliteDeviceStores()
  t.after(close)
  for (let index = 0; index < 205; index++) {
    updates.create({ ...otaUpdate, updateId: `update-${index}`, updatedAt: index })
    tasks.create({ ...crossDeviceTask, taskId: `task-${index}`, updatedAt: index })
  }
  for (const store of [updates, tasks]) {
    assert.equal(store.list().length, 50)
    assert.equal(store.list({ limit: NaN }).length, 50)
    assert.equal(store.list({ limit: 0 }).length, 1)
    assert.equal(store.list({ limit: 2.5 }).length, 2)
    assert.equal(store.list({ limit: 999 }).length, 200)
    assert.equal(store.list({ limit: 1 })[0]?.updatedAt, 204)
  }
})

test('a fresh Hub reconnects from SQLite and saves each rotated session before auth_ok', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'shiloh-device-persistence-'))
  const filename = join(directory, 'unified.sqlite')
  let stores = openSqliteDeviceStores({ filename, now: 90 })
  t.after(() => { stores.close(); rmSync(directory, { recursive: true, force: true }) })

  const first = createDeviceNodeGateway({ registryStore: stores.registry, now: () => 100 })
  const ticket = first.issuePairingTicket(desktop)
  const checkSavedToken = (at: number, version: string) => recordingTransport(frame => {
    assert.equal(frame.type, 'auth_ok')
    assert.deepEqual(stores.registry.get(desktop.deviceId), {
      ...desktop, sessionTokenHashHex: hashToken(frame.sessionToken), version, lastSeenAt: at,
      createdAt: 100, updatedAt: at, revokedAt: null,
    })
  })
  const firstTransport = checkSavedToken(100, '1.0.0')
  const paired = await first.authenticateConnection(hello(ticket.token), firstTransport)
  assert.ok(paired.ok)
  assert.notEqual(paired.sessionToken, ticket.token)
  assert.equal(firstTransport.frames[0]?.type, 'auth_ok')
  stores.close()

  stores = openSqliteDeviceStores({ filename, now: 150 })
  const second = createDeviceNodeGateway({ registryStore: stores.registry, now: () => 200 })
  const secondTransport = checkSavedToken(200, '1.1.0')
  const reconnected = await second.authenticateConnection(hello(paired.sessionToken, '1.1.0'), secondTransport)
  assert.ok(reconnected.ok)
  assert.notEqual(reconnected.sessionToken, paired.sessionToken)
  assert.equal(secondTransport.frames[0]?.type, 'auth_ok')
  assert.deepEqual(reconnected.device, { ...desktop, version: '1.1.0', connectedAt: 200, lastHeartbeatAt: 200, capabilities: [] })
  assert.equal((await second.authenticateConnection(hello(paired.sessionToken), recordingTransport())).ok, false)
})

test('a failed registry write leaves credentials available for a retry', async t => {
  const { registry, close } = openSqliteDeviceStores()
  t.after(close)
  let writeFails = true
  const gateway = createDeviceNodeGateway({
    registryStore: {
      ...registry,
      upsert(record) {
        if (writeFails) throw new Error('Registry write failed')
        registry.upsert(record)
      },
    },
  })
  const { token } = gateway.issuePairingTicket(desktop)
  const transport = recordingTransport()
  const rejected = await gateway.authenticateConnection(hello(token), transport)
  assert.equal(rejected.ok, false)
  assert.equal(transport.frames[0]?.type, 'auth_error')
  assert.equal(registry.get(desktop.deviceId), null)
  assert.deepEqual(gateway.listConnectedDevices(), [])
  writeFails = false
  assert.ok((await gateway.authenticateConnection(hello(token), recordingTransport())).ok)
})

test('persisted revocation prevents a reconnect after a Hub restart', async t => {
  const { registry, close } = openSqliteDeviceStores()
  t.after(close)
  const first = createDeviceNodeGateway({ registryStore: registry, now: () => 200 })
  const { token } = first.issuePairingTicket(desktop)
  const paired = await first.authenticateConnection(hello(token), recordingTransport(), 100)
  assert.ok(paired.ok)
  first.disconnectDevice(desktop.deviceId)
  assert.equal(first.revokeDevice(desktop.deviceId), true)
  assert.equal(registry.get(desktop.deviceId)?.revokedAt, 200)

  const second = createDeviceNodeGateway({ registryStore: registry, now: () => 300 })
  const transport = recordingTransport()
  assert.equal((await second.authenticateConnection(hello(paired.sessionToken), transport)).ok, false)
  assert.equal(transport.frames[0]?.type, 'auth_error')
  assert.deepEqual(second.listKnownDevices(), [])
  assert.equal(second.revokeDevice(desktop.deviceId), false)

  registry.upsert({ ...registryRecord, ...nas })
  assert.equal(second.revokeDevice(nas.deviceId), true)
  assert.equal(registry.get(nas.deviceId)?.revokedAt, 300)
})

test('known devices merge live capabilities and heartbeats with offline registry metadata', async t => {
  const { registry, close } = openSqliteDeviceStores()
  t.after(close)
  registry.upsert({ ...registryRecord, ...nas, lastSeenAt: 80 })
  registry.upsert({ ...registryRecord, ...nas, deviceId: 'nas-02', ownerUserId: 'owner-02' })
  const gateway = createDeviceNodeGateway({ registryStore: registry, now: () => 100 })
  const transport = recordingTransport()
  const { token } = gateway.issuePairingTicket(desktop)
  assert.ok((await gateway.authenticateConnection(hello(token), transport)).ok)
  const capabilities = [{ name: 'disk_usage', description: 'Read free disk space', parameters: {} }]
  gateway.handleDeviceFrame(desktop.deviceId, { type: 'register_capabilities', capabilities })
  gateway.handleDeviceFrame(desktop.deviceId, { type: 'heartbeat_ping', ts: 800 }, 120)
  assert.deepEqual(transport.frames.at(-1), { type: 'heartbeat_pong', ts: 120 })
  assert.equal(registry.get(desktop.deviceId)?.lastSeenAt, 120)
  gateway.handleDeviceFrame(desktop.deviceId, { type: 'heartbeat_pong', ts: 900 }, 130)
  assert.equal(registry.get(desktop.deviceId)?.lastSeenAt, 130)

  const online = { ...desktop, version: '1.0.0', online: true, capabilities, connectedAt: 100, lastHeartbeatAt: 130, lastSeenAt: 130 }
  const offline = { ...nas, version: '1.0.0', online: false, capabilities: [], connectedAt: null, lastHeartbeatAt: null, lastSeenAt: 80 }
  assert.deepEqual(gateway.listKnownDevices(desktop.ownerUserId), [online, offline])
  assert.deepEqual(gateway.listKnownDevices('owner-02'), [{ ...offline, deviceId: 'nas-02', ownerUserId: 'owner-02', lastSeenAt: 100 }])
  assert.equal(gateway.listKnownDevices().length, 3)
  gateway.disconnectDevice(desktop.deviceId)
  assert.deepEqual(gateway.listKnownDevices(desktop.ownerUserId), [{ ...offline, ...desktop, lastSeenAt: 130 }, offline])
})

test('interactive inbound validation enforces shape, bounds, identifiers and timestamps', () => {
  const [prompt, submission, status] = interactiveFrames
  for (const frame of [
    ...interactiveFrames,
    { type: 'client_prompt', requestId: 'r', prompt: 'x'.repeat(16_000) },
    { ...submission, title: 't'.repeat(160), instruction: 'x'.repeat(8_000), priority: 'normal' },
    { type: 'update_status', updateId: 'u', phase: 'rolled_back', version: 'v'.repeat(128), ts: Number.MAX_SAFE_INTEGER },
    { ...status, ts: 0, detail: 'x'.repeat(1_000) },
  ]) assert.deepEqual(parseDeviceGatewayFrame(JSON.stringify(frame)), frame)

  for (const frame of [
    ...interactiveFrames.map(frame => ({ ...frame, extra: true })),
    { ...prompt, prompt: '' }, { ...prompt, prompt: 'x'.repeat(16_001) }, { ...prompt, sessionId: 'x'.repeat(129) },
    { ...prompt, requestId: 'bad\nID' }, { ...prompt, sessionId: 'bad\u0085ID' }, { ...prompt, targetDeviceId: '../nas' },
    { ...submission, taskId: 'bad\u0000ID' }, { ...submission, targetDeviceId: 12 }, { ...submission, priority: 'urgent' },
    { ...submission, title: 'x'.repeat(161) }, { ...submission, instruction: 'x'.repeat(8_001) },
    { ...status, phase: 'queued' }, { ...status, version: 'v'.repeat(129) }, { ...status, detail: 'x'.repeat(1_001) },
    { ...status, ts: -1 }, { ...status, ts: 1.5 }, { ...status, ts: Number.MAX_SAFE_INTEGER + 1 },
    ...downlinkFrames,
  ]) assert.throws(() => parseDeviceGatewayFrame(frame), TypeError)
})

async function waitFor(condition: () => boolean): Promise<void> {
  const signal = AbortSignal.timeout(5_000)
  while (!condition()) await delay(10, undefined, { signal })
}

test('dual-role frames round-trip over WebSocket and listeners are isolated and removable', { timeout: 10_000 }, async t => {
  const gateway = createDeviceNodeGateway({ now: () => 300 })
  const deviceServer = createWsDeviceServer({ gateway, now: () => 300 })
  const http = createServer()
  deviceServer.attachToHttpServer(http)
  let client: DeviceTransportConnection | undefined
  t.after(async () => {
    try {
      await client?.close()
      await deviceServer.close()
    } finally {
      if (http.listening) await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()))
    }
  })
  const listening = once(http, 'listening', { signal: AbortSignal.timeout(5_000) })
  http.listen(0, '127.0.0.1')
  await listening
  const address = http.address()
  assert.ok(address && typeof address !== 'string')

  const downlinks: DeviceGatewayFrame[] = []
  const interactive: { deviceId: string; frame: DeviceInteractiveInboundFrame }[] = []
  gateway.onInteractiveFrame(() => { throw new Error('Synchronous listener failure') })
  gateway.onInteractiveFrame(async () => { throw new Error('Asynchronous listener failure') })
  const unsubscribe = gateway.onInteractiveFrame(({ deviceId }, frame) => { interactive.push({ deviceId, frame }) })
  gateway.handleDeviceFrame(desktop.deviceId, interactiveFrames[0])
  assert.deepEqual(interactive, [])
  assert.equal(await gateway.sendToDevice(desktop.deviceId, downlinkFrames[0]), false)

  client = await createWsDeviceClientTransport({
    url: `ws://127.0.0.1:${address.port}/ws/devices`, onFrame: frame => { downlinks.push(frame) },
  })
  await client.send(hello(gateway.issuePairingTicket(desktop).token))
  await waitFor(() => downlinks[0]?.type === 'auth_ok' && gateway.listConnectedDevices().length === 1)

  for (const frame of interactiveFrames) await client.send(frame)
  await waitFor(() => interactive.length === interactiveFrames.length)
  assert.deepEqual(interactive, interactiveFrames.map(frame => ({ deviceId: desktop.deviceId, frame })))
  for (const frame of downlinkFrames) assert.equal(await gateway.sendToDevice(desktop.deviceId, frame), true)
  await waitFor(() => downlinks.length === downlinkFrames.length + 1)
  assert.deepEqual(downlinks.slice(1), downlinkFrames)

  unsubscribe()
  await client.send(interactiveFrames[0])
  await client.send({ type: 'heartbeat_ping', ts: 300 })
  await waitFor(() => downlinks.at(-1)?.type === 'heartbeat_pong')
  assert.equal(interactive.length, interactiveFrames.length)
})

class TestWebSocket extends EventTarget {
  static latest: TestWebSocket
  closeCode: number | undefined

  constructor(_url: string) {
    super()
    TestWebSocket.latest = this
    queueMicrotask(() => this.dispatchEvent(new Event('open')))
  }

  close(code: number) { this.closeCode = code }
  send(_data: string) {}
}

test('WebSocket client rejects malformed and wrong-direction downlink frames', async () => {
  const [notification, progress, presence, available, command] = downlinkFrames
  for (const invalid of [
    ...downlinkFrames.map(frame => ({ ...frame, extra: true })),
    { ...notification, severity: 'debug' }, { ...notification, mood: 'sleepy' }, { ...notification, ttlMs: -1 },
    { ...progress, summary: undefined }, { ...progress, status: 'succeeded' }, { ...progress, updatedAt: 1.5 },
    { ...progress, sourceDeviceId: 'invalid/device' }, { ...presence, detail: 3 }, { ...presence, state: 'offline' },
    { ...presence, ts: '300' }, { ...available, sha256: 'g'.repeat(64) }, { ...available, mandatory: 'false' },
    { ...command, downloadPath: 'release.tar.gz' }, { ...command, sizeBytes: 0 }, { ...command, sizeBytes: Number.MAX_SAFE_INTEGER + 1 },
    { ...command, otaToken: '' }, { ...command, otaToken: 'x'.repeat(257) },
    ...interactiveFrames,
  ]) {
    const frames: DeviceGatewayFrame[] = []
    await createWsDeviceClientTransport({
      url: 'ws://127.0.0.1/ws/devices', WebSocketImpl: TestWebSocket as unknown as typeof WebSocket,
      onFrame: frame => { frames.push(frame) },
    })
    const socket = TestWebSocket.latest
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(invalid) }))
    assert.equal(socket.closeCode, 4002)
    assert.deepEqual(frames, [])
  }
})
