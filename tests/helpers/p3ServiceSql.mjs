import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'

const scene = { trustDomain: 'public', agentId: 'fixture-agent', scopeKind: 'group', scopeId: 'scene-a' }
const oldEvidence = 'synthetic-transaction-rollback'
const keys = ['tenant_id', 'owner_user_id', 'actor_user_id', 'document_kind', 'document_id', 'revision_no', 'payload_json', 'updated_ms']

async function exerciseBusinessTaskConstraints(db, tables, scope, load) {
  const { BusinessTaskStore } = await load('modules/tasks/infrastructure/businessTaskStore.js')
  const { taskWorkflowPolicy } = await load('modules/workflows/infrastructure/taskWorkflowHotEdit.js')
  const rollback = new Error('Discard business task constraint fixtures')
  const partition = (owner, tenant = scope.tenantId) => [tenant, owner, scope.actorUserId]
  const local = partition(scope.ownerUserId)
  const other = partition('other-owner')
  const foreignTenant = partition(scope.ownerUserId, scope.tenantId + '-business')
  await assert.rejects(db.transaction(async tx => {
    const insert = (table, values, at = local, verb = 'INSERT') => {
      const spec = tables.find(spec => spec.name === table)
      assert(spec)
      const columns = Object.keys(spec.fields)
      return tx.execute(verb + ' INTO ' + table + ' (tenant_id,owner_user_id,actor_user_id,' + columns.join(',') + ') VALUES (' +
        Array.from({length: columns.length + 3}, () => '?').join(',') + ')',
      [...at, ...columns.map(column => values[column] ?? (spec.fields[column] === 'int' ? 0 : ''))])
    }
    const rejected = async (work, pattern) => {
      await tx.execute('SAVEPOINT rejected_business_task_write')
      try { await assert.rejects(work, pattern) }
      finally {
        await tx.execute('ROLLBACK TO SAVEPOINT rejected_business_task_write')
        await tx.execute('RELEASE SAVEPOINT rejected_business_task_write')
      }
    }
    const task = { task_id: 'task', submitter_user_id: 'member', idempotency_key: 'key', title: 'Original' }
    await insert('platform_users', { user_id: 'member', user_role: 'collaborator' })
    for (const at of [other, foreignTenant]) {
      await rejected(() => insert('platform_tasks', task, at), /foreign key/i)
      await insert('platform_users', { user_id: 'member', user_role: 'collaborator' }, at)
      await insert('platform_tasks', task, at)
    }
    await insert('platform_tasks', task)
    await rejected(() => insert('platform_tasks', { ...task, task_id: 'duplicate' }), /unique|duplicate/i)
    const whereTask = ' WHERE tenant_id=? AND owner_user_id=? AND task_id=?'
    const whereRun = ' WHERE tenant_id=? AND owner_user_id=? AND run_id=?'
    const taskKey = [...local.slice(0, 2), 'task']
    const runKey = [...local.slice(0, 2), 'run']
    const protectedMutation = /Protected business task mutation/
    await rejected(() => tx.execute("UPDATE platform_tasks SET title='replacement'" + whereTask, taskKey), protectedMutation)
    await rejected(() => tx.execute("UPDATE platform_tasks SET subject_ref_json='{}'" + whereTask, taskKey), protectedMutation)
    await rejected(() => tx.execute("UPDATE platform_tasks SET subject_ref_hash='changed'" + whereTask, taskKey), protectedMutation)
    await rejected(() => tx.execute('DELETE FROM platform_tasks' + whereTask, taskKey), protectedMutation)
    await rejected(() => tx.execute('DELETE FROM platform_users WHERE tenant_id=? AND owner_user_id=? AND user_id=?',
      [...local.slice(0, 2), 'member']), /foreign key/i)
    assert.equal(await tx.execute("UPDATE platform_tasks SET status_code='RUNNING'" + whereTask, taskKey), 1)
    const run = { run_id: 'run', task_id: 'task', attempt: 1, status_code: 'QUEUED' }
    await insert('platform_task_runs', run)
    await insert('platform_task_runs', { ...run, status_code: 'RUNNING' }, other)
    for (const status_code of ['QUEUED', 'RUNNING', 'WAITING_APPROVAL']) {
      await rejected(() => insert('platform_task_runs', { ...run, run_id: 'rival', attempt: 2, status_code }), /unique|duplicate/i)
    }
    await rejected(() => insert('platform_task_runs', { ...run, run_id: 'rival', status_code: 'FAILED' }), /unique|duplicate/i)
    await insert('platform_task_runs', { ...run, run_id: 'terminal', attempt: 2, status_code: 'FAILED' })
    await rejected(() => tx.execute("UPDATE platform_task_runs SET status_code='RUNNING'" + whereRun,
      [...local.slice(0, 2), 'terminal']), /unique|duplicate/i)
    await tx.execute("UPDATE platform_task_runs SET status_code='FAILED'" + whereRun, runKey)
    await insert('platform_task_runs', { ...run, run_id: 'next', attempt: 3, status_code: 'WAITING_APPROVAL' })
    const event = { run_id: 'run', seq: 1 }
    await insert('platform_task_run_events', event)
    await rejected(() => tx.execute('UPDATE platform_task_run_events SET created_ms=1' + whereRun, runKey), protectedMutation)
    await rejected(() => tx.execute('DELETE FROM platform_task_run_events' + whereRun, runKey), protectedMutation)
    await rejected(() => tx.execute('DELETE FROM platform_task_runs' + whereRun, runKey), /foreign key/i)
    if (db.dialect !== 'postgres') {
      const replace = db.dialect === 'mysql' ? 'REPLACE' : 'INSERT OR REPLACE'
      await rejected(() => insert('platform_task_run_events', event, local, replace), protectedMutation)
      // Use an independent task with no run references so the delete guard decides the result.
      const standalone = { ...task, task_id: 'standalone', idempotency_key: 'standalone' }
      await insert('platform_tasks', standalone)
      await rejected(() => insert('platform_tasks', standalone, local, replace), protectedMutation)
    }
    // Use the production insert, including diagnostics after MySQL INSERT IGNORE.
    // Roll back the entire fixture instead of disabling triggers or deleting history.
    await insert('identity_bindings', { binding_id: 'member', user_id: 'member', binding_kind: 'console' })
    const repository = new BusinessTaskStore(tx, scope, taskWorkflowPolicy)
    const actor = { userId: 'member', permissions: ['tasks.submit', 'tasks.read.own'] }
    const request = { title: '中文🍀', subject_ref: { id: 42, type: 'case' }, workflowGraph: {
      id: 'simple', title: 'Example', limits: { maxSteps: 2, maxTimeMs: 1000, maxBudget: 0 },
      nodes: [{ id: 'start', kind: 'trigger', label: 'Start' }, { id: 'end', kind: 'finish', label: 'End' }],
      edges: [{ id: 'next', from: 'start', to: 'end' }],
    } }
    const first = await repository.submit(actor, request, 'client-123')
    assert.equal(first.created, true)
    assert.equal(first.task.run.status, 'QUEUED')
    const replay = await repository.submit(actor, { ...request, subject_ref: { type: 'case', id: 42 } }, 'client-123')
    assert.deepEqual(replay, { created: false, task: first.task })
    await assert.rejects(repository.submit(actor, { ...request, title: 'Changed' }, 'client-123'), { code: 'idempotency_key_conflict' })
    const firstKey = [...local.slice(0, 2), first.task.taskId]
    for (const table of ['platform_task_workflow_revisions', 'platform_task_audit_logs']) {
      await rejected(() => tx.execute('UPDATE ' + table + ' SET created_ms=1' + whereTask, firstKey), protectedMutation)
      await rejected(() => tx.execute('DELETE FROM ' + table + whereTask, firstKey), protectedMutation)
    }
    throw rollback
  }), error => error === rollback)
}

export async function runSqlContract({ load, check, temporary, url }) {
  const [sql, migrations, memory, account, execution, sdk] = await Promise.all([
    load('modules/sql/infrastructure/database.js'), load('modules/sql/infrastructure/migrations.js'),
    load('modules/memory/infrastructure/memory.js'), load('modules/accounts/infrastructure/accounts.js'),
    load('modules/execution/infrastructure/execution.js'), load('modules/storage/domain/unifiedStorageDomain.js'),
  ])
  const primaryPath = path.join(temporary, 'primary.sqlite')
  const scope = { tenantId: 'contract-' + randomUUID(), ownerUserId: 'fixture-owner', actorUserId: 'fixture-operator' }
  const other = { ...scope, ownerUserId: 'other-owner' }
  const partition = [scope.tenantId, scope.ownerUserId]
  const bindScope = 'tenant_id=? AND owner_user_id=?'
  const mysqlPublicKey = url?.protocol === 'mysql:' ? process.env.SQL_MYSQL_PUBLIC_KEY_FILE : undefined
  const options = sql.poolSettings({ SQL_POOL_MAX: '4', SQL_CONNECT_MS: '3500',
    ...(mysqlPublicKey ? { SQL_MYSQL_PUBLIC_KEY_FILE: mysqlPublicKey } : {}),
  })
  const dsn = url?.href
  let db
  try {
    await check('primary_startup', async () => {
      db = await sql.openDatabase(primaryPath, dsn, options)
      assert.equal(db.dialect, url ? url.protocol === 'mysql:' ? 'mysql' : 'postgres' : 'sqlite')
    })
    await check('migration_plan_apply_verify', async () => {
      const plan = await migrations.migratePlatform(db, 'plan')
      assert.equal(plan.latest, 35)
      assert.deepEqual(plan.pending, [27, 28, 29, 30, 31, 32, 33, 34, 35].slice(9 - plan.pending.length))
      // On a fresh contract database exercise both sides of the shipped upgrade.
      // Existing disposable databases may already contain some or all revisions.
      let before
      if(plan.pending.includes(30)) {
        const {migrate}=await load('modules/sql/infrastructure/schema.js')
        await migrate(db,'apply',migrations.platformMigrations.slice(0,4))
        before=await db.query('SELECT schema_no,digest_hex FROM shiloh_schema_versions ORDER BY schema_no')
        assert.equal(before.length,4)
        await db.execute('INSERT INTO platform_documents ('+keys.join(',')+') VALUES (?,?,?,?,?,?,?,?)',
          [...partition,scope.actorUserId,'phase35','retained',1,JSON.stringify({value:'保留🍀'}),Date.now()])
        assert.deepEqual((await migrations.migratePlatform(db,'plan')).pending,[31,32,33,34,35])
      }
      const applied = await Promise.all([migrations.migratePlatform(db, 'apply'), migrations.migratePlatform(db, 'apply')])
      assert.equal(applied[0].pending.length + applied[1].pending.length,before?5:plan.pending.length)
      assert.deepEqual((await migrations.migratePlatform(db, 'verify')).pending, [])
      if(before) {
        assert.deepEqual(await db.query('SELECT schema_no,digest_hex FROM shiloh_schema_versions WHERE schema_no<=30 ORDER BY schema_no'),before)
        const row=await db.one('SELECT payload_json FROM platform_documents WHERE '+bindScope+' AND document_kind=? AND document_id=?',
          [...partition,'phase35','retained'])
        assert.deepEqual(JSON.parse(row.payload_json),{value:'保留🍀'})
        assert.equal(await db.execute('DELETE FROM platform_documents WHERE '+bindScope+' AND document_kind=? AND document_id=?',
          [...partition,'phase35','retained']),1)
      }
      const rows = await db.query('SELECT schema_no FROM shiloh_schema_versions ORDER BY schema_no')
      assert.deepEqual(rows.map(row => Number(row.schema_no)), [27, 28, 29, 30, 31, 32, 33, 34, 35])
    })
    await check('business_task_schema_constraints', () =>
      exerciseBusinessTaskConstraints(db, [...migrations.platformMigrations[0].tables, ...migrations.platformMigrations[8].tables], scope, load))
    if (db.dialect === 'mysql') {
      await check('mysql_utf8mb4_transactional_probe', () => db.exclusive(tx => sql.checkMysql(tx)))
      await check('mysql_ddl_reentry_after_partial_apply', async () => {
        const name = 'p3_contract_' + randomUUID().replaceAll('-', '').slice(0, 24)
        const migrations = [{ version: 27, tables: [{ name, fields: { record_id: 'id', counter_no: 'int', status_code: 'id' },
          key: ['record_id'], indexes: [['counter_no']], immutableColumns: ['record_id'],
          uniqueIndexes: [{ columns: ['counter_no'], whereIn: { column: 'status_code', values: ['QUEUED','RUNNING'] } }] }] }]
        const ledger = 'p3_contract_ledger_' + name.slice(-20)
        const { migrate } = await load('modules/sql/infrastructure/schema.js')
        const interrupted = new Error('Synthetic interruption after partial MySQL DDL')
        let interrupt = true
        // Isolate only the ledger name for this synthetic schema failure/recovery exercise.
        const scratch = { dialect: db.dialect, exclusive: (work, ...options) => db.exclusive(tx => {
          const route = text => text.replaceAll('shiloh_schema_versions', ledger)
          const bind = values => values?.map(value => value === 'shiloh_schema_versions' ? ledger : value)
          return work({ ...tx, one: (text, values) => tx.one(route(text), bind(values)),
            query: (text, values) => tx.query(route(text), bind(values)),
            execute: (text, values) => {
              if (interrupt && text.startsWith('CREATE TRIGGER ' + name + '_bd ')) {
                interrupt = false
                throw interrupted
              }
              return tx.execute(route(text), bind(values))
            } })
        }, ...options) }
        try {
          assert.deepEqual((await migrate(scratch, 'plan', migrations)).pending, [27])
          await assert.rejects(migrate(scratch, 'apply', migrations), error => error === interrupted)
          assert.deepEqual((await migrate(scratch, 'plan', migrations)).pending, [27])
          assert.deepEqual((await migrate(scratch, 'apply', migrations)).pending, [27])
          assert.deepEqual((await migrate(scratch, 'verify', migrations)).pending, [])
        } finally {
          await db.execute('DROP TABLE IF EXISTS ' + name)
          await db.execute('DROP TABLE IF EXISTS ' + ledger)
        }
      })
    }

    const put = (tx, documentId, content) => tx.execute('INSERT INTO platform_documents (' + keys.join(',') +
      ') VALUES (?,?,?,?,?,?,?,?)', [...partition, scope.actorUserId, 'contract', documentId, 0, content, 0])
    const read = (tx, documentId, lock = '') => tx.one('SELECT revision_no,payload_json FROM platform_documents WHERE ' +
      bindScope + ' AND document_kind=? AND document_id=?' + lock, [...partition, 'contract', documentId])
    await check('transaction_rollback_collation_and_unicode', async () => {
      await assert.rejects(db.transaction(async tx => {
        await put(tx, 'rollback', oldEvidence)
        assert.equal((await read(tx, 'rollback')).payload_json, oldEvidence)
        throw new Error(oldEvidence)
      }), new RegExp(oldEvidence))
      assert.equal(await read(db, 'rollback'), undefined)
      await db.transaction(async tx => {
        await put(tx, 'Accent', '中文😀')
        await put(tx, 'accent', '区别😀')
      })
      assert.equal((await read(db, 'Accent')).payload_json, '中文😀')
      assert.equal((await read(db, 'accent')).payload_json, '区别😀')
      assert.equal(await read(db, 'ACCENT'), undefined)
    })
    await check('concurrent_transaction_writer_lock', async () => {
      await put(db, 'counter', 'synthetic')
      await Promise.all(Array.from({ length: 12 }, () => db.transaction(async tx => {
        const current = await read(tx, 'counter', tx.forUpdate)
        const incremented = Number(current.revision_no) + 1
        assert.equal(await tx.execute('UPDATE platform_documents SET revision_no=? WHERE ' + bindScope +
          ' AND document_kind=? AND document_id=?', [incremented, ...partition, 'contract', 'counter']), 1)
      })))
      assert.equal(Number((await read(db, 'counter')).revision_no), 12)
      const host = execution.createSqlPlatformHostStore(db)
      const lease = { ...scope, hostId: 'singleton', now: 1, expiresAt: 10 }
      const contenders = await Promise.all([host.acquire(lease), host.acquire(lease)])
      assert.equal(contenders.filter(Boolean).length, 1)
      const original = contenders.find(Boolean)
      const successor = await host.acquire({ ...lease, now: 10, expiresAt: 20 })
      assert.equal(successor.generation, original.generation + 1)
      assert.equal(await host.release({ ...lease, ...original }), false)
      assert.equal(await host.isCurrent({ ...lease, ...successor, now: 11 }), true)
    })

    const storage = memory.createSqlMemoryStorage(db, scope)
    const otherStorage = memory.createSqlMemoryStorage(db, other)
    const entry = (id, content, subject = 'fixture-subject') => ({
      id, content, scope: scene, subjectId: subject, kind: 'episode', epistemic: 'reported',
      embedding: [1, 0], embeddingModel: 'fixture-model', now: 10,
      provenance: { sourceScopeKey: sdk.serializeUnifiedScopeKey(scene), occurredAt: 10, authorId: subject },
    })
    const search = viewer => viewer.longTerm.hybridSearch({ viewerScope: scene, queryText: '北京烤鸭', now: 11 })
    let retained
    await check('partitioned_bm25_and_subject_erasure', async () => {
      await storage.longTerm.upsertEntry(entry('erase', '北京烤鸭'))
      retained = await storage.longTerm.upsertEntry(entry('keep', '北京烤鸭好吃', 'fixture-other'))
      await otherStorage.longTerm.upsertEntry(entry('owner-private', '北京烤鸭'))
      const hits = await search(storage)
      assert.equal(hits.length, 2)
      assert(hits.every(hit => hit.bm25Score > 0))
      assert.deepEqual((await search(otherStorage)).map(hit => hit.entry.id), ['owner-private'])
      const generation = await storage.longTerm.getDeletionGeneration(scene.agentId)
      assert.equal((await storage.redactSubject({ agentId: scene.agentId, scope: scene, subjectId: 'fixture-subject', now: 12 })).longTermRedacted, 1)
      assert.equal((await storage.longTerm.getEntry('erase'))?.content, '')
      assert.equal(await db.one('SELECT record_id FROM p3_memory_postings WHERE ' + bindScope + ' AND record_id=?',
        [...partition, 'erase']), undefined)
      assert.deepEqual((await search(storage)).map(hit => hit.entry.id), ['keep'])
      await assert.rejects(storage.longTerm.upsertEntry({ ...entry('stale', '北京烤鸭'), expectedDeletionGeneration: generation }))
    })

    await check('budget_reservation_cas_idempotence', async () => {
      const repo = new account.AccountRepository(db)
      const request = { reservationId: 'call', budgetId: 'quota', accountId: 'fixture', model: 'fixture-model', amount: 7, nowMs: 3_600_002 }
      await repo.configureBudget(scope, 'quota', 10)
      await assert.rejects(db.transaction(async tx => {
        assert.equal(await repo.reserveTx(tx, scope, request), 'RESERVED')
        throw new Error(oldEvidence)
      }), new RegExp(oldEvidence))
      assert.deepEqual(await repo.budget(scope, 'quota'), { held: 0, used: 0, limit: 10 })
      const races = await Promise.allSettled([repo.reserve(scope, request), repo.reserve(scope, { ...request, reservationId: 'parallel' })])
      assert.equal(races.filter(race => race.status === 'fulfilled').length, 1)
      const winner = races[0].status === 'fulfilled' ? request : { ...request, reservationId: 'parallel' }
      assert.equal(await repo.reserve(scope, winner), 'RESERVED')
      assert.equal(await repo.dispatch(scope, winner.reservationId), true)
      assert.equal(await repo.dispatch(scope, winner.reservationId), false)
      const settlement = { kind: 'settled', amount: 5, nowMs: 3_600_010 }
      for (let retry = 0; retry < 2; retry++) assert.equal(await repo.settle(scope, winner.reservationId, settlement), 'SETTLED')
      assert.deepEqual(await repo.budget(scope, 'quota'), { held: 0, used: 5, limit: 10 })
    })

    await check('logical_backup_restore_and_search_rebuild', async () => {
      const file = path.join(temporary, 'synthetic-snapshot.json')
      await writeFile(file, JSON.stringify({ importId: 'contract-snapshot', entries: [retained] }), { mode: 0o600 })
      const restore = memory.createSqlMemoryStorage(db, { ...scope, ownerUserId: 'restore-owner' })
      const snapshot = JSON.parse(await readFile(file, 'utf8'))
      assert.deepEqual(await restore.importSnapshot(snapshot), { imported: true })
      assert.deepEqual(await restore.importSnapshot(snapshot), { imported: false })
      assert.equal(await restore.verifySnapshot(snapshot), true)
      assert.deepEqual((await search(restore)).map(hit => hit.entry.id), ['keep'])
    })
    if (db.dialect === 'sqlite') await check('sqlite_online_backup_restore_integrity', async () => {
      const snapshotPath = path.join(temporary, 'backup.sqlite')
      const handle = new DatabaseSync(primaryPath, { readOnly: true })
      try { await backup(handle, snapshotPath) } finally { handle.close() }
      const restored = await sql.openDatabase(snapshotPath)
      try {
        assert.deepEqual((await migrations.migratePlatform(restored, 'verify')).pending, [])
        assert.equal((await restored.one('PRAGMA integrity_check')).integrity_check, 'ok')
        assert.equal(Number((await read(restored, 'counter')).revision_no), 12)
      } finally { await restored.close() }
    })
  } finally {
    if (db) {
      try {
        if (url) {
          // Table names come from the fixed repository schema. Only the synthetic tenant is removed.
          for (const table of migrations.platformMigrations.filter(migration => migration.version < 35)
            .flatMap(migration => migration.tables).reverse()) {
            await db.execute('DELETE FROM ' + table.name + ' WHERE tenant_id=?', [scope.tenantId])
          }
        }
      } finally { await db.close() }
    }
  }
}
