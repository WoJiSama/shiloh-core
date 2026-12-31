import { createHash } from 'node:crypto'
import type { DataScope, SqlDatabase, SqlExecutor, SqlValue, TableSpec } from '../../../contracts/persistence.js'
import type { UnifiedScopeKey } from '../../../../plugin-sdk/contracts/unifiedScope.js'
import { assertValidUnifiedScopeKey, serializeUnifiedScopeKey } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

const recordFields = { record_id: 'id', agent_id: 'id', scene_id: 'id', event_ms: 'int', record_state: 'id', payload_json: 'text' } as const
export const tables = {
  sessions: 'p3_memory_sessions',
  messages: 'p3_memory_messages',
  entries: 'p3_memory_entries',
  rules: 'p3_memory_rules',
  generations: 'p3_memory_generations',
  commitments: 'p3_memory_commitments',
  reconciliations: 'p3_memory_reconciliations',
  vibes: 'p3_memory_vibes',
  inner: 'p3_memory_inner',
  imports: 'p3_memory_imports',
} as const
type RecordTable = typeof tables[keyof typeof tables]
export const postings = 'p3_memory_postings'
const guard = 'p3_memory_guard'
// Keep the v28 migration table order immutable so existing SQL ledgers keep matching checksums
// even after legacy loop/journal runtime code has been retired.
const v28MemoryTableNames = [
  tables.sessions,
  tables.messages,
  tables.entries,
  tables.rules,
  tables.generations,
  tables.commitments,
  tables.reconciliations,
  'p3_memory_loops',
  'p3_memory_journal',
  tables.vibes,
  tables.inner,
  tables.imports,
] as const
export const memoryTables: readonly TableSpec[] = [
  ...v28MemoryTableNames.map(name => ({
    name, fields: recordFields, key: ['record_id'],
    indexes: [['agent_id', 'scene_id', 'event_ms'], ['record_state', 'event_ms']],
  })),
  { name: postings, fields: { term_id: 'id', record_id: 'id', frequency_no: 'int' },
    key: ['term_id', 'record_id'], indexes: [['record_id']] },
  { name: guard, fields: { guard_id: 'id' }, key: ['guard_id'] },
]

export const scoped = 'tenant_id = ? AND owner_user_id = ?'
export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}
export function key(...parts: string[]): string {
  return digest(JSON.stringify(parts))
}
export function validateId(value: string): void {
  if (typeof value !== 'string' || !value.trim() || [...value].length > 128 || value.includes('\0')) {
    throw new TypeError('Invalid memory identifier')
  }
}
export function limit(value: number | undefined, fallback: number, max = 100): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, Math.min(max, Math.trunc(value)))
}
export interface RecordRow<T> { readonly id: string; readonly value: T }
export function createContext(db: SqlDatabase, identity: DataScope, authorizeWrite?: (sql: SqlExecutor) => Promise<void>) {
  const partition = [identity.tenantId, identity.ownerUserId] as const
  const bindings = [...partition, identity.actorUserId] as const
  bindings.forEach(validateId)

  function scene(input: UnifiedScopeKey) {
    const scope = assertValidUnifiedScopeKey(input)
    if (scope.ownerUserId !== undefined && scope.ownerUserId !== partition[1]) throw new Error('Memory scope owner mismatch')
    const scopeKey = serializeUnifiedScopeKey(scope)
    // agentId is hashed in SQL so older 160-character SDK scene identifiers remain supported.
    return { scope, scopeKey, sceneId: digest(scopeKey), agentId: digest(scope.agentId) }
  }
  async function rows<T>(sql: SqlExecutor, table: RecordTable, filter = '', args: readonly SqlValue[] = []): Promise<RecordRow<T>[]> {
    const found = await sql.query<{ record_id: string; payload_json: string }>(
      'SELECT record_id, payload_json FROM ' + table + ' WHERE ' + scoped + filter, [...partition, ...args])
    return found.map(row => ({ id: row.record_id, value: JSON.parse(row.payload_json) as T }))
  }
  async function get<T>(sql: SqlExecutor, table: RecordTable, id: string): Promise<T | null> {
    return (await rows<T>(sql, table, ' AND record_id = ?', [id]))[0]?.value ?? null
  }
  async function put<T>(sql: SqlExecutor, table: RecordTable, id: string, value: T, index: {
    agentId?: string; scopeKey?: string; at?: number; state?: string
  } = {}): Promise<void> {
    validateId(id)
    const payload = [index.agentId === undefined ? '' : digest(index.agentId),
      index.scopeKey === undefined ? '' : digest(index.scopeKey), index.at ?? 0, index.state ?? '', JSON.stringify(value)]
    const fields = 'agent_id, scene_id, event_ms, record_state, payload_json'
    // The owner guard is held for this entire transaction, including all read-modify-write operations.
    if (await get(sql, table, id) !== null) {
      await sql.execute('UPDATE ' + table + ' SET actor_user_id = ?, ' +
        fields.split(', ').map(field => field + ' = ?').join(', ') + ' WHERE ' + scoped + ' AND record_id = ?',
      [bindings[2], ...payload, ...partition, id])
    } else {
      await sql.execute('INSERT INTO ' + table + ' (tenant_id, owner_user_id, actor_user_id, record_id, ' +
        fields + ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [...bindings, id, ...payload])
    }
  }
  async function remove(sql: SqlExecutor, table: RecordTable, id: string): Promise<number> {
    return sql.execute('DELETE FROM ' + table + ' WHERE ' + scoped + ' AND record_id = ?', [...partition, id])
  }
  async function lock(sql: SqlExecutor) {
    const start = 'INSERT INTO ' + guard + ' (tenant_id, owner_user_id, actor_user_id, guard_id) VALUES (?, ?, ?, ?)'
    const conflict = sql.dialect === 'mysql' ? ' ON DUPLICATE KEY UPDATE guard_id = guard_id'
      : ' ON CONFLICT (tenant_id, owner_user_id, guard_id) DO UPDATE SET guard_id = excluded.guard_id'
    await sql.execute(start + conflict, [...bindings, 'memory'])
  }
  const write = <T>(work: (sql: SqlExecutor) => Promise<T>, authorize?: (sql: SqlExecutor) => Promise<void>) => db.transaction(async sql => {
    await authorize?.(sql)
    await authorizeWrite?.(sql)
    await lock(sql)
    const result = await work(sql)
    await authorizeWrite?.(sql)
    return result
  }, { mode: 'write' })
  const read = <T>(work: (sql: SqlExecutor) => Promise<T>) => db.transaction(work, { mode: 'read' })
  const ruleId = (agentId: string, subjectId: string, scopeKey: string | null) => key(agentId, subjectId, scopeKey ?? '')
  const generation = async (sql: SqlExecutor, agentId: string) => await get<number>(sql, tables.generations, digest(agentId)) ?? 0
  async function checkGeneration(sql: SqlExecutor, agentId: string, expected?: number) {
    if (expected !== undefined && expected !== await generation(sql, agentId)) throw new Error('Memory deletion generation changed')
  }
  async function advanceGeneration(sql: SqlExecutor, agentId: string) {
    const next = (await generation(sql, agentId)) + 1
    await put(sql, tables.generations, digest(agentId), next, { agentId })
  }
  return { db, scene, partition, bindings, rows, get, put, remove, write, read, ruleId, generation, checkGeneration, advanceGeneration }
}
export type MemoryContext = ReturnType<typeof createContext>
