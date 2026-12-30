import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { legacyBackend } from '../scripts/lib/legacy-backend.mjs'
import { claimOfflineTarget, completeOfflineTarget, finishOfflineTarget, freezePlatformState, matchesOfflineTarget, verifyPlatformState }
  from '../scripts/lib/platform-recovery.mjs'
import { runPlatformRecovery } from '../scripts/recover-platform.mjs'

const backendDirectory = process.env.SHILOH_MIGRATION_TEST_BACKEND
const backend = await legacyBackend(backendDirectory)
const options = { backendDirectory, env: {} }
const scoped = ['tenant', 'owner', 'owner']

test('platform logical archive restores frozen authority, workflow and unknown accounting', async t => {
  const root = mkdtempSync(path.join(process.cwd(), '.p3-recovery-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'source.sqlite')
  const target = path.join(root, 'target.sqlite')
  const snapshot = path.join(root, 'backup.json')
  const db = await backend.database.openDatabase(source)
  try {
    await backend.migrations.migratePlatform(db, 'apply')
    await db.execute('INSERT INTO platform_users VALUES (?,?,?,?,?,?,?)', [...scoped, 'owner', 'owner', 1, 1])
    await db.execute('INSERT INTO identity_bindings VALUES (?,?,?,?,?,?,?)', [...scoped, 'external', 'owner', 'channel', 0])
    await db.execute('INSERT INTO channel_nodes VALUES (?,?,?,?,?,?,?)', [...scoped, 'node', '{}', 1, 0])
    for (const status of [-2, -1, 0, 42]) {
      await db.execute('INSERT INTO platform_notices VALUES (?,?,?,?,?,?,?,?)',
        [...scoped, 'notice-' + status, 'morning_report', '{"message":"synthetic"}', 1, status])
    }
    await db.execute('INSERT INTO platform_devices VALUES (?,?,?,?,?,?,?)', [...scoped, 'node-1', '{}', 0, 1])
    await db.execute('INSERT INTO account_budgets VALUES (?,?,?,?,?,?,?)', [...scoped, 'budget', 5, 1, 0])
    await db.execute('INSERT INTO account_reservations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [...scoped, 'hold', 'budget', 'account', 'model', 1, 0, '', '', 5, 0, 'DISPATCHED'])
    await db.execute('INSERT INTO workflow_revisions VALUES (?,?,?,?,?,?,?)', [...scoped, 'workflow', 1, 'graph-hash', '{}'])
    await db.execute('INSERT INTO workflow_runs VALUES (?,?,?,?,?,?,?,?,?)',
      [...scoped, 'run', 'workflow', 'digest', 'RUNNING', JSON.stringify({ status: 'RUNNING',
        steps: [{ state: 'RUNNING', approved: true }, { state: 'READY' }] }), 5])
    const memory = backend.memory.createSqlMemoryStorage(db, { tenantId: 'tenant', ownerUserId: 'owner', actorUserId: 'owner' })
    const target = { trustDomain: 'owner', scopeKind: 'owner', ownerUserId: 'owner', agentId: 'agent', scopeId: 'scope' }
    await memory.commitments.create({ id: 'task', agentId: 'agent', target, trustDomain: 'owner', createdBy: 'owner',
      kind: 'reminder', riskTier: 'L0_READ', title: 'synthetic confidential title', payloadJson: '{}', scheduleAt: 10, now: 10 })
  } finally { await db.close() }
  const before = readFileSync(source)
  const report = await runPlatformRecovery(['backup', '--offline', '--snapshot', snapshot, '--file', source], options)
  assert.equal(report.schemaVersion, 34)
  assert.deepEqual(readFileSync(source), before)
  const verified = await runPlatformRecovery(['verify', '--snapshot', snapshot], options)
  assert.equal(verified.rows, report.rows)
  const restored = await runPlatformRecovery(['restore', '--offline', '--snapshot', snapshot, '--file', target], options)
  assert.equal(restored.frozen.p3_memory_commitments, 1)
  assert.equal(restored.frozen.platform_notices, 2)
  assert.ok(!JSON.stringify(restored).includes('synthetic confidential title'))
  await assert.rejects(runPlatformRecovery(['restore', '--offline', '--snapshot', snapshot, '--file', target], options), /already exists/u)
  const local = new DatabaseSync(target)
  try {
    assert.equal(verifyPlatformState(local), 34)
    assert.deepEqual(local.prepare('SELECT delivered_ms FROM platform_notices ORDER BY delivered_ms').all()
      .map(row => row.delivered_ms), [-1, -1, -1, 42])
    assert.equal(local.prepare('SELECT state_code FROM account_reservations').get().state_code, 'UNKNOWN')
    assert.equal(local.prepare('SELECT held_units FROM account_budgets').get().held_units, 1)
    assert.ok(local.prepare('SELECT disabled_ms FROM channel_nodes').get().disabled_ms > 0)
    assert.ok(local.prepare('SELECT revoked_ms FROM platform_devices').get().revoked_ms > 0)
    assert.ok(local.prepare('SELECT disabled_ms FROM identity_bindings').get().disabled_ms > 0)
    assert.equal(local.prepare('SELECT record_state FROM p3_memory_commitments').get().record_state, 'unknown')
    assert.equal(local.prepare('SELECT revision_no FROM workflow_revisions').get().revision_no, 1)
    assert.deepEqual(JSON.parse(local.prepare('SELECT run_json FROM workflow_runs').get().run_json),
      { status: 'STOPPED', steps: [{ state: 'UNKNOWN' }, { state: 'STOPPED' }] })
    assert.equal(freezePlatformState(local).p3_memory_commitments, 0)
  } finally { local.close() }
  const tampered = JSON.parse(readFileSync(snapshot, 'utf8'))
  tampered.payload.data[0].rows.pop()
  writeFileSync(snapshot, JSON.stringify(tampered))
  await assert.rejects(runPlatformRecovery(['verify', '--snapshot', snapshot], options), /checksum/u)
})

test('synchronous recovery distinguishes old staging databases and rejects invalid ledger', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.equal(verifyPlatformState(db), 0)
    assert.deepEqual(freezePlatformState(db), {})
    db.exec('CREATE TABLE shiloh_schema_versions(schema_no INTEGER, digest_hex TEXT, applied_ms INTEGER)')
    db.prepare('INSERT INTO shiloh_schema_versions VALUES (?,?,?)').run(28, 'f'.repeat(64), 10)
    assert.throws(() => verifyPlatformState(db), /Unsupported platform schema ledger/u)
  } finally { db.close() }
})

test('offline destination rejects populated databases and resumes only the same interrupted operation', async () => {
  const db = await backend.database.openDatabase(':memory:')
  const operation = 'b'.repeat(64)
  try {
    await db.execute('CREATE TABLE unmanaged (id INTEGER PRIMARY KEY)')
    await assert.rejects(claimOfflineTarget(db, operation, new Set()), /must be empty/u)
    await db.execute('DROP TABLE unmanaged')
    assert.equal(await matchesOfflineTarget(db, operation), false)
    assert.equal(await claimOfflineTarget(db, operation, new Set(['managed'])), false)
    assert.equal(await matchesOfflineTarget(db, operation), true)
    await db.execute('CREATE TABLE managed (id INTEGER PRIMARY KEY)')
    await assert.rejects(claimOfflineTarget(db, 'c'.repeat(64), new Set(['managed'])), /another offline/u)
    assert.equal(await claimOfflineTarget(db, operation, new Set(['managed'])), false)
    await db.transaction(tx => completeOfflineTarget(tx, operation))
    assert.equal(await claimOfflineTarget(db, operation, new Set(['managed'])), true)
    await finishOfflineTarget(db)
    await assert.rejects(claimOfflineTarget(db, operation, new Set(['managed'])), /must be empty/u)
  } finally { await db.close() }
})
