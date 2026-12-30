import type {
  VibeFeedbackSample,
  VibeFeedbackSaveInput,
  VibeScopeKind
} from '../../../plugin-sdk/contracts/livingMemory'
import { queryPath } from './jarvisTransport'
import { api } from './api'

interface RequestOptions {
  signal?: AbortSignal
}

function request<T>(path: string, options: RequestInit) {
  return api<T>(path, { ...options, cache: 'no-store', redirect: 'error' })
}

const vibePath = '/api/jarvis/vibe-samples'

function post<T>(path: string, input: object) {
  return request<T>(path, { method: 'POST', body: JSON.stringify(input) })
}

export type { VibeFeedbackSample, VibeScopeKind }

type EditableVibeSample = Pick<VibeFeedbackSaveInput,
  'id' | 'personaId' | 'scopeKind' | 'scenarioTag' | 'badExample' | 'preferredExample' | 'note' | 'enabled'>

export function fetchJarvisVibeSamples({
  personaId,
  scopeKind,
  enabledOnly,
  limit,
  signal
}: RequestOptions & {
  personaId?: string
  scopeKind?: VibeScopeKind
  enabledOnly?: boolean
  limit?: number
} = {}) {
  const path = queryPath(vibePath, {
    personaId,
    scopeKind,
    enabledOnly: enabledOnly?.toString(),
    limit
  })
  return request<{ samples: VibeFeedbackSample[] }>(path, { method: 'GET', signal })
}

export function saveJarvisVibeSample({ id, personaId, scopeKind, scenarioTag, badExample, preferredExample, note, enabled }: EditableVibeSample) {
  return post<{ ok: true; sample: VibeFeedbackSample }>(vibePath, { id, personaId, scopeKind, scenarioTag, badExample, preferredExample, note, enabled })
}

export function deleteJarvisVibeSample(id: string) {
  return request<{ ok: true }>(`${vibePath}/${encodeURIComponent(id)}`, { method: 'DELETE' })
}
