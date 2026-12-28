/**
 * Platform-neutral Unified Event Bus & Proactive Scheduler contracts.
 *
 * Connects cron/recurring schedules, inbound webhooks, server/NAS health alerts,
 * RSS/GitHub feed updates, and L2/unknown commitment alerts into one auditable pipeline.
 */
import type { TrustDomain, UnifiedScopeKey } from './unifiedStorage.js'

export type JarvisEventCategory =
  | 'schedule'
  | 'webhook'
  | 'device_alert'
  | 'ops_metric'
  | 'feed_update'
  | 'approval_update'
  | 'custom'

export type JarvisEventSeverity = 'info' | 'warn' | 'critical'

export interface JarvisEventInput {
  readonly id?: string
  readonly category: JarvisEventCategory
  readonly source: string
  readonly severity: JarvisEventSeverity
  readonly title: string
  readonly summary: string
  readonly payload?: Readonly<Record<string, unknown>>
  readonly trustDomain: TrustDomain
  readonly agentId: string
  readonly scope?: UnifiedScopeKey
  readonly dedupeKey?: string
  readonly occurredAt?: number
}

export interface JarvisEvent {
  readonly id: string
  readonly category: JarvisEventCategory
  readonly source: string
  readonly severity: JarvisEventSeverity
  readonly title: string
  readonly summary: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly trustDomain: TrustDomain
  readonly agentId: string
  readonly scope?: UnifiedScopeKey
  readonly dedupeKey?: string
  readonly occurredAt: number
}

export type JarvisEventRuleAction = 'notify_owner' | 'enqueue_commitment' | 'trigger_turn' | 'log_only'

export interface JarvisEventRule {
  readonly id: string
  readonly categories?: readonly JarvisEventCategory[]
  readonly sources?: readonly string[]
  readonly minSeverity?: JarvisEventSeverity
  readonly action: JarvisEventRuleAction
  /** If true (default for non-critical), defers notifications during Owner quiet hours. */
  readonly respectQuietHours?: boolean
}

export interface JarvisEventPublishReceipt {
  readonly event: JarvisEvent
  readonly deduplicated: boolean
  readonly matchedRuleIds: readonly string[]
  readonly deferredForQuietHours: boolean
  readonly deliveredActions: readonly JarvisEventRuleAction[]
}

export interface JarvisEventFilter {
  readonly agentId?: string
  readonly category?: JarvisEventCategory
  readonly severity?: JarvisEventSeverity
  readonly limit?: number
}

export interface JarvisEventBus {
  publish(input: JarvisEventInput): Promise<JarvisEventPublishReceipt>
  subscribe(listener: (event: JarvisEvent) => void | Promise<void>): () => void
  registerRule(rule: JarvisEventRule): void
  removeRule(ruleId: string): boolean
  listRules(): readonly JarvisEventRule[]
  listRecent(filter?: JarvisEventFilter): readonly JarvisEvent[]
  getStats(): { readonly published: number; readonly deduplicated: number; readonly deferred: number; readonly ruleErrors: number }
}
