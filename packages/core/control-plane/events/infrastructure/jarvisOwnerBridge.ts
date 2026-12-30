import type { JarvisEvent, JarvisEventSeverity } from '../../../../plugin-sdk/contracts/eventBus.js'
import type { JarvisOwnerBridgeDeliveryReport } from '../../../../plugin-sdk/contracts/jarvisSettings.js'
import type { MobilePushPayload } from '../../../../plugin-sdk/contracts/mobileCompanion.js'
import type { CommitmentRecord, UnifiedScopeKey, UnifiedStoragePort, WorkingMessageRecord } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import type { MobilePushRouter } from '../../mobile/infrastructure/mobilePushRouter.js'
import type { PersonaVoiceRenderer } from '../../../../plugin-sdk/contracts/voiceRender.js'
import type { CommitmentDispatchOutcome } from './proactiveScheduler.js'

export interface JarvisOwnerBridgeOptions {
  readonly scopedOwner?: boolean
  readonly storage: UnifiedStoragePort
  readonly agentId: string
  readonly ownerUserId: string
  readonly defaultWebSessionId?: string
  readonly allowBackground?: (event:JarvisEvent)=>boolean
  readonly sendQqOwnerText?: (text: string, signal?: AbortSignal, source?: { accountId: string; agentId: string }) =>
    Promise<boolean | void | 'unknown' | 'unavailable'>
  readonly isQqReminderAgent?: (agentId: string) => boolean
  readonly getPushRouter?: () => MobilePushRouter | undefined
  readonly isQqMemorySyncEnabled?: () => boolean
  readonly onOwnerEvent?: (event: JarvisEvent) => void | Promise<void>
  readonly voiceRenderer?: PersonaVoiceRenderer
  readonly resolvePersonaName?: () => string
  readonly now?: () => number
}

export interface JarvisOwnerBridge {
  deliverOwnerEvent(event: JarvisEvent, signal?: AbortSignal, requested?: boolean, excludeTargets?: readonly string[]): Promise<JarvisOwnerBridgeDeliveryReport>
  dispatchScheduledCommitment(record: CommitmentRecord, signal?: AbortSignal): Promise<CommitmentDispatchOutcome>
  mirrorQqOwnerMessage(input: {
    readonly role: 'user' | 'assistant'
    readonly text: string
    readonly senderName?: string
    readonly platformMessageId?: string
    readonly createdAt?: number
  }): Promise<{ readonly mirrored: boolean }>
  getRecentQqOwnerContext(limit?: number): Promise<readonly WorkingMessageRecord[]>
}

const severityLabels: Readonly<Record<JarvisEventSeverity, string>> = { info: '信息', warn: '警告', critical: '紧急' }
const notificationLimit = 1_200
const deepLink = '/#/jarvis'

function clipText(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')
}

function cleanTitle(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : ''
}

function notificationText(heading: string, body: string): string {
  return clipText(body ? `${heading}\n${body}` : heading, notificationLimit)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parsePayload(payloadJson: string): Record<string, unknown> | undefined {
  try { return asRecord(JSON.parse(payloadJson)) } catch { return undefined }
}

export function createJarvisOwnerBridge(options: JarvisOwnerBridgeOptions): JarvisOwnerBridge {
  const {
    storage, agentId, ownerUserId, defaultWebSessionId = 'default', sendQqOwnerText,
    getPushRouter, isQqReminderAgent, isQqMemorySyncEnabled, onOwnerEvent, voiceRenderer, resolvePersonaName, now = Date.now,
  } = options
  const getPersonaName = (): string => {
    if (!resolvePersonaName) return 'Jarvis'
    try {
      return resolvePersonaName().trim() || '希洛'
    } catch {
      return '希洛'
    }
  }
  const webScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, ...(options.scopedOwner ? { ownerUserId } : {}), scopeKind: 'owner', scopeId: `web:${defaultWebSessionId}` }
  const qqScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, ...(options.scopedOwner ? { ownerUserId } : {}), scopeKind: 'private', scopeId: `qq:${ownerUserId}` }

  const activeDeliveries = new Map<string, Promise<JarvisOwnerBridgeDeliveryReport>>()

  async function deliverOnce(text: string, payload: MobilePushPayload, platformMessageId: string, signal?: AbortSignal,
    event?: JarvisEvent, qqSource?: { accountId: string; agentId: string }, requested = false,
    excludeTargets: readonly string[] = [], recordedReceipt?: Record<string, unknown>): Promise<JarvisOwnerBridgeDeliveryReport> {
    const permitted = !signal?.aborted && (requested || !event || !options.allowBackground || options.allowBackground(event))
    const append = (notification: object) => storage.working.appendMessage({
      scope: webScope, senderId: qqSource?.agentId ?? agentId, senderName: getPersonaName(), role: 'assistant', text, platformMessageId,
      createdAt: now(), attachmentsJson: JSON.stringify({ notification }),
    })
    const canRevise = storage.working.updateMessageAttachments !== undefined
    const early = canRevise ? await append({ settled: false }).catch(() => undefined) : undefined
    const previous = recordedReceipt ?? asRecord(parsePayload(early?.record.attachmentsJson ?? '')?.notification)
    const channelsFrom = (key: string): string[] => {
      const channels = previous?.[key]
      return Array.isArray(channels) ? channels.filter((channel): channel is string => typeof channel === 'string') : []
    }
    const deliveredChannels = new Set(channelsFrom('deliveredChannels'))
    const deferredChannels = channelsFrom('deferredChannels')
    const unknownChannels = previous?.unknownChannels === undefined
      ? channelsFrom('pendingChannels').filter(channel => !deferredChannels.includes(channel))
      : channelsFrom('unknownChannels')
    const excluded = [...excludeTargets, ...deliveredChannels, ...unknownChannels]
    const [push, qq] = await Promise.allSettled([
      Promise.resolve().then(() => permitted && !excluded.includes('mobile_push') ? getPushRouter?.()?.send(payload, {
        ...(signal === undefined ? {} : { signal }), excludeTargets: excluded,
      }) : undefined),
      Promise.resolve().then(() => permitted && !excluded.includes('qq_owner')
        ? sendQqOwnerText?.(text, signal, qqSource) : 'unavailable' as const),
      Promise.resolve().then(() => {
        if (permitted && event?.trustDomain === 'owner' && !signal?.aborted && early?.inserted !== false) return onOwnerEvent?.(event)
      }),
    ])

    const preserve = (target: string) => !permitted || excluded.includes(target)
    const failedChannels = channelsFrom('failedChannels').filter(preserve)
    const pendingChannels = deferredChannels.filter(preserve)
    let deferredUntil = pendingChannels.length && typeof previous?.deferredUntil === 'number'
      ? previous.deferredUntil : undefined
    if (push.status === 'rejected') {
      unknownChannels.push('mobile_push')
    } else {
      for (const receipt of push.value ?? []) {
        const target = `${receipt.channel}:${receipt.targetId}`
        if (receipt.delivered) deliveredChannels.add(target)
        else if (receipt.deferredForQuietHours) {
          pendingChannels.push(target)
          if (receipt.wakeAt !== undefined) deferredUntil = Math.max(deferredUntil ?? 0, receipt.wakeAt)
        } else if (receipt.status === 'unknown') unknownChannels.push(target)
        else if (receipt.status !== 'cancelled') failedChannels.push(target)
      }
    }
    if (permitted && !excluded.includes('qq_owner') && sendQqOwnerText) {
      if (qq.status === 'rejected' || qq.value === 'unknown') unknownChannels.push('qq_owner')
      else if (qq.value === false) failedChannels.push('qq_owner')
      else if (qq.value !== 'unavailable') deliveredChannels.add('qq_owner')
    }
    const pending = [...pendingChannels, ...unknownChannels]

    const notification = {
      deliveredChannels: [...deliveredChannels], failedChannels,
      ...(pending.length ? { pendingChannels: pending } : {}),
      ...(unknownChannels.length ? { unknownChannels } : {}),
      ...(deferredUntil === undefined ? {} : { deferredUntil, deferredChannels: pendingChannels }),
      externalConfigured: !!(deliveredChannels.size || failedChannels.length || pending.length),
      ...(permitted ? {} : { externalSuppressed: true }),
    }
    let recordedInTimeline = early !== undefined
    if (early) {
      try {
        const attachments = JSON.stringify({ notification })
        if (attachments !== early.record.attachmentsJson) {
          await storage.working.updateMessageAttachments?.(webScope, early.record.id, attachments, early.record.attachmentsJson)
        }
      } catch { /* The durable timeline remains available with the external status pending. */ }
    } else {
      try { await append(notification); recordedInTimeline = true } catch { /* External success can still settle delivery. */ }
    }
    return { ...notification, recordedInTimeline }
  }

  async function deliver(...args: Parameters<typeof deliverOnce>): Promise<JarvisOwnerBridgeDeliveryReport> {
    const key = args[2]
    const previous = activeDeliveries.get(key)
    const delivery = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() => deliverOnce(...args))
    activeDeliveries.set(key, delivery)
    try { return await delivery } finally {
      if (activeDeliveries.get(key) === delivery) activeDeliveries.delete(key)
    }
  }

  return {
    async deliverOwnerEvent(event, signal, requested = false, excludeTargets) {
      if (event.agentId !== agentId) return { deliveredChannels: [], failedChannels: [], recordedInTimeline: false }

      const title = cleanTitle(event.title) || 'Jarvis 通知'
      const trimmedSummary = event.summary.trim()
      const defaultText = notificationText(`[${severityLabels[event.severity]}] ${title}`, trimmedSummary)
      return deliver(defaultText, {
        title: event.title, body: event.summary, severity: event.severity, category: event.category, deepLink,
        ...(event.dedupeKey ? { dedupeKey: event.dedupeKey } : {}), occurredAt: event.occurredAt,
      }, `jarvis-event:${event.id}`, signal, event, undefined, requested, excludeTargets)
    },

    async dispatchScheduledCommitment(record, signal) {
      if (record.executionClass !== 'reminder' || record.kind === 'deferred_action') {
        return { status: 'failed', reason: 'wrong_commitment_handler' }
      }
      const boundQqReminder = (record.kind === 'reminder' || record.kind === 'recurring_task') &&
        record.trustDomain === 'owner' && record.target.trustDomain === 'owner' && record.target.scopeKind === 'owner' &&
        record.target.scopeId === ownerUserId && isQqReminderAgent?.(record.agentId) === true
      if (record.target.agentId !== record.agentId || (record.agentId !== agentId && !boundQqReminder)) {
        return { status: 'failed', reason: 'owner_delivery_failed' }
      }

      const payload = parsePayload(record.payloadJson)
      const qqSource = typeof payload?.qqAccountId === 'string' && /^[1-9]\d{0,127}$/u.test(payload.qqAccountId) ?
        { accountId: payload.qqAccountId, agentId: record.agentId } : undefined
      if (!qqSource && (record.agentId !== agentId || payload?.qqAccountId !== undefined)) {
        return { status: 'failed', reason: 'owner_delivery_failed' }
      }
      const event = asRecord(payload?.event)
      const title = cleanTitle(record.title) || cleanTitle(payload?.title) || cleanTitle(event?.title) || '待办事项'
      const summary = typeof event?.summary === 'string' ? event.summary.trim() : ''
      const note = summary || (typeof payload?.note === 'string' ? payload.note.trim() : '')
      const heading = `【日程提醒】${title}`
      const severity = event?.severity === 'warn' || event?.severity === 'critical' ? event.severity : 'info'
      const category = typeof event?.category === 'string' ? event.category : 'schedule'
      const occurrenceAt = record.occurrenceAt ?? record.scheduleAt
      const occurredAt = typeof event?.occurredAt === 'number' && Number.isInteger(event.occurredAt) ? event.occurredAt : occurrenceAt
      const platformMessageId = `jarvis-commitment:${record.id}:${occurrenceAt}`
      const defaultText = notificationText(heading, note)
      let text = defaultText
      let voicedBody: string | undefined
      if (voiceRenderer && !signal?.aborted) {
        try {
          const rendered = await voiceRenderer.render({
            kind: 'reminder',
            facts: { title, note, severity, category },
            fallbackText: defaultText,
            maxChars: 420,
            ...(signal ? { signal } : {}),
          })
          const renderedTrimmed = rendered.text.trim()
          if (renderedTrimmed) {
            text = clipText(rendered.text, notificationLimit)
            if (rendered.renderedByModel) voicedBody = clipText(renderedTrimmed, 2_000)
          }
        } catch {
          text = defaultText
        }
      }
      const priorOutcome = parsePayload(record.resultJson ?? '')
      const recordedReceipt = priorOutcome?.occurrenceAt === occurrenceAt ? asRecord(priorOutcome.notification) : undefined
      const report = await deliver(text, {
        title: clipText(title, 160), body: voicedBody ?? clipText(note || heading, 2_000), severity, category, deepLink, occurredAt,
        dedupeKey: platformMessageId,
      }, platformMessageId, signal, {
        id: platformMessageId, category: 'schedule', source: 'scheduler', severity, title, summary: voicedBody ?? (note || heading),
        payload: {}, trustDomain: record.trustDomain, agentId, occurredAt,
      }, qqSource, !event && (record.kind === 'reminder' || record.kind === 'recurring_task'), [], recordedReceipt)
      const resultJson = JSON.stringify({ occurrenceAt, notification: report })
      if (report.unknownChannels?.length) return { status: 'unknown', reason: 'owner_delivery_unknown', resultJson }
      if (report.deferredUntil !== undefined && !report.failedChannels.length) {
        return { status: 'failed', reason: 'owner_delivery_deferred', retryAt: report.deferredUntil, defer: true, resultJson }
      }
      if (report.failedChannels.length) {
        const delay = record.attempts === 1 ? 60_000 : 300_000
        const retryAt = record.riskTier !== 'L2_CONFIRM_REQUIRED' && record.attempts < Math.min(record.maxAttempts, 3)
          ? Math.max(now() + delay, report.deferredUntil ?? 0) : undefined
        return { status: 'failed', reason: 'owner_delivery_confirmed_failed', resultJson, ...(retryAt === undefined ? {} : { retryAt }) }
      }
      return report.recordedInTimeline || report.deliveredChannels.length > 0
        ? { status: 'completed', resultJson }
        : { status: 'failed', reason: 'owner_delivery_failed', resultJson }
    },

    async mirrorQqOwnerMessage(input) {
      try {
        if (isQqMemorySyncEnabled?.() === false) return { mirrored: false }
        const text = clipText(input.text.trim(), 8_000)
        if (!text) return { mirrored: false }

        const isUser = input.role === 'user'
        const { record, inserted } = await storage.working.appendMessage({
          scope: qqScope, senderId: isUser ? ownerUserId : agentId,
          senderName: input.senderName?.trim() || (isUser ? 'Owner' : getPersonaName()), role: input.role, text,
          ...(input.platformMessageId === undefined ? {} : { platformMessageId: input.platformMessageId }),
          createdAt: input.createdAt ?? now(),
        })

        // Use the stored message so a retry can repair a missing episode without changing the original turn.
        const episodeId = `qq-owner-message:${record.id}`
        const expiresAt = record.createdAt + 30 * 24 * 60 * 60 * 1_000
        const withoutKeycaps = record.text.replace(/[0-9#*]\uFE0F?\u20E3/gu, '')
        const effectiveCharacters = withoutKeycaps.match(/[\p{L}\p{N}]/gu)?.length ?? 0
        if (record.recalledAt === null && effectiveCharacters >= 4 && expiresAt > now() &&
            (inserted || await storage.longTerm.getEntry(episodeId) === null)) {
          await storage.longTerm.upsertEntry({
            id: episodeId, scope: qqScope, kind: 'episode', subjectId: ownerUserId,
            content: clipText(record.text, notificationLimit), epistemic: 'reported', portable: false,
            provenance: {
              sourceScopeKey: record.scopeKey, authorId: record.senderId, messageId: record.id, occurredAt: record.createdAt,
            },
            tags: ['qq-owner', record.role], now: record.createdAt, expiresAt,
          })
        }
        return { mirrored: true }
      } catch {
        return { mirrored: false }
      }
    },

    async getRecentQqOwnerContext(limit = 30) {
      try {
        if (isQqMemorySyncEnabled?.() === false) return []
        return await storage.working.listRecentMessages(qqScope, { limit })
      } catch {
        return []
      }
    },
  }
}
