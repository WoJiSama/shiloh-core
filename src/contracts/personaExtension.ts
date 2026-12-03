/**
 * Pluggable Persona Extension & Task-First Arbitration contracts.
 *
 * Keeps all anthropomorphic soul dimensions (4-axis mood, rhythm, personal life interests,
 * group culture/memes, social aura) strictly decoupled from the Core kernel, governed by
 * one iron rule: when `taskFirst === true`, non-essential persona states step aside with zero interference.
 */
import type { KernelTurnIntent, KernelTurnMode } from './agentKernel.js'
import type { TrustDomain, UnifiedScopeKey } from './unifiedStorage.js'

export type PersonaExtensionKind =
  | 'mood'
  | 'rhythm'
  | 'life_interests'
  | 'group_culture'
  | 'social_aura'
  | 'custom'

export interface PersonaExtensionContext {
  readonly platform: string
  readonly scope: UnifiedScopeKey
  readonly trustDomain: TrustDomain
  readonly mode: KernelTurnMode
  readonly intent: KernelTurnIntent
  /** Iron rule flag: when true, non-task extensions MUST be bypassed with zero prompt injection. */
  readonly taskFirst: boolean
  readonly senderId: string
  readonly senderName: string
  readonly userText: string
  readonly now: number
  readonly latestIncomingAt?: number
}

export interface PersonaPromptContribution {
  readonly extensionId: string
  readonly kind: PersonaExtensionKind
  readonly priority: number
  readonly content: string
}

export interface PersonaExtension {
  readonly id: string
  readonly kind: PersonaExtensionKind
  readonly description: string
  /** Lower number renders earlier. Default 100. */
  readonly priority?: number
  /**
   * If false (default for mood/rhythm/life/memes/social), this extension is COMPLETELY
   * suppressed whenever `context.taskFirst === true`.
   */
  readonly allowedDuringTaskFirst?: boolean
  /** Optional platform allowlist (e.g. `['qq']` for Qzone social aura). Omit for all platforms. */
  readonly allowedPlatforms?: readonly string[]
  /** Optional trust domain allowlist (e.g. `['public']` for group meme culture). Omit for all domains. */
  readonly allowedTrustDomains?: readonly TrustDomain[]
  collectPrompt(context: PersonaExtensionContext): Promise<PersonaPromptContribution | null> | PersonaPromptContribution | null
}

export interface PersonaExtensionAuditItem {
  readonly extensionId: string
  readonly kind: PersonaExtensionKind
  readonly outcome: 'applied' | 'suppressed_task_first' | 'suppressed_scope' | 'empty' | 'budget_trimmed' | 'failed'
  readonly reason?: string
}

export interface PersonaPipelineResult {
  readonly promptBlock: string
  readonly applied: readonly PersonaPromptContribution[]
  readonly suppressedIds: readonly string[]
  readonly audit: readonly PersonaExtensionAuditItem[]
}

export interface PersonaExtensionPipeline {
  register(extension: PersonaExtension): void
  unregister(extensionId: string): boolean
  listExtensions(): readonly PersonaExtension[]
  compose(context: PersonaExtensionContext): Promise<PersonaPipelineResult>
}

export type LifeInterestKind =
  | 'anime'
  | 'game'
  | 'rss'
  | 'github'
  | 'steam'
  | 'book'
  | 'music'
  | 'custom'

export interface GenericLifeInterest {
  readonly id: string
  readonly kind: LifeInterestKind
  readonly title: string
  readonly sourceId: string
  readonly sourceUrl?: string
  readonly status: 'active' | 'paused' | 'dropped'
  readonly progressLabel?: string
  readonly addedAt: number
  readonly lastSyncAt: number
  /** Verified real notes (newest first, bounded). */
  readonly notes: readonly string[]
}
