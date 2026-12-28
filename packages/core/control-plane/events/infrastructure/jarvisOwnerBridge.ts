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
  deliverOwnerEvent(event: JarvisEvent, signal?: AbortSignal, requested?: boolean): Promise<JarvisOwnerBridgeDeliveryReport>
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

  async function deliver(text: string, payload: MobilePushPayload, platformMessageId: string, signal?: AbortSignal,
    event?: JarvisEvent, qqSource?: { accountId: string; agentId: string }, requested = false): Promise<JarvisOwnerBridgeDeliveryReport> {
    const permitted = !signal?.aborted && (requested || !event || !options.allowBackground || options.allowBackground(event))
    const createdAt = now()
    const append = (notification: object) => storage.working.appendMessage({
      scope: webScope, senderId: qqSource?.agentId ?? agentId, senderName: getPersonaName(), role: 'assistant', text, platformMessageId, createdAt,
      attachmentsJson: JSON.stringify({ notification }),
    })
    // Commit the timeline entry promptly. External channels are settled independently on the same entry.
    const pendingTimeline = Promise.allSettled(storage.working.updateMessageAttachments ? [
      Promise.resolve().then(() => append({ settled: false })),
    ] : [])
    const [push, qq] = await Promise.allSettled([
      Promise.resolve().then(() => permitted ? getPushRouter?.()?.send(payload, signal === undefined ? {} : { signal }) : undefined),
      Promise.resolve().then(() => permitted ? sendQqOwnerText?.(text, signal, qqSource) : 'unavailable' as const),
      Promise.resolve().then(() => {
        if (permitted && event?.trustDomain === 'owner' && !signal?.aborted) return onOwnerEvent?.(event)
      }),
    ])

    const deliveredChannels: string[] = []
    const failedChannels: string[] = []
    const pendingChannels: string[] = []
    if (push.status === 'rejected') {
      failedChannels.push('mobile_push')
    } else {
      for (const receipt of push.value ?? []) {
        if (receipt.deduplicated) continue
        const channels = receipt.deferredForQuietHours ? pendingChannels : receipt.delivered ? deliveredChannels : failedChannels
        channels.push(`${receipt.channel}:${receipt.targetId}`)
      }
    }
    if (sendQqOwnerText && !(qq.status === 'fulfilled' && qq.value === 'unavailable')) {
      const channels = qq.status === 'fulfilled' && qq.value === 'unknown' ? pendingChannels
        : qq.status === 'fulfilled' && qq.value !== false ? deliveredChannels : failedChannels
      channels.push('qq_owner')
    }
    const notification = { deliveredChannels, failedChannels, ...(pendingChannels.length ? { pendingChannels } : {}) }
    const [early] = await pendingTimeline
    let recordedInTimeline = early?.status === 'fulfilled'
    if (early?.status === 'fulfilled') {
      const { record, inserted } = early.value
      if (inserted) {
        try {
          await storage.working.updateMessageAttachments?.(webScope, record.id, JSON.stringify({ notification }), record.attachmentsJson)
        } catch { /* The durable timeline remains available with the external status pending. */ }
      }
    } else {
      try { await append(notification); recordedInTimeline = true } catch { /* External success can still settle delivery. */ }
    }
    return { ...notification, recordedInTimeline }
  }

  return {
    async deliverOwnerEvent(event, signal, requested = false) {
      if (event.agentId !== agentId) return { deliveredChannels: [], failedChannels: [], recordedInTimeline: false }

      const title = cleanTitle(event.title) || 'Jarvis 通知'
      const trimmedSummary = event.summary.trim()
      const isPreVoiced = event.source === 'inner_life' || event.source === 'butler_briefing' || event.source === 'shiloh_journal'
      const defaultText = isPreVoiced
        ? clipText(trimmedSummary || title, notificationLimit)
        : notificationText(`[${severityLabels[event.severity]}] ${title}`, trimmedSummary)
      let text = defaultText
      let voicedBody: string | undefined
      const isGoalFinding = event.source === 'goal_tracker' || event.source === 'butler_goal_tracker'
      if (voiceRenderer && !signal?.aborted && !isPreVoiced && event.severity === 'info' && isGoalFinding) {
        try {
          const rendered = await voiceRenderer.render({
            kind: 'goal_finding',
            facts: { title, summary: event.summary },
            fallbackText: defaultText,
            maxChars: 480,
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
      const deliveryEvent = voicedBody ? { ...event, summary: voicedBody } : event
      return deliver(text, {
        title: event.title, body: voicedBody ?? event.summary, severity: event.severity, category: event.category, deepLink,
        ...(event.dedupeKey ? { dedupeKey: event.dedupeKey } : {}), occurredAt: event.occurredAt,
      }, `jarvis-event:${event.id}`, signal, deliveryEvent, undefined, requested)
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
      const occurredAt = typeof event?.occurredAt === 'number' && Number.isInteger(event.occurredAt) ? event.occurredAt : record.scheduleAt
      const dedupeKey = typeof event?.dedupeKey === 'string' && event.dedupeKey.trim() ? event.dedupeKey : undefined
      const platformMessageId = `jarvis-commitment:${record.id}:${record.scheduleAt}`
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
      const report = await deliver(text, {
        title: clipText(title, 160), body: voicedBody ?? clipText(note || heading, 2_000), severity, category, deepLink, occurredAt,
        ...(dedupeKey === undefined ? {} : { dedupeKey }),
      }, platformMessageId, signal, {
        id: platformMessageId, category: 'schedule', source: 'scheduler', severity, title, summary: voicedBody ?? (note || heading),
        payload: {}, trustDomain: record.trustDomain, agentId, occurredAt,
      }, qqSource, !event && (record.kind === 'reminder' || record.kind === 'recurring_task'))
      return report.recordedInTimeline || report.deliveredChannels.length > 0
        ? { status: 'completed', resultJson: JSON.stringify(report) }
        : { status: 'failed', reason: 'owner_delivery_failed' }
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
        if (record.recalledAt === null && (inserted || await storage.longTerm.getEntry(episodeId) === null)) {
          await storage.longTerm.upsertEntry({
            id: episodeId, scope: qqScope, kind: 'episode', subjectId: ownerUserId,
            content: clipText(record.text, notificationLimit), epistemic: 'reported', portable: false,
            provenance: {
              sourceScopeKey: record.scopeKey, authorId: record.senderId, messageId: record.id, occurredAt: record.createdAt,
            },
            tags: ['qq-owner', record.role], now: record.createdAt,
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
