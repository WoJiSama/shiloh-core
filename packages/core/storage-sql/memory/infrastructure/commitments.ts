import { randomUUID } from 'node:crypto'
import type { SqlExecutor, SqlValue } from '../../../contracts/persistence.js'
import type { CommitmentRecord, UnifiedCommitmentStore } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { executionClassFor, workerClasses } from '../../../contracts/modules/storage/domain/commitmentRouting.js'
import { canCancelCommitment, canRetryFailedReminder, commitmentRetentionMs, commitmentRetirementKeys, isPlatformReminder } from '../../../contracts/modules/storage/domain/commitmentManagement.js'
import { digest, key, limit, tables, type MemoryContext } from './shared.js'

const active = (record: CommitmentRecord, owner: string, now: number) =>
  (record.status === 'claimed' || record.status === 'executing') && record.leaseOwner === owner &&
    record.leaseUntil !== null && record.leaseUntil >= now
const proof = (hash: string) => /^[a-f0-9]{64}$/iu.test(hash)
const release = { leaseOwner: null, leaseUntil: null } as const
const bySchedule = (a: CommitmentRecord, b: CommitmentRecord) => a.scheduleAt - b.scheduleAt || a.createdAt - b.createdAt ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
const validLease = (owner: string, now: number, duration: number) =>
  !!owner.trim() && duration > 0 && Number.isSafeInteger(now + duration)

export function createCommitments(ctx: MemoryContext) {
  const { db, scene, get, put, remove, rows, write } = ctx
  const read = (sql: SqlExecutor, id: string) => get<CommitmentRecord>(sql, tables.commitments, id)
  const save = (sql: SqlExecutor, record: CommitmentRecord) => put(sql, tables.commitments, record.id, record, {
    agentId: record.agentId, scopeKey: record.targetScopeKey, at: record.scheduleAt, state: record.status,
  })
  const records = async (sql: SqlExecutor, clause = '', args: readonly SqlValue[] = []) =>
    (await rows<CommitmentRecord>(sql, tables.commitments, clause, args)).map(row => row.value)
  const update = (id: string, now: number, change: (record: CommitmentRecord, sql: SqlExecutor) =>
    Partial<CommitmentRecord> | null | Promise<Partial<CommitmentRecord> | null>) => write(async sql => {
    const record = await read(sql, id)
    if (!record) return null
    const patch = await change(record, sql)
    if (!patch) return null
    const next = { ...record, ...patch, version: record.version + 1, updatedAt: now }
    await save(sql, next)
    return next
  })
  const byAgent = (sql: SqlExecutor, agentId: string) => records(sql, ' AND agent_id = ?', [digest(agentId)])
  async function isRetired(sql: SqlExecutor, agentId: string, id?: string, idempotencyKey?: string | null) {
    for (const retired of commitmentRetirementKeys(digest, agentId, id, idempotencyKey)) {
      if (await get<number>(sql, tables.reconciliations, retired) !== null) return true
    }
    return false
  }
  async function purge(sql: SqlExecutor, agentId: string, createdBy: string, scopeKey: string | null, now: number) {
    let cancelled = 0
    for (const record of await byAgent(sql, agentId)) {
      if (record.createdBy !== createdBy || (scopeKey !== null && record.targetScopeKey !== scopeKey)) continue
      const status = canCancelCommitment(record) ? 'cancelled' : record.status === 'executing' ? 'unknown' : record.status
      if (status === 'cancelled' && record.status !== status) cancelled++
      for (const retired of commitmentRetirementKeys(digest, agentId, undefined, record.idempotencyKey)) {
        await put(sql, tables.reconciliations, retired, now, { state: 'retired', at: now })
      }
      await save(sql, { ...record, ...release, status, title: '', payloadJson: '{}', resultJson: null, idempotencyKey: null,
        failureReason: 'subject_erased', updatedAt: now, version: record.version + 1 })
    }
    return { cancelled }
  }
  const store: UnifiedCommitmentStore = {
    create: input => write(async sql => {
      const target = scene(input.target)
      if (target.scope.agentId !== input.agentId || target.scope.trustDomain !== input.trustDomain ||
        !input.title.trim() || !Number.isSafeInteger(input.scheduleAt)) throw new Error('Invalid commitment')
      JSON.parse(input.payloadJson)
      const id = input.id ?? randomUUID()
      const executionClass = executionClassFor(input)
      if (await isRetired(sql, input.agentId, id, input.idempotencyKey)) {
        throw new Error('Commitment identity has been retired')
      }
      const existing = await read(sql, id)
      if (existing) {
        if (existing.targetScopeKey !== target.scopeKey) throw new Error('Commitment ID belongs to another scope')
        return { record: existing, created: false }
      }
      if (input.idempotencyKey !== undefined) {
        const duplicate = (await byAgent(sql, input.agentId))
          .find(record => record.idempotencyKey === input.idempotencyKey)
        if (duplicate) {
          if (duplicate.targetScopeKey !== target.scopeKey) throw new Error('Commitment key belongs to another scope')
          return { record: duplicate, created: false }
        }
      }
      const record: CommitmentRecord = {
        id, executionClass, agentId: input.agentId, trustDomain: input.trustDomain, target: target.scope,
        targetScopeKey: target.scopeKey, createdBy: input.createdBy, kind: input.kind, riskTier: input.riskTier, title: input.title,
        payloadJson: input.payloadJson, ...(input.platformDispatch === true ? { platformDispatch: true } : {}), idempotencyKey: input.idempotencyKey ?? null, scheduleAt: input.scheduleAt,
        cronExpr: input.cronExpr ?? null, status: executionClass === 'unclassified' ? 'unknown' :
          input.riskTier === 'L2_CONFIRM_REQUIRED' ? 'awaiting_approval' : 'pending',
        ...release, preDispatchProofSha256: null, resultJson: null, failureReason: executionClass === 'unclassified' ? 'unclassified_execution' : null,
        attempts: 0, maxAttempts: Math.max(1, limit(input.maxAttempts, 3)), version: 1, createdAt: input.now, updatedAt: input.now,
      }
      await save(sql, record)
      return { record, created: true }
    }),
    get: id => read(db, id),
    async list(filter = {}) {
      const target = filter.target ? scene(filter.target) : undefined
      const candidates = target ? await records(db, ' AND scene_id = ?', [target.sceneId])
        : filter.agentId !== undefined ? await byAgent(db, filter.agentId) : await records(db)
      const matching = candidates.filter(record => (filter.agentId === undefined || record.agentId === filter.agentId)
        && (filter.createdBy === undefined || record.createdBy === filter.createdBy)
        && (filter.statuses === undefined || filter.statuses.includes(record.status))).sort(bySchedule)
      return filter.limit === undefined ? matching : matching.slice(0, limit(filter.limit, 100, Number.MAX_SAFE_INTEGER))
    },
    async summarizeExecutions(agentId, since, through, sampleLimit) {
      const matching = await byAgent(db, agentId)
      const outcomes = matching.filter(record => record.updatedAt >= since && record.updatedAt <= through)
      const failures = outcomes.filter(record => record.status === 'failed' || record.status === 'unknown')
        .sort((a, b) => b.updatedAt - a.updatedAt || bySchedule(a, b)).slice(0, limit(sampleLimit, 10))
        .map(({ title, status, failureReason }) => ({ title, status, failureReason }))
      return { completed: outcomes.filter(record => record.status === 'completed').length,
        failed: outcomes.filter(record => record.status === 'failed').length,
        unknown: outcomes.filter(record => record.status === 'unknown').length,
        pendingApprovals: matching.filter(record => record.status === 'awaiting_approval').length, failures }
    },
    claimDue: input => write(async sql => {
      const worker = input.worker ?? 'scheduler'
      if (!Object.hasOwn(workerClasses, worker) || !validLease(input.leaseOwner, input.now, input.leaseDurationMs)) throw new Error('Invalid commitment lease')
      const claimed: CommitmentRecord[] = []
      const candidates = (await records(sql, ' AND record_state = ? AND event_ms <= ?', ['pending', input.now])).sort(bySchedule)
      for (const record of candidates) {
        if (input.platformOwnerUserId !== undefined &&
            (worker !== 'scheduler' || input.agentId === undefined || input.platformOwnerUserId !== ctx.partition[1] ||
             !isPlatformReminder(record, input.agentId, input.platformOwnerUserId))) continue
        if (claimed.length >= limit(input.limit, 20)) break
        const extra = record.trustDomain === 'owner' && (record.kind === 'reminder' || record.kind === 'recurring_task')
          && input.additionalOwnerReminderAgentIds?.includes(record.agentId)
        if (record.executionClass !== workerClasses[worker] || (input.id !== undefined && record.id !== input.id)
          || (input.agentId !== undefined && record.agentId !== input.agentId && !extra)) continue
        const next: CommitmentRecord = { ...record, status: 'claimed', leaseOwner: input.leaseOwner,
          leaseUntil: input.now + input.leaseDurationMs, attempts: record.attempts + 1, version: record.version + 1, updatedAt: input.now }
        await save(sql, next)
        claimed.push(next)
      }
      return claimed
    }),
    renewLease: (id, owner, until, now) => write(async sql => {
      const record = await read(sql, id)
      if (!record || !active(record, owner, now) || !Number.isSafeInteger(until) || until < now) return false
      await save(sql, { ...record, leaseUntil: until })
      return true
    }),
    beginExecution: input => update(input.id, input.now, record =>
      record.status === 'claimed' && active(record, input.leaseOwner, input.now) && proof(input.preDispatchProofSha256)
        ? { status: 'executing', preDispatchProofSha256: input.preDispatchProofSha256 } : null),
    complete: input => update(input.id, input.now, record => {
      if (!active(record, input.leaseOwner, input.now) ||
        (record.status !== 'executing' && (record.executionClass !== 'reminder' || record.riskTier !== 'L0_READ'))) return null
      if (input.nextScheduleAt === undefined) return { ...release, status: 'completed', resultJson: input.resultJson ?? null, failureReason: null }
      if (record.executionClass !== 'reminder' || !Number.isSafeInteger(input.nextScheduleAt)) return null
      return { ...release, status: 'pending', scheduleAt: input.nextScheduleAt, occurrenceAt: input.nextScheduleAt, attempts: 0, preDispatchProofSha256: null,
        resultJson: input.resultJson ?? record.resultJson, failureReason: null }
    }),
    fail: input => update(input.id, input.now, record => {
      if (!active(record, input.leaseOwner, input.now)) return null
      if (input.retryAt !== undefined && (record.executionClass === 'approval_deferred_action' || !Number.isSafeInteger(input.retryAt))) return null
      if (input.defer && (input.retryAt === undefined || record.executionClass !== 'reminder')) return null
      if (input.retryAt !== undefined && (input.defer || record.attempts < record.maxAttempts)) return {
        ...release, status: 'pending', scheduleAt: input.retryAt, occurrenceAt: record.occurrenceAt ?? record.scheduleAt,
        attempts: input.defer ? Math.max(0, record.attempts - 1) : record.attempts, failureReason: input.reason, preDispatchProofSha256: null,
        resultJson: input.resultJson ?? record.resultJson,
      }
      return { ...release, status: 'failed', failureReason: input.reason, resultJson: input.resultJson ?? record.resultJson }
    }),
    markUnknown: input => update(input.id, input.now, record => record.status === 'executing' &&
      (input.leaseOwner === undefined || input.leaseOwner === record.leaseOwner)
      ? { ...release, status: 'unknown', failureReason: input.reason, resultJson: input.resultJson ?? record.resultJson } : null),
    reapExpiredLeases: (now, platform) => write(async sql => {
      let requeued = 0
      let markedUnknown = 0
      for (const record of await records(sql, ' AND record_state IN (?, ?)', ['claimed', 'executing'])) {
        if (record.leaseUntil === null || record.leaseUntil >= now) continue
        if (platform && (platform.ownerUserId !== ctx.partition[1] ||
          !isPlatformReminder(record, platform.agentId, platform.ownerUserId))) continue
        const next = { ...record, ...release, version: record.version + 1, updatedAt: now }
        if (record.status === 'executing') {
          await save(sql, { ...next, status: 'unknown', failureReason: 'execution_lease_expired' })
          markedUnknown++
        } else {
          await save(sql, { ...next, status: record.executionClass === 'approval_deferred_action' ? 'awaiting_approval' : 'pending' })
          requeued++
        }
      }
      return { requeued, markedUnknown }
    }),
    approveAndClaim: input => update(input.id, input.now, record =>
      record.status === 'awaiting_approval' && record.agentId === input.agentId && record.version === input.expectedVersion &&
      record.executionClass === 'approval_deferred_action' && record.riskTier === 'L2_CONFIRM_REQUIRED' &&
      record.scheduleAt <= input.now && validLease(input.leaseOwner, input.now, input.leaseDurationMs)
        ? { status: 'claimed', attempts: record.attempts + 1, leaseOwner: input.leaseOwner, leaseUntil: input.now + input.leaseDurationMs } : null),
    reconcile: input => update(input.id, input.now, async (record, sql) => {
      if (record.status !== 'unknown' || record.version !== input.expectedVersion ||
        !['manual', 'receipt'].includes(input.source) || !['completed', 'failed'].includes(input.outcome) ||
        !input.actorId.trim() || !proof(input.evidenceSha256)) return null
      await put(sql, tables.reconciliations, key(input.id, String(input.expectedVersion)), input,
        { agentId: record.agentId, scopeKey: record.targetScopeKey, at: input.now })
      return { ...release, status: input.outcome, failureReason: input.outcome === 'failed' ? 'verified_failed' : null }
    }),
    approve: (id, now) => update(id, now, record => record.status === 'awaiting_approval' &&
      record.executionClass !== 'approval_deferred_action' && record.executionClass !== 'unclassified' ? { status: 'pending' } : null),
    reject: (id, reason, now) => update(id, now, record => record.status === 'awaiting_approval'
      ? { ...release, status: 'cancelled', failureReason: reason } : null),
    retryFailedReminder: input => update(input.id, input.now, record =>
      record.version === input.expectedVersion && canRetryFailedReminder(record, input.requirePlatformDispatch) &&
      (!input.requirePlatformDispatch || isPlatformReminder(record, record.agentId, ctx.partition[1])) ? {
        ...release, status: 'pending', scheduleAt: input.now, occurrenceAt: record.occurrenceAt ?? record.scheduleAt,
        attempts: 0, preDispatchProofSha256: null, failureReason: null,
      } : null),
    cleanupTerminal: (now, requestedLimit = 100) => write(async sql => {
      if (!Number.isSafeInteger(now) || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1) return 0
      const candidates = (await records(sql, ' AND record_state IN (?, ?, ?)', ['completed', 'failed', 'cancelled']))
        .filter(record => record.updatedAt <= now - commitmentRetentionMs)
        .sort((a, b) => a.updatedAt - b.updatedAt || bySchedule(a, b))
      const evidence = new Set((await rows<{ id: string }>(sql, tables.reconciliations, ' AND record_state <> ?', ['retired']))
        .map(row => row.value.id))
      let purged = 0
      for (const record of candidates) {
        if (purged >= Math.min(requestedLimit, 1000)) break
        if (evidence.has(record.id)) continue
        for (const retired of commitmentRetirementKeys(digest, record.agentId, record.id, record.idempotencyKey)) {
          await put(sql, tables.reconciliations, retired, now, { state: 'retired', at: now })
        }
        await remove(sql, tables.commitments, record.id)
        purged++
      }
      return purged
    }),
    async cancel(id, reason, now, expectedVersion) {
      const result = await update(id, now, record => {
        if (expectedVersion !== undefined && record.version !== expectedVersion) return null
        if (canCancelCommitment(record)) return { ...release, status: 'cancelled', failureReason: reason }
        return expectedVersion === undefined && record.status === 'executing'
          ? { ...release, status: 'unknown', failureReason: 'cancel_requested_after_dispatch' } : null
      })
      return result?.status === 'cancelled' ? result : null
    },
    purgeSubject: (agentId, createdBy, target, now = Date.now()) => write(sql => {
      const parsed = target ? scene(target) : undefined
      if (parsed && parsed.scope.agentId !== agentId) throw new Error('Purge target belongs to another agent')
      return purge(sql, agentId, createdBy, parsed?.scopeKey ?? null, now)
    }),
  }
  return { store, purge, save, isRetired }
}
