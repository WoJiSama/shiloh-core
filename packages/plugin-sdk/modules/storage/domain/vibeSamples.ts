import type {
  EnergyMoodState, VibeFeedbackSample, VibeFeedbackSaveInput, VibeScopeKind,
} from '../../../contracts/livingMemory.js'

export function normalizeLivingMemoryText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, '')
}

export const VIBE_SCOPE_KINDS = new Set<VibeScopeKind>(['any', 'owner', 'private', 'group', 'device'])

export function projectEnergyMood({ agentId, energy, mood, updatedAt }: EnergyMoodState): EnergyMoodState {
  return { agentId, energy, mood, updatedAt }
}

export function prepareVibeSample(
  input: VibeFeedbackSaveInput, agentId: string, id: string, previous: VibeFeedbackSample | null,
): VibeFeedbackSample {
  if (!previous && input.requireExisting) throw new Error('vibe_sample_missing')
  if (previous && previous.agentId !== agentId) throw new Error('vibe_sample_agent_mismatch')
  const sourceMessageId = previous?.sourceMessageId ?? input.sourceMessageId
  const scopeKind = input.scopeKind ?? previous?.scopeKind ?? (sourceMessageId === undefined ? 'any' : 'owner')
  if (!VIBE_SCOPE_KINDS.has(scopeKind)) throw new Error('vibe_sample_scope_invalid')
  if (previous && input.sourceMessageId && input.sourceMessageId !== previous.sourceMessageId) {
    throw new Error('vibe_sample_source_unavailable')
  }
  if (sourceMessageId !== undefined && scopeKind !== 'owner') throw new Error('vibe_sample_scope_invalid')
  const preferredExample = input.preferredExample.trim()
  if (!preferredExample) throw new TypeError('Missing living memory preferredExample')
  const createdAt = previous?.createdAt ?? input.createdAt
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new TypeError('Invalid living memory createdAt')
  return { id, agentId, scopeKind, preferredExample, createdAt,
    personaId: input.personaId?.trim() || previous?.personaId || 'default',
    scenarioTag: input.scenarioTag?.trim() ?? previous?.scenarioTag ?? '',
    badExample: input.badExample?.trim() ?? previous?.badExample ?? '',
    note: input.note?.trim() ?? previous?.note ?? '',
    enabled: input.enabled ?? previous?.enabled ?? true,
    ...(sourceMessageId === undefined ? {} : { sourceMessageId }),
  }
}

export function planVibeSampleSave(
  samples: readonly VibeFeedbackSample[], next: VibeFeedbackSample, previous: VibeFeedbackSample | null,
): { duplicate?: VibeFeedbackSample; evict: readonly VibeFeedbackSample[] } {
  const sameText = (a: string, b: string) => normalizeLivingMemoryText(a) === normalizeLivingMemoryText(b)
  const duplicate = samples.find(sample => sample.id !== next.id
    && sameText(sample.preferredExample, next.preferredExample) && sameText(sample.badExample, next.badExample))
  if (duplicate) {
    if (previous || (!next.sourceMessageId && duplicate.sourceMessageId)) throw new Error('vibe_sample_duplicate')
    return { duplicate, evict: [] }
  }
  const excess = samples.length + Number(!previous) - 50
  if (excess <= 0) return { evict: [] }
  const evict = samples.filter(sample => sample.sourceMessageId && sample.id !== next.id)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).slice(0, excess)
  if (evict.length < excess) throw new Error('vibe_sample_capacity')
  return { evict }
}
