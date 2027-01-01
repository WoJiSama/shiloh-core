import { createHash } from 'node:crypto'
import { existsSync, lstatSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { assertPlatformOffline, claimOfflineTarget, completeOfflineTarget, finishOfflineTarget, freezePlatformSql, offlineDatabaseLock, platformTableNames }
  from './lib/platform-recovery.mjs'

const defaultBackend = fileURLToPath(new URL('../dist/backend/', import.meta.url))
const digest = value => createHash('sha256').update(value).digest('hex')
const scopeColumns = { tenant_id: 'id', owner_user_id: 'id', actor_user_id: 'id' }
const assert = (value, message) => { if (!value) throw new Error(message) }
function offlineFile(file) {
  assert(lstatSync(file).isFile() && !lstatSync(file).isSymbolicLink(), 'Invalid recovery source')
  assert(!['-wal', '-shm', '-journal'].some(suffix => existsSync(file + suffix)), 'Recovery requires a closed SQLite file')
}
function int(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (typeof value === 'bigint' || typeof value === 'string' && /^-?(?:0|[1-9]\d*)$/u.test(value)) {
    const parsed = BigInt(value)
    if (parsed >= -9223372036854775808n && parsed <= 9223372036854775807n) return parsed.toString()
  }
  throw new Error('Invalid recovery integer')
}
function encode(value, field) {
  if (field === 'int') return int(value)
  if (field === 'bytes' && value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  if (field === 'real' && typeof value === 'number' && Number.isFinite(value)) return value
  if ((field === 'id' || field === 'text') && typeof value === 'string' &&
    (field === 'text' || [...value].length <= 128)) return value
  throw new Error('Invalid recovery field')
}
function decode(value, field) {
  if (field === 'int') {
    const parsed = BigInt(int(value))
    const number = Number(parsed)
    return Number.isSafeInteger(number) ? number : parsed
  }
  if (field === 'bytes') {
    assert(typeof value === 'string', 'Invalid recovery bytes')
    const data = Buffer.from(value, 'base64')
    assert(data.toString('base64') === value, 'Invalid recovery bytes')
    return data
  }
  return encode(value, field)
}
function fields(table) { return Object.entries({ ...scopeColumns, ...table.fields }) }
function scopedKey(table, columns) {
  const fieldsByName = Object.keys({ ...scopeColumns, ...table.fields })
  const positions = ['tenant_id', 'owner_user_id', ...columns].map(column => fieldsByName.indexOf(column))
  assert(positions.every(position => position >= 0), 'Invalid recovery schema reference')
  return row => JSON.stringify(positions.map(position => {
    const value = row[position]
    return table.fields[fieldsByName[position]] === 'int' ? int(value) : value
  }))
}

function validateReferences(data, tables) {
  const byName = new Map(tables.map((table, index) => [table.name, { table, rows: data[index].rows }]))
  const targets = new Map()
  for (const [index, table] of tables.entries()) {
    for (const foreign of table.foreignKeys ?? []) {
      const parent = byName.get(foreign.table)
      assert(parent, 'Invalid recovery schema reference')
      const targetId = JSON.stringify([foreign.table, ...foreign.references])
      let targetKeys = targets.get(targetId)
      if (!targetKeys) {
        targetKeys = new Set(parent.rows.map(scopedKey(parent.table, foreign.references)))
        targets.set(targetId, targetKeys)
      }
      const childKey = scopedKey(table, foreign.columns)
      assert(data[index].rows.every(row => targetKeys.has(childKey(row))), 'Invalid recovery foreign key: ' + table.name)
    }
  }
}

async function pull(tx, tables) {
  const result = []
  const known = await platformTableNames(tx)
  await assertPlatformOffline(tx, known)
  assert(known.size === tables.length + 1 && tables.every(table => known.has(table.name)), 'Database contains unmanaged tables')
  for (const table of tables) {
    const columns = fields(table)
    const rows = await tx.query('SELECT ' + columns.map(([name]) => name).join(', ') + ' FROM ' + table.name +
      ' ORDER BY ' + ['tenant_id', 'owner_user_id', ...table.key].join(', '))
    result.push({ name: table.name, rows: rows.map(row => columns.map(([name, field]) => encode(row[name], field))) })
  }
  validateReferences(result, tables)
  return result
}
function readArchive(file, tables, schema, versions) {
  offlineFile(file)
  const envelope = JSON.parse(readFileSync(file, 'utf8'))
  assert(typeof envelope?.checksum === 'string' && envelope.payload &&
    digest(JSON.stringify(envelope.payload)) === envelope.checksum, 'Recovery checksum mismatch')
  const { format, schemaVersion, data } = envelope.payload
  const archived = versions.filter(row => row.version <= schemaVersion)
  const count = archived.flatMap(row => row.tables).length
  assert(format === 1 && archived.at(-1)?.version === schemaVersion &&
    (schemaVersion === schema || schemaVersion >= 30) && Array.isArray(data) && data.length === count, 'Unsupported recovery archive')
  // Restore old rows against their exact frozen schema, then supply empty additive tables.
  for (const table of tables.slice(count)) data.push({ name: table.name, rows: [] })
  for (const [index, table] of tables.entries()) {
    const columnTypes = fields(table)
    const item = data[index]
    assert(item?.name === table.name && Array.isArray(item.rows), 'Invalid recovery table')
    const keys = new Set()
    const keyOf = scopedKey(table, table.key)
    for (const row of item.rows) {
      assert(Array.isArray(row) && row.length === columnTypes.length, 'Invalid recovery row')
      row.forEach((value, index) => decode(value, columnTypes[index][1]))
      const key = keyOf(row)
      assert(!keys.has(key), 'Recovery archive contains duplicate primary keys')
      keys.add(key)
    }
  }
  validateReferences(data, tables)
  return data
}
async function restoreRows(db, data, tables, operationId) {
  return db.transaction(async tx => {
    for (const [index, table] of tables.entries()) {
      const columns = fields(table)
      assert(!await tx.one('SELECT 1 FROM ' + table.name + ' LIMIT 1'), 'Recovery target contains rows')
      const sql = 'INSERT INTO ' + table.name + ' (' + columns.map(([column]) => column).join(', ') + ') VALUES (' +
        columns.map(() => '?').join(', ') + ')'
      for (const row of data[index].rows) await tx.execute(sql, columns.map(([, type], index) => decode(row[index], type)))
      const count = await tx.one('SELECT COUNT(*) AS total_no FROM ' + table.name)
      assert(Number(count.total_no) === data[index].rows.length, 'Recovery row count mismatch')
    }
    const frozen = await freezePlatformSql(tx, tables.map(table => table.name))
    if (operationId) await completeOfflineTarget(tx, operationId)
    return frozen
  }, { mode: 'write', deadlineMs: 600_000 })
}

export async function runPlatformRecovery(args, { env = process.env, backendDirectory = defaultBackend } = {}) {
  const [command, ...argv] = args
  assert(['backup', 'verify', 'restore', 'reactivate-owner'].includes(command), 'Use backup, verify, restore or reactivate-owner')
  const { values } = parseArgs({ args: argv, options: { offline: { type: 'boolean' }, snapshot: { type: 'string' },
    tenant: { type: 'string' }, owner: { type: 'string' }, file: { type: 'string' }, 'log-only': { type: 'boolean' } } })
  const activate = command === 'reactivate-owner'
  assert(activate ? values.offline && values.tenant && values.owner && !values.snapshot && !values['log-only'] : values.snapshot && (command === 'verify' || values.offline), 'Recovery requires --snapshot and explicit offline confirmation')
  const load = name => import(pathToFileURL(path.join(backendDirectory, name)).href)
  const [database, migrations, accounts] = await Promise.all([load('modules/sql/infrastructure/database.js'),
    load('modules/sql/infrastructure/migrations.js'), load('modules/accounts/infrastructure/accountSchema.js')])
  const versions = values['log-only'] ? [{ version: 27, tables: accounts.accountLogTables }] : migrations.platformMigrations
  const migrate = values['log-only'] ? migrations.migrateLog : migrations.migratePlatform
  const schemaVersion = versions.at(-1).version
  const tables = versions.flatMap(version => version.tables)
  const snapshot = activate ? undefined : path.resolve(values.snapshot)
  if (command === 'verify') {
    const data = readArchive(snapshot, tables, schemaVersion, versions)
    return { ok: true, schemaVersion, tables: data.length, rows: data.reduce((total, item) => total + item.rows.length, 0) }
  }
  const url = database.databaseUrl(env)
  assert((url && !values.file && /^(?:postgres(?:ql)?|mysql):\/\//u.test(url)) || (!url && values.file), 'Specify one isolated database')
  const filename = values.file ? path.resolve(values.file) : ''
  assert(!filename || filename !== snapshot, 'Recovery paths must be distinct')
  const open = file => database.openDatabase(file, url, database.poolSettings(env))
  async function isolated(work) {
    if (!url) return work()
    const lockDb = await open('')
    try { return await offlineDatabaseLock(lockDb, work) } finally { await lockDb.close() }
  }
  if (activate) {
    if (!url) offlineFile(filename)
    return isolated(async () => {
      const db = await open(filename)
      try {
        await migrate(db, 'verify')
        return await db.transaction(async tx => {
          await assertPlatformOffline(tx)
          const args = [values.tenant, values.owner]
          const rows = await tx.query("SELECT u.owner_user_id,b.binding_id FROM platform_users u JOIN identity_bindings b ON " +
            "b.tenant_id=u.tenant_id AND b.owner_user_id=u.owner_user_id AND b.user_id=u.user_id " +
            "WHERE u.tenant_id=? AND u.user_id=? AND u.user_role='owner' AND b.binding_kind='console' AND b.disabled_ms>0",args)
          assert(rows.length === 1, 'Expected one frozen owner')
          const keys = [values.tenant, rows[0].owner_user_id]
          assert(!await tx.one("SELECT 1 FROM identity_bindings WHERE tenant_id=? AND owner_user_id=? AND binding_kind='console' AND disabled_ms=0",keys),
            'Directory has already been reactivated')
          assert(await tx.one("SELECT 1 FROM platform_documents WHERE tenant_id=? AND owner_user_id=? AND document_kind='console_credential' AND document_id=?",
            [...keys, values.owner]), 'Existing credential required')
          assert(await tx.execute('UPDATE identity_bindings SET disabled_ms=0 WHERE tenant_id=? AND owner_user_id=? AND binding_id=? AND disabled_ms>0',
            [...keys,rows[0].binding_id]) === 1, 'Reactivation conflict')
          await tx.execute('UPDATE platform_users SET policy_revision=policy_revision+1,grant_generation=grant_generation+1 WHERE tenant_id=? AND owner_user_id=? AND user_id=?',
            [...keys,values.owner])
          return { ok:true, tenantId:values.tenant, userId:values.owner }
        }, {mode:'write'})
      } finally { await db.close() }
    })
  }
  if (command === 'backup') {
    assert(!existsSync(snapshot), 'Recovery archive already exists')
    if (!url) offlineFile(filename)
    // Opening a local repository may configure journal mode. Operate on a private copy.
    const stage = !url ? mkdtempSync(path.join(path.dirname(snapshot), '.platform-backup-')) : undefined
    const copy = stage ? path.join(stage, 'state.sqlite') : filename
    try {
      if (stage) {
        writeFileSync(copy, readFileSync(filename), { flag: 'wx', mode: 0o600 })
        offlineFile(filename)
      }
      const data = await isolated(async () => {
        const db = await open(copy)
        try {
          await migrate(db, 'verify')
          return await db.transaction(tx => pull(tx, tables), { mode: 'read', deadlineMs: 600_000 })
        } finally { await db.close() }
      })
      const payload = { format: 1, schemaVersion, data }
      const outputStage = stage ?? mkdtempSync(path.join(path.dirname(snapshot), '.platform-backup-'))
      try {
        const temp = path.join(outputStage, 'snapshot.json')
        writeFileSync(temp, JSON.stringify({ checksum: digest(JSON.stringify(payload)), payload }), { flag: 'wx', mode: 0o600, flush: true })
        linkSync(temp, snapshot)
      } finally { if (!stage) rmSync(outputStage, { recursive: true, force: true }) }
      return { ok: true, schemaVersion, tables: data.length, rows: data.reduce((total, item) => total + item.rows.length, 0) }
    } finally { if (stage) rmSync(stage, { recursive: true, force: true }) }
  }
  const data = readArchive(snapshot, tables, schemaVersion, versions)
  assert(url || (!existsSync(filename) && !['-wal', '-shm', '-journal'].some(suffix => existsSync(filename + suffix))), 'Recovery target already exists')
  const stage = !url ? mkdtempSync(path.join(path.dirname(filename), '.platform-restore-')) : undefined
  const destination = stage ? path.join(stage, 'state.sqlite') : filename
  try {
    const frozen = await isolated(async tx => {
      const operationId = url ? digest(JSON.stringify(['recovery', schemaVersion, data])) : undefined
      const completed = operationId ? await claimOfflineTarget(tx, operationId, new Set(tables.map(table => table.name))) : false
      const db = await open(destination)
      try {
        if (!url) assert((await platformTableNames(db)).size === 0, 'Recovery target must be empty')
        await migrate(db, 'apply')
        const counts = completed ? {} : await restoreRows(db, data, tables, operationId)
        await migrate(db, 'verify')
        if (tx) await finishOfflineTarget(tx)
        return counts
      } finally { await db.close() }
    })
    if (stage) {
      offlineFile(destination)
      linkSync(destination, filename)
    }
    return { ok: true, schemaVersion, tables: data.length, frozen }
  } finally { if (stage) rmSync(stage, { recursive: true, force: true }) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await runPlatformRecovery(process.argv.slice(2)))) }
  catch { console.error('Platform recovery failed. Check offline state, target isolation, archive integrity and schema.'); process.exitCode = 1 }
}
