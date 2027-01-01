import assert from 'node:assert/strict'
import test from 'node:test'
import { businessTaskTables } from '../../packages/core/contracts/businessTasks.js'
import type { SqlExecutor, SqlValue } from '../../packages/core/contracts/persistence.js'
import { SerializedSqliteTransactionRunner, type Database } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migrateLog, migratePlatform, platformMigrations } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { describeTable, migrate } from '../../packages/core/storage-sql/sql/infrastructure/schema.js'
import { preV35Checksums } from '../helpers/preV35Checksums.js'

for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
  test(dialect + ' accepts every recorded pre-v35 platform and log checksum', async () => {
    // Stop at the first physical inspection, after the entire ledger has matched.
    const reachedInspection = new Error('checksum validation passed')
    const recorded = preV35Checksums[dialect]
    const ledgerDatabase = (digests: readonly string[]) => ({
      dialect,
      exclusive: (work: (tx: SqlExecutor) => Promise<unknown>) => work({
        dialect, forUpdate: '',
        one: async () => ({ acquired: 1 }),
        query: async (sql: string) => {
          if (sql.startsWith('SELECT schema_no,digest_hex')) {
            return digests.map((digest_hex, index) => ({ schema_no: 27 + index, digest_hex }))
          }
          if (sql.includes('RELEASE_LOCK') || sql.includes('pg_advisory_xact_lock')) return []
          throw reachedInspection
        },
        execute: async () => { throw new Error('Unexpected DDL in plan') },
      } as SqlExecutor),
    } as Database)
    await assert.rejects(migratePlatform(ledgerDatabase(recorded.slice(0, 8)), 'plan'), error => error === reachedInspection)
    await assert.rejects(migrateLog(ledgerDatabase(recorded.slice(8)), 'plan'), error => error === reachedInspection)
    await assert.rejects(migratePlatform(ledgerDatabase([...recorded.slice(0, 7), 'wrong']), 'plan'), /checksum mismatch/)
  })
}

for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
  test(dialect + ' v35 generates scoped constraints and full guards in the offline DDL', () => {
    const tables = businessTaskTables.map(table => describeTable(table, dialect))
    const tasks = tables.find(table => table.name === 'platform_tasks')!
    assert.match(tasks.ddl, /FOREIGN KEY \(tenant_id,owner_user_id,submitter_user_id\) REFERENCES platform_users \(tenant_id,owner_user_id,user_id\) ON DELETE RESTRICT/u)
    assert.match(tasks.uniqueIndexes![0]!.ddl, /\(tenant_id,owner_user_id,submitter_user_id,idempotency_key\)$/u)
    const active = tables.find(table => table.name === 'platform_task_runs')!.uniqueIndexes![1]!.ddl
    assert.match(active, /CREATE UNIQUE INDEX uq_platform_task_runs_1 ON platform_task_runs \(tenant_id,owner_user_id,task_id/u)
    for (const state of ['QUEUED', 'RUNNING', 'WAITING_APPROVAL']) assert.ok(active.includes("'" + state + "'"))
    assert.match(active, dialect === 'mysql' ? /, \(CASE WHEN .* THEN 1 ELSE NULL END\)\)$/u : / WHERE /u)
    const guards = tables.flatMap(table => table.guards ?? [])
    assert.equal(guards.length, 8)
    for (const guard of guards) {
      assert.ok(guard.ddl.includes(' BEFORE ' + guard.event + ' ON '))
      assert.match(guard.functionDdl ?? guard.ddl, dialect === 'mysql' ? /SIGNAL SQLSTATE '45000'/u :
        dialect === 'postgres' ? /SET search_path = pg_catalog AS .*RAISE EXCEPTION/u : /RAISE\(ABORT,/u)
    }
    const update = tasks.guards!.find(guard => guard.event === 'UPDATE')!
    const body = update.functionDdl ?? update.ddl
    for (const column of businessTaskTables.find(table => table.name === 'platform_tasks')!.immutableColumns!) {
      assert.ok(body.includes('OLD.' + column) && body.includes('NEW.' + column), column)
    }
    for (const column of ['status_code', 'workflow_graph_json', 'lane_pointers_json', 'version_no']) assert.ok(!body.includes(column))
  })
}

type SQLite = SerializedSqliteTransactionRunner
const scope = ['tenant', 'owner', 'actor']

function insert(db: SQLite, table: string, overrides: Record<string, SqlValue>, partition = scope) {
  const fields = businessTaskTables.find(spec => spec.name === table)?.fields
  assert(fields)
  const keys = Object.keys(fields)
  return db.execute('INSERT INTO ' + table + ' (tenant_id,owner_user_id,actor_user_id,' + keys.join(',') + ') VALUES (' +
    Array.from({ length: 3 + keys.length }, () => '?').join(',') + ')',
    [...partition, ...keys.map(key => overrides[key] ?? (fields[key] === 'int' ? 0 : ''))])
}

const whereTask = " WHERE tenant_id='tenant' AND owner_user_id='owner' AND task_id='task'"
const replace = (table: string) => 'INSERT OR REPLACE INTO ' + table + ' SELECT * FROM ' + table
const task = { task_id: 'task', submitter_user_id: 'member', idempotency_key: 'submission', title: 'Original' }

test('SQLite v35 upgrades an intact v34 ledger and enforces task schema in direct SQL', async t => {
  const db = new SerializedSqliteTransactionRunner(':memory:')
  t.after(() => db.close())
  await migrate(db, 'apply', platformMigrations.slice(0, 8))
  assert.deepEqual((await migratePlatform(db, 'plan')).pending, [35])
  assert.deepEqual((await migratePlatform(db, 'apply')).pending, [35])
  const applied = await db.query<{ digest_hex: string }>('SELECT digest_hex FROM shiloh_schema_versions WHERE schema_no<35 ORDER BY schema_no')
  assert.deepEqual(applied.map(row => row.digest_hex), preV35Checksums.sqlite.slice(0, 8))
  assert.deepEqual((await migratePlatform(db, 'apply')).pending, [])
  assert.deepEqual((await migratePlatform(db, 'verify')).pending, [])

  const other = ['tenant', 'other-owner', 'actor'], otherTenant = ['other-tenant', 'owner', 'actor']
  await db.execute("INSERT INTO platform_users VALUES ('tenant','owner','actor','member','collaborator',0,0)")
  for (const partition of [other, otherTenant]) {
    await assert.rejects(insert(db, 'platform_tasks', task, partition), /FOREIGN KEY/)
    await db.execute('INSERT INTO platform_users VALUES (?,?,?,?,?,?,?)', [...partition, 'member', 'collaborator', 0, 0])
    await insert(db, 'platform_tasks', task, partition)
  }
  await insert(db, 'platform_tasks', task)
  await assert.rejects(insert(db, 'platform_tasks', { ...task, task_id: 'second' }), /UNIQUE/)
  await assert.rejects(db.execute("DELETE FROM platform_users WHERE tenant_id='tenant' AND owner_user_id='owner'"), /FOREIGN KEY/)
  const birth = businessTaskTables.find(spec => spec.name === 'platform_tasks')!
  for (const column of birth.immutableColumns!) {
    const changed = birth.fields[column] === 'int' ? 42 : 'Changed'
    await assert.rejects(db.execute('UPDATE platform_tasks SET ' + column + '=?' + whereTask, [changed]),
      /Protected business task mutation/, column)
  }
  await assert.rejects(db.execute('DELETE FROM platform_tasks' + whereTask), /Protected business task mutation/)
  await assert.rejects(db.execute(replace('platform_tasks') + whereTask), /Protected business task mutation/)
  assert.equal(await db.execute("UPDATE platform_tasks SET status_code='RUNNING',version_no=1" + whereTask), 1)

  const run = (run_id: string, attempt: number, status_code: string, partition = scope) =>
    insert(db, 'platform_task_runs', { task_id: 'task', run_id, attempt, status_code }, partition)
  await run('run', 1, 'QUEUED')
  for (const state of ['QUEUED', 'RUNNING', 'WAITING_APPROVAL']) await assert.rejects(run('rival', 2, state), /UNIQUE/)
  await assert.rejects(run('rival', 1, 'FAILED'), /UNIQUE/)
  await run('run', 1, 'RUNNING', other)
  await run('run', 1, 'RUNNING', otherTenant)
  await run('terminal', 2, 'FAILED')
  await assert.rejects(db.execute("UPDATE platform_task_runs SET status_code='RUNNING' WHERE run_id='terminal'"), /UNIQUE/)
  await db.execute("UPDATE platform_task_runs SET status_code='FAILED' WHERE run_id='run' AND owner_user_id='owner' AND tenant_id='tenant'")
  await run('next', 3, 'WAITING_APPROVAL')

  await insert(db, 'platform_task_workflow_revisions', { task_id: 'task', revision_no: 1 })
  await insert(db, 'platform_task_run_events', { run_id: 'run', seq: 1 })
  await insert(db, 'platform_task_audit_logs', { audit_id: 'audit', task_id: 'task' })
  for (const table of ['platform_task_workflow_revisions', 'platform_task_run_events', 'platform_task_audit_logs']) {
    for (const sql of ['UPDATE ' + table + ' SET created_ms=42', 'DELETE FROM ' + table, replace(table)]) {
      await assert.rejects(db.execute(sql), /Protected business task mutation/)
    }
  }
  await assert.rejects(db.execute("DELETE FROM platform_task_runs WHERE run_id='run'"), /FOREIGN KEY/)
})

const drift: [string, string, RegExp][] = [
  ['DROP INDEX uq_platform_task_runs_1',
    'CREATE UNIQUE INDEX uq_platform_task_runs_1 ON platform_task_runs (tenant_id,owner_user_id,task_id) WHERE status_code IN (\'QUEUED\')',
    /Unique index mismatch/],
  ['DROP INDEX uq_platform_task_runs_0',
    'CREATE INDEX uq_platform_task_runs_0 ON platform_task_runs (tenant_id,owner_user_id,task_id,attempt)', /Unique index mismatch/],
  ['DROP TRIGGER platform_task_run_events_bu',
    'CREATE TRIGGER platform_task_run_events_bu BEFORE UPDATE ON platform_task_run_events FOR EACH ROW BEGIN SELECT 1; END',
    /Trigger mismatch/],
  ['DROP TABLE platform_task_attachments',
    'CREATE TABLE platform_task_attachments (tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, actor_user_id TEXT NOT NULL,' +
      'task_id TEXT NOT NULL, position_no INTEGER NOT NULL, metadata_json TEXT NOT NULL, created_ms INTEGER NOT NULL,' +
      'PRIMARY KEY (tenant_id,owner_user_id,task_id,position_no), FOREIGN KEY (tenant_id,owner_user_id,task_id)' +
      ' REFERENCES platform_tasks (tenant_id,owner_user_id,task_id) ON DELETE CASCADE) STRICT', /Foreign key mismatch/],
]
for (const [drop, recreate, error] of drift) {
  test('verify detects drift after ' + drop, async t => {
    const db = new SerializedSqliteTransactionRunner(':memory:')
    t.after(() => db.close())
    await migratePlatform(db, 'apply')
    await db.execute(drop)
    await db.execute(recreate)
    await assert.rejects(migratePlatform(db, 'verify'), error)
    await assert.rejects(migratePlatform(db, 'apply'), error)
  })
}
