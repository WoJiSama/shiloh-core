import type { HybridSearchQuery, LongTermMemoryEntry } from '../../../contracts/unifiedStorage.js'
import { cosineSimilarity } from './unifiedStorageDomain.js'

type MatchInput = Pick<LongTermMemoryEntry, 'scopeKey' | 'kind' | 'content'> & {
  readonly subjectId?: string | null
  readonly embedding?: readonly number[] | null
  readonly embeddingModel?: string | null
  readonly now: number
}

export function normalizeLongTermMemory(content: string) {
  return content.trim().replace(/\s+/gu, ' ').toLowerCase()
}

export function matchLongTermMemory(entries: Iterable<LongTermMemoryEntry>, input: MatchInput, exactOnly = false) {
  const normalized = normalizeLongTermMemory(input.content)
  let nearest: LongTermMemoryEntry | undefined
  let best = 0
  for (const entry of entries) {
    if (entry.scopeKey !== input.scopeKey || entry.kind !== input.kind || entry.subjectId !== (input.subjectId ?? null)
      || entry.status !== 'active' || (entry.expiresAt !== null && entry.expiresAt <= input.now)) continue
    if (normalizeLongTermMemory(entry.content) === normalized) return entry
    if (exactOnly || !input.embeddingModel || entry.embeddingModel !== input.embeddingModel ||
      !input.embedding?.length || entry.embedding?.length !== input.embedding.length) continue
    const score = cosineSimilarity(input.embedding, entry.embedding)
    if (score >= 0.92 && score > best) {
      nearest = entry
      best = score
    }
  }
  return nearest
}

export const maxMemoryVectorCandidates = 200

export function isMemoryVectorCandidate(query: HybridSearchQuery, dimensions: number, model: string | null): boolean {
  return dimensions > 0 && dimensions === query.queryEmbedding?.length &&
    (query.embeddingModel === undefined || model === null || model === query.embeddingModel)
}

export function rankMemoryVectors(entries: Iterable<LongTermMemoryEntry>, query: HybridSearchQuery): Map<string, number> {
  if (!query.queryEmbedding?.length) return new Map()
  const threshold = query.minVectorSimilarity ?? 0
  const best: [string, number][] = []
  for (const entry of entries) {
    if (!entry.embedding || !isMemoryVectorCandidate(query, entry.embedding.length, entry.embeddingModel)) continue
    const score = cosineSimilarity(query.queryEmbedding, entry.embedding)
    if (!(threshold > 0 ? score >= threshold : score > 0)) continue
    if (best.length === maxMemoryVectorCandidates && score <= best[best.length - 1]![1]) continue
    const index = best.findIndex(([, existing]) => score > existing)
    best.splice(index === -1 ? best.length : index, 0, [entry.id, score])
    if (best.length > maxMemoryVectorCandidates) best.pop()
  }
  return new Map(best)
}

export function memoryPageOffset(offset: number | undefined) {
  return Number.isSafeInteger(offset) && offset! > 0 ? offset! : 0
}

/** Count only rows that have already passed the caller's visibility and erasure rules. */
export function memoryHealth<T>(rows: Iterable<T>, scope: (row: T) => string, missing: (row: T) => boolean) {
  const scopes = new Map<string, number>()
  let active = 0
  let missingEmbeddings = 0
  let peakScopeEntries = 0
  for (const row of rows) {
    const key = scope(row)
    const count = (scopes.get(key) ?? 0) + 1
    scopes.set(key, count)
    peakScopeEntries = Math.max(peakScopeEntries, count)
    active++
    if (missing(row)) missingEmbeddings++
  }
  return { active, missingEmbeddings, peakScopeEntries }
}
