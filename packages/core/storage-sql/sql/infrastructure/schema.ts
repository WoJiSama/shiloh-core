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
function statusLiteral(value: string) {
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,127}$/.test(value)) throw new Error('Invalid SQL predicate literal')
  return "'" + value + "'"
}

function describeGuards(spec: TableSpec, dialect: SqlDialect, fields: TableSpec['fields']) {
  const immutable = spec.immutableColumns ?? []
  if (new Set(immutable).size !== immutable.length || immutable.some(column => !Object.hasOwn(fields, column))) {
    throw new Error('Invalid immutable columns: ' + spec.name)
  }
  const events = [...(immutable.length || spec.appendOnly ? ['UPDATE', 'DELETE'] as const : [])]
  return events.map(event => {
    const name = identifier(spec.name + (event === 'UPDATE' ? '_bu' : '_bd'))
    const fn = dialect === 'postgres' ? identifier(name + '_fn') : undefined
    const conditional = event === 'UPDATE' && !spec.appendOnly
    const condition = conditional ? immutable.map(column => {
      const old = 'OLD.' + column, next = 'NEW.' + column
      return dialect === 'mysql' ? 'NOT (' + old + ' <=> ' + next + ')' :
        old + (dialect === 'sqlite' ? ' IS NOT ' : ' IS DISTINCT FROM ') + next
    }).join(' OR ') : ''
    const message = "'Protected business task mutation'"
    const head = 'CREATE TRIGGER ' + name + ' BEFORE ' + event + ' ON ' + spec.name + ' FOR EACH ROW'
    if (dialect === 'sqlite') {
      return { name, event, ddl: head + (condition ? ' WHEN ' + condition : '') + ' BEGIN SELECT RAISE(ABORT, ' + message + '); END' }
    }
    const raise = dialect === 'mysql' ? "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = " + message :
      "RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = " + message
    const body = 'BEGIN ' + (condition ? 'IF ' + condition + ' THEN ' + raise + '; END IF;' +
      (dialect === 'postgres' ? ' RETURN NEW;' : '') : raise + ';') + ' END'
    if (dialect === 'mysql') return { name, event, body, ddl: head + ' ' + body }
    const functionBody = body + ';'
    return { name, event, body: functionBody, fn, functionDdl: 'CREATE FUNCTION ' + fn +
      '() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$' + functionBody + '$$',
      ddl: head + ' EXECUTE FUNCTION ' + fn + '()' }
  })
}

/** Pure descriptor used by the migrator and offline cross-dialect verification. */
export function describeTable(spec: TableSpec, dialect: SqlDialect) {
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
  const foreignKeys = spec.foreignKeys?.map((fk, i) => {
    if (fk.columns.length !== fk.references.length || !fk.columns.length) throw new Error('Invalid foreign key: ' + name)
    return { name: identifier('fk_' + name + '_' + i), columns: index(fk.columns), table: identifier(fk.table),
      references: ['tenant_id', 'owner_user_id', ...fk.references.map(identifier)].join(',') }
  })
  const ddl = 'CREATE TABLE IF NOT EXISTS ' + name + ' (' + [...columns, 'PRIMARY KEY (' + primary + ')',
    ...(foreignKeys ?? []).map(fk => 'CONSTRAINT ' + fk.name + ' FOREIGN KEY (' + fk.columns + ') REFERENCES ' +
      fk.table + ' (' + fk.references + ') ON DELETE RESTRICT')].join(', ') + ')' +
    (mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : pg ? '' : ' STRICT')
  const indexes = (spec.indexes ?? []).map((keys, i) => ({ name: 'idx_' + name + '_' + i, columns: index(keys) }))
  const uniqueIndexes = spec.uniqueIndexes?.map(({ columns: keys, whereIn }, i) => {
    const indexName = identifier('uq_' + name + '_' + i), indexed = index(keys)
    if (whereIn && (fields[whereIn.column] !== 'id' || !whereIn.values.length ||
      new Set(whereIn.values).size !== whereIn.values.length)) throw new Error('Invalid index predicate: ' + indexName)
    const predicate = whereIn && (pg ? postgresPredicate(whereIn) :
      identifier(whereIn.column) + ' IN (' + whereIn.values.map(statusLiteral).join(',') + ')')
    const expression = mysql && predicate ? 'CASE WHEN ' + predicate + ' THEN 1 ELSE NULL END' : undefined
    return { name: indexName, columns: indexed, whereIn, expression, ddl: 'CREATE UNIQUE INDEX ' + indexName + ' ON ' + name +
      ' (' + indexed + (expression ? ', (' + expression + ')' : '') + ')' + (!mysql && predicate ? ' WHERE ' + predicate : '') }
  })
  const guards = describeGuards(spec, dialect, fields)
  // Optional extensions must be absent from the descriptors of recorded versions.
  return { name, ddl, indexes, primary, fields, types, ...(uniqueIndexes && { uniqueIndexes }),
    ...(foreignKeys && { foreignKeys }), ...(guards.length && { guards }) }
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

type Descriptor = ReturnType<typeof describeTable>
type UniqueIndex = NonNullable<Descriptor['uniqueIndexes']>[number]

function postgresPredicate(where: NonNullable<NonNullable<TableSpec['uniqueIndexes']>[number]['whereIn']>) {
  return '((' + identifier(where.column) + ')::text = ANY (ARRAY[' +
    where.values.map(value => statusLiteral(value) + '::text').join(', ') + ']))'
}

function sqlText(value: string | undefined) {
  return value?.trim().replace(/\s+/g, ' ')
}

function mysqlCase(value: string | undefined) {
  return value?.match(/'[^']*'|[a-zA-Z0-9_]+|[^\s()`]/g)?.filter(token => token !== '_utf8mb4')
    .map(token => token.startsWith("'") ? token : token.toLowerCase()).join(' ')
}

async function inspectUnique(tx: SqlExecutor, table: string, idx: UniqueIndex, apply: boolean) {
  const sqlite = tx.dialect === 'sqlite', mysql = tx.dialect === 'mysql'
  const lookup = () => tx.one<{ unique_flag: number; predicate: string | null; sql?: string; key_count?: number }>(sqlite ?
    'SELECT l."unique" AS unique_flag, l.partial AS predicate, m.sql FROM pragma_index_list(?) l ' +
    'JOIN sqlite_master m ON m.type=\'index\' AND m.name=l.name WHERE l.name=?' : mysql ?
    'SELECT 1-NON_UNIQUE AS unique_flag, EXPRESSION AS predicate FROM information_schema.statistics ' +
    'WHERE table_schema=DATABASE() AND table_name=? AND index_name=? ORDER BY seq_in_index DESC LIMIT 1' :
    'SELECT i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AS unique_flag, ' +
    'i.indnatts AS key_count, pg_get_expr(i.indpred,i.indrelid) AS predicate FROM pg_index i ' +
    'JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid=to_regclass(?) AND c.relname=?', [table, idx.name])
  let existing = await lookup()
  if (!existing && apply) {
    await tx.execute(idx.ddl)
    existing = await lookup()
  }
  if (!existing || !Number(existing.unique_flag)) throw new Error('Unique index mismatch: ' + idx.name)
  let matches: boolean
  if (sqlite) {
    matches = Number(existing.predicate) === Number(!!idx.whereIn) && sqlText(existing.sql) === sqlText(idx.ddl)
  } else if (mysql) {
    const actual = await tx.query<{ col: string | null; expr: string | null; prefix_len: number | null; visible: string }>(
      'SELECT COLUMN_NAME AS col, EXPRESSION AS expr, SUB_PART AS prefix_len, IS_VISIBLE AS visible FROM information_schema.statistics ' +
      'WHERE table_schema=DATABASE() AND table_name=? AND index_name=? ORDER BY seq_in_index', [table, idx.name])
    const columns = idx.columns.split(',')
    const expected = mysqlCase(idx.expression)
    const expression = mysqlCase(actual.at(-1)?.expr ?? undefined)
    matches = actual.length === columns.length + Number(!!expected) && expression === expected &&
      actual.every((part, i) => part.prefix_len === null && part.visible === 'YES' &&
        (i < columns.length ? part.col === columns[i] && part.expr === null : part.col === null))
  } else {
    const predicate = idx.whereIn ? postgresPredicate(idx.whereIn) : null
    matches = Number(existing.key_count) === idx.columns.split(',').length && existing.predicate === predicate
  }
  if (!matches || !mysql && await indexColumns(tx, table, idx.name) !== idx.columns) {
    throw new Error('Unique index mismatch: ' + idx.name)
  }
}

async function inspectForeignKeys(tx: SqlExecutor, table: Descriptor) {
  const sqlite = tx.dialect === 'sqlite', mysql = tx.dialect === 'mysql'
  const rows = await tx.query<{ fk_name: string | number; target_table: string; source_col: string; target_col: string;
    on_delete: string; on_update: string; valid_fk: number }>(sqlite ?
    'SELECT id AS fk_name, "table" AS target_table, "from" AS source_col, "to" AS target_col, ' +
    'on_delete, on_update, CASE WHEN match=\'NONE\' THEN 1 ELSE 0 END AS valid_fk FROM pragma_foreign_key_list(?) ORDER BY id,seq' :
    mysql ? 'SELECT k.constraint_name AS fk_name, k.referenced_table_name AS target_table, k.column_name AS source_col, ' +
    'k.referenced_column_name AS target_col, r.delete_rule AS on_delete, r.update_rule AS on_update, ' +
    'k.referenced_table_schema=DATABASE() AS valid_fk FROM information_schema.key_column_usage k ' +
    'JOIN information_schema.referential_constraints r ON r.constraint_schema=k.constraint_schema AND ' +
    'r.constraint_name=k.constraint_name AND r.table_name=k.table_name WHERE k.table_schema=DATABASE() AND k.table_name=? ' +
    'ORDER BY k.constraint_name,k.ordinal_position' :
    'SELECT c.conname AS fk_name, t.relname AS target_table, a.attname AS source_col, b.attname AS target_col, ' +
    'c.confdeltype AS on_delete, c.confupdtype AS on_update, (n.nspname=current_schema() AND c.convalidated AND ' +
    "NOT c.condeferrable AND c.confmatchtype='s' AND NOT EXISTS (SELECT 1 FROM pg_trigger f " +
    "WHERE f.tgconstraint=c.oid AND f.tgenabled NOT IN ('O','A'))) AS valid_fk FROM pg_constraint c JOIN pg_class t ON t.oid=c.confrelid " +
    'JOIN pg_namespace n ON n.oid=t.relnamespace JOIN LATERAL unnest(c.conkey,c.confkey) WITH ORDINALITY AS k(src,dst,pos) ON TRUE ' +
    'JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.src JOIN pg_attribute b ON b.attrelid=c.confrelid AND b.attnum=k.dst ' +
    "WHERE c.contype='f' AND c.conrelid=to_regclass(?) ORDER BY c.conname,k.pos", [table.name])
  const groups = new Map<string | number, typeof rows>()
  for (const row of rows) {
    const group = groups.get(row.fk_name) ?? []
    group.push(row)
    groups.set(row.fk_name, group)
  }
  const expected = table.foreignKeys ?? []
  if (groups.size !== expected.length || expected.some(fk => {
    const candidates = sqlite ? [...groups.values()] : [groups.get(fk.name) ?? []]
    return !candidates.some(group => group.length && group.map(row => row.source_col).join(',') === fk.columns &&
      group.map(row => row.target_col).join(',') === fk.references && group.every(row => row.target_table === fk.table &&
        Number(row.valid_fk) === 1 && row.on_delete === (sqlite || mysql ? 'RESTRICT' : 'r') &&
        (sqlite ? row.on_update === 'NO ACTION' : mysql ? ['NO ACTION', 'RESTRICT'].includes(row.on_update) : row.on_update === 'a')))
  })) throw new Error('Foreign key mismatch: ' + table.name)
}

async function inspectGuards(tx: SqlExecutor, table: Descriptor, apply: boolean) {
  const sqlite = tx.dialect === 'sqlite', mysql = tx.dialect === 'mysql'
  const lookup = () => tx.query<{ name: string; event: string; timing: string; body: string; enabled: string;
    trigger_type: number; has_filter: boolean; fn: string; function_ok: boolean }>(sqlite ?
    "SELECT name, sql AS body FROM sqlite_master WHERE type='trigger' AND tbl_name=?" : mysql ?
    'SELECT trigger_name AS name, event_manipulation AS event, action_timing AS timing, action_statement AS body ' +
    'FROM information_schema.triggers WHERE event_object_schema=DATABASE() AND event_object_table=?' :
    'SELECT t.tgname AS name, t.tgenabled AS enabled, t.tgtype AS trigger_type, ' +
    '(t.tgqual IS NOT NULL OR t.tgnargs<>0 OR t.tgattr<>\'\'::int2vector OR t.tgconstraint<>0) AS has_filter, ' +
    'p.proname AS fn, p.prosrc AS body, (n.nspname=current_schema() AND l.lanname=\'plpgsql\' AND ' +
    "p.prorettype='trigger'::regtype AND p.provolatile='v' AND NOT p.prosecdef AND NOT p.proisstrict AND " +
    "p.proconfig=ARRAY['search_path=pg_catalog']) AS function_ok FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid " +
    'JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang ' +
    'WHERE t.tgrelid=to_regclass(?) AND NOT t.tgisinternal', [table.name])
  let actual = await lookup()
  if (apply) {
    for (const guard of table.guards ?? []) {
      if (actual.some(row => row.name === guard.name)) continue
      if (guard.functionDdl) await tx.execute(guard.functionDdl)
      await tx.execute(guard.ddl)
    }
    actual = await lookup()
  }
  const guards = table.guards ?? []
  if (actual.length !== guards.length || guards.some(guard => {
    const row = actual.find(entry => entry.name === guard.name)
    if (!row || sqlText(row.body) !== sqlText(sqlite ? guard.ddl : guard.body)) return true
    if (sqlite) return false
    if (mysql) return row.timing !== 'BEFORE' || row.event !== guard.event
    return row.enabled !== 'O' || Number(row.trigger_type) !== (guard.event === 'UPDATE' ? 19 : 11) ||
      row.has_filter || row.fn !== guard.fn || !row.function_ok
  })) throw new Error('Trigger mismatch: ' + table.name)
}

async function inspect(tx: SqlExecutor, table: Descriptor, apply: boolean, strict: boolean) {
  const { name, fields, primary, ddl, indexes, types } = table
  const local = tx.dialect === 'sqlite', mysql = tx.dialect === 'mysql'
  if (apply) await tx.execute(ddl)
  if (strict && local && !await tx.one("SELECT 1 FROM pragma_table_list WHERE schema='main' AND name=? AND strict=1", [name])) {
    throw new Error('Schema mismatch: ' + name)
  }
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
  for (const idx of table.uniqueIndexes ?? []) await inspectUnique(tx, name, idx, apply)
  if (table.foreignKeys) await inspectForeignKeys(tx, table)
  if (table.guards) await inspectGuards(tx, table, apply)
}

export interface Migration { version: number; tables: readonly TableSpec[] }
export type Mode = 'plan' | 'apply' | 'verify'
export async function migrate(db: Database, mode: Mode, migrations: readonly Migration[] = [{ version: 27, tables: identityTables }]) {
  if (!['plan', 'apply', 'verify'].includes(mode)) throw new Error('Invalid migration mode')
  const mysql = db.dialect === 'mysql'
  const plans = migrations.map(({ version, tables }, i) => {
    if (version !== 27 + i) throw new Error('Non-contiguous migration')
    const specs = tables.map(t => describeTable(t, db.dialect))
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
        if (tx.dialect === 'sqlite' && plan.version >= 35) {
          const settings = await tx.one('SELECT foreign_keys, recursive_triggers, trusted_schema ' +
            'FROM pragma_foreign_keys(), pragma_recursive_triggers(), pragma_trusted_schema()')
          if (settings?.foreign_keys !== 1 || settings.recursive_triggers !== 1 || settings.trusted_schema !== 0) {
            throw new Error('SQLite schema protections unavailable')
          }
        }
        // DDL on MySQL implicitly commits. Recheck every physical column and index before recording completion.
        for (const table of plan.specs) await inspect(tx, table, create, plan.version >= 35)
        if (create) await tx.execute('INSERT INTO shiloh_schema_versions (schema_no,digest_hex,applied_ms) VALUES (?,?,?)',
          [plan.version, plan.checksum, Date.now()])
      }
      return { dialect: db.dialect, mode, pending, latest: plans.at(-1)?.version }
    } finally { if (mysql) await tx.query('SELECT RELEASE_LOCK(?)', [lock]) }
  }, { deadlineMs: 120000, mode: mode === 'apply' ? 'write' : 'read' }, !mysql)
}
