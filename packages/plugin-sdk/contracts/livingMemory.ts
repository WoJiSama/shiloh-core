/**
 * Pure contracts for Living Memory:
 * - Vibe Feedback Samples: persona/scope-scoped phrasing preferences for natural reply tone
 */
import type { SimMoodState } from './simulation.js'

export type VibeScopeKind = 'any' | 'owner' | 'private' | 'group' | 'device'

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
  readonly requireExisting?: boolean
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

export interface EnergyMoodState {
  readonly agentId: string
  readonly energy: number
  readonly mood: SimMoodState | null
  readonly updatedAt: number
}

/** Historical storage and snapshot shape. */
export interface ShilohInnerState extends EnergyMoodState {
  readonly currentActivity: string
  readonly currentThought: string
  readonly recentSlices: readonly { readonly at: number; readonly text: string }[]
  readonly lastWakeAt: number | null
  readonly nextWakeAt: number | null
  readonly lastOutreachAt: number | null
  readonly consecutiveUnansweredOutreach: number
  readonly dailyOutreachDayKey: string
  readonly dailyOutreachCount: number
  readonly dailyWakeCount: number
  readonly deferredThought: string | null
}

export interface LivingMemoryStore {
  // Hespera Inner State
  getInnerState(agentId: string): Promise<ShilohInnerState | null>
  upsertInnerState(state: ShilohInnerState): Promise<void>
  updateInnerState(agentId: string, now: number, update: (current: ShilohInnerState) => ShilohInnerState): Promise<ShilohInnerState>
  getEnergyMoodState(agentId: string): Promise<EnergyMoodState | null>
  updateEnergyMoodState(agentId: string, now: number, update: (current: EnergyMoodState) => EnergyMoodState): Promise<EnergyMoodState>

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
