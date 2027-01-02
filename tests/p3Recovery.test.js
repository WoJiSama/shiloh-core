import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

function insertFixture(db, tableName, values) {
  const table = backend.migrations.platformMigrations.flatMap(version => version.tables).find(spec => spec.name === tableName)
  assert(table)
  const names = Object.keys(table.fields)
  assert(Object.keys(values).every(name => names.includes(name)))
  const columns = ['tenant_id', 'owner_user_id', 'actor_user_id', ...names]
  return db.execute('INSERT INTO ' + tableName + ' (' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')',
    [...scoped, ...names.map(name => values[name] ?? (table.fields[name] === 'int' ? 0 : ''))])
}

const taskHistory = [
  ['platform_task_workflow_revisions', { task_id: 'business-task', revision_no: 1, graph_json: '{"id":"graph"}', graph_hash: 'fixture-digest', created_ms: 10 }],
  ['platform_task_run_events', { run_id: 'business-run', seq: 1, event_kind: 'queued', payload_json: '{}', created_ms: 10 }],
  ['platform_task_run_events', { run_id: 'business-run', seq: 2, event_kind: 'started', payload_json: '{"state":"RUNNING"}', created_ms: 11 }],
  ['platform_task_audit_logs', { audit_id: 'audit', task_id: 'business-task', action_kind: 'submitted', payload_json: '{}', created_ms: 10 }],
]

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
    for (const kind of ['console_session', 'enrollment_ticket', 'user_invite', 'user_profile']) {
      await insertFixture(db, 'platform_documents', { document_kind: kind, document_id: 'one', payload_json: '{}', revision_no: 1 })
    }
    for (const state of ['upgrade_issued', 'upgrade_claimed']) {
      await insertFixture(db, 'node_operations', { record_id: state, state_code: state, revision_no: 1, payload_json: '{}' })
    }
    await insertFixture(db, 'platform_roles', { role_id: 'custom', role_name: 'Archive custom role', permissions_json: '["tasks.read.own"]', revision_no: 4 })
    await insertFixture(db, 'platform_user_roles', { user_id: 'owner', role_id: 'custom' })
    await insertFixture(db, 'platform_external_clients', { client_id: 'client', client_name: 'Archive client',
      secret_hash: 'synthetic-hash', default_submitter_user_id: 'owner', permissions_json: '["tasks.submit"]', baseline_ids_json: '[]', revision_no: 2 })
    await insertFixture(db, 'platform_tasks', { task_id: 'business-task', submitter_user_id: 'owner', idempotency_key: 'submitted',
      source_kind: 'external', source_client_id: 'client', title: 'Original', status_code: 'RUNNING', workflow_revision: 1,
      workflow_graph_json: '{"id":"graph"}', version_no: 5 })
    await insertFixture(db, 'platform_task_runs', { run_id: 'business-run', task_id: 'business-task', attempt: 1,
      status_code: 'RUNNING', version_no: 3, last_event_seq: 2, claimed_by: 'active-worker', timeout_ms: 5000 })
    for (const [table, values] of taskHistory) await insertFixture(db, table, values)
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
  assert.equal(report.schemaVersion, 35)
  assert.deepEqual(readFileSync(source), before)
  const verified = await runPlatformRecovery(['verify', '--snapshot', snapshot], options)
  assert.equal(verified.rows, report.rows)
  const restored = await runPlatformRecovery(['restore', '--offline', '--snapshot', snapshot, '--file', target], options)
  assert.equal(restored.frozen.p3_memory_commitments, 1)
  assert.equal(restored.frozen.platform_notices, 2)
  assert.equal(restored.frozen.platform_external_clients, 1)
  assert.equal(restored.frozen.platform_task_runs, 1)
  assert.ok(!JSON.stringify(restored).includes('synthetic confidential title'))
  await assert.rejects(runPlatformRecovery(['restore', '--offline', '--snapshot', snapshot, '--file', target], options), /already exists/u)
  const local = new DatabaseSync(target)
  try {
    assert.equal(verifyPlatformState(local), 35)
    const checkFrozen = (handle, counts) => {
      assert.equal(counts.platform_documents, 3)
      assert.equal(counts.node_operations, 1)
      assert.deepEqual(handle.prepare('SELECT document_kind FROM platform_documents ORDER BY document_kind').all()
        .map(row => row.document_kind), ['frozen_invite', 'user_profile'])
      assert.deepEqual(handle.prepare('SELECT state_code,revision_no FROM node_operations ORDER BY record_id').all()
        .map(row => [row.state_code, row.revision_no]), [['upgrade_claimed', 1], ['upgrade_revoked', 2]])
    }
    checkFrozen(local, restored.frozen)
    const direct = path.join(root, 'direct.sqlite')
    copyFileSync(source, direct)
    const sqlite = new DatabaseSync(direct)
    try { checkFrozen(sqlite, freezePlatformState(sqlite)) } finally { sqlite.close() }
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
    const client = local.prepare('SELECT disabled_ms,revision_no,secret_hash FROM platform_external_clients').get()
    assert(client.disabled_ms > 0)
    assert.equal(client.revision_no, 3)
    assert.equal(client.secret_hash, 'synthetic-hash')
    const task = local.prepare('SELECT title,status_code,version_no,workflow_revision FROM platform_tasks').get()
    assert.deepEqual({ ...task }, { title: 'Original', status_code: 'RUNNING', version_no: 5, workflow_revision: 1 })
    const run = local.prepare('SELECT status_code,claimed_by,timeout_ms,cancel_requested,last_event_seq,version_no FROM platform_task_runs').get()
    assert.deepEqual({ ...run }, {
      status_code: 'RUNNING', claimed_by: '', timeout_ms: 0, cancel_requested: 1, last_event_seq: 2, version_no: 4,
    })
    assert.deepEqual(local.prepare('SELECT role_id FROM platform_roles').all().map(row => row.role_id), ['custom'])
    assert.deepEqual(local.prepare('SELECT user_id,role_id FROM platform_user_roles').all().map(row => ({ ...row })),
      [{ user_id: 'owner', role_id: 'custom' }])
    const original = new DatabaseSync(source, { readOnly: true })
    try {
      for (const table of ['platform_task_workflow_revisions', 'platform_task_run_events', 'platform_task_audit_logs']) {
        const sql = 'SELECT * FROM ' + table
        assert.deepEqual(local.prepare(sql).all(), original.prepare(sql).all())
      }
    } finally { original.close() }
    const refrozen = freezePlatformState(local)
    assert.equal(refrozen.platform_documents, 0)
    assert.equal(refrozen.node_operations, 0)
    assert.equal(refrozen.p3_memory_commitments, 0)
    assert.equal(refrozen.platform_external_clients, 0)
    assert.equal(refrozen.platform_task_runs, 0)
  } finally { local.close() }
  const tampered = JSON.parse(readFileSync(snapshot, 'utf8'))
  const previous = structuredClone(tampered)
  const previousTables = backend.migrations.platformMigrations.filter(version => version.version < 35)
    .flatMap(version => version.tables).length
  previous.payload.schemaVersion = 34
  previous.payload.data.length = previousTables
  previous.checksum = createHash('sha256').update(JSON.stringify(previous.payload)).digest('hex')
  const previousSnapshot = path.join(root, 'previous.json')
  const previousTarget = path.join(root, 'previous.sqlite')
  writeFileSync(previousSnapshot, JSON.stringify(previous))
  assert.equal((await runPlatformRecovery(['verify', '--snapshot', previousSnapshot], options)).schemaVersion, 35)
  await runPlatformRecovery(['restore', '--offline', '--snapshot', previousSnapshot, '--file', previousTarget], options)
  const upgraded = new DatabaseSync(previousTarget, { readOnly: true })
  try {
    assert.equal(verifyPlatformState(upgraded), 35)
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM platform_roles').get().count, 0)
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM platform_tasks').get().count, 0)
  } finally { upgraded.close() }

  tampered.payload.data[0].rows.pop()
  writeFileSync(snapshot, JSON.stringify(tampered))
  await assert.rejects(runPlatformRecovery(['verify', '--snapshot', snapshot], options), /checksum/u)
  // A valid digest cannot make a reference in another owner's partition valid.
  tampered.payload.data[0].rows.push(['tenant', 'another-owner', 'owner', 'owner', 'owner', '1', '1'])
  tampered.checksum = createHash('sha256').update(JSON.stringify(tampered.payload)).digest('hex')
  writeFileSync(snapshot, JSON.stringify(tampered))
  const invalidTarget = path.join(root, 'invalid-target.sqlite')
  await assert.rejects(runPlatformRecovery(['verify', '--snapshot', snapshot], options), /Invalid recovery foreign key/u)
  await assert.rejects(runPlatformRecovery(['restore', '--offline', '--snapshot', snapshot, '--file', invalidTarget], options),
    /Invalid recovery foreign key/u)
  assert.equal(existsSync(invalidTarget), false)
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
