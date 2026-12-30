import assert from 'node:assert/strict'
import test from 'node:test'
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { createSqlMemoryStorage } from '../../packages/core/storage-sql/memory/infrastructure/memory.js'
import { createStandaloneAccountPool } from '../../apps/server/bootstrap/standaloneAccountPool.js'
import { createRemoteChannelAdapter } from '../../packages/core/control-plane/channels/infrastructure/remoteChannelAdapter.js'
import { createStandaloneQuota } from '../../apps/server/bootstrap/standaloneQuota.js'
import { createNotificationPolicy } from '../../apps/server/bootstrap/notificationPolicy.js'
import { morningDay } from '../../apps/server/bootstrap/notificationDelivery.js'
import { flushPlatformNotices } from '../../apps/server/bootstrap/platformNotifications.js'
import { createPlatformReminders } from '../../apps/server/bootstrap/platformReminders.js'
import { DEFAULT_JARVIS_SETTINGS } from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import { digest } from '../../apps/server/bootstrap/platformDispatch.js'
import { composeMemoryReference } from '../../packages/plugin-sdk/modules/kernel/domain/turnClassifier.js'

const scope = { tenantId: 'tenant', actorUserId: 'owner', ownerUserId: 'owner', agentId: 'agent' }

test('the memory budget includes headings, separators and ellipses without splitting surrogate pairs', () => {
  const included: [number, boolean][] = []
  const lines = [' ', 'first', ...Array(8).fill('x'.repeat(278) + '🌒'.repeat(500))]
  const block = composeMemoryReference(lines, (i, truncated) => included.push([i, truncated]))
  assert.ok(block.startsWith('【检索到的记忆，仅供参考】\n- first'))
  assert.ok(block.length <= 1200 && block.length >= 1198)
  assert.ok(block.split('\n- ').slice(1).every(line => line.length <= 280))
  assert.doesNotMatch(block, /[\uD800-\uDFFF]/u)
  assert.deepEqual(included, [[1, false], [2, true], [3, true], [4, true], [5, true], [6, true]])
  assert.equal(composeMemoryReference(['  ']), '')
})

test('morning catch-up uses the scheduled local day with an exclusive two-hour deadline', () => {
  assert.equal(morningDay('2028-03-01', '00:01', '23:55'), '2028-02-29')
  assert.equal(morningDay('2028-03-01', '07:59', '08:00'), undefined)
  assert.equal(morningDay('2028-03-01', '08:00', '08:00'), '2028-03-01')
  assert.equal(morningDay('2028-03-01', '09:59', '08:00'), '2028-03-01')
  assert.equal(morningDay('2028-03-01', '10:00', '08:00'), undefined)
})

test('standalone retries only rejected morning destinations across restart, freezing unknowns', async t => {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  t.after(() => db.close())
  applyUnifiedSqliteMigrations(db)
  let at = Date.UTC(2026, 11, 29, 0, 5)
  const now = () => at
  const pool = createStandaloneAccountPool({ db, scope, now, env: {}, quota: createStandaloneQuota(db, scope, now, {}) })
  const log: { id: string; excluded: readonly string[] }[] = []
  const warnings: string[] = []
  let quiet = true
  const open = () => createNotificationPolicy({ db, ...scope, now, pool, offsetHours: () => 0, quiet: () => quiet,
    light: () => {}, onFailure: code => warnings.push(code),
    async deliver(event, excluded = []) {
      log.push({ id: event.id, excluded })
      const deliveredChannels = log.length === 2 ? ['mobile'] : log.length === 3 ? ['qq_owner'] : []
      return { recordedInTimeline: true, externalConfigured: true, deliveredChannels,
        unknownChannels: log.length === 1 ? ['uncertain'] : [], failedChannels: log.length === 1 ? ['mobile', 'qq_owner'] :
          log.length === 2 ? ['qq_owner'] : [] }
    },
  })
  const policy = open()
  db.exec("UPDATE notification_preferences SET morning=1,morning_time='23:57'")
  await policy.tick()
  assert.equal(log.length, 0)
  quiet = false
  await Promise.all([policy.tick(), open().tick()])
  assert.equal(policy.read().items.length, 0)
  assert.equal(log.length, 1)
  at += 59_999
  await policy.tick()
  assert.equal(log.length, 1)
  at++
  await open().tick()
  assert.equal(policy.read().items.length, 1)
  assert.deepEqual(log[1]!.excluded, ['uncertain'])
  at += 300_000
  await open().tick()
  assert.deepEqual([...log[2]!.excluded].sort(), ['mobile', 'uncertain'])
  assert.equal(new Set(log.map(event => event.id)).size, 1)
  at += 300_000
  await open().tick()
  assert.equal(log.length, 3)
  assert.equal(warnings.length, 2)
  assert.equal(policy.read().items.length, 1)
})

test('channel dispatch retries definitive rejections and freezes missing or ambiguous acknowledgements', async () => {
  const send = async (status: number, payload: object) => {
    const adapter = createRemoteChannelAdapter({ nodeId: 'remote', endpoint: 'https://channel.example.test/inbox',
      signingKey: new Uint8Array(32), fetch: async () => Response.json(payload, { status }) })
    return adapter.outbound({ kind: 'direct', accountId: 'remote', conversationId: 'owner' },
      { kind: 'message', text: 'test' }, new AbortController().signal)
  }
  for (const status of [408, 500, 502, 504, 200]) {
    assert.deepEqual(await send(status, {}), { status: 'failed', uncertain: true })
  }
  assert.deepEqual(await send(429, {}), { status: 'failed' })
  assert.deepEqual(await send(200, { status: 'failed' }), { status: 'failed' })
  assert.deepEqual(await send(200, { status: 'sent', messageId: 'm1' }), { status: 'sent', messageId: 'm1' })
})

test('platform morning tracks each node, suppresses concurrent claims and drops yesterday outside the catch-up window', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  let at = Date.UTC(2026, 11, 29, 0, 5)
  const sent: string[] = []
  const policy = { localDate: '2026-12-29', localTime: '00:05', morningTime: '23:55', quiet: false, alerts: false,
    morningBrief: true, accountSwitch: 'ask' as const, revision: 1 }
  const flush = () => flushPlatformNotices({
    db, scope, now: () => at, current: () => true, policy: async () => policy, online: () => 1, alert: () => {},
    async enqueue(kind, message, day) {
      const id = digest(kind + '|' + day)
      await db.execute('INSERT OR IGNORE INTO platform_notices (tenant_id,owner_user_id,actor_user_id,notice_id,notice_kind,payload_json,created_ms,delivered_ms) VALUES (?,?,?,?,?,?,?,0)',
        [scope.tenantId, scope.ownerUserId, scope.actorUserId, id, kind, JSON.stringify({message}), at])
    },
    channels: { nodeIds: ['accepted', 'uncertain', 'rejected'], async notifyNode(id) {
      sent.push(id)
      return id === 'uncertain' ? 'unknown' : id === 'rejected' && sent.length <= 3 ? 'failed' : 'sent'
    } },
  })
  await Promise.all([flush(), flush()])
  assert.deepEqual(sent, ['accepted', 'uncertain', 'rejected'])
  await flush()
  at += 60_000
  await flush()
  assert.deepEqual(sent, ['accepted', 'uncertain', 'rejected', 'rejected'])
  policy.localTime = '02:00'
  await db.execute('UPDATE platform_notices SET delivered_ms=0')
  await flush()
  assert.equal(sent.length, 4)
  assert.equal((await db.one('SELECT delivered_ms FROM platform_notices'))?.delivered_ms, -1)
})

test('platform worker dispatches only authorized reminders, preserves early timeline and never replays successful nodes', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const storage = createSqlMemoryStorage(db, scope)
  const target = { agentId: scope.agentId, trustDomain: 'owner' as const, ownerUserId: scope.ownerUserId,
    scopeKind: 'owner' as const, scopeId: 'web:default' }
  let at = Date.UTC(2026, 11, 30, 4)
  for (const id of ['authorized', 'legacy']) await storage.commitments.create({
    id, target, agentId: target.agentId, trustDomain: 'owner', createdBy: scope.ownerUserId,
    kind: 'reminder', riskTier: 'L1_SAFE_WRITE', title: '确认合同', payloadJson: '{}', scheduleAt: at,
    now: at, ...(id === 'authorized' ? { platformDispatch: true } : {}),
  })
  const log: string[] = []
  const reminders = createPlatformReminders({
    storage, ...scope, now: () => at, current: () => true, authorize: async () => {}, allowsText: () => true,
    settings: async () => DEFAULT_JARVIS_SETTINGS, signal: new AbortController().signal, alert: async () => {},
    channels: { nodeIds: ['node-a', 'node-b'], async notifyNode(id) {
      log.push(id)
      return id === 'node-b' && log.length === 2 ? 'failed' : 'sent'
    } },
  })
  assert.equal((await reminders.tick()).claimedCount, 1)
  assert.deepEqual(log, ['node-a', 'node-b'])
  at += 60_000
  assert.equal((await reminders.tick()).completedCount, 1)
  assert.deepEqual(log, ['node-a', 'node-b', 'node-b'])
  assert.equal((await storage.commitments.get('legacy'))?.attempts, 0)
  assert.equal((await storage.working.listRecentMessages(target, { limit: 5, now: at })).length, 1)
})

test('platform notice keeps retrying a failed node that goes transiently offline, then settles without replaying sent or unknown nodes', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  let at = Date.UTC(2026, 11, 29, 8, 0)
  const sent: string[] = []
  let nodeIds = ['sent-node', 'unknown-node', 'flaky-node']
  let flakyState: 'failed' | 'sent' = 'failed'
  const policy = { localDate: '2026-12-29', localTime: '08:00', morningTime: '08:00', quiet: false, alerts: false,
    morningBrief: true, accountSwitch: 'ask' as const, revision: 1 }
  const flush = () => flushPlatformNotices({
    db, scope, now: () => at, current: () => true, policy: async () => policy, online: () => 1, alert: () => {},
    async enqueue(kind, message, day) {
      const id = digest(kind + '|' + day)
      await db.execute('INSERT OR IGNORE INTO platform_notices (tenant_id,owner_user_id,actor_user_id,notice_id,notice_kind,payload_json,created_ms,delivered_ms) VALUES (?,?,?,?,?,?,?,0)',
        [scope.tenantId, scope.ownerUserId, scope.actorUserId, id, kind, JSON.stringify({ message }), at])
    },
    channels: {
      get nodeIds() { return nodeIds },
      async notifyNode(id) {
        sent.push(id)
        if (id === 'unknown-node') return 'unknown'
        if (id === 'flaky-node') return flakyState
        return 'sent'
      },
    },
  })
  // Attempt 1: sent-node succeeds, unknown-node is unknown, flaky-node fails -> schedules retry in 60s
  await flush()
  assert.deepEqual(sent, ['sent-node', 'unknown-node', 'flaky-node'])
  assert.equal((await db.one('SELECT delivered_ms FROM platform_notices'))?.delivered_ms, 0)
  // Attempt 2: flaky-node is temporarily offline -> must stay pending with backoff (not frozen to -1)
  at += 60_000
  policy.localTime = '08:01'
  nodeIds = ['sent-node', 'unknown-node']
  await flush()
  assert.deepEqual(sent, ['sent-node', 'unknown-node', 'flaky-node'])
  const mid = await db.one<{ delivered_ms: number; payload_json: string }>('SELECT delivered_ms, payload_json FROM platform_notices')
  assert.equal(mid?.delivered_ms, 0)
  const midPayload = JSON.parse(mid!.payload_json) as { attempts: number; retryAt: number }
  assert.equal(midPayload.attempts, 2)
  assert.equal(midPayload.retryAt, at + 300_000)
  // Before backoff expires, no dispatch happens even after reconnect
  nodeIds = ['sent-node', 'unknown-node', 'flaky-node']
  flakyState = 'sent'
  at += 299_999
  policy.localTime = '08:05'
  await flush()
  assert.equal(sent.length, 3)
  // Attempt 3: flaky-node is back online within window -> only flaky-node is retried; unknown-node freezes notice at -1
  at += 1
  policy.localTime = '08:06'
  await flush()
  assert.deepEqual(sent, ['sent-node', 'unknown-node', 'flaky-node', 'flaky-node'])
  const done = await db.one<{ delivered_ms: number; payload_json: string }>('SELECT delivered_ms, payload_json FROM platform_notices')
  assert.equal(done?.delivered_ms, -1)
  const donePayload = JSON.parse(done!.payload_json) as { attempts: number; receipts: { node: string; state: string }[] }
  assert.equal(donePayload.attempts, 3)
  assert.deepEqual(donePayload.receipts.find(r => r.node === 'flaky-node')?.state, 'sent')
  assert.deepEqual(donePayload.receipts.find(r => r.node === 'unknown-node')?.state, 'unknown')
})

test('platform notice terminates at -1 when a failed node stays offline past retry budget or morning window', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  let at = Date.UTC(2026, 11, 29, 8, 0)
  let nodeIds = ['healthy', 'flaky']
  const sent: string[] = []
  const policy = { localDate: '2026-12-29', localTime: '08:00', morningTime: '08:00', quiet: false, alerts: true,
    morningBrief: true, accountSwitch: 'ask' as const, revision: 1 }
  await db.execute('INSERT INTO platform_notices (tenant_id,owner_user_id,actor_user_id,notice_id,notice_kind,payload_json,created_ms,delivered_ms) VALUES (?,?,?,?,?,?,?,0)',
    [scope.tenantId, scope.ownerUserId, scope.actorUserId, 'alert-1', 'notification', JSON.stringify({ message: 'hi' }), at])
  const flush = () => flushPlatformNotices({
    db, scope, now: () => at, current: () => true, policy: async () => policy, online: () => 1, alert: () => {},
    async enqueue() {},
    channels: {
      get nodeIds() { return nodeIds },
      async notifyNode(id) {
        sent.push(id)
        return id === 'flaky' ? 'failed' : 'sent'
      },
    },
  })
  // Attempt 1 fails on flaky, attempts 2 & 3 find flaky still offline -> terminates cleanly at -1
  await flush()
  nodeIds = ['healthy']
  at += 60_000
  await flush()
  assert.equal((await db.one("SELECT delivered_ms FROM platform_notices WHERE notice_id='alert-1'"))?.delivered_ms, 0)
  at += 300_000
  await flush()
  const exhausted = await db.one<{ delivered_ms: number; payload_json: string }>("SELECT delivered_ms, payload_json FROM platform_notices WHERE notice_id='alert-1'")
  assert.equal(exhausted?.delivered_ms, -1)
  assert.equal(JSON.parse(exhausted!.payload_json).attempts, 3)
  assert.deepEqual(sent, ['healthy', 'flaky'])
})

test('platform morning notice freezes at -1 when transient offline retry lands past the catch-up window', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  let at = Date.UTC(2026, 11, 29, 9, 55)
  let nodeIds = ['healthy', 'flaky']
  const sent: string[] = []
  const morningId = digest('morning_report|2026-12-29')
  const policy = { localDate: '2026-12-29', localTime: '09:55', morningTime: '08:00', quiet: false, alerts: false,
    morningBrief: true, accountSwitch: 'ask' as const, revision: 1 }
  await db.execute('INSERT INTO platform_notices (tenant_id,owner_user_id,actor_user_id,notice_id,notice_kind,payload_json,created_ms,delivered_ms) VALUES (?,?,?,?,?,?,?,0)',
    [scope.tenantId, scope.ownerUserId, scope.actorUserId, morningId, 'morning_report', JSON.stringify({ message: 'morning' }), at])
  const flush = () => flushPlatformNotices({
    db, scope, now: () => at, current: () => true, policy: async () => policy, online: () => 1, alert: () => {},
    async enqueue() {},
    channels: {
      get nodeIds() { return nodeIds },
      async notifyNode(id) {
        sent.push(id)
        return id === 'flaky' ? 'failed' : 'sent'
      },
    },
  })
  await flush()
  // Retry at 09:56 while flaky is offline -> schedules backoff to 10:01 (past 10:00 exclusive deadline)
  nodeIds = ['healthy']
  at += 60_000
  policy.localTime = '09:56'
  await flush()
  assert.equal((await db.one('SELECT delivered_ms FROM platform_notices'))?.delivered_ms, 0)
  // At 10:01, even though flaky reconnected, morning window expired -> freezes at -1 without sending
  nodeIds = ['healthy', 'flaky']
  at += 300_000
  policy.localTime = '10:01'
  await flush()
  assert.equal((await db.one('SELECT delivered_ms FROM platform_notices'))?.delivered_ms, -1)
  assert.deepEqual(sent, ['healthy', 'flaky'])
})
