import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'

import type { CommitmentExecutionSummary, CommitmentRecord, UnifiedCommitmentStore } from '../../../contracts/unifiedStorage.js'
import {
  assertValidUnifiedScopeKey,
  parseUnifiedScopeKey,
  serializeUnifiedScopeKey,
} from '../domain/unifiedStorageDomain.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

type CommitmentRow = Omit<CommitmentRecord, 'target'>

const selectCommitments = `
  SELECT id, agent_id AS "agentId", trust_domain AS "trustDomain", target_scope_key AS "targetScopeKey",
         created_by AS "createdBy", kind, risk_tier AS "riskTier", title, payload_json AS "payloadJson",
         idempotency_key AS "idempotencyKey", schedule_at AS "scheduleAt", cron_expr AS "cronExpr",
         status, lease_owner AS "leaseOwner", lease_until AS "leaseUntil",
         pre_dispatch_proof_sha256 AS "preDispatchProofSha256", result_json AS "resultJson",
         failure_reason AS "failureReason", attempts, max_attempts AS "maxAttempts", version,
         created_at AS "createdAt", updated_at AS "updatedAt"
  FROM unified_commitments
`

const activeLease = "status IN ('claimed', 'executing') AND lease_owner = ? AND lease_until >= ?"
const cancellable = "status NOT IN ('completed', 'cancelled')"
const setCancelled = `
  SET status = 'cancelled', failure_reason = ?, lease_owner = NULL, lease_until = NULL,
      version = version + 1, updated_at = ?
`

function toCommitmentRecord(row: CommitmentRow): CommitmentRecord {
  return { ...row, target: parseUnifiedScopeKey(row.targetScopeKey) }
}

export function createSqliteCommitmentStore(db: DatabaseSync): UnifiedCommitmentStore {
  function readCommitment(id: string): CommitmentRecord | null {
    const row = db.prepare(`${selectCommitments} WHERE id = ?`).get(id) as CommitmentRow | undefined
    return row ? toCommitmentRecord(row) : null
  }

  function updateCommitment(id: string, sql: string, ...params: SQLInputValue[]): CommitmentRecord | null {
    return runSqliteTransaction(db, () => {
      const result = db.prepare(sql).run(...params)
      return result.changes > 0 ? readCommitment(id) : null
    })
  }

  return {
    async create(input) {
      const target = assertValidUnifiedScopeKey(input.target)
      if (input.trustDomain !== target.trustDomain) {
        throw new Error('Commitment trustDomain must match target.trustDomain')
      }
      const targetScopeKey = serializeUnifiedScopeKey(target)

      return runSqliteTransaction(db, () => {
        if (input.idempotencyKey !== undefined) {
          const existing = db.prepare(`
            ${selectCommitments} WHERE agent_id = ? AND idempotency_key = ?
          `).get(input.agentId, input.idempotencyKey) as CommitmentRow | undefined
          if (existing) return { record: toCommitmentRecord(existing), created: false }
        }

        const id = input.id ?? randomUUID()
        const status = input.riskTier === 'L2_CONFIRM_REQUIRED' ? 'awaiting_approval' : 'pending'
        db.prepare(`
          INSERT INTO unified_commitments (
            id, agent_id, trust_domain, target_scope_key, target_scope_kind, target_scope_id,
            created_by, kind, risk_tier, title, payload_json, idempotency_key,
            schedule_at, cron_expr, status, max_attempts, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, input.agentId, target.trustDomain, targetScopeKey, target.scopeKind, target.scopeId,
          input.createdBy, input.kind, input.riskTier, input.title, input.payloadJson, input.idempotencyKey ?? null,
          input.scheduleAt, input.cronExpr ?? null, status, input.maxAttempts ?? 3, input.now, input.now,
        )
        const record = readCommitment(id)
        if (!record) throw new Error('Commitment missing after insert')
        return { record, created: true }
      })
    },

    async get(id) {
      return readCommitment(id)
    },

    async list(filter = {}) {
      const conditions: string[] = []
      const params: SQLInputValue[] = []
      if (filter.agentId !== undefined) {
        conditions.push('agent_id = ?')
        params.push(filter.agentId)
      }
      if (filter.target !== undefined) {
        conditions.push('target_scope_key = ?')
        params.push(serializeUnifiedScopeKey(filter.target))
      }
      if (filter.createdBy !== undefined) {
        conditions.push('created_by = ?')
        params.push(filter.createdBy)
      }
      if (filter.statuses !== undefined) {
        if (filter.statuses.length === 0) return []
        conditions.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`)
        params.push(...filter.statuses)
      }

      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
      const limit = filter.limit
      const limited = limit !== undefined && Number.isFinite(limit)
      if (limited) params.push(Math.max(0, Math.trunc(limit)))
      const rows = db.prepare(`
        ${selectCommitments}
        ${where}
        ORDER BY schedule_at ASC, created_at ASC, id ASC
        ${limited ? 'LIMIT ?' : ''}
      `).all(...params) as CommitmentRow[]
      return rows.map(toCommitmentRecord)
    },

    async summarizeExecutions(agentId, since, through, sampleLimit) {
      return runSqliteTransaction(db, () => {
        const counts = db.prepare(`
          SELECT COUNT(*) FILTER (WHERE status = 'completed') AS completed,
                 COUNT(*) FILTER (WHERE status = 'failed') AS failed,
                 COUNT(*) FILTER (WHERE status = 'unknown') AS unknown,
                 COUNT(*) FILTER (WHERE status = 'awaiting_approval') AS pendingApprovals
          FROM unified_commitments
          WHERE agent_id = ? AND (status = 'awaiting_approval' OR updated_at BETWEEN ? AND ?)
        `).get(agentId, since, through) as Omit<CommitmentExecutionSummary, 'failures'>
        const failures = db.prepare(`
          SELECT title, status, failure_reason AS failureReason FROM unified_commitments
          WHERE agent_id = ? AND updated_at BETWEEN ? AND ? AND status IN ('failed', 'unknown')
          ORDER BY updated_at DESC, id LIMIT ?
        `).all(agentId, since, through, Math.max(0, Math.trunc(sampleLimit))) as CommitmentExecutionSummary['failures'][number][]
        return { ...counts, failures }
      }, 'deferred')
    },

    async claimDue(input) {
      const requestedLimit = input.limit ?? 20
      const limit = Number.isNaN(requestedLimit) ? 20 : Math.max(0, Math.min(100, Math.trunc(requestedLimit)))
      const leaseUntil = input.now + input.leaseDurationMs
      return runSqliteTransaction(db, () => {
        const conditions = ["status = 'pending'", 'schedule_at <= ?']
        const params: SQLInputValue[] = [input.now]
        if (input.agentId !== undefined) {
          params.push(input.agentId)
          const extra = input.additionalOwnerReminderAgentIds ?? []
          if (extra.length) {
            conditions.push(`(agent_id = ? OR (agent_id IN (${extra.map(() => '?').join(', ')})
              AND trust_domain = 'owner' AND kind IN ('reminder', 'recurring_task')))`)
            params.push(...extra)
          } else conditions.push('agent_id = ?')
        }
        if (input.id !== undefined) {
          conditions.push('id = ?')
          params.push(input.id)
        }
        params.push(limit)
        const due = db.prepare(`
          SELECT id FROM unified_commitments
          WHERE ${conditions.join(' AND ')}
          ORDER BY schedule_at ASC, created_at ASC, id ASC LIMIT ?
        `).all(...params) as { id: string }[]

        const claim = db.prepare(`
          UPDATE unified_commitments
          SET status = 'claimed', lease_owner = ?, lease_until = ?, attempts = attempts + 1,
              version = version + 1, updated_at = ?
          WHERE id = ? AND status = 'pending'
        `)
        const claimed: CommitmentRecord[] = []
        for (const { id } of due) {
          if (!claim.run(input.leaseOwner, leaseUntil, input.now, id).changes) continue
          const record = readCommitment(id)
          if (!record) throw new Error('Commitment missing after claim')
          claimed.push(record)
        }
        return claimed
      })
    },

    async renewLease(id, leaseOwner, leaseUntil, now) {
      const result = db.prepare(`
        UPDATE unified_commitments SET lease_until = ? WHERE id = ? AND ${activeLease}
      `).run(leaseUntil, id, leaseOwner, now)
      return result.changes > 0
    },

    async beginExecution(input) {
      if (!/^[0-9a-f]{64}$/i.test(input.preDispatchProofSha256)) return null
      return updateCommitment(input.id, `
        UPDATE unified_commitments
        SET status = 'executing', pre_dispatch_proof_sha256 = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND status = 'claimed' AND lease_owner = ? AND lease_until >= ?
      `, input.preDispatchProofSha256, input.now, input.id, input.leaseOwner, input.now)
    },

    async complete(input) {
      const nextScheduleAt = input.nextScheduleAt
      const outcome = nextScheduleAt === undefined
        ? "status = 'completed', result_json = ?"
        : `status = 'pending', schedule_at = ?, attempts = 0,
           pre_dispatch_proof_sha256 = NULL, result_json = COALESCE(?, result_json)`
      const scheduleParams = nextScheduleAt === undefined ? [] : [nextScheduleAt]

      // Workers may complete directly from claimed for work without external dispatch.
      // For an unknown commitment, the caller must first verify delivery externally.
      // Reconciliation may use a matching lease owner or an ownerless record. A new
      // schedule supplied during reconciliation represents the next occurrence.
      return updateCommitment(input.id, `
        UPDATE unified_commitments
        SET ${outcome}, lease_owner = NULL, lease_until = NULL, failure_reason = NULL,
            version = version + 1, updated_at = ?
        WHERE id = ? AND (
          (${activeLease}) OR (status = 'unknown' AND (lease_owner = ? OR lease_owner IS NULL))
        )
      `, ...scheduleParams, input.resultJson ?? null, input.now, input.id, input.leaseOwner, input.now, input.leaseOwner)
    },

    async fail(input) {
      const retryAt = input.retryAt
      const outcome = retryAt === undefined
        ? "status = 'failed'"
        : `status = CASE WHEN attempts < max_attempts THEN 'pending' ELSE 'failed' END,
           schedule_at = CASE WHEN attempts < max_attempts THEN ? ELSE schedule_at END,
           pre_dispatch_proof_sha256 = CASE WHEN attempts < max_attempts THEN NULL ELSE pre_dispatch_proof_sha256 END`
      const retryParams = retryAt === undefined ? [] : [retryAt]
      return updateCommitment(input.id, `
        UPDATE unified_commitments
        SET ${outcome}, failure_reason = ?, lease_owner = NULL, lease_until = NULL,
            version = version + 1, updated_at = ?
        WHERE id = ? AND ${activeLease}
      `, ...retryParams, input.reason, input.now, input.id, input.leaseOwner, input.now)
    },

    async markUnknown(input) {
      const leaseOwner = input.leaseOwner
      const ownerParams = leaseOwner === undefined ? [] : [leaseOwner]
      return updateCommitment(input.id, `
        UPDATE unified_commitments
        SET status = 'unknown', failure_reason = ?, lease_owner = NULL, lease_until = NULL,
            version = version + 1, updated_at = ?
        WHERE id = ? AND status = 'executing' ${leaseOwner === undefined ? '' : 'AND lease_owner = ?'}
      `, input.reason, input.now, input.id, ...ownerParams)
    },

    async reapExpiredLeases(now) {
      return runSqliteTransaction(db, () => {
        const requeued = db.prepare(`
          UPDATE unified_commitments
          SET status = 'pending', lease_owner = NULL, lease_until = NULL, version = version + 1, updated_at = ?
          WHERE status = 'claimed' AND lease_until < ?
        `).run(now, now)
        const markedUnknown = db.prepare(`
          UPDATE unified_commitments
          SET status = 'unknown', failure_reason = 'execution_lease_expired',
              lease_owner = NULL, lease_until = NULL, version = version + 1, updated_at = ?
          WHERE status = 'executing' AND lease_until < ?
        `).run(now, now)
        return { requeued: Number(requeued.changes), markedUnknown: Number(markedUnknown.changes) }
      })
    },

    async approve(id, now) {
      return updateCommitment(id, `
        UPDATE unified_commitments
        SET status = 'pending', version = version + 1, updated_at = ?
        WHERE id = ? AND status = 'awaiting_approval'
      `, now, id)
    },

    async reject(id, reason, now) {
      return updateCommitment(id, `
        UPDATE unified_commitments ${setCancelled} WHERE id = ? AND status = 'awaiting_approval'
      `, reason, now, id)
    },

    async cancel(id, reason, now) {
      return updateCommitment(id, `
        UPDATE unified_commitments ${setCancelled} WHERE id = ? AND ${cancellable}
      `, reason, now, id)
    },

    async purgeSubject(agentId, createdBy, target, now = Date.now()) {
      const params = ['subject_purged', now, agentId, createdBy]
      if (target !== undefined) params.push(serializeUnifiedScopeKey(target))
      const result = db.prepare(`
        UPDATE unified_commitments ${setCancelled}
        WHERE agent_id = ? AND created_by = ? AND ${cancellable}
              ${target === undefined ? '' : 'AND target_scope_key = ?'}
      `).run(...params)
      return { cancelled: Number(result.changes) }
    },
  }
}
