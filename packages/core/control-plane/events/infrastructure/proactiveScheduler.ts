import { createHash } from 'node:crypto'

import type { JarvisEventBus } from '../../../../plugin-sdk/contracts/eventBus.js'
import type { CommitmentRecord, UnifiedStoragePort } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { matchesEventRule, validateJarvisEventInput } from '../domain/eventPolicy.js'
import { computeNextRecurringSchedule } from '../domain/eventPolicy.js'

export type CommitmentDispatchOutcome =
  | { readonly status: 'completed'; readonly resultJson?: string; readonly nextScheduleAt?: number }
  | { readonly status: 'failed'; readonly reason: string; readonly retryAt?: number; readonly defer?: boolean; readonly resultJson?: string }
  | { readonly status: 'unknown'; readonly reason: string; readonly resultJson?: string }

export interface ProactiveSchedulerOptions {
  readonly storage: UnifiedStoragePort
  readonly eventBus?: JarvisEventBus
  readonly leaseOwner: string
  readonly leaseDurationMs?: number
  readonly batchLimit?: number
  readonly agentId?: string
  readonly additionalOwnerReminderAgentIds?: readonly string[]
  readonly platformOwnerUserId?: string
  readonly pollIntervalMs?: number
  readonly getTimezoneOffsetHours?: () => number
  readonly dispatchCommitment: (record: CommitmentRecord) => Promise<CommitmentDispatchOutcome>
  readonly now?: () => number
}

export interface ProactiveSchedulerTickReport {
  readonly reaped: { readonly requeued: number; readonly markedUnknown: number }
  readonly claimedCount: number
  readonly completedCount: number
  readonly failedCount: number
  readonly unknownCount: number
}

export interface ProactiveScheduler {
  tick(at?: number): Promise<ProactiveSchedulerTickReport>
  start(): void
  stop(): void
}

export function createProactiveScheduler(options: ProactiveSchedulerOptions): ProactiveScheduler {
  return createWorker(options, 'scheduler')
}

/** Only rule-backed notifications are allowed here. A queued event cannot start a tool or a Turn. */
export function createDeferredEventWorker(options: Omit<ProactiveSchedulerOptions, 'dispatchCommitment' | 'additionalOwnerReminderAgentIds'> & {
  readonly eventBus: JarvisEventBus
  readonly deliver: (event: import('../../../../plugin-sdk/contracts/eventBus.js').JarvisEvent) => Promise<boolean>
}): ProactiveScheduler {
  return createWorker({
    ...options,
    async dispatchCommitment(record) {
      const payload = JSON.parse(record.payloadJson)
      const rule = options.eventBus.listRules().find(r => r.id === payload.ruleId)
      const event = validateJarvisEventInput(payload.event, record.id, record.scheduleAt)
      if (!rule || rule.action !== 'enqueue_commitment' || payload.action !== rule.action ||
          record.createdBy !== 'jarvis-event-bus' || event.agentId !== record.agentId || !matchesEventRule(rule, event) ||
          record.idempotencyKey !== `jarvis-event:${JSON.stringify([event.trustDomain, event.id, rule.id, rule.action])}`) {
        return { status: 'failed', reason: 'event_rule_no_longer_authorized' }
      }
      return await options.deliver(event)
        ? { status: 'completed', resultJson: JSON.stringify({ deliveredEventId: event.id }) }
        : { status: 'failed', reason: 'event_delivery_failed' }
    },
  }, 'event')
}

function createWorker(options: ProactiveSchedulerOptions, worker: 'scheduler' | 'event'): ProactiveScheduler {
  const {
    storage: { commitments }, eventBus, leaseOwner, leaseDurationMs = 60_000, batchLimit = 20,
    agentId, additionalOwnerReminderAgentIds, platformOwnerUserId, pollIntervalMs = 5_000, getTimezoneOffsetHours, dispatchCommitment, now = Date.now,
  } = options
  if (platformOwnerUserId !== undefined && (!agentId || !platformOwnerUserId || worker !== 'scheduler')) {
    throw new TypeError('Invalid platform reminder worker')
  }
  let cleanupAfter = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let activeTick: Promise<ProactiveSchedulerTickReport> | undefined

  async function runTick(at?: number): Promise<ProactiveSchedulerTickReport> {
    const clock = () => at ?? now()
    const ts = clock()
    const platform = platformOwnerUserId !== undefined && agentId !== undefined
      ? { agentId, ownerUserId: platformOwnerUserId } : undefined
    const reaped = await commitments.reapExpiredLeases(ts, platform)
    if (worker === 'scheduler' && commitments.cleanupTerminal && ts >= cleanupAfter) {
      await commitments.cleanupTerminal(ts)
      cleanupAfter = ts + 6 * 60 * 60 * 1_000
    }
    if (reaped.markedUnknown > 0) {
      await eventBus?.publish({
        category: 'approval_update', source: 'proactive-scheduler', severity: 'critical',
        title: '检测到执行超时进入 unknown 状态的承诺',
        summary: `有 ${reaped.markedUnknown} 条承诺的执行租约已过期，需要人工核实执行结果。`,
        agentId: agentId ?? 'shiloh', trustDomain: 'owner', occurredAt: ts,
        payload: { markedUnknown: reaped.markedUnknown },
      })
    }

    const claimed = await commitments.claimDue({
      worker, now: ts, leaseOwner, leaseDurationMs, limit: batchLimit,
      ...(agentId === undefined ? {} : { agentId }),
      ...(platformOwnerUserId === undefined ? {} : { platformOwnerUserId }),
      ...(additionalOwnerReminderAgentIds === undefined ? {} : { additionalOwnerReminderAgentIds }),
    })
    let completedCount = 0
    let failedCount = 0
    let unknownCount = 0
    for (const record of claimed) {
      if (record.executionClass !== (worker === 'event' ? 'event_deferred_action' : 'reminder')) continue
      const { id } = record
      const proof = createHash('sha256').update(JSON.stringify([
        id, record.executionClass, record.version, record.targetScopeKey, record.kind, record.riskTier,
        record.title, record.payloadJson, record.scheduleAt, leaseOwner,
      ])).digest('hex')
      const executing = await commitments.beginExecution({ id, leaseOwner, preDispatchProofSha256: proof, now: clock() })
      if (!executing) continue

      let reason = 'Could not record the commitment dispatch outcome'
      let resultJson: string | undefined
      try {
        const outcome = await dispatchCommitment(executing)
        const lease = { id, leaseOwner, now: clock() }
        if (outcome.status === 'unknown') {
          reason = outcome.reason
          resultJson = outcome.resultJson
        } else if (executing.leaseUntil !== null && executing.leaseUntil < lease.now) {
          reason = 'execution_lease_expired'
        } else if (outcome.status === 'completed') {
          const nextScheduleAt = outcome.nextScheduleAt ?? (executing.kind === 'recurring_task'
            ? computeNextRecurringSchedule(executing.cronExpr, lease.now, getTimezoneOffsetHours?.() ?? 0)
            : undefined)
          const settled = await commitments.complete({
            ...lease,
            ...(outcome.resultJson === undefined ? {} : { resultJson: outcome.resultJson }),
            ...(nextScheduleAt === undefined ? {} : { nextScheduleAt }),
          })
          if (settled) {
            completedCount++
            continue
          }
        } else {
          const settled = await commitments.fail({
            ...lease, reason: outcome.reason,
            ...(outcome.retryAt === undefined ? {} : { retryAt: outcome.retryAt }),
            ...(outcome.defer ? { defer: true } : {}),
            ...(outcome.resultJson === undefined ? {} : { resultJson: outcome.resultJson }),
          })
          if (settled) {
            if (!outcome.defer) failedCount++
            if (outcome.reason === 'owner_delivery_confirmed_failed') {
              const paused = settled.status === 'failed' && executing.kind === 'recurring_task'
              await eventBus?.publish({
                category: 'approval_update', source: 'proactive-scheduler', severity: 'warn',
                title: paused ? '周期提醒已暂停' : '提醒渠道投递失败',
                summary: settled.status === 'pending' ? '已安排重试。' : '外部渠道重试已用尽，请检查任务与渠道。',
                agentId: agentId ?? executing.agentId, trustDomain: 'owner', occurredAt: lease.now,
                payload: { commitmentId: id, status: settled.status, ...(settled.status === 'pending' ? { retryAt: settled.scheduleAt } : {}) },
              }).catch(() => {})
            }
            continue
          }
        }
      } catch (error) {
        reason = error instanceof Error ? error.message : typeof error === 'string' ? error : reason
      }

      const failedAt = clock()
      const unknown = await commitments.markUnknown({
        id, leaseOwner, reason, ...(resultJson === undefined ? {} : { resultJson }), now: failedAt,
      })
      if (unknown) unknownCount++
      await eventBus?.publish({
        category: 'approval_update', source: 'proactive-scheduler', severity: 'critical',
        title: '承诺执行结果未知', summary: reason.slice(0, 2000),
        agentId: executing.agentId, trustDomain: 'owner', occurredAt: failedAt,
        payload: { commitmentId: id, reason },
      })
    }
    return { reaped, claimedCount: claimed.length, completedCount, failedCount, unknownCount }
  }

  function tick(at?: number): Promise<ProactiveSchedulerTickReport> {
    activeTick ??= Promise.resolve().then(() => runTick(at)).finally(() => { activeTick = undefined })
    return activeTick
  }

  return {
    tick,
    start() {
      if (timer !== undefined) return
      timer = setInterval(() => {
        if (!activeTick) void tick().catch(() => {
          // The next interval can retry after a failed poll.
        })
      }, pollIntervalMs)
      timer.unref?.()
    },
    stop() {
      clearInterval(timer)
      timer = undefined
    },
  }
}
