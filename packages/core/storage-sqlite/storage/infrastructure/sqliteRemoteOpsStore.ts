import type { DatabaseSync } from 'node:sqlite'
import type { DeviceEnvSnapshot, DeviceTaskLease, RemoteOpsStore } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { parseUnifiedScopeKey, serializeUnifiedScopeKey } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

const maxSnapshotsPerDevice = 32

interface LeaseRow {
  id: string
  scope_key: string
  owner_user_id: string
  task_id: string | null
  parent_task_id: string | null
  execution_subject: string | null
  workspace_id: string | null
  lease_generation: number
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
      const { ownerUserId, taskId, parentTaskId, executionSubject, workspaceId, deviceId } = lease
      const generation = lease.leaseGeneration ?? 1
      if (!Number.isSafeInteger(generation) || generation < 1) throw new TypeError('Invalid task lease generation')
      if (parentTaskId !== undefined && (!parentTaskId.trim() || !taskId?.trim() || taskId === parentTaskId ||
          !executionSubject?.trim() || !workspaceId?.trim() || lease.leaseGeneration === undefined)) {
        throw new TypeError('Parallel task leases require a distinct child task, execution subject, workspace and generation')
      }
      const binding = [ownerUserId, scopeKey, taskId ?? null, parentTaskId ?? null,
        executionSubject ?? null, workspaceId ?? null, deviceId] as const
      runSqliteTransaction(db, () => {
        if (parentTaskId !== undefined && db.prepare(`
          SELECT 1 FROM device_task_leases
          WHERE owner_user_id = ? AND scope_key = ? AND task_id = ? AND parent_task_id = ?
            AND (execution_subject IS NOT ? OR workspace_id IS NOT ? OR device_id <> ?)
          LIMIT 1
        `).get(...binding)) {
          throw new TypeError('Parallel task lease bindings require separate child task IDs')
        }
        const previous = db.prepare(`
          SELECT MAX(lease_generation) AS generation FROM device_task_leases
          WHERE owner_user_id = ? AND scope_key = ? AND task_id IS ? AND parent_task_id IS ?
            AND execution_subject IS ? AND workspace_id IS ? AND device_id = ?
        `).get(...binding)
        const previousGeneration = Number(previous?.generation ?? 0)
        // Existing callers can renew implicit generation-1 grants.
        if (generation <= previousGeneration && (lease.leaseGeneration !== undefined || previousGeneration !== 1)) {
          throw new TypeError('Stale task lease generation')
        }
        if (lease.revokedAt === undefined || generation > previousGeneration) {
          const revokedAt = lease.revokedAt === undefined ? lease.createdAt : lease.revokedAt
          db.prepare(`
            UPDATE device_task_leases SET revoked_at = ?
            WHERE owner_user_id = ? AND scope_key = ? AND task_id IS ? AND parent_task_id IS ?
              AND execution_subject IS ? AND workspace_id IS ? AND device_id = ? AND revoked_at IS NULL
          `).run(revokedAt, ...binding)
        }
        db.prepare(`
          INSERT INTO device_task_leases (
            id, scope_key, owner_user_id, task_id, device_id, working_dir,
            allowed_tool_kinds_json, constraints_json, approval_id, created_at, expires_at, revoked_at,
            parent_task_id, execution_subject, workspace_id, lease_generation
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          lease.id, scopeKey, lease.ownerUserId, lease.taskId ?? null, lease.deviceId, lease.workingDir,
          JSON.stringify(lease.allowedToolKinds), JSON.stringify(lease.constraints), lease.approvalId,
          lease.createdAt, lease.expiresAt, lease.revokedAt ?? null,
          parentTaskId ?? null, executionSubject ?? null, workspaceId ?? null, generation,
        )
      })
    },
    listActiveTaskLeases({ ownerUserId, scope, taskId, parentTaskId, executionSubject, workspaceId, deviceId, leaseGeneration, now }) {
      if (parentTaskId !== undefined && leaseGeneration === undefined) return []
      const rows = db.prepare(`
        SELECT * FROM device_task_leases
        WHERE owner_user_id = ? AND scope_key = ? AND task_id IS ?
          AND parent_task_id IS ? AND execution_subject IS ? AND workspace_id IS ? AND lease_generation = ?
          AND (? IS NULL OR device_id = ?)
          AND revoked_at IS NULL AND created_at <= ? AND expires_at > ?
        ORDER BY created_at DESC, id
      `).all(ownerUserId, serializeUnifiedScopeKey(scope), taskId ?? null, parentTaskId ?? null, executionSubject ?? null,
        workspaceId ?? null, leaseGeneration ?? 1, deviceId ?? null, deviceId ?? null, now, now) as unknown as LeaseRow[]
      return rows.map(row => ({
        id: row.id,
        scope: parseUnifiedScopeKey(row.scope_key),
        ownerUserId: row.owner_user_id,
        ...(row.task_id === null ? {} : { taskId: row.task_id }),
        ...(row.parent_task_id === null ? {} : { parentTaskId: row.parent_task_id }),
        ...(row.execution_subject === null ? {} : { executionSubject: row.execution_subject }),
        ...(row.workspace_id === null ? {} : { workspaceId: row.workspace_id }),
        ...(row.lease_generation === 1 && row.parent_task_id === null &&
          row.execution_subject === null && row.workspace_id === null ? {} : { leaseGeneration: row.lease_generation }),
        deviceId: row.device_id,
        workingDir: row.working_dir,
        allowedToolKinds: JSON.parse(row.allowed_tool_kinds_json) as string[],
        constraints: JSON.parse(row.constraints_json) as string[],
        approvalId: row.approval_id,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      }))
    },
    revokeTaskLeases({ ownerUserId, scope, taskId, parentTaskId, executionSubject, workspaceId, deviceId, leaseGeneration, id, now }) {
      if (scope.trustDomain !== 'owner') return 0
      // A task-bound caller is limited to its binding. A parent or conversation owner can revoke in bulk.
      const bound = taskId !== undefined || executionSubject !== undefined || workspaceId !== undefined
      if (bound && parentTaskId !== undefined && leaseGeneration === undefined) return 0
      const filters: [string, string | number | null | undefined][] = [
        ['task_id', taskId],
        ['parent_task_id', bound ? parentTaskId ?? null : parentTaskId],
        ['execution_subject', bound ? executionSubject ?? null : executionSubject],
        ['workspace_id', bound ? workspaceId ?? null : workspaceId],
        ['device_id', deviceId],
        ['lease_generation', bound ? leaseGeneration ?? 1 : leaseGeneration],
        ['id', id],
      ]
      const supplied = filters.filter((entry): entry is [string, string | number | null] => entry[1] !== undefined)
      const predicates = supplied.map(([column]) => ` AND ${column} IS ?`).join('')
      const result = db.prepare(`
        UPDATE device_task_leases SET revoked_at = ?
        WHERE owner_user_id = ? AND scope_key = ? AND revoked_at IS NULL${predicates}
      `).run(now, ownerUserId, serializeUnifiedScopeKey(scope), ...supplied.map(([, value]) => value))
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
