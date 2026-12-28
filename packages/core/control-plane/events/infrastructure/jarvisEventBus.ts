import { createHash, randomUUID } from 'node:crypto'

import type { JarvisEvent, JarvisEventBus, JarvisEventRule, JarvisEventRuleAction } from '../../../../plugin-sdk/contracts/eventBus.js'
import type { UnifiedScopeKey, UnifiedStoragePort } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { matchesEventRule, shouldDeferForQuietHours, validateJarvisEventInput, type QuietHours } from '../domain/eventPolicy.js'

export interface JarvisEventBusOptions {
  readonly storage?: UnifiedStoragePort
  readonly tenantId?: string
  readonly ownerScopeForAgent?: (agentId: string) => UnifiedScopeKey
  readonly initialRules?: readonly JarvisEventRule[]
  readonly maxRecentEvents?: number
  readonly dedupeWindowMs?: number
  readonly getQuietHours?: (agentId: string) => Promise<QuietHours | null> | QuietHours | null
  readonly onNotifyOwner?: (event: JarvisEvent) => Promise<void> | void
  readonly onTriggerTurn?: (event: JarvisEvent) => Promise<void> | void
  readonly now?: () => number
}

function defaultOwnerScope(agentId: string): UnifiedScopeKey {
  return { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'owner' }
}

export function createJarvisEventBus(options: JarvisEventBusOptions = {}): JarvisEventBus {
  const {
    storage, ownerScopeForAgent = defaultOwnerScope, initialRules = [], maxRecentEvents = 200,
    dedupeWindowMs = 60_000, getQuietHours, onNotifyOwner, onTriggerTurn, now = Date.now,
  } = options
  const capacity = Number.isFinite(maxRecentEvents) ? Math.max(0, Math.trunc(maxRecentEvents)) : 200
  const recent: JarvisEvent[] = []
  let nextRecentIndex = 0
  // In-process event busses without persistence are only used by standalone consumers.
  const ephemeral = storage?.deliveries ? undefined : new Map<string, number>()
  const listeners = new Set<Parameters<JarvisEventBus['subscribe']>[0]>()
  const rules = new Map(initialRules.map(rule => [rule.id, rule] as const))
  const stats = { published: 0, deduplicated: 0, deferred: 0, ruleErrors: 0 }

  async function enqueueEventCommitment(
    store: UnifiedStoragePort['commitments'], event: JarvisEvent, rule: JarvisEventRule, ts: number, wakeAt?: number,
  ): Promise<void> {
    const scope = wakeAt === undefined ? event.scope : undefined
    if (scope && (scope.agentId !== event.agentId || scope.trustDomain !== event.trustDomain)) {
      throw new Error('Event scope must match its agentId and trustDomain')
    }
    const target = scope ?? ownerScopeForAgent(event.agentId)
    await store.create({
      agentId: event.agentId,
      trustDomain: target.trustDomain,
      target,
      createdBy: 'jarvis-event-bus',
      kind: wakeAt === undefined ? 'deferred_action' : 'reminder',
      executionClass: wakeAt === undefined ? 'event_deferred_action' : 'reminder',
      riskTier: 'L1_SAFE_WRITE',
      title: event.title,
      payloadJson: JSON.stringify({ event, ruleId: rule.id, action: rule.action }),
      idempotencyKey: `jarvis-event:${JSON.stringify([event.trustDomain, event.id, rule.id, rule.action])}`,
      scheduleAt: wakeAt ?? ts,
      now: ts,
    })
  }

  return {
    async publish(input) {
      const ts = now()
      const event = validateJarvisEventInput(input, randomUUID(), ts)
      const durable = input.id !== undefined
      if (event.category === 'webhook' && storage?.deliveries && !durable) throw new TypeError('Delivery id required')
      const windowed = !durable && event.dedupeKey !== undefined && dedupeWindowMs > 0
      const claim = durable || windowed ? {
        claimId: randomUUID(), now: ts, expiresAt: durable ? null : ts + dedupeWindowMs,
        deliveryKey: createHash('sha256').update(JSON.stringify([
          options.tenantId, event.agentId, event.trustDomain, event.scope?.scopeKind, event.scope?.scopeId,
          event.scope?.ownerUserId, event.source,
          ...(durable ? ['delivery', event.id] : ['window', event.severity === 'critical', event.dedupeKey]),
        ])).digest('hex'),
      } : undefined
      if (claim) {
        if (ephemeral) {
          for (const [key, until] of ephemeral) if (until <= ts) ephemeral.delete(key)
        }
        const claimed = storage?.deliveries?.claim(claim) ?? !ephemeral?.has(claim.deliveryKey)
        if (!claimed) {
          stats.deduplicated++
          return { event, deduplicated: true, matchedRuleIds: [], deferredForQuietHours: false, deliveredActions: [] }
        }
        ephemeral?.set(claim.deliveryKey, claim.expiresAt ?? Infinity)
      }

      let failed = false
      stats.published++
      if (capacity > 0) {
        recent[nextRecentIndex] = event
        nextRecentIndex = (nextRecentIndex + 1) % capacity
      }
      const notifications = Promise.allSettled([...listeners].map(async listener => listener(event)))

      const matchedRuleIds: string[] = []
      const deliveredActions: JarvisEventRuleAction[] = []
      let deferredForQuietHours = false
      let quietHours: Promise<QuietHours | null> | undefined
      for (const rule of [...rules.values()]) {
        try {
          if (!matchesEventRule(rule, event)) continue
          matchedRuleIds.push(rule.id)
          switch (rule.action) {
            case 'notify_owner':
            case 'trigger_turn': {
              if (storage && getQuietHours && event.severity !== 'critical' && rule.respectQuietHours !== false) {
                quietHours ??= Promise.resolve(getQuietHours(event.agentId))
                const decision = shouldDeferForQuietHours({ severity: event.severity, now: ts, quietHours: await quietHours })
                if (decision.defer) {
                  await enqueueEventCommitment(storage.commitments, event, rule, ts, decision.wakeAt)
                  deferredForQuietHours = true
                  break
                }
              }
              const deliver = rule.action === 'notify_owner' ? onNotifyOwner : onTriggerTurn
              if (deliver) {
                await deliver(event)
                deliveredActions.push(rule.action)
              }
              break
            }
            case 'enqueue_commitment':
              if (storage) {
                await enqueueEventCommitment(storage.commitments, event, rule, ts)
                deliveredActions.push(rule.action)
              }
              break
            case 'log_only':
              deliveredActions.push(rule.action)
              break
          }
        } catch {
          failed = true
          stats.ruleErrors++
        }
      }
      if (deferredForQuietHours) stats.deferred++
      const results = await notifications
      if (claim) storage?.deliveries?.settle(claim, failed || results.some(r => r.status === 'rejected') ? 'partial' : 'delivered')
      return { event, deduplicated: false, matchedRuleIds, deferredForQuietHours, deliveredActions }
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    registerRule(rule) {
      rules.set(rule.id, rule)
    },
    removeRule(ruleId) {
      return rules.delete(ruleId)
    },
    listRules() {
      return [...rules.values()]
    },
    listRecent(filter = {}) {
      const requestedLimit = filter.limit ?? recent.length
      const limit = Number.isFinite(requestedLimit) ? Math.max(0, Math.trunc(requestedLimit)) : recent.length
      const matches: JarvisEvent[] = []
      for (let offset = 0; offset < recent.length && matches.length < limit; offset++) {
        const index = (nextRecentIndex - 1 - offset + recent.length) % recent.length
        const event = recent[index]!
        if (filter.agentId !== undefined && event.agentId !== filter.agentId) continue
        if (filter.category !== undefined && event.category !== filter.category) continue
        if (filter.severity !== undefined && event.severity !== filter.severity) continue
        matches.push(event)
      }
      return matches
    },
    getStats() {
      return { ...stats }
    },
  }
}
