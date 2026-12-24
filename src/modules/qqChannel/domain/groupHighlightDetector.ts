/**
 * Pure bounded detector for identifying high-energy group highlight moments ("群名场面").
 * Zero Node/infra/third-party imports (enforced by scripts/check-boundaries.mjs).
 */

export interface GroupHighlightDetectorOptions {
  readonly windowMs?: number
  readonly minUniqueReactors?: number
  readonly minReactionMessages?: number
  readonly cooldownMs?: number
  readonly contextBufferSize?: number
  readonly maxGroups?: number
}

export interface GroupHighlightMessageInput {
  readonly groupKey: string
  readonly senderId: string
  readonly senderName: string
  readonly messageId?: string
  readonly text: string
  readonly occurredAt: number
  readonly isBot?: boolean
}

export interface GroupHighlightMessageRecord {
  readonly senderId: string
  readonly senderName: string
  readonly messageId?: string
  readonly text: string
  readonly occurredAt: number
  readonly isBot: boolean
  readonly isReaction: boolean
}

export interface GroupHighlightTrigger {
  readonly groupKey: string
  readonly triggeredAt: number
  readonly reactorIds: readonly string[]
  readonly reactorCount: number
  readonly recentWindow: readonly GroupHighlightMessageRecord[]
}

export interface GroupHighlightDetector {
  observeMessage(input: GroupHighlightMessageInput): GroupHighlightTrigger | null
  removeMessage(groupKey: string, messageId: string): void
}

const DEFAULT_WINDOW_MS = 60_000
const DEFAULT_MIN_UNIQUE_REACTORS = 3
const DEFAULT_MIN_REACTION_MESSAGES = 3
const DEFAULT_COOLDOWN_MS = 15 * 60_000
const DEFAULT_CONTEXT_BUFFER_SIZE = 16
const DEFAULT_MAX_GROUPS = 256

const HYPE_REACTION_RE =
  /哈哈{2,}|笑死|绷不住|蚌埠|草{2,}|(?<!字|词|辞|古|恩|盛|庆|祭)典(?!型|礼|当|籍|故|雅|范|章|狱)|神回|名场面|截屏|截图留念|牛逼|卧槽|离谱|逆天|好家伙|笑抽|乐死了|(?<![a-z0-9])xswl(?![a-z0-9])|666+/iu

function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

function clampNonNegativeMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, value)
}

export function isGroupHypeReaction(text: string): boolean {
  const normalized = String(text ?? '').normalize('NFKC').trim()
  if (!normalized) return false
  return HYPE_REACTION_RE.test(normalized)
}

interface GroupState {
  context: GroupHighlightMessageRecord[]
  reactions: Array<{ senderId: string; occurredAt: number; messageId?: string }>
  lastTriggeredAt: number | null
}

export function createGroupHighlightDetector(
  options: GroupHighlightDetectorOptions = {},
): GroupHighlightDetector {
  const windowMs = clampPositiveInt(options.windowMs, DEFAULT_WINDOW_MS)
  const minUniqueReactors = clampPositiveInt(options.minUniqueReactors, DEFAULT_MIN_UNIQUE_REACTORS)
  const minReactionMessages = clampPositiveInt(options.minReactionMessages, DEFAULT_MIN_REACTION_MESSAGES)
  const cooldownMs = clampNonNegativeMs(options.cooldownMs, DEFAULT_COOLDOWN_MS)
  const contextBufferSize = clampPositiveInt(options.contextBufferSize, DEFAULT_CONTEXT_BUFFER_SIZE)
  const maxGroups = clampPositiveInt(options.maxGroups, DEFAULT_MAX_GROUPS)
  const maxReactionBuffer = Math.max(contextBufferSize * 4, minReactionMessages * 8, 64)

  const groups = new Map<string, GroupState>()

  function touchGroup(groupKey: string): GroupState {
    const existing = groups.get(groupKey)
    if (existing) {
      groups.delete(groupKey)
      groups.set(groupKey, existing)
      return existing
    }
    while (groups.size >= maxGroups) {
      const oldestKey = groups.keys().next().value
      if (oldestKey === undefined) break
      groups.delete(oldestKey)
    }
    const created: GroupState = {
      context: [],
      reactions: [],
      lastTriggeredAt: null,
    }
    groups.set(groupKey, created)
    return created
  }

  return {
    observeMessage(input: GroupHighlightMessageInput): GroupHighlightTrigger | null {
      const groupKey = String(input.groupKey ?? '').trim()
      if (!groupKey || !Number.isFinite(input.occurredAt)) return null

      const senderId = String(input.senderId ?? '').trim()
      const senderName = String(input.senderName ?? '').trim() || senderId
      const text = String(input.text ?? '')
      const isBot = input.isBot === true
      const isReaction = !isBot && isGroupHypeReaction(text)

      const state = touchGroup(groupKey)

      const record: GroupHighlightMessageRecord = {
        senderId,
        senderName,
        ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
        text,
        occurredAt: input.occurredAt,
        isBot,
        isReaction,
      }
      state.context.push(record)
      if (state.context.length > contextBufferSize) {
        state.context.splice(0, state.context.length - contextBufferSize)
      }

      if (isBot || !senderId || !isReaction) return null

      const cutoff = input.occurredAt - windowMs
      state.reactions = state.reactions.filter(
        entry => entry.occurredAt >= cutoff && entry.occurredAt <= input.occurredAt,
      )
      state.reactions.push({
        senderId,
        occurredAt: input.occurredAt,
        ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
      })
      if (state.reactions.length > maxReactionBuffer) {
        state.reactions.splice(0, state.reactions.length - maxReactionBuffer)
      }

      if (state.lastTriggeredAt !== null && input.occurredAt - state.lastTriggeredAt < cooldownMs) {
        return null
      }

      const uniqueReactorIds: string[] = []
      const seen = new Set<string>()
      for (const reaction of state.reactions) {
        if (seen.has(reaction.senderId)) continue
        seen.add(reaction.senderId)
        uniqueReactorIds.push(reaction.senderId)
      }

      if (uniqueReactorIds.length < minUniqueReactors || state.reactions.length < minReactionMessages) {
        return null
      }

      state.lastTriggeredAt = input.occurredAt
      state.reactions = []

      return {
        groupKey,
        triggeredAt: input.occurredAt,
        reactorIds: uniqueReactorIds,
        reactorCount: uniqueReactorIds.length,
        recentWindow: state.context.map(item => ({ ...item })),
      }
    },

    removeMessage(groupKey: string, messageId: string): void {
      const normalizedGroupKey = String(groupKey ?? '').trim()
      const normalizedMessageId = String(messageId ?? '').trim()
      if (!normalizedGroupKey || !normalizedMessageId) return
      const state = groups.get(normalizedGroupKey)
      if (!state) return
      state.context = state.context.filter(item => item.messageId !== normalizedMessageId)
      state.reactions = state.reactions.filter(item => item.messageId !== normalizedMessageId)
    },
  }
}
