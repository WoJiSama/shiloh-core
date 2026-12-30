import { setTimeout as delay } from 'node:timers/promises'
import type { AgentConsoleJson, AgentConsoleSseEvent } from '../../../packages/core/contracts/agentConsole.js'
import type { JarvisChatMessageDto, JarvisTimelineNotification } from '../../../packages/plugin-sdk/contracts/jarvisWeb.js'
import type { UnifiedScopeKey, WorkingMemoryStore, WorkingMessageRecord } from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'

export function compactText(value: string, limit: number): string {
  return value.trim().replace(/\s+/gu, ' ').slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')
}

export function timelineNotification(
  record: WorkingMessageRecord, metadata: Record<string, unknown> | undefined, sanitizeReply: (text: string) => string,
): JarvisTimelineNotification | undefined {
  if (record.role !== 'assistant') return undefined
  const kind = record.platformMessageId?.startsWith('jarvis-commitment:') ? 'reminder'
    : record.platformMessageId?.startsWith('jarvis-event:') ? 'event' : undefined
  if (!kind) return undefined
  const value = metadata?.notification
  const notification = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  const channels = (value: unknown): string[] => Array.isArray(value) ? value.flatMap(item =>
    typeof item === 'string' ? [compactText(sanitizeReply(item), 120)] : []) : []
  return {
    kind, status: 'recorded', deliveredChannels: channels(notification?.deliveredChannels),
    failedChannels: channels(notification?.failedChannels), pendingChannels: channels(notification?.pendingChannels),
    ...(Array.isArray(notification?.unknownChannels) ? { unknownChannels: channels(notification.unknownChannels) } : {}),
    ...(Array.isArray(notification?.deferredChannels) ? { deferredChannels: channels(notification.deferredChannels) } : {}),
    ...(typeof notification?.deferredUntil === 'number' && Number.isSafeInteger(notification.deferredUntil)
      ? { deferredUntil: notification.deferredUntil } : {}),
    ...(typeof notification?.externalConfigured === 'boolean' ? { externalConfigured: notification.externalConfigured } : {}),
    ...(notification?.externalSuppressed === true ? { externalSuppressed: true } : {}),
    ...(!notification ? { deliveryKnown: false } : {}),
    ...(notification?.settled === false ? { settled: false } : {}),
  }
}

export async function* streamTimelineChanges(input: {
  id: string
  signal: AbortSignal
  afterRevision: number | undefined
  scope: UnifiedScopeKey
  working: WorkingMemoryStore
  messageDto(record: WorkingMessageRecord): JarvisChatMessageDto
  now(): number
  pollMs: number
}): AsyncGenerator<AgentConsoleSseEvent> {
  const { id, signal, scope, working, messageDto, now, afterRevision, pollMs } = input
  let lastSeq: number | undefined
  let revision = afterRevision
  let unchangedChecks = 0
  const batchSize = 20
  try {
    while (!signal.aborted) {
      const session = await working.getSession(scope)
      if (signal.aborted) break
      const nextSeq = session?.lastSeq ?? 0
      const head = session?.version ?? 0
      if (nextSeq !== lastSeq || head !== revision) {
        const reset = revision !== undefined && (head < revision || (lastSeq !== undefined && nextSeq < lastSeq))
        const changes = revision !== undefined && head > revision
          ? await working.listWebMessageChanges?.(scope, { afterRevision: revision, throughRevision: head,
            now: now(), limit: batchSize }) ?? [] : []
        if (signal.aborted) break
        revision = changes.length === batchSize ? changes.at(-1)!.revision : head
        unchangedChecks = 0
        lastSeq = nextSeq
        yield { event: 'messages_changed', data: {
          sessionId: id, lastSeq, revision, ...(reset ? { reset: true } : {}),
          ...(changes.length ? { changedMessages: changes.map(({ record }) => messageDto(record)) } : {}),
        } as unknown as AgentConsoleJson }
        if (revision < head) continue
      } else if (++unchangedChecks >= 10) {
        unchangedChecks = 0
        yield { event: 'heartbeat', data: { sessionId: id } }
      }
      await delay(pollMs, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) throw error
  }
}
