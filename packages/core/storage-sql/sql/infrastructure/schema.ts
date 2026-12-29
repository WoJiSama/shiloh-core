import { createHash } from 'node:crypto'
import type { SqlDialect, SqlExecutor, TableSpec } from '../../../contracts/persistence.js'
import type { Database } from './database.js'

export const identityTables: readonly TableSpec[] = [
  { name: 'platform_users', fields: { user_id: 'id', user_role: 'id', policy_revision: 'int', grant_generation: 'int' }, key: ['user_id'] },
  { name: 'identity_bindings', fields: { binding_id: 'id', user_id: 'id', binding_kind: 'id', disabled_ms: 'int' }, key: ['binding_id'] },
  { name: 'collaborator_grants', fields: { grant_id: 'id', user_id: 'id', permissions_json: 'text', expires_ms: 'int', revoked_ms: 'int' }, key: ['grant_id'] },
  { name: 'resource_acl', fields: { resource_kind: 'id', resource_id: 'id', user_id: 'id', permissions_json: 'text', revision_no: 'int' },
    key: ['resource_kind', 'resource_id', 'user_id'] },
  { name: 'platform_documents', fields: { document_kind: 'id', document_id: 'id', revision_no: 'int', payload_json: 'text', updated_ms: 'int' }, key: ['document_kind', 'document_id'] },
]
const reserved = new Set(('access action add all alter analyze and as asc authorization before between bigint binary blob both by call ' +
  'cascade case cast change char check collate column commit condition connection constraint create cross current current_date current_time ' +
  'current_timestamp current_user cursor database date default delete desc describe distinct do drop each else end escape except exists explain ' +
  'false fetch first float for foreign from full function generated grant group having if ignore in index inner insert int integer interval into ' +
  'is join key keys last lateral left like limit local lock long match natural new no not null numeric of offset old on only or order outer over ' +
  'partition password primary procedure public range read recursive references release rename repeat replace restrict return returning revoke right ' +
  'role rollback row rows schema select session set show smallint start table text then time timestamp to transaction trigger true union unique ' +
  'update use user using value values varchar version view when where window with write').split(' '))
function identifier(value: string) {
  if (!/^[a-z][a-z0-9_]{0,54}$/.test(value) || reserved.has(value)) throw new Error('Unsafe schema identifier: ' + value)
  return value
}
const scope = { tenant_id: 'id', owner_user_id: 'id', actor_user_id: 'id' } as const
function describe(spec: TableSpec, dialect: SqlDialect) {
  const mysql = dialect === 'mysql', pg = dialect === 'postgres'
  const name = identifier(spec.name)
  const types = { id: mysql ? 'VARCHAR(128)' : pg ? 'VARCHAR(128) COLLATE "C"' : 'TEXT',
    int: mysql || pg ? 'BIGINT' : 'INTEGER', text: mysql ? 'LONGTEXT' : 'TEXT',
    bytes: mysql ? 'LONGBLOB' : pg ? 'BYTEA' : 'BLOB', real: mysql ? 'DOUBLE' : pg ? 'DOUBLE PRECISION' : 'REAL' }
  if (Object.keys(spec.fields).some(k => k in scope) || !spec.key.length) throw new Error('Invalid scoped schema')
  const fields: TableSpec['fields'] = { ...scope, ...spec.fields }
  const columns = Object.entries(fields).map(([k, t]) => identifier(k) + ' ' + types[t] + ' NOT NULL')
  const index = (keys: readonly string[]) => {
    const names = ['tenant_id', 'owner_user_id', ...keys]
    if (names.some(k => !['int', 'id'].includes(fields[k] ?? '')) ||
      names.reduce((n, k) => n + (fields[k] === 'id' ? 512 : 8), 0) > 3072 || new Set(names).size !== names.length) {
      throw new Error('Invalid or oversized SQL index in ' + name)
    }
    return names.join(',')
  }
  const primary = index(spec.key)
  const ddl = 'CREATE TABLE IF NOT EXISTS ' + name + ' (' + [...columns, 'PRIMARY KEY (' + primary + ')'].join(', ') + ')' +
    (mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : pg ? '' : ' STRICT')
  const indexes = (spec.indexes ?? []).map((keys, i) => ({ name: 'idx_' + name + '_' + i, columns: index(keys) }))
  return { name, ddl, indexes, primary, fields, types }
}

async function tableExists(tx: SqlExecutor, name: string) {
  return !!await tx.one(tx.dialect === 'sqlite' ? "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?" :
    'SELECT 1 FROM information_schema.tables WHERE table_schema=' +
      (tx.dialect === 'postgres' ? 'current_schema()' : 'DATABASE()') + ' AND table_name=?', [name])
}
async function indexColumns(tx: SqlExecutor, table: string, name: string) {
  const rows = await tx.query<{ col: string }>(tx.dialect === 'sqlite' ?
    'SELECT name AS col FROM pragma_index_info(?) ORDER BY seqno' : tx.dialect === 'mysql' ?
    'SELECT COLUMN_NAME AS col FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=? AND index_name=? ORDER BY seq_in_index' :
    'SELECT a.attname AS col FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid ' +
    'JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(num,ord) ON TRUE JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num ' +
    'WHERE i.indrelid=to_regclass(?) AND c.relname=? ORDER BY k.ord', tx.dialect === 'sqlite' ? [name] : [table, name])
  return rows.map(r => r.col).join(',')
}
async function inspect(tx: SqlExecutor, table: ReturnType<typeof describe>, apply: boolean) {
  const { name, fields, primary, ddl, indexes, types } = table
  const local = tx.dialect === 'sqlite', mysql = tx.dialect === 'mysql'
  if (apply) await tx.execute(ddl)
  const actual = await tx.query<{ col: string; typ: string; required_col: number; pk_pos: number; width: number; collation_id: string }>(
    local ? 'SELECT name AS col, type AS typ, "notnull" AS required_col, pk AS pk_pos, 0 AS width, NULL AS collation_id FROM pragma_table_info(?)' :
    "SELECT column_name AS col, data_type AS typ, CASE WHEN is_nullable='NO' THEN 1 ELSE 0 END AS required_col, " +
    '0 AS pk_pos, character_maximum_length AS width, collation_name AS collation_id FROM information_schema.columns WHERE table_schema=' +
    (mysql ? 'DATABASE()' : 'current_schema()') + ' AND table_name=? ORDER BY ordinal_position', [name])
  const actualKey = local ? actual.filter(c => c.pk_pos).sort((a,b) => a.pk_pos - b.pk_pos).map(c => c.col).join(',') :
    await indexColumns(tx, name, mysql ? 'PRIMARY' : name + '_pkey')
  if (actualKey !== primary || actual.length !== Object.keys(fields).length || actual.some(c => {
    const f = fields[c.col]
    if (!f || !Number(c.required_col)) return true
    if (!local && f === 'id') return !['character varying', 'varchar'].includes(c.typ) || Number(c.width) !== 128 ||
      c.collation_id !== (mysql ? 'utf8mb4_0900_bin' : 'C')
    return c.typ.toUpperCase() !== types[f]
  })) throw new Error('Schema mismatch: ' + name)
  for (const idx of indexes) {
    if (apply && !await indexColumns(tx, name, idx.name)) {
      await tx.execute('CREATE INDEX ' + idx.name + ' ON ' + name + ' (' + idx.columns + ')')
    }
    if (await indexColumns(tx, name, idx.name) !== idx.columns) throw new Error('Index mismatch: ' + idx.name)
  }
}

export interface Migration { version: number; tables: readonly TableSpec[] }
export type Mode = 'plan' | 'apply' | 'verify'
export async function migrate(db: Database, mode: Mode, migrations: readonly Migration[] = [{ version: 27, tables: identityTables }]) {
  if (!['plan', 'apply', 'verify'].includes(mode)) throw new Error('Invalid migration mode')
  const mysql = db.dialect === 'mysql'
  const plans = migrations.map(({ version, tables }, i) => {
    if (version !== 27 + i) throw new Error('Non-contiguous migration')
    const specs = tables.map(t => describe(t, db.dialect))
    return { version, specs, checksum: createHash('sha256').update(JSON.stringify(specs)).digest('hex') }
  })
  return db.exclusive(async tx => {
    const lock = 'shiloh-schema-v27'
    if (mysql && Number((await tx.one('SELECT GET_LOCK(?,10) AS acquired', [lock]))?.acquired) !== 1) throw new Error('Migration locked')
    try {
      if (tx.dialect === 'postgres') await tx.query('SELECT pg_advisory_xact_lock(1397246275,27)')
      const ledger = 'shiloh_schema_versions'
      if (mode === 'apply') await tx.execute('CREATE TABLE IF NOT EXISTS ' + ledger +
        ' (schema_no INTEGER PRIMARY KEY, digest_hex VARCHAR(64) NOT NULL, applied_ms BIGINT NOT NULL)' +
        (mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : ''))
      const prior = await tableExists(tx, ledger)
        ? await tx.query<{ schema_no: number; digest_hex: string }>('SELECT schema_no,digest_hex FROM ' + ledger + ' ORDER BY schema_no') : []
      if (prior.length > plans.length || prior.some((r,i) => Number(r.schema_no) !== plans[i]?.version ||
        r.digest_hex !== plans[i]?.checksum)) throw new Error('Unknown schema or migration checksum mismatch')
      const pending = plans.slice(prior.length).map(p => p.version)
      if (mode === 'verify' && pending.length) throw new Error('Pending SQL migrations: ' + pending.join(','))
      for (const [i, plan] of plans.entries()) {
        const create = i >= prior.length
        if (create && mode === 'plan') continue
        // DDL on MySQL implicitly commits. Recheck every physical column and index before recording completion.
        for (const table of plan.specs) await inspect(tx, table, create)
        if (create) await tx.execute('INSERT INTO shiloh_schema_versions (schema_no,digest_hex,applied_ms) VALUES (?,?,?)',
          [plan.version, plan.checksum, Date.now()])
      }
      return { dialect: db.dialect, mode, pending, latest: plans.at(-1)?.version }
    } finally { if (mysql) await tx.query('SELECT RELEASE_LOCK(?)', [lock]) }
  }, { deadlineMs: 120000, mode: mode === 'apply' ? 'write' : 'read' }, !mysql)
}
