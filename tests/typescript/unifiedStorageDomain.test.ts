import assert from 'node:assert/strict'
import test from 'node:test'

import type {
  LongTermMemoryEntry,
  MemoryRedactionRule,
  UnifiedCommitmentStatus,
  UnifiedScopeKey,
} from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import {
  assertValidUnifiedScopeKey,
  canScopeReadLongTermEntry,
  computeRrfScores,
  cosineSimilarity,
  isEntryRedactedByRules,
  isValidCommitmentTransition,
  parseUnifiedScopeKey,
  scoreBm25Candidates,
  selectRetentionTargets,
  serializeUnifiedScopeKey,
  tokenizeForSearch,
} from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

const groupA: UnifiedScopeKey = { trustDomain: 'public', agentId: 'shiloh', scopeKind: 'group', scopeId: 'group-a' }
const groupB: UnifiedScopeKey = { ...groupA, scopeId: 'group-b' }
const owner: UnifiedScopeKey = { ...groupA, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'owner' }

test('scope keys normalize whitespace and round-trip reserved and Unicode characters', () => {
  const input = { ...groupA, agentId: ' agent:one ', scopeId: ' group/一% ' }
  const canonical = { ...groupA, agentId: 'agent:one', scopeId: 'group/一%' }
  const key = 'public:agent%3Aone:group:group%2F%E4%B8%80%25'
  assert.deepEqual(assertValidUnifiedScopeKey(input), canonical)
  assert.equal(serializeUnifiedScopeKey(input), key)
  assert.deepEqual(parseUnifiedScopeKey(key), canonical)

  const device = { ...owner, scopeKind: 'device', scopeId: 'desktop' } as const
  assert.deepEqual(parseUnifiedScopeKey(serializeUnifiedScopeKey(device)), device)
})

test('scope validation rejects invalid components and public owner or device scopes', () => {
  for (const scopeKind of ['owner', 'device'] as const) {
    assert.throws(() => serializeUnifiedScopeKey({ ...groupA, scopeKind }), /Public trustDomain/)
    assert.throws(() => parseUnifiedScopeKey(`public:shiloh:${scopeKind}:id`), /Public trustDomain/)
  }
  assert.throws(() => assertValidUnifiedScopeKey({ ...groupA, agentId: '   ' }), /Invalid agentId/)
  assert.throws(() => assertValidUnifiedScopeKey({ ...groupA, scopeId: 'a\u0000b' }), /Invalid scopeId/)
  assert.throws(() => assertValidUnifiedScopeKey({ ...groupA, scopeId: 'a'.repeat(161) }), /Invalid scopeId/)
  assert.throws(() => parseUnifiedScopeKey('external:shiloh:group:id'), /Invalid trustDomain/)
  assert.throws(() => parseUnifiedScopeKey('public:shiloh:room:id'), /Invalid scopeKind/)
  assert.throws(() => parseUnifiedScopeKey('public:shiloh:group'), /Invalid serialized scope key/)
  assert.throws(() => parseUnifiedScopeKey('public:shiloh:group:%'), URIError)
})

function readableEntry(
  scope: UnifiedScopeKey,
  portable = false,
): Pick<LongTermMemoryEntry, 'scope' | 'scopeKey' | 'portable' | 'status' | 'expiresAt'> {
  return { scope, scopeKey: serializeUnifiedScopeKey(scope), portable, status: 'active', expiresAt: null }
}

test('legacy owner sees both trust domains and scoped viewers require exact matches', () => {
  assert.equal(canScopeReadLongTermEntry(owner, readableEntry(owner)), true)
  assert.equal(canScopeReadLongTermEntry(owner, readableEntry(groupB)), true)
  assert.equal(canScopeReadLongTermEntry(groupA, readableEntry(owner, true), { includePortableCrossScope: true }), false)
  assert.equal(canScopeReadLongTermEntry(groupA, readableEntry(groupA)), true)

  assert.equal(canScopeReadLongTermEntry(groupA, readableEntry(groupB, true)), false)
  assert.equal(canScopeReadLongTermEntry(groupA, readableEntry(groupB), { includePortableCrossScope: true }), false)
  assert.equal(canScopeReadLongTermEntry(groupA, readableEntry(groupB, true), { includePortableCrossScope: true }), false)
  assert.equal(canScopeReadLongTermEntry(owner, readableEntry(groupB), { exactScopeOnly: true }), false)
  const scopedOwner = { ...owner, ownerUserId: 'Alice:operator' }
  assert.deepEqual(parseUnifiedScopeKey(serializeUnifiedScopeKey(scopedOwner)), scopedOwner)
  assert.equal(canScopeReadLongTermEntry(scopedOwner, readableEntry(scopedOwner)), true)
  assert.equal(canScopeReadLongTermEntry(scopedOwner, readableEntry({ ...scopedOwner, ownerUserId: 'Bob' })), false)
  assert.equal(canScopeReadLongTermEntry(scopedOwner, readableEntry({ ...scopedOwner, scopeId: 'another-session' })), false)
  assert.equal(canScopeReadLongTermEntry(owner, readableEntry(scopedOwner)), false)
  assert.throws(() => serializeUnifiedScopeKey({ ...groupA, ownerUserId: 'Alice' }), /Invalid ownerUserId/)

  const otherAgent = readableEntry({ ...groupB, agentId: 'other' }, true)
  assert.equal(canScopeReadLongTermEntry(owner, otherAgent), false)
  assert.equal(canScopeReadLongTermEntry(groupA, otherAgent, { includePortableCrossScope: true }), false)
  assert.equal(canScopeReadLongTermEntry(owner, { ...readableEntry(groupA), status: 'archived' }), false)
  const expiring = { ...readableEntry(groupA), expiresAt: 100 }
  assert.equal(canScopeReadLongTermEntry(groupA, expiring, { now: 99 }), true)
  assert.equal(canScopeReadLongTermEntry(groupA, expiring, { now: 100 }), false)
})

function sourcedEntry(scope: UnifiedScopeKey) {
  const scopeKey = serializeUnifiedScopeKey(scope)
  return { scope, scopeKey, subjectId: 'alice', provenance: { sourceScopeKey: scopeKey, occurredAt: 50 }, createdAt: 100 }
}

test('Group A opt-out matches the subject or source author and preserves independent Group B entries', () => {
  const entryA = sourcedEntry(groupA)
  const entryB = sourcedEntry(groupB)
  const rule: MemoryRedactionRule = {
    agentId: groupA.agentId, subjectId: 'alice', scopeKey: entryA.scopeKey, disabled: true,
    erasedBeforeAt: 0, updatedAt: 100,
  }
  assert.equal(isEntryRedactedByRules(entryA, [rule]), true)
  assert.equal(isEntryRedactedByRules(entryB, [rule]), false)
  assert.equal(isEntryRedactedByRules({ ...entryA, subjectId: 'bob' }, [rule]), false)
  assert.equal(isEntryRedactedByRules({
    ...entryB,
    subjectId: null,
    provenance: { ...entryA.provenance, authorId: 'alice' },
  }, [rule]), true)

  const globalRule = { ...rule, scopeKey: null }
  assert.equal(isEntryRedactedByRules(entryB, [globalRule]), true)
  assert.equal(isEntryRedactedByRules(sourcedEntry({ ...groupB, agentId: 'other' }), [globalRule]), false)
})

test('erasure tombstones apply inclusively to the earlier of event time and creation time', () => {
  const entry = sourcedEntry(groupA)
  const tombstone: MemoryRedactionRule = {
    agentId: groupA.agentId, subjectId: 'alice', scopeKey: entry.scopeKey, disabled: false,
    erasedBeforeAt: 50, updatedAt: 100,
  }
  assert.equal(isEntryRedactedByRules(entry, [tombstone]), true)
  assert.equal(isEntryRedactedByRules({ ...entry, provenance: { ...entry.provenance, occurredAt: 51 } }, [tombstone]), false)
  assert.equal(isEntryRedactedByRules({ ...entry, createdAt: 49 }, [tombstone]), true)
  assert.equal(isEntryRedactedByRules(entry, [{ ...tombstone, erasedBeforeAt: 0 }]), false)
})

test('tokenization uses normalized ASCII words, CJK bigrams and single CJK characters', () => {
  assert.deepEqual(tokenizeForSearch('ＡＰＩ_v2 中文检索 A 猫 测试！'), ['api_v2', '中文', '文检', '检索', '猫', '测试'])
  assert.deepEqual(tokenizeForSearch('A ! / ?'), [])
})

test('BM25 gives stronger lexical matches more weight and deduplicates query tokens', () => {
  const docs = [
    { id: 'strong', text: '中文检索 中文检索 API' },
    { id: 'weak', text: 'API 更新 changelog' },
    { id: 'unrelated', text: '菜谱' },
  ]
  const scores = scoreBm25Candidates('中文检索 API', docs)
  const strong = scores.get('strong')
  const weak = scores.get('weak')
  assert.ok(strong !== undefined && weak !== undefined && strong > weak && weak > 0)
  assert.equal(scores.has('unrelated'), false)
  assert.deepEqual(scoreBm25Candidates('中文检索 API API 中文检索', docs), scores)
  assert.equal(scoreBm25Candidates('?', docs).size, 0)
})

test('cosine similarity handles direction, zero norms and incompatible dimensions', () => {
  assert.equal(cosineSimilarity([3, 4], [6, 8]), 1)
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1)
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0)
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0)
  assert.equal(cosineSimilarity([1], [1, 0]), 0)
  assert.equal(cosineSimilarity([], []), 0)
})

test('reciprocal rank fusion combines ranked lists using one-based ranks', () => {
  const scores = computeRrfScores([['lexical', 'combined'], ['semantic', 'combined']])
  assert.equal(scores.get('lexical'), 1 / 61)
  assert.equal(scores.get('semantic'), 1 / 61)
  assert.equal(scores.get('combined'), 2 / 62)
  assert.deepEqual(computeRrfScores([[], ['first', 'second']], 10), new Map([['first', 1 / 11], ['second', 1 / 12]]))
})

test('retention archives expired and stale entries and applies the active cap by importance and recency', () => {
  const active = { status: 'active', importance: 0.5, updatedAt: 90, lastAccessedAt: null, expiresAt: null } as const
  const targets = selectRetentionTargets([
    { ...active, id: 'expired', importance: 0.99, expiresAt: 100 },
    { ...active, id: 'stale', updatedAt: 80 },
    { ...active, id: 'recently-read', updatedAt: 60, lastAccessedAt: 95, importance: 0.6 },
    { ...active, id: 'important', updatedAt: 50, importance: 0.85 },
    { ...active, id: 'older-tie', importance: 0.6 },
    { ...active, id: 'least-important', importance: 0.2 },
    { ...active, id: 'past-archive-limit', status: 'archived', updatedAt: 60 },
    { ...active, id: 'superseded', status: 'superseded', updatedAt: 50 },
    { ...active, id: 'redacted', status: 'redacted', updatedAt: 50 },
    { ...active, id: 'recent-archive', status: 'archived', updatedAt: 61 },
  ], { maxActiveEntriesPerScope: 2, archiveAfterMs: 20, purgeArchivedAfterMs: 40 }, 100)

  assert.deepEqual(targets.archiveIds, ['expired', 'stale', 'least-important', 'older-tie'])
  assert.deepEqual(targets.purgeIds, ['past-archive-limit', 'superseded', 'redacted'])
})

test('commitment domain validates approval, dispatch, recovery and terminal transitions', () => {
  const transitions: Record<UnifiedCommitmentStatus, readonly UnifiedCommitmentStatus[]> = {
    awaiting_approval: ['pending', 'claimed', 'cancelled'],
    pending: ['claimed', 'cancelled'],
    claimed: ['executing', 'pending', 'awaiting_approval', 'failed', 'cancelled'],
    executing: ['completed', 'failed', 'unknown', 'pending'],
    completed: [],
    failed: ['pending', 'cancelled'],
    unknown: ['completed', 'failed'],
    cancelled: [],
  }
  const statuses = Object.keys(transitions) as UnifiedCommitmentStatus[]
  for (const from of statuses) {
    for (const to of statuses) {
      assert.equal(isValidCommitmentTransition(from, to), transitions[from].includes(to), `${from} -> ${to}`)
    }
  }
})
