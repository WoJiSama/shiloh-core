export const DEFAULT_FLOOR_MAX_GROUPS = 512
export const DEFAULT_MAX_SPEAKERS_PER_GROUP = 32
export const DEFAULT_SPEAKER_TTL_MS = 10 * 60_000
export const DEFAULT_FLOOR_WINDOW_MS = 150_000
export const DEFAULT_IMMEDIATE_WINDOW_MS = 45_000
export const DEFAULT_MAX_INTERVENING_SAME_SPEAKER = 2
export const DEFAULT_MAX_UNQUOTED_ELAPSED_MS = 25_000
export const DEFAULT_REPLY_EXCERPT_MAX_LENGTH = 120
export const DEFAULT_HOURLY_AMBIENT_LIMIT = 8
export const DEFAULT_AMBIENT_WINDOW_MS = 60 * 60_000
export const DEFAULT_AMBIENT_GLANCE_INTERVAL_MS = 4 * 60_000
export const DEFAULT_AMBIENT_GLANCE_MAX_INTERVAL_MS = 30 * 60_000
export const DEFAULT_AMBIENT_GLANCE_DEBOUNCE_MS = 6_000
export const DEFAULT_AMBIENT_GLANCE_MAX_DEBOUNCE_MS = 15_000
export const DEFAULT_AMBIENT_GLANCE_MIN_CHARS = 2
const MAX_AMBIENT_REPLY_TIMESTAMPS = 64
const MAX_RECENT_BOT_REPLY_IDS = 16

export interface GroupFloorTrackerOptions {
  readonly maxGroups?: number
  readonly maxSpeakersPerGroup?: number
  readonly speakerTtlMs?: number
  readonly floorWindowMs?: number
  readonly immediateWindowMs?: number
  readonly maxInterveningSameSpeaker?: number
}

export interface GroupFloorSpeaker {
  readonly senderId: string
  readonly senderName: string
  readonly lastSeenAt: number
}

export interface GroupFloorSnapshot {
  readonly groupKey: string
  readonly lastReplyAt: number
  readonly lastInterlocutorId: string
  readonly lastInterlocutorName: string
  readonly lastReplyMessageId?: string
  readonly lastBotTextExcerpt: string
  readonly interveningOtherCount: number
  readonly interveningSameCount: number
  readonly totalInterveningMessages: number
  readonly recentSpeakers: readonly GroupFloorSpeaker[]
  readonly recentSpeakerNames: readonly string[]
}

export interface AmbientRhythmSnapshot {
  readonly secondsSinceLastAmbientReply?: number
  readonly consecutiveUnansweredAmbient: number
  readonly ambientRepliesInLastHour: number
  readonly hourlyAmbientLimit: number
  readonly hourlyLimitReached: boolean
}

export interface RecordUserMessageInput {
  readonly groupKey: string
  readonly senderId: string
  readonly senderName: string
  readonly messageId?: string
  readonly addressedBot?: boolean
  readonly alreadyCountedIngress?: boolean
  readonly occurredAt: number
}

export interface RecordBotReplyInput {
  readonly groupKey: string
  readonly interlocutorId: string
  readonly interlocutorName: string
  readonly replyMessageId?: string
  readonly replyTextExcerpt: string
  readonly repliedAt: number
  readonly wasAmbient?: boolean
}

export interface GroupFloorTracker {
  observeGroupIngress(groupKey: string): void
  isRecentBotReplyMessage(groupKey: string, messageId: string): boolean
  recordUserMessage(input: RecordUserMessageInput): void
  recordBotReply(input: RecordBotReplyInput): void
  recordDirectEngagement(groupKey: string): void
  getEffectiveGlanceIntervalMs(groupKey: string, now: number, baseIntervalMs: number): number
  canGlanceAmbient(groupKey: string, now: number, baseIntervalMs: number): boolean
  markAmbientGlanced(groupKey: string, at: number): void
  getAmbientRhythm(
    groupKey: string,
    now: number,
    options?: { readonly hourlyLimit?: number },
  ): AmbientRhythmSnapshot
  getSnapshot(groupKey: string, now: number): GroupFloorSnapshot | null
  getRecentSpeakers(groupKey: string, now: number): readonly GroupFloorSpeaker[]
  getMessageCount(groupKey: string): number
  clearGroup(groupKey: string): void
}

export type ExplicitOtherTargetReason =
  | 'mentions_other_member'
  | 'replies_to_other_member'
  | 'addresses_other_speaker_name'

export interface ExplicitOtherTargetInput {
  readonly text: string
  readonly senderId: string
  readonly botAccountId?: string
  readonly mentionedBot?: boolean
  readonly mentionedUserIds?: readonly string[]
  readonly replyToMessageId?: string
  readonly repliedToBot?: boolean
  readonly recentSpeakers?: readonly { readonly senderId: string; readonly senderName: string }[]
  readonly wakeAliases?: readonly string[]
}

export type ExplicitOtherTargetDecision =
  | {
      readonly directedElsewhere: true
      readonly reason: ExplicitOtherTargetReason
      readonly targetName?: string
    }
  | { readonly directedElsewhere: false }

export type GroupFloorRejectionReason = ExplicitOtherTargetReason | 'no_active_floor' | 'floor_interrupted'

export interface EvaluateActiveFloorInput {
  readonly snapshot: GroupFloorSnapshot | null
  readonly recentSpeakers?: readonly { readonly senderId: string; readonly senderName: string }[]
  readonly text: string
  readonly senderId: string
  readonly botAccountId?: string
  readonly mentionedBot?: boolean
  readonly mentionedUserIds?: readonly string[]
  readonly replyToMessageId?: string
  readonly repliedToBot?: boolean
  readonly wakeAliases?: readonly string[]
  readonly now: number
  readonly floorWindowMs?: number
  readonly immediateWindowMs?: number
  readonly maxInterveningSameSpeaker?: number
}

export type GroupFloorDecision =
  | {
      readonly eligible: true
      readonly kind: 'same_interlocutor_followup' | 'immediate_group_followup'
      readonly interveningMessages: number
      readonly secondsSinceBotReply: number
    }
  | {
      readonly eligible: false
      readonly directedElsewhere: boolean
      readonly reason: GroupFloorRejectionReason
      readonly targetName?: string
    }

export type AmbientGroupSignal = 'help_or_question' | 'social_moment' | 'none'

export interface AmbientGroupSignalInput {
  readonly text: string
  readonly hasImage?: boolean
  readonly hasVideo?: boolean
}

export interface ShouldQuoteGroupReplyInput {
  readonly isGroup: boolean
  readonly interveningMessages: number
  readonly elapsedSinceTriggerMs: number
  readonly isContended?: boolean
  readonly hasPlatformMessageId: boolean
  readonly maxUnquotedElapsedMs?: number
}

interface InternalGroupFloorState {
  lastReplyAt: number | undefined
  lastAmbientReplyAt: number | undefined
  lastAmbientGlanceAt: number | undefined
  consecutiveUnansweredAmbient: number
  ambientReplyTimestamps: number[]
  lastInterlocutorId: string
  lastInterlocutorName: string
  lastReplyMessageId: string | undefined
  recentBotReplyIds: string[]
  lastBotTextExcerpt: string
  interveningOtherCount: number
  interveningSameCount: number
  totalInterveningMessages: number
  ingressCount: number
  messageCount: number
  readonly speakers: Map<string, GroupFloorSpeaker>
}

const HELP_CUE_RE = /报错|出错|崩溃|怎么弄|如何解决|有人知道|谁知道|求推荐|教程|攻略|https?:\/\//iu
const QUESTION_CUE_RE = /[?？]|怎么|为什么|帮我|推荐|查一下|请问/u
const HTTP_URL_RE = /https?:\/\/[^\s<>"“”‘’()[\]{}，。！？、；：…]+/giu
const MEDIA_RELAY_HOST_RE = /(?:^|\.)(?:bilibili\.com|b23\.tv|douyin\.com|iesdouyin\.com|xiaohongshu\.com|xhslink\.com|youtube\.com|youtu\.be|pixiv\.net)\.?$/iu
const SOCIAL_LAUGH_RE = /哈哈{2,}|笑死|绷不住|蚌埠|草{2,}|离谱|逆天|好家伙|绝了|太强了|牛逼|(?<![a-z0-9_])nb(?![a-z0-9_])|(?<!\d)666+(?!\d)/iu
const SOCIAL_CELEBRATION_RE = /中奖|抽到了|出货|上岸|通过了|拿到\s*offer|生日快乐|恭喜/iu
const CJK_VOCATIVE_BOUNDARY_RE = /^(?:[，,：:、\s!！?？]|你|您|刚才|刚刚|说的|发的|那|这|呢|啊|呀|吗)/u
const LATIN_OR_DIGIT_END_RE = /[\p{Script=Latin}\p{N}]$/u
const WORD_CONTINUATION_RE = /^[\p{Script=Latin}\p{N}_]/u

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

function truncateExcerpt(text: string, maxLength = DEFAULT_REPLY_EXCERPT_MAX_LENGTH): string {
  const collapsed = normalizeWhitespace(text)
  if (collapsed.length <= maxLength) return collapsed
  let end = maxLength
  const lastCodeUnit = collapsed.charCodeAt(end - 1)
  // Avoid cutting between a UTF-16 high/low surrogate pair.
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    end -= 1
  }
  return collapsed.slice(0, end)
}

function sanitizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

function sanitizeNonNegative(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, value)
}

function sanitizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

function pruneAmbientTimestamps(state: InternalGroupFloorState, now: number): void {
  state.ambientReplyTimestamps = state.ambientReplyTimestamps.filter(
    ts => now - ts >= 0 && now - ts < DEFAULT_AMBIENT_WINDOW_MS,
  )
}

function currentUnansweredAmbient(state: InternalGroupFloorState, now: number): number {
  if (state.consecutiveUnansweredAmbient <= 0) return 0
  if (
    state.lastAmbientReplyAt !== undefined &&
    now >= state.lastAmbientReplyAt &&
    now - state.lastAmbientReplyAt >= DEFAULT_AMBIENT_WINDOW_MS
  ) {
    state.consecutiveUnansweredAmbient = 0
  }
  return state.consecutiveUnansweredAmbient
}

export function createGroupFloorTracker(options: GroupFloorTrackerOptions = {}): GroupFloorTracker {
  const maxGroups = sanitizePositiveInt(options.maxGroups, DEFAULT_FLOOR_MAX_GROUPS)
  const maxSpeakersPerGroup = sanitizePositiveInt(options.maxSpeakersPerGroup, DEFAULT_MAX_SPEAKERS_PER_GROUP)
  const speakerTtlMs = sanitizeNonNegative(options.speakerTtlMs, DEFAULT_SPEAKER_TTL_MS)
  const floorWindowMs = sanitizeNonNegative(options.floorWindowMs, DEFAULT_FLOOR_WINDOW_MS)
  const groups = new Map<string, InternalGroupFloorState>()

  const getOrCreateGroup = (groupKey: string): InternalGroupFloorState => {
    const existing = groups.get(groupKey)
    if (existing) {
      groups.delete(groupKey)
      groups.set(groupKey, existing)
      return existing
    }
    const created: InternalGroupFloorState = {
      lastReplyAt: undefined,
      lastAmbientReplyAt: undefined,
      lastAmbientGlanceAt: undefined,
      consecutiveUnansweredAmbient: 0,
      ambientReplyTimestamps: [],
      lastInterlocutorId: '',
      lastInterlocutorName: '',
      lastReplyMessageId: undefined,
      recentBotReplyIds: [],
      lastBotTextExcerpt: '',
      interveningOtherCount: 0,
      interveningSameCount: 0,
      totalInterveningMessages: 0,
      ingressCount: 0,
      messageCount: 0,
      speakers: new Map(),
    }
    groups.set(groupKey, created)
    while (groups.size > maxGroups) {
      const oldestKey = groups.keys().next().value
      if (oldestKey === undefined) break
      groups.delete(oldestKey)
    }
    return created
  }

  return {
    observeGroupIngress(groupKey: string): void {
      if (!groupKey) return
      const state = getOrCreateGroup(groupKey)
      state.ingressCount += 1
    },

    isRecentBotReplyMessage(groupKey: string, messageId: string): boolean {
      const trimmed = messageId.trim()
      if (!groupKey || !trimmed) return false
      const state = groups.get(groupKey)
      if (!state) return false
      return state.lastReplyMessageId === trimmed || state.recentBotReplyIds.includes(trimmed)
    },

    recordUserMessage(input: RecordUserMessageInput): void {
      if (!input.groupKey) return
      const state = getOrCreateGroup(input.groupKey)
      const normalizedName = normalizeWhitespace(input.senderName)
      const existingSpeaker = state.speakers.get(input.senderId)

      if (existingSpeaker && existingSpeaker.lastSeenAt > input.occurredAt) {
        if (!existingSpeaker.senderName && normalizedName) {
          state.speakers.set(input.senderId, {
            ...existingSpeaker,
            senderName: normalizedName,
          })
        }
      } else {
        state.speakers.delete(input.senderId)
        state.speakers.set(input.senderId, {
          senderId: input.senderId,
          senderName: normalizedName || existingSpeaker?.senderName || '',
          lastSeenAt: input.occurredAt,
        })
      }

      for (const [id, speaker] of state.speakers) {
        if (input.occurredAt - speaker.lastSeenAt > speakerTtlMs) {
          state.speakers.delete(id)
        }
      }
      while (state.speakers.size > maxSpeakersPerGroup) {
        const oldestSpeakerId = state.speakers.keys().next().value
        if (oldestSpeakerId === undefined) break
        state.speakers.delete(oldestSpeakerId)
      }

      if (!input.alreadyCountedIngress) {
        state.messageCount += 1
      }
      if (input.addressedBot === true) {
        state.consecutiveUnansweredAmbient = 0
      }
      if (state.lastReplyAt !== undefined && input.occurredAt >= state.lastReplyAt) {
        if (input.senderId !== state.lastInterlocutorId) {
          state.interveningOtherCount += 1
        } else {
          state.interveningSameCount += 1
        }
        state.totalInterveningMessages += 1
      }
    },

    recordBotReply(input: RecordBotReplyInput): void {
      if (!input.groupKey) return
      const state = getOrCreateGroup(input.groupKey)
      state.lastReplyAt = input.repliedAt
      state.lastInterlocutorId = input.interlocutorId
      state.lastInterlocutorName = normalizeWhitespace(input.interlocutorName)
      const trimmedReplyMessageId = input.replyMessageId && input.replyMessageId.trim().length > 0
        ? input.replyMessageId.trim()
        : undefined
      state.lastReplyMessageId = trimmedReplyMessageId
      if (trimmedReplyMessageId !== undefined) {
        const existingIndex = state.recentBotReplyIds.indexOf(trimmedReplyMessageId)
        if (existingIndex >= 0) {
          state.recentBotReplyIds.splice(existingIndex, 1)
        }
        state.recentBotReplyIds.push(trimmedReplyMessageId)
        if (state.recentBotReplyIds.length > MAX_RECENT_BOT_REPLY_IDS) {
          state.recentBotReplyIds.splice(0, state.recentBotReplyIds.length - MAX_RECENT_BOT_REPLY_IDS)
        }
      }
      state.lastBotTextExcerpt = truncateExcerpt(input.replyTextExcerpt)
      state.interveningOtherCount = 0
      state.interveningSameCount = 0
      state.totalInterveningMessages = 0
      state.lastAmbientGlanceAt = input.repliedAt
      if (input.wasAmbient === true) {
        currentUnansweredAmbient(state, input.repliedAt)
        state.lastAmbientReplyAt = input.repliedAt
        state.consecutiveUnansweredAmbient += 1
        pruneAmbientTimestamps(state, input.repliedAt)
        state.ambientReplyTimestamps.push(input.repliedAt)
        if (state.ambientReplyTimestamps.length > MAX_AMBIENT_REPLY_TIMESTAMPS) {
          state.ambientReplyTimestamps.splice(0, state.ambientReplyTimestamps.length - MAX_AMBIENT_REPLY_TIMESTAMPS)
        }
      } else {
        state.consecutiveUnansweredAmbient = 0
      }
    },

    recordDirectEngagement(groupKey: string): void {
      if (!groupKey) return
      const state = getOrCreateGroup(groupKey)
      state.consecutiveUnansweredAmbient = 0
    },

    getEffectiveGlanceIntervalMs(groupKey: string, now: number, baseIntervalMs: number): number {
      const normalizedBase = sanitizeNonNegative(baseIntervalMs, 0)
      if (normalizedBase <= 0) return 0
      const state = groups.get(groupKey)
      const unanswered = state ? currentUnansweredAmbient(state, now) : 0
      const multiplier = unanswered >= 2 ? 7.5 : unanswered === 1 ? 3 : 1
      return Math.min(Math.max(DEFAULT_AMBIENT_GLANCE_MAX_INTERVAL_MS, normalizedBase), Math.round(normalizedBase * multiplier))
    },

    canGlanceAmbient(groupKey: string, now: number, baseIntervalMs: number): boolean {
      const state = groups.get(groupKey)
      if (!state || state.lastAmbientGlanceAt === undefined) return true
      const normalizedBase = sanitizeNonNegative(baseIntervalMs, 0)
      if (normalizedBase <= 0) return true
      if (now < state.lastAmbientGlanceAt) return true
      const unanswered = currentUnansweredAmbient(state, now)
      const multiplier = unanswered >= 2 ? 7.5 : unanswered === 1 ? 3 : 1
      const effectiveInterval = Math.min(
        Math.max(DEFAULT_AMBIENT_GLANCE_MAX_INTERVAL_MS, normalizedBase),
        Math.round(normalizedBase * multiplier),
      )
      return now - state.lastAmbientGlanceAt >= effectiveInterval
    },

    markAmbientGlanced(groupKey: string, at: number): void {
      if (!groupKey) return
      const state = getOrCreateGroup(groupKey)
      state.lastAmbientGlanceAt = at
    },

    getAmbientRhythm(
      groupKey: string,
      now: number,
      options?: { readonly hourlyLimit?: number },
    ): AmbientRhythmSnapshot {
      const hourlyAmbientLimit = sanitizeNonNegativeInt(options?.hourlyLimit, DEFAULT_HOURLY_AMBIENT_LIMIT)
      const state = groups.get(groupKey)
      if (!state) {
        return {
          consecutiveUnansweredAmbient: 0,
          ambientRepliesInLastHour: 0,
          hourlyAmbientLimit,
          hourlyLimitReached: 0 >= hourlyAmbientLimit,
        }
      }
      pruneAmbientTimestamps(state, now)
      const unanswered = currentUnansweredAmbient(state, now)
      const ambientRepliesInLastHour = state.ambientReplyTimestamps.length
      const secondsSinceLastAmbientReply =
        state.lastAmbientReplyAt !== undefined && now >= state.lastAmbientReplyAt
          ? Math.floor((now - state.lastAmbientReplyAt) / 1000)
          : undefined
      return {
        ...(secondsSinceLastAmbientReply !== undefined ? { secondsSinceLastAmbientReply } : {}),
        consecutiveUnansweredAmbient: unanswered,
        ambientRepliesInLastHour,
        hourlyAmbientLimit,
        hourlyLimitReached: ambientRepliesInLastHour >= hourlyAmbientLimit,
      }
    },

    getSnapshot(groupKey: string, now: number): GroupFloorSnapshot | null {
      const state = groups.get(groupKey)
      if (!state) return null
      groups.delete(groupKey)
      groups.set(groupKey, state)

      if (state.lastReplyAt === undefined || now < state.lastReplyAt || now - state.lastReplyAt > floorWindowMs) {
        return null
      }

      const recentSpeakers: GroupFloorSpeaker[] = []
      const seenNames = new Set<string>()
      const recentSpeakerNames: string[] = []
      for (const speaker of Array.from(state.speakers.values()).reverse()) {
        if (now - speaker.lastSeenAt > speakerTtlMs) continue
        recentSpeakers.push(speaker)
        if (speaker.senderName && !seenNames.has(speaker.senderName)) {
          seenNames.add(speaker.senderName)
          recentSpeakerNames.push(speaker.senderName)
        }
      }

      return {
        groupKey,
        lastReplyAt: state.lastReplyAt,
        lastInterlocutorId: state.lastInterlocutorId,
        lastInterlocutorName: state.lastInterlocutorName,
        ...(state.lastReplyMessageId !== undefined ? { lastReplyMessageId: state.lastReplyMessageId } : {}),
        lastBotTextExcerpt: state.lastBotTextExcerpt,
        interveningOtherCount: state.interveningOtherCount,
        interveningSameCount: state.interveningSameCount,
        totalInterveningMessages: state.totalInterveningMessages,
        recentSpeakers,
        recentSpeakerNames,
      }
    },

    getRecentSpeakers(groupKey: string, now: number): readonly GroupFloorSpeaker[] {
      const state = groups.get(groupKey)
      if (!state) return []
      const recentSpeakers: GroupFloorSpeaker[] = []
      for (const speaker of Array.from(state.speakers.values()).reverse()) {
        if (now - speaker.lastSeenAt > speakerTtlMs) continue
        recentSpeakers.push(speaker)
      }
      return recentSpeakers
    },

    getMessageCount(groupKey: string): number {
      const state = groups.get(groupKey)
      if (!state) return 0
      return state.ingressCount + state.messageCount
    },

    clearGroup(groupKey: string): void {
      groups.delete(groupKey)
    },
  }
}

export function detectExplicitOtherTarget(input: ExplicitOtherTargetInput): ExplicitOtherTargetDecision {
  const botId = input.botAccountId?.trim() ?? ''

  if (input.mentionedBot !== true && input.mentionedUserIds && input.mentionedUserIds.length > 0) {
    const hasOtherMention = input.mentionedUserIds.some(rawId => {
      const id = rawId.trim()
      return id.length > 0 && id !== botId
    })
    if (hasOtherMention) {
      return { directedElsewhere: true, reason: 'mentions_other_member' }
    }
  }

  if (input.repliedToBot !== true && input.replyToMessageId !== undefined && input.replyToMessageId.trim().length > 0) {
    return { directedElsewhere: true, reason: 'replies_to_other_member' }
  }

  const speakers = input.recentSpeakers
  if (!speakers || speakers.length === 0) {
    return { directedElsewhere: false }
  }

  const normalizedText = input.text.trim().replace(/^[@＠]\s*/u, '').toLowerCase()
  if (!normalizedText) {
    return { directedElsewhere: false }
  }

  const aliasSet = new Set(
    (input.wakeAliases ?? [])
      .map(alias => normalizeWhitespace(alias).toLowerCase())
      .filter(Boolean),
  )

  const candidates = speakers
    .map(speaker => {
      const displayName = normalizeWhitespace(speaker.senderName)
      return {
        senderId: speaker.senderId,
        displayName,
        lowerName: displayName.toLowerCase(),
      }
    })
    .filter(candidate =>
      candidate.senderId !== input.senderId &&
      (botId.length === 0 || candidate.senderId !== botId) &&
      candidate.lowerName.length >= 2 &&
      !aliasSet.has(candidate.lowerName),
    )
    .sort((a, b) => b.lowerName.length - a.lowerName.length)

  for (const candidate of candidates) {
    if (!normalizedText.startsWith(candidate.lowerName)) continue
    const rest = normalizedText.slice(candidate.lowerName.length)
    const matchedBoundary = LATIN_OR_DIGIT_END_RE.test(candidate.lowerName)
      ? rest.length === 0 || !WORD_CONTINUATION_RE.test(rest)
      : CJK_VOCATIVE_BOUNDARY_RE.test(rest)
    if (matchedBoundary) {
      return {
        directedElsewhere: true,
        reason: 'addresses_other_speaker_name',
        targetName: candidate.displayName,
      }
    }
  }

  return { directedElsewhere: false }
}

export function evaluateActiveFloorCandidate(input: EvaluateActiveFloorInput): GroupFloorDecision {
  const recentSpeakers = input.snapshot?.recentSpeakers ?? input.recentSpeakers
  const target = detectExplicitOtherTarget({
    text: input.text,
    senderId: input.senderId,
    ...(input.botAccountId !== undefined ? { botAccountId: input.botAccountId } : {}),
    ...(input.mentionedBot !== undefined ? { mentionedBot: input.mentionedBot } : {}),
    ...(input.mentionedUserIds !== undefined ? { mentionedUserIds: input.mentionedUserIds } : {}),
    ...(input.replyToMessageId !== undefined ? { replyToMessageId: input.replyToMessageId } : {}),
    ...(input.repliedToBot !== undefined ? { repliedToBot: input.repliedToBot } : {}),
    ...(recentSpeakers !== undefined ? { recentSpeakers } : {}),
    ...(input.wakeAliases !== undefined ? { wakeAliases: input.wakeAliases } : {}),
  })
  if (target.directedElsewhere) {
    return {
      eligible: false,
      directedElsewhere: true,
      reason: target.reason,
      ...(target.targetName !== undefined ? { targetName: target.targetName } : {}),
    }
  }

  const floorWindowMs = sanitizeNonNegative(input.floorWindowMs, DEFAULT_FLOOR_WINDOW_MS)
  const immediateWindowMs = sanitizeNonNegative(input.immediateWindowMs, DEFAULT_IMMEDIATE_WINDOW_MS)
  const maxInterveningSameSpeaker = sanitizeNonNegative(
    input.maxInterveningSameSpeaker,
    DEFAULT_MAX_INTERVENING_SAME_SPEAKER,
  )

  const snapshot = input.snapshot
  if (!snapshot || input.now < snapshot.lastReplyAt || input.now - snapshot.lastReplyAt > floorWindowMs) {
    return { eligible: false, directedElsewhere: false, reason: 'no_active_floor' }
  }

  const elapsedMs = input.now - snapshot.lastReplyAt
  const secondsSinceBotReply = Math.floor(elapsedMs / 1000)

  if (input.senderId === snapshot.lastInterlocutorId && snapshot.interveningOtherCount <= maxInterveningSameSpeaker) {
    return {
      eligible: true,
      kind: 'same_interlocutor_followup',
      interveningMessages: snapshot.totalInterveningMessages,
      secondsSinceBotReply,
    }
  }

  const visibleCharCount = Array.from(input.text.replace(/\s+/gu, '')).length
  if (
    input.senderId !== snapshot.lastInterlocutorId &&
    snapshot.interveningOtherCount === 0 &&
    elapsedMs <= immediateWindowMs &&
    visibleCharCount >= 2
  ) {
    return {
      eligible: true,
      kind: 'immediate_group_followup',
      interveningMessages: snapshot.totalInterveningMessages,
      secondsSinceBotReply,
    }
  }

  return { eligible: false, directedElsewhere: false, reason: 'floor_interrupted' }
}

export function detectAmbientGroupSignal(input: AmbientGroupSignalInput): AmbientGroupSignal {
  const message = input.text.trim()
  const cueText = message.replace(HTTP_URL_RE, url =>
    MEDIA_RELAY_HOST_RE.test(URL.parse(url)?.hostname ?? '') ? ' ' : url).trim()
  const hasHelpCue = HELP_CUE_RE.test(cueText)
  const hasQuestionCue = cueText.length >= 6 && QUESTION_CUE_RE.test(cueText)
  if (hasHelpCue || hasQuestionCue) {
    return 'help_or_question'
  }

  if (SOCIAL_LAUGH_RE.test(cueText) || SOCIAL_CELEBRATION_RE.test(cueText)) {
    return 'social_moment'
  }

  if (input.hasImage === true && message.length <= 40) {
    return 'social_moment'
  }

  return 'none'
}

export function shouldQuoteGroupReply(input: ShouldQuoteGroupReplyInput): boolean {
  if (!input.isGroup || !input.hasPlatformMessageId) return false
  const maxUnquotedElapsedMs = sanitizeNonNegative(input.maxUnquotedElapsedMs, DEFAULT_MAX_UNQUOTED_ELAPSED_MS)
  if (
    input.interveningMessages === 0 &&
    input.elapsedSinceTriggerMs <= maxUnquotedElapsedMs &&
    !input.isContended
  ) {
    return false
  }
  return true
}
