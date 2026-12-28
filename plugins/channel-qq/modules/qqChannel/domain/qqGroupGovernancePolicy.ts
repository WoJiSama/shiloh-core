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

export function matchesAdKeyword(text: string, keywords: readonly string[]): string | undefined {
  const normalized = text.trim().toLowerCase()
  for (const keyword of keywords) {
    const trimmed = keyword.trim()
    if (trimmed && normalized.includes(trimmed.toLowerCase())) return trimmed
  }
  return undefined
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
  if (rule.burstEnabled) {
    const count = pruneBurstTimestamps(recentTimestamps, rule.burstWindowSeconds * 1000, now).length
    if (count >= rule.burstMaxMessages) return {
      kind: 'violation', trigger: 'burst_flood', shortCircuitLlm: !rule.dryRun,
      detail: `At least ${count} messages in ${rule.burstWindowSeconds} seconds`,
    }
  }
  const matchedKeyword = rule.adGuardEnabled ? matchesAdKeyword(text, rule.adKeywords) : undefined
  if (matchedKeyword !== undefined) return {
    kind: 'violation', trigger: 'ad_guard', matchedKeyword, shortCircuitLlm: !rule.dryRun,
    detail: 'Matched a configured advertising keyword',
  }
  if (hasPendingChallenge) {
    return { kind: 'verify_pending', shortCircuitLlm: !rule.dryRun }
  }
  return allow
}
