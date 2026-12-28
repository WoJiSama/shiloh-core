/**
 * Pure domain helpers for the 3-layer unified storage model.
 * Zero Node/infra/third-party imports (enforced by scripts/check-boundaries.mjs).
 */
import type {
  LongTermMemoryEntry,
  MemoryRedactionRule,
  MemoryRetentionPolicy,
  TrustDomain,
  UnifiedCommitmentStatus,
  UnifiedScopeKey,
  UnifiedScopeKind,
} from '../../../contracts/unifiedStorage.js'

const SAFE_PART_RE = /^[^\u0000-\u001f\u007f]{1,160}$/u
const VALID_TRUST_DOMAINS = new Set<TrustDomain>(['owner', 'public'])
const VALID_SCOPE_KINDS = new Set<UnifiedScopeKind>(['owner', 'private', 'group', 'channel', 'device'])

export function assertValidUnifiedScopeKey(scope: UnifiedScopeKey): UnifiedScopeKey {
  if (!VALID_TRUST_DOMAINS.has(scope.trustDomain)) {
    throw new Error(`Invalid trustDomain: ${String(scope.trustDomain)}`)
  }
  if (!VALID_SCOPE_KINDS.has(scope.scopeKind)) {
    throw new Error(`Invalid scopeKind: ${String(scope.scopeKind)}`)
  }
  const agentId = String(scope.agentId ?? '').trim()
  const scopeId = String(scope.scopeId ?? '').trim()
  if (!agentId || !SAFE_PART_RE.test(agentId)) throw new Error('Invalid agentId in UnifiedScopeKey')
  if (!scopeId || !SAFE_PART_RE.test(scopeId)) throw new Error('Invalid scopeId in UnifiedScopeKey')
  if (scope.trustDomain === 'public' && (scope.scopeKind === 'owner' || scope.scopeKind === 'device')) {
    throw new Error(`Public trustDomain cannot use scopeKind=${scope.scopeKind}`)
  }
  const ownerUserId = scope.ownerUserId
  if (ownerUserId !== undefined && (scope.trustDomain !== 'owner' || typeof ownerUserId !== 'string' ||
      !SAFE_PART_RE.test(ownerUserId) || ownerUserId.trim() !== ownerUserId)) {
    throw new Error('Invalid ownerUserId in UnifiedScopeKey')
  }
  return { trustDomain: scope.trustDomain, agentId, scopeKind: scope.scopeKind, scopeId,
    ...(ownerUserId === undefined ? {} : { ownerUserId }) }
}

export function serializeUnifiedScopeKey(scope: UnifiedScopeKey): string {
  const valid = assertValidUnifiedScopeKey(scope)
  return [
    valid.trustDomain,
    encodeURIComponent(valid.agentId),
    valid.scopeKind,
    encodeURIComponent(valid.scopeId),
    ...(valid.ownerUserId === undefined ? [] : [encodeURIComponent(valid.ownerUserId)]),
  ].join(':')
}

export function parseUnifiedScopeKey(serialized: string): UnifiedScopeKey {
  const parts = String(serialized || '').split(':')
  if (parts.length !== 4 && parts.length !== 5) throw new Error(`Invalid serialized scope key: ${serialized}`)
  const [trustDomain, encodedAgent, scopeKind, encodedScope, encodedOwner] = parts as [TrustDomain, string, UnifiedScopeKind, string, string?]
  return assertValidUnifiedScopeKey({
    trustDomain,
    agentId: decodeURIComponent(encodedAgent),
    scopeKind,
    scopeId: decodeURIComponent(encodedScope),
    ...(encodedOwner === undefined ? {} : { ownerUserId: decodeURIComponent(encodedOwner) }),
  })
}

/**
 * Public and owner-qualified scopes read their exact scene. Unqualified owner
 * callers retain access to legacy entries for the same agent.
 */
export function canScopeReadLongTermEntry(
  viewer: UnifiedScopeKey,
  entry: Pick<LongTermMemoryEntry, 'scope' | 'scopeKey' | 'portable' | 'status' | 'expiresAt'>,
  options: { includePortableCrossScope?: boolean; exactScopeOnly?: boolean; now?: number } = {},
): boolean {
  const validViewer = assertValidUnifiedScopeKey(viewer)
  if (entry.scope.agentId !== validViewer.agentId) return false
  if (entry.status !== 'active') return false
  if (options.now !== undefined && entry.expiresAt !== null && entry.expiresAt <= options.now) return false

  if (options.exactScopeOnly || validViewer.trustDomain === 'public' || validViewer.ownerUserId !== undefined) {
    return entry.scopeKey === serializeUnifiedScopeKey(validViewer)
  }
  return entry.scope.ownerUserId === undefined
}

/**
 * Evaluates scene-precise redaction rules for a long-term memory entry.
 * A scene-scoped opt-out in Group A ONLY hides Group A entries for that subject;
 * it NEVER blinds unrelated Group B entries.
 */
export function isEntryRedactedByRules(
  entry: Pick<LongTermMemoryEntry, 'scope' | 'scopeKey' | 'subjectId' | 'provenance' | 'createdAt'>,
  rules: readonly MemoryRedactionRule[],
): boolean {
  const subjects = new Set<string>()
  if (entry.subjectId) subjects.add(entry.subjectId)
  if (entry.provenance.authorId) subjects.add(entry.provenance.authorId)
  if (!subjects.size) return false

  const entryTime = Math.min(entry.provenance.occurredAt || entry.createdAt, entry.createdAt)
  for (const rule of rules) {
    if (rule.agentId !== entry.scope.agentId) continue
    if (!subjects.has(rule.subjectId)) continue
    const matchesScope = rule.scopeKey === null || rule.scopeKey === entry.scopeKey || rule.scopeKey === entry.provenance.sourceScopeKey
    if (!matchesScope) continue
    if (rule.disabled) return true
    if (rule.erasedBeforeAt > 0 && entryTime <= rule.erasedBeforeAt) return true
  }
  return false
}

/**
 * Canonical CJK-bigram + ASCII word tokenizer for unified hybrid retrieval.
 * Replaces 5 duplicate tokenizers across legacy/agent RAG modules.
 */
export function tokenizeForSearch(text: string): string[] {
  const normalized = String(text || '').normalize('NFKC').toLowerCase()
  const tokens: string[] = []
  const wordMatches = normalized.match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]+/gu) ?? []
  for (const segment of wordMatches) {
    if (/^[a-z0-9_]+$/u.test(segment)) {
      tokens.push(segment)
      continue
    }
    if (segment.length === 1) {
      tokens.push(segment)
      continue
    }
    for (let i = 0; i < segment.length - 1; i++) {
      tokens.push(segment.slice(i, i + 2))
    }
  }
  return tokens
}

/** Okapi BM25. When docs contains only lexical candidates, corpus includes the nonmatching documents. */
export function scoreBm25Candidates(
  queryText: string,
  docs: readonly { id: string; text: string }[],
  corpus?: { readonly documentCount: number; readonly totalLength: number },
): Map<string, number> {
  const queryTokens = [...new Set(tokenizeForSearch(queryText))]
  const scores = new Map<string, number>()
  if (!queryTokens.length || !docs.length) return scores

  const tokenized = docs.map(doc => {
    const toks = tokenizeForSearch(doc.text)
    const tf = new Map<string, number>()
    for (const token of toks) tf.set(token, (tf.get(token) ?? 0) + 1)
    return { id: doc.id, length: toks.length, tf }
  })

  const totalLen = corpus?.totalLength ?? tokenized.reduce((sum, item) => sum + item.length, 0)
  const N = corpus?.documentCount ?? tokenized.length
  const avgLen = Math.max(1, totalLen / N)
  const df = new Map<string, number>()
  for (const token of queryTokens) {
    let count = 0
    for (const doc of tokenized) if (doc.tf.has(token)) count++
    df.set(token, count)
  }

  const k1 = 1.2
  const b = 0.75
  for (const doc of tokenized) {
    let score = 0
    for (const token of queryTokens) {
      const freq = doc.tf.get(token) ?? 0
      if (!freq) continue
      const docFreq = df.get(token) ?? 0
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5))
      score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * doc.length) / avgLen)))
    }
    if (score > 0) scores.set(doc.id, score)
  }
  return scores
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!
    const vb = b[i]!
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  if (normA <= 0 || normB <= 0) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

/** Reciprocal Rank Fusion (k = 60) over ranked ID lists. */
export function computeRrfScores(rankings: readonly (readonly string[])[], k = 60): Map<string, number> {
  const scores = new Map<string, number>()
  for (const ranking of rankings) {
    for (let index = 0; index < ranking.length; index++) {
      const id = ranking[index]!
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1))
    }
  }
  return scores
}

/**
 * Selects active entries to archive and archived/superseded entries to purge
 * under a bounded retention policy so memory never grows monotonically to failure.
 */
export function selectRetentionTargets(
  entries: readonly Pick<LongTermMemoryEntry, 'id' | 'status' | 'importance' | 'updatedAt' | 'lastAccessedAt' | 'expiresAt'>[],
  policy: MemoryRetentionPolicy,
  now: number,
): { archiveIds: string[]; purgeIds: string[] } {
  const archiveIds: string[] = []
  const purgeIds: string[] = []
  const remainingActive: typeof entries[number][] = []

  for (const entry of entries) {
    if (entry.status === 'archived' || entry.status === 'superseded' || entry.status === 'redacted') {
      if (now - entry.updatedAt >= policy.purgeArchivedAfterMs) {
        purgeIds.push(entry.id)
      }
      continue
    }
    const lastTouched = Math.max(entry.updatedAt, entry.lastAccessedAt ?? 0)
    const expired = entry.expiresAt !== null && entry.expiresAt <= now
    const stale = policy.archiveAfterMs > 0 && now - lastTouched >= policy.archiveAfterMs && entry.importance < 0.85
    if (expired || stale) {
      archiveIds.push(entry.id)
    } else {
      remainingActive.push(entry)
    }
  }

  if (remainingActive.length > policy.maxActiveEntriesPerScope) {
    const sorted = [...remainingActive].sort((a, b) => {
      if (a.importance !== b.importance) return a.importance - b.importance
      const aTouch = Math.max(a.updatedAt, a.lastAccessedAt ?? 0)
      const bTouch = Math.max(b.updatedAt, b.lastAccessedAt ?? 0)
      return aTouch - bTouch
    })
    const overflow = sorted.length - policy.maxActiveEntriesPerScope
    for (let i = 0; i < overflow; i++) {
      archiveIds.push(sorted[i]!.id)
    }
  }

  return { archiveIds, purgeIds }
}

const VALID_COMMITMENT_TRANSITIONS: Record<UnifiedCommitmentStatus, readonly UnifiedCommitmentStatus[]> = {
  awaiting_approval: ['pending', 'claimed', 'cancelled'],
  pending: ['claimed', 'cancelled'],
  claimed: ['executing', 'pending', 'awaiting_approval', 'failed', 'cancelled'],
  executing: ['completed', 'failed', 'unknown', 'pending'],
  completed: [],
  failed: ['pending', 'cancelled'],
  unknown: ['completed', 'failed'],
  cancelled: [],
}

export function isValidCommitmentTransition(from: UnifiedCommitmentStatus, to: UnifiedCommitmentStatus): boolean {
  return VALID_COMMITMENT_TRANSITIONS[from].includes(to)
}
