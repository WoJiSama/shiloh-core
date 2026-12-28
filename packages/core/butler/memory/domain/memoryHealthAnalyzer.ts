import type { MemoryHealthMetrics, ReflectionSuggestion, ReflectionSuggestionKind } from '../../../../plugin-sdk/contracts/butlerAutonomy.js'
import type { LongTermMemoryEntry } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { cosineSimilarity } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

const staleAgeMs = 30 * 86_400_000
const suggestionLimit = 10
export const REFLECTION_EMBEDDING_LIMIT = 20

function textFeatures(content: string) {
  const normalized = content.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '')
  const characters = Array.from(normalized)
  const pairs = new Set<string>()
  for (let index = 1; index < characters.length; index++) pairs.add(characters[index - 1]! + characters[index]!)
  return { normalized, pairs }
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0
  for (const pair of a) if (b.has(pair)) shared++
  const union = a.size + b.size - shared
  return union ? shared / union : 0
}

function matchesDuplicate(
  a: LongTermMemoryEntry,
  b: LongTermMemoryEntry,
  aText: ReturnType<typeof textFeatures>,
  bText: ReturnType<typeof textFeatures>,
): boolean {
  return a.scopeKey === b.scopeKey && a.kind === b.kind && a.subjectId === b.subjectId && (
    (aText.normalized !== '' && aText.normalized === bText.normalized) || jaccard(aText.pairs, bText.pairs) >= 0.72 ||
    (a.embeddingModel === b.embeddingModel && a.embedding !== null && b.embedding !== null &&
      cosineSimilarity(a.embedding, b.embedding) >= 0.92)
  )
}

export function areDuplicateMemories(a: LongTermMemoryEntry, b: LongTermMemoryEntry): boolean {
  return matchesDuplicate(a, b, textFeatures(a.content), textFeatures(b.content))
}

export function isActiveMemory(entry: LongTermMemoryEntry, now: number): boolean {
  return entry.status === 'active' && (entry.expiresAt === null || entry.expiresAt > now)
}

export function isStaleLowConfidenceMemory(entry: LongTermMemoryEntry, now: number): boolean {
  return isActiveMemory(entry, now) && entry.confidence < 0.55 && entry.importance < 0.4 && entry.epistemic !== 'confirmed' &&
    now - Math.max(entry.updatedAt, entry.lastAccessedAt ?? entry.createdAt) >= staleAgeMs
}

function byKeepPriority(a: LongTermMemoryEntry, b: LongTermMemoryEntry): number {
  return Number(b.epistemic === 'confirmed') - Number(a.epistemic === 'confirmed') || b.importance - a.importance ||
    b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || (a.id < b.id ? -1 : Number(a.id > b.id))
}

export function suggestionId(kind: ReflectionSuggestionKind, ids: readonly string[], keepMemoryId?: string): string {
  const key = JSON.stringify([kind, keepMemoryId, [...ids].sort()])
  let hash = 0xcbf29ce484222325n
  for (let index = 0; index < key.length; index++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(key.charCodeAt(index))) * 0x100000001b3n)
  }
  return `sug-${hash.toString(16).padStart(16, '0')}`
}

export function analyzeMemoryHealth(entries: readonly LongTermMemoryEntry[], now: number): {
  readonly metrics: MemoryHealthMetrics
  readonly suggestions: readonly ReflectionSuggestion[]
} {
  const active = entries.filter(entry => isActiveMemory(entry, now)).sort(byKeepPriority)
  const ownerActive = active.filter(entry => entry.scope.trustDomain === 'owner').length
  const missing = active.filter(entry => !entry.embedding?.length)
  const stale = active.filter(entry => isStaleLowConfidenceMemory(entry, now))
  const groups = new Map<string, LongTermMemoryEntry[]>()
  for (const entry of active) {
    const key = JSON.stringify([entry.scopeKey, entry.kind, entry.subjectId])
    const group = groups.get(key)
    if (group) group.push(entry)
    else groups.set(key, [entry])
  }

  const matches = new Map<string, string[]>()
  let duplicateCandidatePairs = 0
  for (const group of groups.values()) {
    const features = group.map(entry => textFeatures(entry.content))
    for (let first = 0; first < group.length - 1; first++) {
      const keep = group[first]!
      const duplicates: string[] = []
      for (let second = first + 1; second < group.length; second++) {
        const candidate = group[second]!
        if (matchesDuplicate(keep, candidate, features[first]!, features[second]!)) duplicates.push(candidate.id)
      }
      if (duplicates.length) matches.set(keep.id, duplicates)
      duplicateCandidatePairs += duplicates.length
    }
  }

  const suggestions: ReflectionSuggestion[] = []
  const grouped = new Set<string>()
  for (const [keepMemoryId, matchesForEntry] of matches) {
    if (suggestions.length === suggestionLimit) break
    if (grouped.has(keepMemoryId)) continue
    const duplicates = matchesForEntry.filter(id => !grouped.has(id))
    if (!duplicates.length) continue
    // Every proposed removal must match the chosen keeper directly.
    const memoryIds = [keepMemoryId, ...duplicates]
    memoryIds.forEach(id => grouped.add(id))
    suggestions.push({ id: suggestionId('merge_duplicate', memoryIds, keepMemoryId), kind: 'merge_duplicate',
      title: '合并相似记忆', detail: `保留推荐条目并移除 ${duplicates.length} 条高度相似的记忆。`,
      status: 'pending', memoryIds, keepMemoryId })
  }

  for (const entry of stale.filter(entry => !grouped.has(entry.id)).slice(0, suggestionLimit)) {
    const memoryIds = [entry.id]
    suggestions.push({ id: suggestionId('archive_stale', memoryIds), kind: 'archive_stale', status: 'pending',
      title: '清理陈旧记忆', detail: '该条记忆置信度及重要性偏低，至少 30 天未访问或更新。', memoryIds })
  }
  const embeddingIds = missing.slice(0, REFLECTION_EMBEDDING_LIMIT).map(entry => entry.id)
  if (embeddingIds.length) {
    suggestions.push({ id: suggestionId('embed_missing', embeddingIds), kind: 'embed_missing', status: 'pending',
      title: '补齐记忆向量', detail: `为 ${embeddingIds.length} 条缺少向量的记忆补充索引。`, memoryIds: embeddingIds })
  }

  return { metrics: { totalActive: active.length, ownerActive, publicActive: active.length - ownerActive,
    missingEmbeddingCount: missing.length, duplicateCandidatePairs, staleLowConfidenceCount: stale.length }, suggestions }
}
