/**
 * Pure contracts for Living Memory:
 * - Open Loops: gentle, time-windowed conversational follow-ups with strict trust-domain isolation
 * - Shiloh Journal: authentic daily evening journal grounded strictly in persisted real evidence
 * - Vibe Feedback Samples: persona/scope-scoped phrasing preferences for natural reply tone
 */
import type { TrustDomain, UnifiedScopeKey } from './unifiedStorage.js'
import type { SimMoodState } from './simulation.js'

export type OpenLoopStatus = 'open' | 'mentioned' | 'resolved' | 'expired'
export type VibeScopeKind = 'any' | 'owner' | 'private' | 'group' | 'device'

export interface OpenLoopRecord {
  readonly id: string
  readonly agentId: string
  readonly scopeKey: string
  readonly scope: UnifiedScopeKey
  readonly trustDomain: TrustDomain
  readonly subjectId: string
  readonly topic: string
  readonly contextExcerpt: string
  readonly followUpAfter: number
  readonly expiresAt: number
  readonly status: OpenLoopStatus
  readonly sourceMessageId: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface OpenLoopCreateInput {
  readonly expectedDeletionGeneration?: number
  readonly id?: string
  readonly agentId: string
  readonly scope: UnifiedScopeKey
  readonly subjectId: string
  readonly topic: string
  readonly contextExcerpt?: string
  readonly followUpAfter: number
  readonly expiresAt: number
  readonly sourceMessageId?: string | null
  readonly now: number
}

export interface ShilohJournalEntry {
  readonly id: string
  readonly agentId: string
  readonly dayKey: string
  readonly entryText: string
  readonly mood: string
  readonly sourceSummaryJson: string
  readonly createdAt: number
}

export interface ShilohJournalSaveInput {
  readonly id?: string
  readonly agentId: string
  readonly dayKey: string
  readonly entryText: string
  readonly mood?: string
  readonly sourceSummaryJson?: string
  readonly createdAt: number
}

export interface VibeFeedbackSample {
  readonly id: string
  readonly agentId: string
  readonly personaId: string
  readonly scopeKind: VibeScopeKind
  readonly scenarioTag: string
  readonly badExample: string
  readonly preferredExample: string
  readonly note: string
  readonly enabled: boolean
  readonly createdAt: number
  readonly sourceMessageId?: string
}

export interface VibeFeedbackSaveInput {
  readonly expectedDeletionGeneration?: number
  readonly id?: string
  readonly agentId: string
  readonly personaId?: string
  readonly scopeKind?: VibeScopeKind
  readonly scenarioTag?: string
  readonly badExample?: string
  readonly preferredExample: string
  readonly note?: string
  readonly enabled?: boolean
  readonly createdAt: number
  readonly sourceMessageId?: string
}

export interface ShilohInnerState {
  readonly agentId: string
  readonly currentActivity: string
  readonly currentThought: string
  readonly energy: number
  readonly mood: SimMoodState | null
  readonly recentSlices: readonly { readonly at: number; readonly text: string }[]
  readonly lastWakeAt: number | null
  readonly nextWakeAt: number | null
  readonly lastOutreachAt: number | null
  readonly consecutiveUnansweredOutreach: number
  readonly dailyOutreachDayKey: string
  readonly dailyOutreachCount: number
  readonly dailyWakeCount: number
  readonly deferredThought: string | null
  readonly updatedAt: number
}

export interface LivingMemoryStore {
  // Shiloh Inner State
  getInnerState(agentId: string): Promise<ShilohInnerState | null>
  upsertInnerState(state: ShilohInnerState): Promise<void>
  updateInnerState(agentId: string, now: number, update: (current: ShilohInnerState) => ShilohInnerState): Promise<ShilohInnerState>
  recordOwnerReplied(agentId: string, now: number): Promise<void>

  // Open Loops
  createOpenLoop(input: OpenLoopCreateInput): Promise<{ readonly record: OpenLoopRecord; readonly created: boolean }>
  listDueOpenLoops(query: {
    readonly viewerScope: UnifiedScopeKey
    readonly subjectId: string
    readonly now: number
    readonly limit?: number
  }): Promise<OpenLoopRecord[]>
  listOpenLoops(filter: {
    readonly agentId: string
    readonly scopeKey?: string
    readonly subjectId?: string
    readonly statuses?: readonly OpenLoopStatus[]
    readonly limit?: number
  }): Promise<OpenLoopRecord[]>
  updateOpenLoopStatus(id: string, status: OpenLoopStatus, now: number): Promise<OpenLoopRecord | null>
  expireDueOpenLoops(now: number): Promise<{ readonly expiredCount: number }>
  purgeOpenLoopsBySubject(filter: {
    readonly agentId: string
    readonly subjectId: string
    readonly scopeKey?: string
  }): Promise<{ readonly deletedCount: number }>

  // Shiloh Journal
  saveJournalEntry(input: ShilohJournalSaveInput): Promise<ShilohJournalEntry>
  getJournalEntry(agentId: string, dayKey: string): Promise<ShilohJournalEntry | null>
  listJournalEntries(filter: {
    readonly agentId: string
    readonly limit?: number
  }): Promise<ShilohJournalEntry[]>

  // Vibe Feedback Samples
  saveVibeSample(input: VibeFeedbackSaveInput): Promise<VibeFeedbackSample>
  listVibeSamples(filter: {
    readonly agentId: string
    readonly personaId?: string
    readonly scopeKind?: VibeScopeKind
    readonly enabledOnly?: boolean
    readonly limit?: number
  }): Promise<VibeFeedbackSample[]>
  setVibeSampleEnabled(id: string, enabled: boolean, agentId?: string): Promise<boolean>
  deleteVibeSample(id: string, agentId?: string): Promise<boolean>
}
