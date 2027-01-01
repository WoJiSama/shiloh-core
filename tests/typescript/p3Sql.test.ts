import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runSqliteTransaction } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { MysqlSessions, databaseUrl, openDatabase, poolSettings, SerializedSqliteTransactionRunner } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migrate } from '../../packages/core/storage-sql/sql/infrastructure/schema.js'
import { PlatformAuthority, ScopedDocuments } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import type { SqlExecutor } from '../../packages/core/contracts/persistence.js'

test('legacy transaction refuses asynchronous callbacks and rolls back thenables', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE sample(n INTEGER)')
    assert.throws(() => runSqliteTransaction(db, async () => { db.exec('INSERT INTO sample VALUES (1)') }), /Async/)
    assert.throws(() => runSqliteTransaction(db, () => { db.exec('INSERT INTO sample VALUES (2)'); return Promise.resolve() }), /Promise/)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sample').get()?.n, 0)
  } finally { db.close() }
})
test('DSN conflicts, unknown schemes and bad pool settings fail closed', async () => {
  assert.throws(() => databaseUrl({ DATABASE_URL: 'mysql://a', SQL_DSN: 'sqlite::memory:' }))
  assert.throws(() => poolSettings({ SQL_POOL_MAX: 'NaN' }))
  await assert.rejects(openDatabase(':memory:', 'mssql://abc'))
})
test('FIFO isolation across await, rollback on failure, expiration, cancellation and no deadlock on nesting', async t => {
  const db = new SerializedSqliteTransactionRunner(':memory:')
  t.after(() => db.close())
  await db.execute('CREATE TABLE sample(n INTEGER)')
  const log: string[] = []
  let leaked!: SqlExecutor
  const failed = db.transaction(async tx => {
    leaked = tx
    log.push('start')
    await tx.execute('INSERT INTO sample VALUES (1)')
    await assert.rejects(db.query('SELECT 1'), /Nested/)
    await new Promise(resolve => setImmediate(resolve))
    log.push('rollback')
    throw new Error('simulated')
  })
  const next = db.query('SELECT * FROM sample').then(r => { log.push('read'); return r })
  await assert.rejects(failed, /simulated/)
  assert.deepEqual(await next, [])
  assert.deepEqual(log, ['start','rollback','read'])
  await assert.rejects(leaked.query('SELECT 1'), /Expired/)
  const cancel = new AbortController()
  await assert.rejects(db.transaction(async tx => {
    await tx.execute('INSERT INTO sample VALUES (2)')
    cancel.abort()
  }, { signal: cancel.signal }))
  assert.equal(await db.one('SELECT * FROM sample'), undefined)
  assert.ok(db.heartbeat().completed > 0)
})
test('queued SQLite writers yield to I/O after commit without admitting a later reader first', async t => {
  const db = new SerializedSqliteTransactionRunner(':memory:')
  t.after(() => db.close())
  await db.execute('CREATE TABLE fifo(n INTEGER PRIMARY KEY)')
  const completed: number[] = []
  let heartbeat = -1
  const writers = Array.from({ length: 16 }, (_, n) => db.transaction(async tx => {
    if (n === 0) setImmediate(() => { heartbeat = completed.length })
    await tx.execute('INSERT INTO fifo VALUES (?)', [n])
    assert.equal(completed.length, n)
  }).then(() => { completed.push(n) }))
  const read = db.one<{total:number}>('SELECT COUNT(*) AS total FROM fifo')
  await Promise.all(writers)
  assert.ok(heartbeat > 0 && heartbeat < writers.length)
  assert.equal((await read)?.total, writers.length)
  assert.equal(db.heartbeat().waiting, 0)
})
test('migration plan, validation, owner identity stability and optimistic document updates', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  assert.deepEqual((await migrate(db, 'plan')).pending, [27])
  await assert.rejects(migrate(db, 'verify'), /Pending/)
  await migrate(db, 'apply')
  assert.deepEqual((await migrate(db, 'apply')).pending, [])
  await migrate(db, 'verify')
  const auth = new PlatformAuthority(db, { tenantId: 'local', ownerUserId: 'alice', agentId: 'agent' })
  await auth.bootstrap()
  const actor = await auth.authenticatedOwner('console', 'transient', new AbortController().signal)
  assert.equal(actor.actorUserId, 'alice')
  await auth.authorize(actor, 'approve', { kind: 'workflow', id: 'sample' })
  await assert.rejects(auth.authorize({ ...actor, role:'member' }, 'approve', { kind: 'workflow', id: 'sample' }))
  const docs = new ScopedDocuments(db, actor)
  await docs.save('settings','one',{ name: '中文🧩' },0)
  const results = await Promise.allSettled([1,2].map(n => docs.save('settings','one',{ n },1)))
  assert.equal(results.filter(r => r.status === 'fulfilled').length,1)
  assert.equal((await docs.read('settings','one'))?.revision,2)
  await db.execute('UPDATE shiloh_schema_versions SET digest_hex=?',['tampered'])
  await assert.rejects(migrate(db, 'verify'), /checksum/)
})

test('SQLite remains usable after automatic conflict rollback', async t => {
  const db = new SerializedSqliteTransactionRunner(':memory:')
  t.after(() => db.close())
  await db.execute('CREATE TABLE stable (id INTEGER PRIMARY KEY)')
  await assert.rejects(db.transaction(async tx => {
    await tx.execute('INSERT INTO stable VALUES (1)')
    await tx.execute('INSERT OR ROLLBACK INTO stable VALUES (1)')
  }))
  assert.deepEqual(await db.query('SELECT * FROM stable'), [])
  await db.transaction(async tx => { await tx.execute('INSERT INTO stable VALUES (2)') })
  assert.equal((await db.one('SELECT id FROM stable'))?.id,2)
})

test('MySQL session initialization follows the physical connection and startup diagnostics are sanitized', async () => {
  const sessions = new MysqlSessions()
  const statements: string[] = []
  const client = {connection: {}, async query(sql: string) { statements.push(sql) }}
  await sessions.prepare(client)
  await sessions.prepare({...client})
  assert.equal(statements.length,2)
  await sessions.prepare({...client, connection:{}})
  assert.equal(statements.length,4)
  const failure = {...client, connection:{}}
  await assert.rejects(sessions.prepare({...failure, async query(){ throw new Error('failed') }}))
  await sessions.prepare(failure)
  assert.equal(statements.length,6)
  await assert.rejects(openDatabase('', 'mysql://account:secret@localhost/db?bad=1'), error => {
    assert.ok(error instanceof Error)
    assert.deepEqual(error.cause,{code:'MYSQL_CONFIG'})
    assert.doesNotMatch(error.message,/secret|account|localhost/)
    return true
  })
})
