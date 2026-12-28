import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { createJarvisOwnerBridge } from '../../packages/core/control-plane/events/infrastructure/jarvisOwnerBridge.js'
import { createDeferredEventWorker, createProactiveScheduler } from '../../packages/core/control-plane/events/infrastructure/proactiveScheduler.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import { applyUnifiedSqliteMigrations, UNIFIED_SQLITE_MIGRATIONS } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { createUnifiedCommitmentBridge } from '../../packages/core/storage-sqlite/storage/infrastructure/unifiedStorageAdapters.js'

const target = { trustDomain: 'owner', agentId: 'a', scopeKind: 'owner', scopeId: 'o' } as const
const common = { target, agentId: 'a', trustDomain: 'owner', createdBy: 'o', scheduleAt: 1, now: 1 } as const
const lease = { leaseOwner: 'worker', now: 2, leaseDurationMs: 5 }
const proof = '6'.repeat(64)
const payloadJson = JSON.stringify({ toolName: 'write', turnId: 'turn', callId: 'call', platform: 'web', argumentsJson: '{}' })
const approval = { ...common, id: 'approval', title: 'write', kind: 'deferred_action', executionClass: 'approval_deferred_action',
  riskTier: 'L2_CONFIRM_REQUIRED', idempotencyKey: 'kernel-l2:turn:call', payloadJson } as const
const reminder = { ...common, title: 'private title', kind: 'reminder', payloadJson: '{"note":"private body"}', riskTier: 'L1_SAFE_WRITE' } as const

function open(t: TestContext) {
  const storage = createSqliteUnifiedStorage()
  t.after(() => storage.close())
  return storage
}

test('must_pass: concurrent approval grants one claim, expiry cannot route it to the scheduler or device bridge', async t => {
  const storage = open(t)
  const store = storage.commitments
  const { record } = await store.create(approval)
  assert.equal(await store.approve(record.id, 1), null)
  const scope = { ...lease, id: record.id, agentId: 'a', expectedVersion: record.version }
  const results = await Promise.all([store.approveAndClaim(scope), store.approveAndClaim({ ...scope, leaseOwner: 'other' })])
  assert.equal(results.filter(Boolean).length, 1)
  const unexpected = async (): Promise<never> => assert.fail('approval was dispatched through an unrelated worker')
  const poll = createProactiveScheduler({ storage, leaseOwner: 'calendar', dispatchCommitment: unexpected })
  const bridge = createUnifiedCommitmentBridge(storage, { agentId: 'a', ownerUserIds: ['o'] })
  const report = await poll.tick(8)
  assert.equal(report.claimedCount, 0)
  assert.equal((await store.get(record.id))?.status, 'awaiting_approval')
  assert.equal(await store.approveAndClaim({ ...scope, now: 8 }), null)
  assert.deepEqual(await bridge.claimAndRun({ ...lease, worker: 'device', now: () => 8, run: unexpected }), [])
  const ownerBridge = createJarvisOwnerBridge({ storage, agentId: 'a', ownerUserId: 'o' })
  assert.deepEqual(await ownerBridge.dispatchScheduledCommitment(record), { status: 'failed', reason: 'wrong_commitment_handler' })
  assert.equal((await store.get(record.id))?.attempts, 1)
})

test('must_pass: event delivery checks its current rule and does not claim approvals, reminders or device actions', async t => {
  const storage = open(t)
  const bus = createJarvisEventBus({ storage, now: () => 1, initialRules: [{ id: 'rule', action: 'enqueue_commitment' }] })
  const event = { id: 'e', category: 'custom', title: 'event', source: 'test', summary: '', agentId: 'a', trustDomain: 'owner', severity: 'info' } as const
  await bus.publish(event)
  await storage.commitments.create(approval)
  await storage.commitments.create({ ...reminder, id: 'r' })
  await storage.commitments.create({ ...common, id: 'd', title: 'write', kind: 'deferred_action',
    executionClass: 'device_deferred_action', riskTier: 'L1_SAFE_WRITE', payloadJson: '{"action":"write","params":{}}' })
  const events: string[] = []
  const calendar = createProactiveScheduler({ storage, agentId: 'a', leaseOwner: 'calendar',
    async dispatchCommitment(row) { events.push(row.id); return { status: 'completed' } } })
  assert.equal((await calendar.tick(2)).completedCount, 1)
  assert.deepEqual(events, ['r'])
  const worker = createDeferredEventWorker({ storage, eventBus: bus, agentId: 'a', leaseOwner: 'events',
    async deliver(row) { events.push(row.id); return true } })
  assert.equal((await worker.tick(3)).completedCount, 1)
  await bus.publish({ ...event, id: 'revoked' })
  bus.removeRule('rule')
  assert.equal((await worker.tick(4)).failedCount, 1)
  assert.deepEqual(events, ['r', 'e'])
  assert.equal((await storage.commitments.get('d'))?.status, 'pending')
  assert.equal((await storage.commitments.get('approval'))?.status, 'awaiting_approval')
})

test('must_pass: cancellation, erasure and a late worker cannot replace an uncertain outcome or revive its body', async t => {
  const storage = open(t)
  const store = storage.commitments
  for (const id of ['cancel', 'executing', 'unknown', 'pending']) {
    await store.create({ ...reminder, id })
    if (id === 'pending') continue
    await store.claimDue({ ...lease, id })
    await store.beginExecution({ ...lease, id, preDispatchProofSha256: proof })
  }
  assert.equal(await store.cancel('cancel', 'stop', 3), null)
  assert.equal((await store.get('cancel'))?.status, 'unknown')
  const frozen = await store.markUnknown({ ...lease, id: 'unknown', reason: 'private detail' })
  assert.equal(await store.cancel('unknown', 'stop', 3), null)
  assert.deepEqual(await store.get('unknown'), frozen)
  assert.ok(storage.redactSubject)
  const redaction = await storage.redactSubject({ agentId: 'a', subjectId: 'o', scope: target, now: 4 })
  assert.equal(redaction.commitmentsCancelled, 1)
  assert.equal((await store.get('pending'))?.status, 'cancelled')
  for (const id of ['cancel', 'executing', 'unknown']) {
    const current = await store.get(id)
    assert.equal(current?.status, 'unknown')
    assert.equal(current.preDispatchProofSha256, proof)
    assert.equal(current.leaseOwner, null)
    assert.doesNotMatch(JSON.stringify(current), /private/u)
    assert.equal(await store.complete({ ...lease, now: 5, id, resultJson: 'private output' }), null)
    assert.equal(await store.fail({ ...lease, now: 5, id, reason: 'failed', retryAt: 6 }), null)
    assert.equal(await store.complete({ ...lease, now: 5, id, nextScheduleAt: 6 }), null)
  }
  const lost = await store.get('unknown')
  const check = { id: 'unknown', source: 'manual', actorId: 'owner', evidenceSha256: 'c'.repeat(64),
    outcome: 'failed', expectedVersion: lost!.version, now: 6 } as const
  assert.equal(await store.reconcile({ ...check, expectedVersion: frozen!.version }), null)
  assert.equal(await store.reconcile({ ...check, evidenceSha256: '' }), null)
  assert.equal((await store.reconcile(check))?.status, 'failed')
  assert.equal(await store.reconcile(check), null)
  assert.equal(storage.database.prepare('SELECT COUNT(*) AS n FROM commitment_reconciliations').get()?.n, 1)
  assert.deepEqual(await store.claimDue({ ...lease, now: 10 }), [])
})

test('must_pass: v8 migration quarantines ambiguous actions, interrupted side effects and false scheduler receipts', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at INTEGER)')
  for (const m of UNIFIED_SQLITE_MIGRATIONS.filter(m => m.version <= 8)) {
    db.exec(m.sql)
    db.prepare('INSERT INTO schema_migrations VALUES(?,?,0)').run(m.version, m.name)
  }
  const insert = db.prepare(`INSERT INTO unified_commitments
    (id, agent_id, trust_domain, target_scope_key, target_scope_kind, target_scope_id, created_by, kind, risk_tier,
      title, payload_json, idempotency_key, schedule_at, status, result_json, created_at, updated_at)
    VALUES (?, 'a', 'owner', 'owner:a:owner:o', 'owner', 'o', ?, 'deferred_action', ?, 'write', ?, ?, 1, ?, ?, 1, 1)`)
  for (const [id, status, result] of [
    ['approved','pending',null], ['lost','claimed',null], ['live','executing',null], ['bad','completed','{"deliveredChannels":[]}'],
    ['good','completed','{"status":"succeeded"}'], ['frozen','unknown',null],
  ] as const) {
    insert.run(id, 'o', approval.riskTier, payloadJson.replace('"call"', JSON.stringify(id)), 'kernel-l2:turn:' + id, status, result)
  }
  insert.run('bad-json', 'o', 'L1_SAFE_WRITE', '{bad', null, 'pending', null)
  insert.run('dev', 'o', 'L1_SAFE_WRITE', '{"action":"write","params":{}}', null, 'pending', null)
  insert.run('evt', 'jarvis-event-bus', 'L1_SAFE_WRITE',
    '{"action":"enqueue_commitment","event":{"agentId":"a","id":"e","trustDomain":"owner"},"ruleId":"r"}',
    'jarvis-event:["owner","e","r","enqueue_commitment"]', 'pending', null)
  applyUnifiedSqliteMigrations(db, 10)
  const states = () => db.prepare('SELECT id,status,execution_class,version FROM unified_commitments ORDER BY id').all()
  const migrated = states()
  applyUnifiedSqliteMigrations(db, 20)
  assert.deepEqual(states(), migrated)
  assert.deepEqual(Object.fromEntries(migrated.map(r => [String(r.id), r.status])), {
    approved: 'awaiting_approval', lost: 'awaiting_approval', live: 'unknown', bad: 'unknown', good: 'completed',
    frozen: 'unknown', 'bad-json': 'unknown', dev: 'pending', evt: 'pending',
  })
  assert.equal(migrated.find(r => r.id === 'frozen')?.version, 1)
  assert.equal(migrated.find(r => r.id === 'dev')?.execution_class, 'device_deferred_action')
  assert.equal(migrated.find(r => r.id === 'evt')?.execution_class, 'event_deferred_action')
})
