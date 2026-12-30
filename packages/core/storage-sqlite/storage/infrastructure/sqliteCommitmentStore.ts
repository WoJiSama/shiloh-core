import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'

import type { CommitmentExecutionSummary, CommitmentRecord, UnifiedCommitmentStore } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import {
  assertValidUnifiedScopeKey,
  parseUnifiedScopeKey,
  serializeUnifiedScopeKey,
} from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { executionClassFor, workerClasses } from '../../../contracts/modules/storage/domain/commitmentRouting.js'
import { canRetryFailedReminder, commitmentRetentionMs, commitmentRetirementKeys } from '../../../contracts/modules/storage/domain/commitmentManagement.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')

type CommitmentRow = Omit<CommitmentRecord, 'target' | 'occurrenceAt'> & { occurrenceAt: number | null }

const selectCommitments = `
  SELECT id, agent_id AS "agentId", trust_domain AS "trustDomain", target_scope_key AS "targetScopeKey",
         created_by AS "createdBy", kind, execution_class AS "executionClass", risk_tier AS "riskTier", title, payload_json AS "payloadJson",
         idempotency_key AS "idempotencyKey", schedule_at AS "scheduleAt", occurrence_at AS "occurrenceAt", cron_expr AS "cronExpr",
         status, lease_owner AS "leaseOwner", lease_until AS "leaseUntil",
         pre_dispatch_proof_sha256 AS "preDispatchProofSha256", result_json AS "resultJson",
         failure_reason AS "failureReason", attempts, max_attempts AS "maxAttempts", version,
         created_at AS "createdAt", updated_at AS "updatedAt"
  FROM unified_commitments
`

const activeLease = "status IN ('claimed', 'executing') AND lease_owner = ? AND lease_until >= ?"
const cancellable = "status IN ('pending','awaiting_approval','claimed')"
const setCancelled = `
  SET status = 'cancelled', failure_reason = ?, lease_owner = NULL, lease_until = NULL,
      version = version + 1, updated_at = ?
`

function toCommitmentRecord(row: CommitmentRow): CommitmentRecord {
  const { occurrenceAt, ...fields } = row
  return { ...fields, ...(occurrenceAt === null ? {} : { occurrenceAt }), target: parseUnifiedScopeKey(row.targetScopeKey) }
}

/** Runs in the caller's transaction, including the host's atomic subject erasure. */
export function redactCommitments(db: DatabaseSync, agentId: string, createdBy: string, scopeKey: string | null, at: number): number {
  const where = 'agent_id = ? AND created_by = ?' + (scopeKey === null ? '' : ' AND target_scope_key = ?')
  const bindings = scopeKey === null ? [agentId, createdBy] : [agentId, createdBy, scopeKey]
  const cancelled = db.prepare(`SELECT count(*) AS n FROM unified_commitments WHERE ${where} AND ${cancellable}`).get(...bindings)
  db.prepare(`
    UPDATE unified_commitments SET status = CASE WHEN ${cancellable} THEN 'cancelled'
      WHEN status = 'executing' THEN 'unknown' ELSE status END,
      title = '[REDACTED]', payload_json = '{}', result_json = NULL, cron_expr = NULL,
      failure_reason = CASE WHEN status IN ('unknown','executing') THEN 'subject_purged_verification_required' ELSE 'subject_purged' END,
      lease_owner = NULL, lease_until = NULL, version = version + 1, updated_at = ?
    WHERE ${where} AND (title <> '[REDACTED]' OR payload_json <> '{}' OR result_json IS NOT NULL
      OR failure_reason IS NULL OR failure_reason NOT IN ('subject_purged','subject_purged_verification_required')
      OR status IN ('claimed','pending','awaiting_approval','executing'))
  `).run(at, ...bindings)
  return Number(cancelled?.n)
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
      if (input.agentId !== target.agentId) throw new Error('Commitment agentId must match target.agentId')
      const targetScopeKey = serializeUnifiedScopeKey(target)
      const executionClass = executionClassFor(input)

      return runSqliteTransaction(db, () => {
        const retired = db.prepare('SELECT 1 FROM commitment_retired_keys WHERE key_hash = ?')
        if (commitmentRetirementKeys(digest, input.agentId, input.id, input.idempotencyKey).some(key => retired.get(key))) {
          throw new Error('Commitment identity has been retired')
        }
        if (input.idempotencyKey !== undefined) {
          const existing = db.prepare(`
            ${selectCommitments} WHERE agent_id = ? AND idempotency_key = ?
          `).get(input.agentId, input.idempotencyKey) as CommitmentRow | undefined
          if (existing) {
            if (existing.targetScopeKey !== targetScopeKey) throw new Error('Commitment key belongs to another scope')
            return { record: toCommitmentRecord(existing), created: false }
          }
        }

        const id = input.id ?? randomUUID()
        const status = executionClass === 'unclassified' ? 'unknown' : input.riskTier === 'L2_CONFIRM_REQUIRED' ? 'awaiting_approval' : 'pending'
        db.prepare(`
          INSERT INTO unified_commitments (
            id, agent_id, trust_domain, target_scope_key, target_scope_kind, target_scope_id,
            created_by, kind, risk_tier, title, payload_json, idempotency_key,
            schedule_at, cron_expr, status, max_attempts, created_at, updated_at, execution_class, failure_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, input.agentId, target.trustDomain, targetScopeKey, target.scopeKind, target.scopeId,
          input.createdBy, input.kind, input.riskTier, input.title, input.payloadJson, input.idempotencyKey ?? null,
          input.scheduleAt, input.cronExpr ?? null, status, input.maxAttempts ?? 3, input.now, input.now,
          executionClass, executionClass === 'unclassified' ? 'unclassified_deferred_action' : null,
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
      `).all(...params) as unknown as CommitmentRow[]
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
      if (input.platformOwnerUserId !== undefined) return []
      const requestedLimit = input.limit ?? 20
      const limit = Number.isNaN(requestedLimit) ? 20 : Math.max(0, Math.min(100, Math.trunc(requestedLimit)))
      const leaseUntil = input.now + input.leaseDurationMs
      return runSqliteTransaction(db, () => {
        const worker = input.worker ?? 'scheduler'
        if (!Object.hasOwn(workerClasses, worker) || !input.leaseOwner.trim() || !Number.isSafeInteger(leaseUntil) ||
            input.leaseDurationMs <= 0) throw new TypeError('Invalid commitment worker or lease')
        const conditions = ["status = 'pending'", 'schedule_at <= ?', 'execution_class = ?']
        const params: SQLInputValue[] = [input.now, workerClasses[worker]]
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
        : `status = 'pending', schedule_at = ?, occurrence_at = ?, attempts = 0,
           pre_dispatch_proof_sha256 = NULL, result_json = COALESCE(?, result_json)`
      const scheduleParams = nextScheduleAt === undefined ? [] : [nextScheduleAt, nextScheduleAt]

      if (nextScheduleAt !== undefined && !Number.isSafeInteger(nextScheduleAt)) return null
      return updateCommitment(input.id, `
        UPDATE unified_commitments
        SET ${outcome}, lease_owner = NULL, lease_until = NULL, failure_reason = NULL,
            version = version + 1, updated_at = ?
        WHERE id = ? AND ${activeLease}
          AND (status = 'executing' OR (execution_class = 'reminder' AND risk_tier = 'L0_READ'))
          ${nextScheduleAt === undefined ? '' : "AND execution_class = 'reminder'"}
      `, ...scheduleParams, input.resultJson ?? null, input.now, input.id, input.leaseOwner, input.now)
    },

    async fail(input) {
      const retryAt = input.retryAt
      if (retryAt !== undefined && !Number.isSafeInteger(retryAt)) return null
      if (input.defer && retryAt === undefined) return null
      const outcome = retryAt === undefined
        ? "status = 'failed'"
        : input.defer ? `status = 'pending', occurrence_at = COALESCE(occurrence_at, schedule_at),
           schedule_at = ?, attempts = MAX(0, attempts - 1), pre_dispatch_proof_sha256 = NULL`
        : `status = CASE WHEN attempts < max_attempts THEN 'pending' ELSE 'failed' END,
           occurrence_at = COALESCE(occurrence_at, schedule_at),
           schedule_at = CASE WHEN attempts < max_attempts THEN ? ELSE schedule_at END,
           pre_dispatch_proof_sha256 = CASE WHEN attempts < max_attempts THEN NULL ELSE pre_dispatch_proof_sha256 END`
      const retryParams = retryAt === undefined ? [] : [retryAt]
      return updateCommitment(input.id, `
        UPDATE unified_commitments
        SET ${outcome}, failure_reason = ?, result_json = COALESCE(?, result_json), lease_owner = NULL, lease_until = NULL,
            version = version + 1, updated_at = ?
        WHERE id = ? AND ${activeLease}
          ${retryAt === undefined ? '' : input.defer ? "AND execution_class = 'reminder'" : "AND execution_class <> 'approval_deferred_action'"}
      `, ...retryParams, input.reason, input.resultJson ?? null, input.now, input.id, input.leaseOwner, input.now)
    },

    async markUnknown(input) {
      const leaseOwner = input.leaseOwner
      const ownerParams = leaseOwner === undefined ? [] : [leaseOwner]
      return updateCommitment(input.id, `
        UPDATE unified_commitments
        SET status = 'unknown', failure_reason = ?, result_json = COALESCE(?, result_json), lease_owner = NULL, lease_until = NULL,
            version = version + 1, updated_at = ?
        WHERE id = ? AND status = 'executing' ${leaseOwner === undefined ? '' : 'AND lease_owner = ?'}
      `, input.reason, input.resultJson ?? null, input.now, input.id, ...ownerParams)
    },

    async reapExpiredLeases(now, platform) {
      if (platform) return { requeued: 0, markedUnknown: 0 }
      return runSqliteTransaction(db, () => {
        const requeued = db.prepare(`
          UPDATE unified_commitments
          SET status = CASE WHEN execution_class = 'approval_deferred_action' THEN 'awaiting_approval' ELSE 'pending' END,
              lease_owner = NULL, lease_until = NULL, version = version + 1, updated_at = ?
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

    async reconcile(input) {
      if (!['manual', 'receipt'].includes(input.source) || !['completed', 'failed'].includes(input.outcome) ||
          !input.actorId.trim() || !/^[a-f0-9]{64}$/iu.test(input.evidenceSha256)) return null
      return runSqliteTransaction(db, () => {
        const changed = db.prepare(`
          UPDATE unified_commitments SET status = ?, lease_owner = NULL, lease_until = NULL,
            version = version + 1, updated_at = ?, failure_reason = ?
          WHERE id = ? AND status = 'unknown' AND version = ?
        `).run(input.outcome, input.now, input.outcome === 'failed' ? 'verified_failed' : null, input.id, input.expectedVersion)
        if (!changed.changes) return null
        db.prepare(`
          INSERT INTO commitment_reconciliations
          (commitment_id, version, source, actor_id, evidence_sha256, outcome, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(input.id, input.expectedVersion, input.source, input.actorId, input.evidenceSha256, input.outcome, input.now)
        return readCommitment(input.id)
      })
    },

    async approveAndClaim(input) {
      const until = input.now + input.leaseDurationMs
      if (!input.leaseOwner.trim() || !Number.isSafeInteger(until) || input.leaseDurationMs <= 0) return null
      return updateCommitment(input.id, `
        UPDATE unified_commitments SET status = 'claimed', lease_owner = ?, lease_until = ?,
          attempts = attempts + 1, version = version + 1, updated_at = ?
        WHERE id = ? AND agent_id = ? AND version = ? AND status = 'awaiting_approval'
          AND execution_class = 'approval_deferred_action' AND risk_tier = 'L2_CONFIRM_REQUIRED' AND schedule_at <= ?
      `, input.leaseOwner, until, input.now, input.id, input.agentId, input.expectedVersion, input.now)
    },

    async approve(id, now) {
      return updateCommitment(id, `
        UPDATE unified_commitments
        SET status = 'pending', version = version + 1, updated_at = ?
        WHERE id = ? AND status = 'awaiting_approval' AND execution_class NOT IN ('approval_deferred_action','unclassified')
      `, now, id)
    },

    async reject(id, reason, now) {
      return updateCommitment(id, `
        UPDATE unified_commitments ${setCancelled} WHERE id = ? AND status = 'awaiting_approval'
      `, reason, now, id)
    },

    async retryFailedReminder(input) {
      return runSqliteTransaction(db, () => {
        const record = readCommitment(input.id)
        if (!record || record.version !== input.expectedVersion || !canRetryFailedReminder(record, input.requirePlatformDispatch)) return null
        db.prepare(`
          UPDATE unified_commitments SET status = 'pending', occurrence_at = COALESCE(occurrence_at, schedule_at),
            schedule_at = ?, attempts = 0, pre_dispatch_proof_sha256 = NULL, failure_reason = NULL,
            version = version + 1, updated_at = ?
          WHERE id = ?
        `).run(input.now, input.now, input.id)
        return readCommitment(input.id)
      })
    },

    async cleanupTerminal(now, requestedLimit = 100) {
      if (!Number.isSafeInteger(now) || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1) return 0
      return runSqliteTransaction(db, () => {
        const aged = db.prepare(`
          SELECT id, agent_id AS "agentId", idempotency_key AS "idempotencyKey" FROM unified_commitments
          WHERE status IN ('completed', 'failed', 'cancelled') AND updated_at <= ?
            AND NOT EXISTS (SELECT 1 FROM commitment_reconciliations WHERE commitment_id = unified_commitments.id)
          ORDER BY updated_at, id LIMIT ?
        `).all(now - commitmentRetentionMs, Math.min(requestedLimit, 1000)) as Pick<CommitmentRecord, 'id' | 'agentId' | 'idempotencyKey'>[]
        const insert = db.prepare('INSERT OR IGNORE INTO commitment_retired_keys (key_hash, retired_at) VALUES (?, ?)')
        const remove = db.prepare('DELETE FROM unified_commitments WHERE id = ?')
        for (const record of aged) {
          for (const key of commitmentRetirementKeys(digest, record.agentId, record.id, record.idempotencyKey)) insert.run(key, now)
          remove.run(record.id)
        }
        return aged.length
      })
    },

    async cancel(id, reason, now, expectedVersion) {
      return runSqliteTransaction(db, () => {
        const record = readCommitment(id)
        if (!record || (expectedVersion !== undefined && record.version !== expectedVersion)) return null
        const cancelled = db.prepare(`UPDATE unified_commitments ${setCancelled} WHERE id = ? AND ${cancellable}`).run(reason, now, id)
        if (cancelled.changes) return readCommitment(id)
        if (expectedVersion !== undefined) return null
        // Cancellation after dispatch can only withdraw authority. It cannot attest the external outcome.
        db.prepare(`
          UPDATE unified_commitments SET status = 'unknown', failure_reason = 'cancel_requested_after_dispatch',
            lease_owner = NULL, lease_until = NULL, version = version + 1, updated_at = ?
          WHERE id = ? AND status = 'executing'
        `).run(now, id)
        return null
      })
    },

    async purgeSubject(agentId, createdBy, target, now = Date.now()) {
      const scopeKey = target === undefined ? null : serializeUnifiedScopeKey(target)
      return runSqliteTransaction(db, () => ({ cancelled: redactCommitments(db, agentId, createdBy, scopeKey, now) }))
    },
  }
}
