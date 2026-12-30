import type { GroupGovernanceRule, GroupGovernanceSettings } from '../../../../../packages/plugin-sdk/contracts/butlerAutonomy.js'

const ruleIndexes = new WeakMap<GroupGovernanceSettings, ReadonlyMap<string, GroupGovernanceRule>>()

/** Index immutable settings snapshots as they are installed, ahead of inbound events. */
export function indexGovernanceRules(settings: GroupGovernanceSettings): void {
  if (!settings.enabled || ruleIndexes.has(settings)) return
  const rules = new Map<string, GroupGovernanceRule>()
  for (const rule of settings.rules) {
    if (rule.enabled === true) rules.set(rule.groupId, rule)
  }
  ruleIndexes.set(settings, rules)
}

export function findEnabledGovernanceRule(settings: GroupGovernanceSettings, groupId: string): GroupGovernanceRule | undefined {
  if (!settings.enabled) return undefined
  indexGovernanceRules(settings)
  return ruleIndexes.get(settings)?.get(groupId)
}

export function normalizeGovernanceCode(text: string): string {
  const code = text.trim()
  return /^[A-Za-z0-9]+$/u.test(code) ? code.toUpperCase() : ''
}

/** The restricted grammar permits a flat sequence and at most one bounded repetition. */
function compileAdRegex(pattern: string): RegExp | undefined {
  if (!pattern || pattern.length > 96) return undefined
  const token = /(?:\\[dDsSwW.^$*+?()[\]{}|\\-]|\[(?:\\[dDsSwW\]\\-]|[^\]\\\r\n])+\]|[^\\()[\]{}*+?|\r\n])(?:\{(\d{1,2})(?:,(\d{1,2}))?\})?/uy
  let repetitions = 0
  while (token.lastIndex < pattern.length) {
    const match = token.exec(pattern)
    if (!match) return undefined
    const [, low, high] = match
    if (low !== undefined && (++repetitions > 1 || Number(high ?? low) > 32 || Number(low) > Number(high ?? low))) return undefined
  }
  try {
    return new RegExp(pattern, 'iu')
  } catch {
    return undefined
  }
}

export function isValidGovernanceAdKeyword(keyword: string): boolean {
  if (keyword.startsWith('regex:')) return Boolean(compileAdRegex(keyword.slice(6).trim()))
  return Boolean((keyword.startsWith('exact:') ? keyword.slice(6) : keyword).trim())
}

type AdMatcher = { keyword: string; test(text: string): boolean }
const adMatchers = new WeakMap<readonly string[], readonly AdMatcher[]>()

export function matchesAdKeyword(text: string, keywords: readonly string[]): string | undefined {
  let matchers = adMatchers.get(keywords)
  if (!matchers) {
    matchers = keywords.flatMap((keyword): AdMatcher[] => {
      const trimmed = keyword.trim()
      if (!trimmed) return []
      if (trimmed.startsWith('regex:')) {
        const regex = compileAdRegex(trimmed.slice(6).trim())
        return regex ? [{ keyword: trimmed, test: text => regex.test(text.slice(0, 4096)) }] : []
      }
      const exact = trimmed.startsWith('exact:')
      const expected = (exact ? trimmed.slice(6) : trimmed).trim().toLowerCase()
      return expected ? [{ keyword: trimmed, test: text => exact ? text === expected : text.includes(expected) }] : []
    })
    adMatchers.set(keywords, matchers)
  }
  const normalized = text.trim().toLowerCase()
  return matchers.find(matcher => matcher.test(normalized))?.keyword
}

export function pruneBurstTimestamps(timestamps: readonly number[], windowMs: number, now: number): readonly number[] {
  return timestamps.filter(timestamp => timestamp >= now - windowMs && timestamp <= now)
}

export type GroupMessageGovernanceDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'verify_passed'; readonly shortCircuitLlm: true }
  | { readonly kind: 'verify_pending'; readonly shortCircuitLlm: boolean }
  | { readonly kind: 'violation'; readonly trigger: 'burst_flood'; readonly detail: string; readonly shortCircuitLlm: boolean }
  | { readonly kind: 'violation'; readonly trigger: 'ad_guard'; readonly matchedKeyword: string; readonly detail: string; readonly shortCircuitLlm: boolean }

const allow = Object.freeze({ kind: 'allow' } as const)

export function evaluateGroupMessageGovernance(input: {
  readonly rule: GroupGovernanceRule
  readonly senderId: string
  readonly text: string
  readonly isOwner: boolean
  readonly hasPendingChallenge: boolean
  readonly expectedCode?: string
  readonly recentTimestamps: readonly number[]
  readonly now: number
}): GroupMessageGovernanceDecision {
  const { rule, text, isOwner, hasPendingChallenge, expectedCode, recentTimestamps, now } = input
  if (isOwner) return allow
  if (hasPendingChallenge) {
    const code = normalizeGovernanceCode(text)
    if (code && expectedCode !== undefined && code === normalizeGovernanceCode(expectedCode)) {
      return { kind: 'verify_passed', shortCircuitLlm: true }
    }
  }
  const exempt = rule.whitelistUserIds?.includes(input.senderId) === true
  if (rule.burstEnabled && !exempt) {
    const count = pruneBurstTimestamps(recentTimestamps, rule.burstWindowSeconds * 1000, now).length
    if (count >= rule.burstMaxMessages) return {
      kind: 'violation', trigger: 'burst_flood', shortCircuitLlm: !rule.dryRun,
      detail: `At least ${count} messages in ${rule.burstWindowSeconds} seconds`,
    }
  }
  const matchedKeyword = rule.adGuardEnabled && !exempt ? matchesAdKeyword(text, rule.adKeywords) : undefined
  if (matchedKeyword !== undefined) return {
    kind: 'violation', trigger: 'ad_guard', matchedKeyword, shortCircuitLlm: !rule.dryRun,
    detail: 'Matched a configured advertising keyword',
  }
  if (hasPendingChallenge) {
    return { kind: 'verify_pending', shortCircuitLlm: !rule.dryRun }
  }
  return allow
}
