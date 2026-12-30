import { randomUUID } from 'node:crypto'
import type { DataScope, SqlDatabase, SqlExecutor, SqlValue, TableSpec } from '../../../contracts/persistence.js'

const scopeSql = 'tenant_id=? AND owner_user_id=?'

export const hostTables = [
  { name: 'sql_platform_host', key: ['host_id'], fields: {
    host_id: 'id', lease_token: 'id', expires_at: 'int', generation_no: 'int',
  } },
] as const satisfies readonly TableSpec[]

export interface HostFence {
  readonly hostScope?: DataScope
  readonly hostId: string
  readonly token: string
  readonly generation: number
}
export interface HostLease extends HostFence {
  readonly expiresAt: number
}

export function id(value: string): string {
  if (typeof value !== 'string' || !value || value.trim() !== value ||
      [...value].length > 128 || value.includes('\0')) throw new Error('Invalid scoped ID')
  return value
}

export function scoped(input: Pick<DataScope, 'tenantId' | 'ownerUserId'>): [string, string] {
  return [id(input.tenantId), id(input.ownerUserId)]
}

export function int(value: number, minimum = 0): number {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error('Invalid execution integer')
  return value
}

/** Seed a primary key atomically. Every subsequent mutation locks or updates that same key. */
export async function seed(tx: SqlExecutor, table: string, columns: string[], keys: string[], values: SqlValue[]) {
  const conflict = tx.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE ' + keys[0] + '=' + keys[0] :
    'ON CONFLICT (' + keys.join(',') + ') DO NOTHING'
  await tx.execute('INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES (' +
    values.map(() => '?').join(',') + ') ' + conflict, values)
}

export async function requireHost(tx: SqlExecutor, scope: DataScope, fence: HostFence, now: number) {
  const host=fence.hostScope??scope
  if (host.tenantId!==scope.tenantId) throw new Error('Invalid host tenant')
  const row = await tx.one('SELECT host_id FROM sql_platform_host WHERE ' + scopeSql +
    ' AND host_id=? AND lease_token=? AND generation_no=? AND expires_at>?' + tx.forUpdate,
  [...scoped(host), id(fence.hostId), id(fence.token), int(fence.generation, 1), int(now)])
  if (!row) throw new Error('Platform host lease is stale')
}

type HostInput = DataScope & { hostId: string; now: number }
type FenceInput = HostInput & HostFence

export function createSqlPlatformHostStore(db: SqlDatabase) {
  return {
    acquire(input: HostInput & { expiresAt: number }): Promise<HostLease | null> {
      return db.transaction(async tx => {
        const now = int(input.now)
        const expiresAt = int(input.expiresAt, now + 1)
        const hostId = id(input.hostId)
        const scope = scoped(input)
        const actor = id(input.actorUserId)
        await seed(tx, 'sql_platform_host',
          ['tenant_id', 'owner_user_id', 'actor_user_id', 'host_id', 'lease_token', 'expires_at', 'generation_no'],
          ['tenant_id', 'owner_user_id', 'host_id'], [...scope, actor, hostId, '', 0, 0])
        const current = await tx.one<{ expires_at: number; generation_no: number }>(
          'SELECT expires_at,generation_no FROM sql_platform_host WHERE ' + scopeSql + ' AND host_id=?' + tx.forUpdate,
          [...scope, hostId])
        if (Number(current!.expires_at) > now) return null
        const generation = int(Number(current!.generation_no) + 1, 1)
        const token = randomUUID()
        await tx.execute('UPDATE sql_platform_host SET actor_user_id=?, lease_token=?, expires_at=?, generation_no=? WHERE ' +
          scopeSql + ' AND host_id=?', [actor, token, expiresAt, generation, ...scope, hostId])
        return { hostId, token, expiresAt, generation }
      })
    },
    async isCurrent(input: FenceInput): Promise<boolean> {
      try { await db.transaction(tx => requireHost(tx, input, input, input.now)); return true }
      catch { return false }
    },
    async renew(input: FenceInput & { expiresAt: number }): Promise<boolean> {
      const changed = await db.execute('UPDATE sql_platform_host SET actor_user_id=?,expires_at=? WHERE ' + scopeSql +
        ' AND host_id=? AND lease_token=? AND generation_no=? AND expires_at>? AND expires_at<?',
      [id(input.actorUserId), int(input.expiresAt, int(input.now) + 1), ...scoped(input), id(input.hostId),
        id(input.token), int(input.generation, 1), input.now, input.expiresAt])
      return changed === 1
    },
    async release(input: FenceInput): Promise<boolean> {
      const changed = await db.execute("UPDATE sql_platform_host SET actor_user_id=?,lease_token='',expires_at=0 WHERE " +
        scopeSql + ' AND host_id=? AND lease_token=? AND generation_no=?',
      [id(input.actorUserId), ...scoped(input), id(input.hostId), id(input.token), int(input.generation, 1)])
      return changed === 1
    },
  }
}
