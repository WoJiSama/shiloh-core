import type { DataScope, SqlDatabase, SqlExecutor } from '../../../contracts/persistence.js'

export type EnrollmentRecord = {
  deviceId: string
  tokenSha256: string
  kind: 'Desktop' | 'HostAgent'
  name: string
  platform: 'windows' | 'linux' | 'macos'
  preauthorized: boolean
  upgrade?: true
  createdAt: number
  expiresAt: number
  verificationCode?: string
  status: 'pending' | 'approved' | 'expired' | 'denied' | 'revoked'
}
type Row = { device_id: string; profile_json: string; revoked_ms: number | string }
type TenantRow = Row & { owner_user_id: string }

/** The column vetoes the embedded status, including after an offline restore. */
function decode(row: Row, now: number): EnrollmentRecord {
  const value: EnrollmentRecord = JSON.parse(row.profile_json)
  if (!value || value.deviceId !== row.device_id || !/^node-[a-f0-9-]{36}$/u.test(row.device_id) ||
      !/^[a-f0-9]{64}$/u.test(value.tokenSha256) || typeof value.preauthorized !== 'boolean' ||
      (value.upgrade !== undefined && (value.upgrade !== true || !value.preauthorized || value.kind !== 'HostAgent')) ||
      !['Desktop', 'HostAgent'].includes(value.kind) || !['pending','approved','denied','revoked'].includes(value.status) ||
      !Number.isSafeInteger(value.expiresAt) || !Number.isSafeInteger(value.createdAt)) throw new Error('Invalid paired device')
  if (Number(row.revoked_ms) !== 0) value.status = 'revoked'
  else if (value.status === 'pending' && value.expiresAt <= now) value.status = 'expired'
  if (value.status !== 'pending') delete value.verificationCode
  return value
}

/** Physical device v2 requests carry a device ID without a user partition. */
export function pairedDeviceDirectory(db: SqlDatabase, tenantId: string) {
  const select = 'SELECT owner_user_id,device_id,profile_json,revoked_ms FROM platform_devices WHERE tenant_id=?'
  const decodeTenantRow = (row: TenantRow, now: number) => ({ userId: row.owner_user_id, record: decode(row, now) })
  return {
    async list(tx: SqlExecutor = db) {
      const rows = await tx.query<TenantRow>(select + ' ORDER BY device_id,owner_user_id', [tenantId])
      const now = Date.now()
      return rows.map(row => decodeTenantRow(row, now))
    },
    async read(deviceId: string) {
      const rows = await db.query<TenantRow>(select + ' AND device_id=? LIMIT 2', [tenantId,deviceId])
      if (rows.length === 1) return decodeTenantRow(rows[0]!, Date.now())
    },
  }
}

export function pairedDeviceStore(db: SqlDatabase, scope: DataScope) {
  const keys = [scope.tenantId, scope.ownerUserId]
  const partition = 'tenant_id=? AND owner_user_id=?'
  const select = 'SELECT device_id,profile_json,revoked_ms FROM platform_devices WHERE ' + partition
  async function list(tx: SqlExecutor = db) {
    const rows = await tx.query<Row>(select + ' ORDER BY seen_ms DESC,device_id', keys)
    const now = Date.now()
    return rows.map(row => decode(row,now))
  }
  async function read(deviceId: string, tx?: SqlExecutor) {
    const row = await (tx ?? db).one<Row>(select + ' AND device_id=?' + (tx?.forUpdate ?? ''), [...keys,deviceId])
    return row && decode(row,Date.now())
  }
  async function insert(tx: SqlExecutor, value: EnrollmentRecord) {
    await tx.execute('INSERT INTO platform_devices (tenant_id,owner_user_id,actor_user_id,device_id,profile_json,revoked_ms,seen_ms) ' +
      'VALUES (?,?,?,?,?,0,?)', [...keys,scope.actorUserId,value.deviceId,JSON.stringify(value),value.createdAt])
  }
  async function update(tx: SqlExecutor, value: EnrollmentRecord) {
    const changed = await tx.execute('UPDATE platform_devices SET actor_user_id=?,profile_json=?,revoked_ms=? WHERE ' +
      partition + ' AND device_id=? AND revoked_ms=0',
      [scope.actorUserId,JSON.stringify(value),value.status === 'revoked' ? Date.now() : 0,...keys,value.deviceId])
    if (changed !== 1) throw new Error('Device enrollment changed')
  }
  return { list, read, insert, update }
}
