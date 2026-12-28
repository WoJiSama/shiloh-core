import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type {
  CrossDeviceTaskRecord, CrossDeviceTaskStore, DeviceRegistryStore, DeviceUpdateRecord, DeviceUpdateStore,
  PersistedDeviceRecord, TaskExecutionSummary,
} from '../../../contracts/deviceOta.js'
import { openUnifiedSqliteDatabase, runSqliteTransaction } from './sqliteDatabase.js'
import { applyUnifiedSqliteMigrations } from './sqliteMigrations.js'

type PersistedDeviceRow = Omit<PersistedDeviceRecord, 'revokedAt'> & { revokedAt: number | null }
type DeviceUpdateRow = Omit<DeviceUpdateRecord, 'detail'> & { detail: string | null }
type CrossDeviceTaskRow = Omit<CrossDeviceTaskRecord, 'resultSummary'> & { resultSummary: string | null }
type ListOptions = NonNullable<Parameters<DeviceUpdateStore['list']>[0]>

const selectDevices = `
  SELECT device_id AS "deviceId", name, platform, owner_user_id AS "ownerUserId",
         session_token_hash_hex AS "sessionTokenHashHex", version, last_seen_at AS "lastSeenAt",
         created_at AS "createdAt", updated_at AS "updatedAt", revoked_at AS "revokedAt"
  FROM device_registry
`

const selectUpdates = `
  SELECT update_id AS "updateId", device_id AS "deviceId", owner_user_id AS "ownerUserId",
         from_version AS "fromVersion", target_version AS "targetVersion", release_id AS "releaseId",
         status, detail, created_at AS "createdAt", updated_at AS "updatedAt"
  FROM device_ota_updates
`

const selectTasks = `
  SELECT task_id AS "taskId", owner_user_id AS "ownerUserId", source_device_id AS "sourceDeviceId",
         target_device_id AS "targetDeviceId", title, instruction, status, result_summary AS "resultSummary",
         created_at AS "createdAt", updated_at AS "updatedAt"
  FROM cross_device_tasks
`

function toUpdateRecord({ detail, ...record }: DeviceUpdateRow): DeviceUpdateRecord {
  return detail === null ? record : { ...record, detail }
}

function toTaskRecord({ resultSummary, ...record }: CrossDeviceTaskRow): CrossDeviceTaskRecord {
  return resultSummary === null ? record : { ...record, resultSummary }
}

function listRows<Row>(
  db: DatabaseSync,
  select: string,
  deviceCondition: string,
  idColumn: string,
  { ownerUserId, deviceId, limit = 50 }: ListOptions,
): Row[] {
  const conditions: string[] = []
  const params: Record<string, SQLInputValue> = {
    $limit: Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.trunc(limit))) : 50,
  }
  if (ownerUserId !== undefined) {
    conditions.push('owner_user_id = $ownerUserId')
    params.$ownerUserId = ownerUserId
  }
  if (deviceId !== undefined) {
    conditions.push(deviceCondition)
    params.$deviceId = deviceId
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  return db.prepare(`${select} ${where} ORDER BY updated_at DESC, ${idColumn} ASC LIMIT $limit`).all(params) as Row[]
}

function createRegistry(db: DatabaseSync): DeviceRegistryStore {
  const active = db.prepare(`${selectDevices} WHERE revoked_at IS NULL ORDER BY device_id`)
  const activeByOwner = db.prepare(`${selectDevices} WHERE owner_user_id = ? AND revoked_at IS NULL ORDER BY device_id`)
  const get = db.prepare(`${selectDevices} WHERE device_id = ?`)
  const upsert = db.prepare(`
    INSERT INTO device_registry (
      device_id, name, platform, owner_user_id, session_token_hash_hex, version,
      last_seen_at, created_at, updated_at, revoked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (device_id) DO UPDATE SET
      name = excluded.name, platform = excluded.platform, owner_user_id = excluded.owner_user_id,
      session_token_hash_hex = excluded.session_token_hash_hex, version = excluded.version,
      last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at, revoked_at = excluded.revoked_at
  `)
  const updateLastSeen = db.prepare(`
    UPDATE device_registry SET version = ?, last_seen_at = ?, updated_at = ?
    WHERE device_id = ? AND revoked_at IS NULL
  `)
  const markRevoked = db.prepare(`
    UPDATE device_registry SET revoked_at = ?, updated_at = ? WHERE device_id = ? AND revoked_at IS NULL
  `)

  return {
    listActive(ownerUserId) {
      const rows = (ownerUserId === undefined ? active.all() : activeByOwner.all(ownerUserId)) as PersistedDeviceRow[]
      return rows.map(row => ({ ...row }))
    },
    get(deviceId) {
      const row = get.get(deviceId) as PersistedDeviceRow | undefined
      return row ? { ...row } : null
    },
    upsert(record) {
      upsert.run(
        record.deviceId, record.name, record.platform, record.ownerUserId, record.sessionTokenHashHex,
        record.version, record.lastSeenAt, record.createdAt, record.updatedAt, record.revokedAt ?? null,
      )
    },
    updateLastSeen(deviceId, version, at) {
      updateLastSeen.run(version, at, at, deviceId)
    },
    markRevoked(deviceId, at) {
      return markRevoked.run(at, at, deviceId).changes > 0
    },
  }
}

function createUpdates(db: DatabaseSync): DeviceUpdateStore {
  const create = db.prepare(`
    INSERT INTO device_ota_updates (
      update_id, device_id, owner_user_id, from_version, target_version, release_id, status, detail, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const get = db.prepare(`${selectUpdates} WHERE update_id = ?`)
  const updateStatus = db.prepare("UPDATE device_ota_updates SET status = ?, detail = ?, updated_at = ? WHERE update_id = ? AND status <> 'unknown'")

  return {
    create(record) {
      create.run(
        record.updateId, record.deviceId, record.ownerUserId, record.fromVersion, record.targetVersion,
        record.releaseId, record.status, record.detail ?? null, record.createdAt, record.updatedAt,
      )
    },
    updateStatus(updateId, status, detail, at) {
      return updateStatus.run(status, detail ?? null, at, updateId).changes > 0
    },
    get(updateId) {
      const row = get.get(updateId) as DeviceUpdateRow | undefined
      return row ? toUpdateRecord(row) : null
    },
    list(options = {}) {
      return listRows<DeviceUpdateRow>(db, selectUpdates, 'device_id = $deviceId', 'update_id', options).map(toUpdateRecord)
    },
  }
}

function createTasks(db: DatabaseSync): CrossDeviceTaskStore {
  const create = db.prepare(`
    INSERT INTO cross_device_tasks (
      task_id, owner_user_id, source_device_id, target_device_id, title, instruction, status,
      result_summary, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const get = db.prepare(`${selectTasks} WHERE task_id = ?`)
  const updateStatus = db.prepare("UPDATE cross_device_tasks SET status = ?, result_summary = ?, updated_at = ? WHERE task_id = ? AND status <> 'unknown'")

  return {
    create(record) {
      create.run(
        record.taskId, record.ownerUserId, record.sourceDeviceId, record.targetDeviceId, record.title,
        record.instruction, record.status, record.resultSummary ?? null, record.createdAt, record.updatedAt,
      )
    },
    updateStatus(taskId, status, resultSummary, at) {
      return updateStatus.run(status, resultSummary ?? null, at, taskId).changes > 0
    },
    get(taskId) {
      const row = get.get(taskId) as CrossDeviceTaskRow | undefined
      return row ? toTaskRecord(row) : null
    },
    list(options = {}) {
      return listRows<CrossDeviceTaskRow>(
        db, selectTasks, '(source_device_id = $deviceId OR target_device_id = $deviceId)', 'task_id', options,
      ).map(toTaskRecord)
    },
    summarizeExecutions(ownerUserId, since, through, sampleLimit) {
      return runSqliteTransaction(db, () => {
        const counts = db.prepare(`
          SELECT COUNT(*) FILTER (WHERE status = 'completed') AS completed,
                 COUNT(*) FILTER (WHERE status = 'failed') AS failed
          FROM cross_device_tasks WHERE owner_user_id = ? AND updated_at BETWEEN ? AND ?
        `).get(ownerUserId, since, through) as Omit<TaskExecutionSummary, 'failures'>
        const failures = db.prepare(`
          SELECT title, target_device_id AS targetDeviceId, COALESCE(result_summary, '') AS resultSummary
          FROM cross_device_tasks WHERE owner_user_id = ? AND updated_at BETWEEN ? AND ? AND status = 'failed'
          ORDER BY updated_at DESC, task_id LIMIT ?
        `).all(ownerUserId, since, through, Math.max(0, Math.trunc(sampleLimit))) as TaskExecutionSummary['failures'][number][]
        return { ...counts, failures }
      }, 'deferred')
    },
  }
}

export function createSqliteDeviceStores(db: DatabaseSync): {
  registry: DeviceRegistryStore
  updates: DeviceUpdateStore
  tasks: CrossDeviceTaskStore
} {
  return { registry: createRegistry(db), updates: createUpdates(db), tasks: createTasks(db) }
}

export function openSqliteDeviceStores({ filename = ':memory:', database, now }: { filename?: string; database?: DatabaseSync; now?: number } = {}) {
  const ownsDatabase = database === undefined
  const db = database ?? openUnifiedSqliteDatabase({ filename })
  try {
    if (ownsDatabase) applyUnifiedSqliteMigrations(db, now)
    const stores = createSqliteDeviceStores(db)
    let closed = false
    return {
      ...stores,
      repairCorruptedOwnerUserId(validOwnerUserId: string): number {
        const clean = validOwnerUserId.trim()
        if (closed || !clean || clean === '[object Object]') return 0
        let repaired = 0
        repaired += Number(db.prepare("UPDATE device_registry SET owner_user_id = ? WHERE owner_user_id = '[object Object]'").run(clean).changes)
        repaired += Number(db.prepare("UPDATE device_ota_updates SET owner_user_id = ? WHERE owner_user_id = '[object Object]'").run(clean).changes)
        repaired += Number(db.prepare("UPDATE cross_device_tasks SET owner_user_id = ? WHERE owner_user_id = '[object Object]'").run(clean).changes)
        repaired += Number(db.prepare("UPDATE unified_commitments SET created_by = ? WHERE created_by = '[object Object]'").run(clean).changes)
        return repaired
      },
      close() {
        if (closed) return
        if (ownsDatabase) db.close()
        closed = true
      },
    }
  } catch (error) {
    if (ownsDatabase) db.close()
    throw error
  }
}
