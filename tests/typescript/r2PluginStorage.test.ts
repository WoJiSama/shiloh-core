import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { PluginData } from '../../packages/plugin-sdk/contracts/pluginSdk.js'
import { validatePluginId, validatePluginTable } from '../../packages/core/contracts/modules/storage/domain/pluginNamespace.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { createSqlitePluginStorage, PLUGIN_SCHEMA_SQL, scrubSqlitePluginStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqlitePluginStorage.js'

const scope = { tenantId: 'tenant', ownerUserId: 'owner', pluginId: 'official.fixture' }
const options = { ...scope, tables: ['settings', 'cache'], isCurrent: () => true }
type Database = ReturnType<typeof openUnifiedSqliteDatabase>

function withDb(run: (db: Database) => void): void {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  try {
    db.exec(PLUGIN_SCHEMA_SQL)
    run(db)
  } finally {
    db.close()
  }
}

test('logical tables isolate each tenant, owner, plugin, and table name', () => withDb(db => {
  const port = createSqlitePluginStorage(db, options)
  const value = { enabled: true, presets: [1, null, 'a'] }
  assert.equal(port.write('settings', 'default', 0, value), 1)
  value.presets[0] = 2
  assert.deepEqual(port.read('settings', 'default'), {
    value: { enabled: true, presets: [1, null, 'a'] }, revision: 1,
  })
  assert.equal(port.read('cache', 'default'), null)
  for (const other of [{ tenantId: 'other' }, { ownerUserId: 'other' }, { pluginId: 'other.fixture' }]) {
    const isolated = createSqlitePluginStorage(db, { ...options, ...other })
    assert.equal(isolated.revision('settings', 'default'), 0)
    assert.equal(isolated.write('settings', 'default', 0, 'other'), 1)
  }
  assert.equal(port.revision('settings', 'default'), 1)
  assert.throws(() => port.read('other', 'default'), /not declared/)
}))

test('physical tombstones keep revisions monotonic across deletion and recreation', () => withDb(db => {
  const first = createSqlitePluginStorage(db, options)
  const second = createSqlitePluginStorage(db, options)
  first.remove('settings', 'missing', 0)
  assert.equal(first.revision('settings', 'missing'), 0)
  assert.equal(first.write('settings', 'key', 0, null), 1)
  assert.deepEqual(second.read('settings', 'key'), { value: null, revision: 1 })
  second.remove('settings', 'key', 1)
  assert.equal(first.read('settings', 'key'), null)
  assert.equal(first.revision('settings', 'key'), 2)
  assert.throws(() => first.write('settings', 'key', 0, false), /revision conflict/)
  assert.throws(() => first.remove('settings', 'key', 1), /revision conflict/)
  assert.equal(first.write('settings', 'key', 2, false), 3)
  assert.throws(() => second.write('settings', 'key', 2, true), /revision conflict/)
  assert.deepEqual(first.read('settings', 'key'), { value: false, revision: 3 })
}))

test('revocation invalidates every operation and a late revocation rolls back mutation', () => withDb(db => {
  let calls = 0
  const port = createSqlitePluginStorage(db, { ...options, isCurrent: () => ++calls < 3 })
  assert.throws(() => port.write('settings', 'key', 0, 'draft'), /authority unavailable/)
  const current = createSqlitePluginStorage(db, options)
  assert.equal(current.revision('settings', 'key'), 0)
  assert.equal(current.write('settings', 'key', 0, true), 1)
  for (const operation of [
    () => port.read('settings', 'key'),
    () => port.revision('settings', 'key'),
    () => port.write('settings', 'key', 1, false),
    () => port.remove('settings', 'key', 1),
  ]) {
    assert.throws(operation, /authority unavailable/)
  }
  assert.deepEqual(current.read('settings', 'key'), { value: true, revision: 1 })
}))

test('host uninstall scrubs live and deleted records in one scope and ordinary revocation retains them', () => withDb(db => {
  let installed = true
  const port = createSqlitePluginStorage(db, { ...options, isCurrent: () => installed })
  const other = createSqlitePluginStorage(db, { ...options, pluginId: 'other' })
  assert.equal(port.write('settings', 'deleted', 0, true), 1)
  port.remove('settings', 'deleted', 1)
  assert.equal(port.write('cache', 'live', 0, 7), 1)
  assert.equal(other.write('settings', 'deleted', 0, 8), 1)
  installed = false
  assert.throws(() => port.read('cache', 'live'), /authority unavailable/)
  let restoredAuthority = true
  const restored = createSqlitePluginStorage(db, { ...options, isCurrent: () => restoredAuthority })
  assert.equal(restored.revision('settings', 'deleted'), 2)
  assert.deepEqual(restored.read('cache', 'live'), { value: 7, revision: 1 })
  restoredAuthority = false
  scrubSqlitePluginStorage(db, scope)
  const reinstalled = createSqlitePluginStorage(db, options)
  assert.equal(reinstalled.revision('settings', 'deleted'), 0)
  assert.equal(reinstalled.revision('cache', 'live'), 0)
  assert.deepEqual(other.read('settings', 'deleted'), { value: 8, revision: 1 })
  assert.throws(() => port.write('cache', 'live', 0, 3), /authority unavailable/)
}))

test('identifiers and owned table declarations are validated before use', () => withDb(db => {
  assert.equal(validatePluginId('official.test-1'), 'official.test-1')
  assert.equal(validatePluginTable('test_1'), 'test_1')
  for (const id of ['../p', 'Official', 'x..y', 'x\n']) assert.throws(() => validatePluginId(id), /invalid plugin id/)
  for (const table of ['other.table', 'select *', 'Foo', 'x\n']) assert.throws(() => validatePluginTable(table), /invalid plugin table/)
  assert.throws(() => createSqlitePluginStorage(db, { ...options, tenantId: 'invalid\u0000' }), /invalid plugin storage scope/)
  assert.throws(() => createSqlitePluginStorage(db, { ...options, ownerUserId: ' owner' }), /invalid plugin storage scope/)
  assert.throws(() => createSqlitePluginStorage(db, { ...options, tables: ['repeat', 'repeat'] }), /duplicate/)
  const tables = ['settings']
  const port = createSqlitePluginStorage(db, { ...options, tables })
  tables[0] = 'cache'
  assert.throws(() => port.read('cache', 'a'), /not declared/)
  assert.throws(() => port.read('settings', 'key/../escape'), /invalid plugin record key/)
  assert.throws(() => port.write('settings', 'key', NaN, 'valid'), /invalid plugin record revision/)
}))

test('data validation rejects executable, sparse, cyclic, too deep, and oversized values', () => withDb(db => {
  const port = createSqlitePluginStorage(db, options)
  let callbacks = 0
  const proxy = new Proxy({}, { ownKeys() { callbacks++; return [] } })
  const accessor = { get value() { callbacks++; return 42 } }
  const cycle: { parent?: unknown } = {}
  cycle.parent = cycle
  for (const invalid of [undefined, 1n, Infinity, new Date(), proxy, accessor, cycle, new Array(1), JSON.parse('{"__proto__":7}')]) {
    assert.throws(() => port.write('settings', 'invalid', 0, invalid as PluginData), /invalid plugin record value/)
  }
  let deep: PluginData = null
  for (let index = 0; index < 17; index++) deep = [deep]
  assert.throws(() => port.write('settings', 'invalid', 0, deep), /depth limit/)
  assert.throws(() => port.write('settings', 'invalid', 0, '\u00e9'.repeat(32768)), /size limit/)
  assert.equal(callbacks, 0)
  assert.equal(port.revision('settings', 'invalid'), 0)
  for (const value of [Object.assign(Object.create(null), { valid: [1, null, false] }), 'literal\u0000', '\uD800']) {
    assert.equal(port.write('settings', 'valid', port.revision('settings', 'valid'), value), port.revision('settings', 'valid'))
  }
}))

test('aggregate byte quota spans tables and tombstones continue to count toward row quota', () => withDb(db => {
  const port = createSqlitePluginStorage(db, options)
  const large = '\u00e9'.repeat(32767)
  for (let index = 0; index < 16; index++) port.write(index % 2 ? 'settings' : 'cache', 'row' + index, 0, large)
  assert.throws(() => port.write('settings', 'one-more', 0, null), /quota exceeded/)
  assert.equal(port.revision('settings', 'one-more'), 0)
  port.remove('cache', 'row0', 1)
  assert.equal(port.write('settings', 'one-more', 0, null), 1)
  assert.throws(() => port.write('cache', 'row0', 2, large), /quota exceeded/)
  port.remove('settings', 'one-more', 1)
  assert.equal(port.write('cache', 'row0', 2, large), 3)

  const rows = createSqlitePluginStorage(db, { ...options, pluginId: 'row-limit' })
  for (let index = 0; index < 1024; index++) {
    rows.write('settings', 'row' + index, 0, null)
    rows.remove('settings', 'row' + index, 1)
  }
  assert.throws(() => rows.write('cache', 'overflow', 0, false), /quota exceeded/)
  assert.equal(rows.write('settings', 'row0', 2, false), 3)
}))
