import type { DataScope, SqlExecutor, SqlValue } from '../../../contracts/persistence.js'

export const scopeFilter = 'tenant_id=? AND owner_user_id=?'
export const scopeKey = (scope: DataScope) => [scope.tenantId, scope.ownerUserId] as const
export const scopeValues = (scope: DataScope) => [...scopeKey(scope), scope.actorUserId] as const

export function checkId(value: string) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() ||
      Array.from(value).length > 128 || /[\u0000-\u001f\ud800-\udfff]/u.test(value)) {
    throw new RangeError('Invalid account identifier')
  }
}

export function checkUnits(value: number, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new RangeError('Invalid account units or timestamp')
}

export function upsert(tx: SqlExecutor, table: string, columns: readonly string[], keys: readonly string[],
  values: readonly SqlValue[], update: readonly string[] = []) {
  const suffix = tx.dialect === 'mysql'
    ? ' ON DUPLICATE KEY UPDATE ' + (update.length
      ? update.map(column => column + '=VALUES(' + column + ')').join(',')
      : keys[0] + '=' + keys[0])
    : ' ON CONFLICT (' + keys.join(',') + ') ' + (update.length
      ? 'DO UPDATE SET ' + update.map(column => column + '=excluded.' + column).join(',')
      : 'DO NOTHING')
  return tx.execute('INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES (' +
    columns.map(() => '?').join(',') + ')' + suffix, values)
}

const scopeColumns = ['tenant_id', 'owner_user_id']

export function put(tx: SqlExecutor, table: string, scope: DataScope, keys: Record<string, SqlValue>,
  fields: Record<string, SqlValue>, update: readonly string[] = ['actor_user_id', ...Object.keys(fields)]) {
  return upsert(tx, table, [...scopeColumns, 'actor_user_id', ...Object.keys(keys), ...Object.keys(fields)],
    [...scopeColumns, ...Object.keys(keys)], [...scopeValues(scope), ...Object.values(keys), ...Object.values(fields)], update)
}

export async function lockScope(tx: SqlExecutor, scope: DataScope) {
  for (const value of scopeValues(scope)) checkId(value)
  await put(tx, 'account_scope_lock', scope, { lock_id: 'ledger' }, {}, ['actor_user_id'])
}
