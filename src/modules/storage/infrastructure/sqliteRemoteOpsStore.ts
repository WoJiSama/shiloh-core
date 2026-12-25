import type { DatabaseSync } from 'node:sqlite'
import type { DeviceEnvSnapshot, DeviceTaskLease, RemoteOpsStore } from '../../../contracts/unifiedStorage.js'
import { parseUnifiedScopeKey, serializeUnifiedScopeKey } from '../domain/unifiedStorageDomain.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

const maxSnapshotsPerDevice = 32

interface LeaseRow {
  id: string
  scope_key: string
  owner_user_id: string
  task_id: string | null
  device_id: string
  working_dir: string
  allowed_tool_kinds_json: string
  constraints_json: string
  approval_id: string
  created_at: number
  expires_at: number
}

interface SnapshotRow {
  query: string
  candidates_json: string
  checked_at: number
}

export function createSqliteRemoteOpsStore(db: DatabaseSync): RemoteOpsStore {
  return {
    createTaskLease(lease) {
      if (lease.scope.trustDomain !== 'owner') throw new TypeError('Device task leases require an owner scope')
      const scopeKey = serializeUnifiedScopeKey(lease.scope)
      runSqliteTransaction(db, () => {
        if (lease.revokedAt === undefined) {
          db.prepare(`
            UPDATE device_task_leases SET revoked_at = ?
            WHERE owner_user_id = ? AND scope_key = ? AND task_id IS ? AND revoked_at IS NULL
          `).run(lease.createdAt, lease.ownerUserId, scopeKey, lease.taskId ?? null)
        }
        db.prepare(`
          INSERT INTO device_task_leases (
            id, scope_key, owner_user_id, task_id, device_id, working_dir,
            allowed_tool_kinds_json, constraints_json, approval_id, created_at, expires_at, revoked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          lease.id, scopeKey, lease.ownerUserId, lease.taskId ?? null, lease.deviceId, lease.workingDir,
          JSON.stringify(lease.allowedToolKinds), JSON.stringify(lease.constraints), lease.approvalId,
          lease.createdAt, lease.expiresAt, lease.revokedAt ?? null,
        )
      })
    },
    listActiveTaskLeases({ ownerUserId, scope, taskId, now }) {
      const rows = db.prepare(`
        SELECT * FROM device_task_leases
        WHERE owner_user_id = ? AND scope_key = ? AND task_id IS ?
          AND revoked_at IS NULL AND created_at <= ? AND expires_at > ?
        ORDER BY created_at DESC, id
      `).all(ownerUserId, serializeUnifiedScopeKey(scope), taskId ?? null, now, now) as unknown as LeaseRow[]
      return rows.map(row => ({
        id: row.id,
        scope: parseUnifiedScopeKey(row.scope_key),
        ownerUserId: row.owner_user_id,
        ...(row.task_id === null ? {} : { taskId: row.task_id }),
        deviceId: row.device_id,
        workingDir: row.working_dir,
        allowedToolKinds: JSON.parse(row.allowed_tool_kinds_json) as string[],
        constraints: JSON.parse(row.constraints_json) as string[],
        approvalId: row.approval_id,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      }))
    },
    revokeTaskLeases({ ownerUserId, scope, taskId, id, now }) {
      const whereId = id === undefined ? '' : ' AND id = ?'
      // An owner revoking from the original conversation may no longer have a delegated task ID.
      const whereTask = taskId === undefined ? '' : ' AND task_id = ?'
      const result = db.prepare(`
        UPDATE device_task_leases SET revoked_at = ?
        WHERE owner_user_id = ? AND scope_key = ? AND revoked_at IS NULL${whereTask}${whereId}
      `).run(now, ownerUserId, serializeUnifiedScopeKey(scope), ...(taskId === undefined ? [] : [taskId]), ...(id === undefined ? [] : [id]))
      return Number(result.changes)
    },
    revokeDeviceLeases(deviceId, now) {
      runSqliteTransaction(db, () => {
        db.prepare('UPDATE device_task_leases SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL')
          .run(now, deviceId)
        db.prepare('DELETE FROM device_env_snapshots WHERE device_id = ?').run(deviceId)
      })
    },
    saveEnvSnapshot(snapshot) {
      const { agentId, ownerUserId, deviceId } = snapshot
      runSqliteTransaction(db, () => {
        db.prepare(`
          INSERT INTO device_env_snapshots (agent_id, owner_user_id, device_id, query, candidates_json, checked_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (device_id, owner_user_id, agent_id, query) DO UPDATE
          SET candidates_json = excluded.candidates_json, checked_at = excluded.checked_at
          WHERE excluded.checked_at >= device_env_snapshots.checked_at
        `).run(agentId, ownerUserId, deviceId, snapshot.query, JSON.stringify(snapshot.candidates), snapshot.checkedAt)
        db.prepare(`
          DELETE FROM device_env_snapshots WHERE rowid IN (
            SELECT rowid FROM device_env_snapshots
            WHERE device_id = ? AND owner_user_id = ? AND agent_id = ?
            ORDER BY checked_at DESC, query LIMIT -1 OFFSET ?
          )
        `).run(deviceId, ownerUserId, agentId, maxSnapshotsPerDevice)
      })
    },
    listEnvSnapshots({ agentId, ownerUserId, deviceId }) {
      const rows = db.prepare(`
        SELECT query, candidates_json, checked_at FROM device_env_snapshots
        WHERE device_id = ? AND owner_user_id = ? AND agent_id = ?
        ORDER BY checked_at DESC, query LIMIT ?
      `).all(deviceId, ownerUserId, agentId, maxSnapshotsPerDevice) as unknown as SnapshotRow[]
      return rows.map(row => ({
        agentId, ownerUserId, deviceId, query: row.query, checkedAt: row.checked_at,
        candidates: JSON.parse(row.candidates_json) as DeviceEnvSnapshot['candidates'],
      }))
    },
  }
}
