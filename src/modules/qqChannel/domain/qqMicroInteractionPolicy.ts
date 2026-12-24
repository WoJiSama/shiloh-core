export interface QqMicroInteractionPolicyOptions {
  readonly reactionGroupCooldownMs?: number
  readonly nudgeGroupCooldownMs?: number
  readonly nudgeUserCooldownMs?: number
  readonly pokeBackGroupCooldownMs?: number
  readonly maxEntries?: number
}

export interface QqNudgeDecision {
  readonly allowed: boolean
  readonly reason?: 'group_cooldown' | 'user_cooldown'
}

export interface QqMicroInteractionPolicy {
  canReact(groupKey: string, now: number): boolean
  recordReact(groupKey: string, now: number): void
  canRespondToNudge(groupKey: string, senderId: string, now: number): QqNudgeDecision
  recordNudgeResponse(groupKey: string, senderId: string, now: number): void
  canPokeBack(groupKey: string, now: number): boolean
  recordPokeBack(groupKey: string, now: number): void
}

const DEFAULT_REACTION_GROUP_COOLDOWN_MS = 90_000
const DEFAULT_NUDGE_GROUP_COOLDOWN_MS = 30_000
const DEFAULT_NUDGE_USER_COOLDOWN_MS = 60_000
const DEFAULT_POKE_BACK_GROUP_COOLDOWN_MS = 120_000
const DEFAULT_MAX_ENTRIES = 512

const MAX_WAKE_SETUP_CODE_POINTS = 6
const EDGE_PUNCTUATION_AND_SPACE = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu
const LEADING_AT_AND_SPACE = /^(?:[\s\p{P}\p{S}]|[@＠])+/u
const TRAILING_PUNCTUATION_AND_SPACE = /[\s\p{P}\p{S}]+$/u
const LATIN_OR_DIGIT_START = /^[\p{Script=Latin}\p{N}]/u
const LATIN_OR_DIGIT_END = /[\p{Script=Latin}\p{N}]$/u
const LATIN_OR_DIGIT_OR_UNDERSCORE_START = /^[\p{Script=Latin}\p{N}_]/u
const LATIN_OR_DIGIT_OR_UNDERSCORE_END = /[\p{Script=Latin}\p{N}_]$/u

const SHORT_SETUP_PATTERN = /^(?:在(?:吗|么|嘛|不在)?|来了吗|来一下|出来(?:一下)?|有空吗|忙(?:吗|不忙)|睡了吗|醒了吗|干嘛(?:呢)?|在干嘛|干哈(?:呢)?|咋了|怎么了|等(?:一下|下|等|会|一会)|稍等(?:一下|下)?|听我说(?:一下|下)?|看(?:一下|下|看|这里|这个|个东西)?|瞧瞧|帮我(?:看(?:一下|下|看|个东西|这个)?|个忙|忙一下)|问(?:你|一下)?个?(?:事|问题)|说个事|有个(?:事|问题)|找你(?:有事|有点事)|嗨|哈喽|你好|您好|喂|hi|hello|hey|yo|早(?:安|啊)?|晚安|午安|嗯+|哦+|啊+)$/iu

function normalizeCooldownMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, value)
}

function normalizeMaxEntries(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

function composeUserKey(groupKey: string, senderId: string): string {
  return `${groupKey}\u0000${senderId}`
}

export function createQqMicroInteractionPolicy(
  options: QqMicroInteractionPolicyOptions = {},
): QqMicroInteractionPolicy {
  const reactionGroupCooldownMs = normalizeCooldownMs(
    options.reactionGroupCooldownMs,
    DEFAULT_REACTION_GROUP_COOLDOWN_MS,
  )
  const nudgeGroupCooldownMs = normalizeCooldownMs(
    options.nudgeGroupCooldownMs,
    DEFAULT_NUDGE_GROUP_COOLDOWN_MS,
  )
  const nudgeUserCooldownMs = normalizeCooldownMs(
    options.nudgeUserCooldownMs,
    DEFAULT_NUDGE_USER_COOLDOWN_MS,
  )
  const pokeBackGroupCooldownMs = normalizeCooldownMs(
    options.pokeBackGroupCooldownMs,
    DEFAULT_POKE_BACK_GROUP_COOLDOWN_MS,
  )
  const maxEntries = normalizeMaxEntries(options.maxEntries, DEFAULT_MAX_ENTRIES)

  const reactionGroups = new Map<string, number>()
  const nudgeGroups = new Map<string, number>()
  const nudgeUsers = new Map<string, number>()
  const pokeBackGroups = new Map<string, number>()

  function isInCooldown(map: Map<string, number>, key: string, cooldownMs: number, now: number): boolean {
    if (cooldownMs <= 0 || maxEntries <= 0) return false
    const last = map.get(key)
    if (last === undefined) return false
    const elapsed = now - last
    if (elapsed < 0) {
      // Clock moved backwards: clear stale future timestamp so cooldown cannot lock indefinitely.
      map.delete(key)
      return false
    }
    if (elapsed < cooldownMs) {
      // Refresh LRU order on active hit.
      map.delete(key)
      map.set(key, last)
      return true
    }
    return false
  }

  function recordEntry(map: Map<string, number>, key: string, now: number): void {
    if (maxEntries <= 0) return
    if (map.has(key)) {
      map.delete(key)
    } else {
      while (map.size >= maxEntries) {
        const oldestKey = map.keys().next().value
        if (oldestKey === undefined) break
        map.delete(oldestKey)
      }
    }
    map.set(key, now)
  }

  return {
    canReact(groupKey: string, now: number): boolean {
      return !isInCooldown(reactionGroups, groupKey, reactionGroupCooldownMs, now)
    },
    recordReact(groupKey: string, now: number): void {
      recordEntry(reactionGroups, groupKey, now)
    },
    canRespondToNudge(groupKey: string, senderId: string, now: number): QqNudgeDecision {
      if (isInCooldown(nudgeGroups, groupKey, nudgeGroupCooldownMs, now)) {
        return { allowed: false, reason: 'group_cooldown' }
      }
      if (isInCooldown(nudgeUsers, composeUserKey(groupKey, senderId), nudgeUserCooldownMs, now)) {
        return { allowed: false, reason: 'user_cooldown' }
      }
      return { allowed: true }
    },
    recordNudgeResponse(groupKey: string, senderId: string, now: number): void {
      recordEntry(nudgeGroups, groupKey, now)
      recordEntry(nudgeUsers, composeUserKey(groupKey, senderId), now)
    },
    canPokeBack(groupKey: string, now: number): boolean {
      return !isInCooldown(pokeBackGroups, groupKey, pokeBackGroupCooldownMs, now)
    },
    recordPokeBack(groupKey: string, now: number): void {
      recordEntry(pokeBackGroups, groupKey, now)
    },
  }
}

function normalizeAliases(wakeAliases: readonly string[]): readonly string[] {
  return [...new Set(
    wakeAliases
      .map(alias => alias.trim().toLowerCase())
      .filter(alias => alias.length > 0),
  )].sort((left, right) => right.length - left.length)
}

function matchesLeadingAlias(text: string, alias: string): boolean {
  if (!text.startsWith(alias)) return false
  if (!LATIN_OR_DIGIT_END.test(alias)) return true
  return !LATIN_OR_DIGIT_OR_UNDERSCORE_START.test(text.slice(alias.length))
}

function matchesTrailingAlias(text: string, alias: string): boolean {
  if (!text.endsWith(alias)) return false
  if (!LATIN_OR_DIGIT_START.test(alias)) return true
  return !LATIN_OR_DIGIT_OR_UNDERSCORE_END.test(text.slice(0, text.length - alias.length))
}

export function isShortWakeSetupMessage(text: string, wakeAliases: readonly string[]): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return false

  const aliases = normalizeAliases(wakeAliases)
  let remaining = trimmed.toLowerCase()
  let strippedAlias = false

  while (remaining.length > 0) {
    const withoutLeadingNoise = remaining.replace(LEADING_AT_AND_SPACE, '')
    let matched = false
    for (const alias of aliases) {
      if (matchesLeadingAlias(withoutLeadingNoise, alias)) {
        remaining = withoutLeadingNoise.slice(alias.length)
        strippedAlias = true
        matched = true
        break
      }
    }
    if (!matched) {
      remaining = withoutLeadingNoise
      break
    }
  }

  while (remaining.length > 0) {
    const withoutTrailingNoise = remaining.replace(TRAILING_PUNCTUATION_AND_SPACE, '')
    let matched = false
    for (const alias of aliases) {
      if (matchesTrailingAlias(withoutTrailingNoise, alias)) {
        remaining = withoutTrailingNoise.slice(0, withoutTrailingNoise.length - alias.length)
        strippedAlias = true
        matched = true
        break
      }
    }
    if (!matched) {
      remaining = withoutTrailingNoise
      break
    }
  }

  remaining = remaining.replace(EDGE_PUNCTUATION_AND_SPACE, '')
  if (remaining.length === 0) return strippedAlias
  if (Array.from(remaining).length > MAX_WAKE_SETUP_CODE_POINTS) return false
  return SHORT_SETUP_PATTERN.test(remaining)
}
