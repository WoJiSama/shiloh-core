import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type {
  HybridSearchHit,
  LongTermMemoryEntry,
  LongTermMemoryInput,
  UnifiedScopeKey,
} from '../../src/contracts/unifiedStorage.js'
import { serializeUnifiedScopeKey } from '../../src/modules/storage/domain/unifiedStorageDomain.js'
import { openUnifiedSqliteDatabase } from '../../src/modules/storage/infrastructure/sqliteDatabase.js'
import { createSqliteLongTermMemoryStore } from '../../src/modules/storage/infrastructure/sqliteLongTermMemoryStore.js'
import { applyUnifiedSqliteMigrations } from '../../src/modules/storage/infrastructure/sqliteMigrations.js'

const groupA: UnifiedScopeKey = { trustDomain: 'public', agentId: 'agent:one', scopeKind: 'group', scopeId: 'group:A' }
const groupB: UnifiedScopeKey = { ...groupA, scopeId: 'group:B' }
const owner: UnifiedScopeKey = { ...groupA, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'owner' }
const otherAgent: UnifiedScopeKey = { ...groupA, agentId: 'agent:two' }

function memory(scope: UnifiedScopeKey, fields: Partial<Omit<LongTermMemoryInput, 'scope'>> = {}): LongTermMemoryInput {
  const now = fields.now ?? 1_000
  return {
    scope,
    kind: 'knowledge',
    content: 'memory',
    epistemic: 'reported',
    now,
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), occurredAt: now },
    ...fields,
  }
}

function openMemoryStore(t: TestContext) {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  t.after(() => db.close())
  applyUnifiedSqliteMigrations(db)
  return { db, store: createSqliteLongTermMemoryStore(db) }
}

const entryIds = (entries: readonly LongTermMemoryEntry[]) => entries.map(entry => entry.id)
const hitIds = (hits: readonly HybridSearchHit[]) => hits.map(hit => hit.entry.id)

test('upsert validates scope, content, occurrence time and observed receipts', async t => {
  const { store } = openMemoryStore(t)
  const input = memory(groupA)
  await assert.rejects(store.upsertEntry({ ...input, scope: { ...groupA, scopeKind: 'device' } }), /Public trustDomain/u)
  await assert.rejects(store.upsertEntry({ ...input, content: ' \t\n' }), /content must be non-empty/u)
  for (const occurredAt of [1.5, Infinity, NaN]) {
    await assert.rejects(store.upsertEntry({ ...input, provenance: { ...input.provenance, occurredAt } }), /occurredAt.*finite integer/u)
  }
  const observed = { ...input, epistemic: 'observed' } as const
  await assert.rejects(store.upsertEntry(observed), /observed.*receiptId/iu)
  await assert.rejects(store.upsertEntry({ ...observed, provenance: { ...input.provenance, receiptId: '  ' } }), /receiptId/u)
  assert.deepEqual(await store.listEntries({ viewerScope: groupA }), [])

  const provenance = { ...input.provenance, receiptId: 'observed-receipt', authorId: 'user', messageId: 'message', excerpt: 'excerpt' }
  const created = await store.upsertEntry(memory({ ...groupA, agentId: ' agent:one ', scopeId: ' group:A ' }, {
    provenance,
    kind: 'episode',
    subjectId: 'user',
    content: ' chronicle ',
    epistemic: 'observed',
    portable: true,
    tags: ['event'],
    embedding: [0.6, 0.8],
    embeddingModel: 'example-model',
    expiresAt: 1_200,
  }))
  assert.match(created.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u)
  assert.deepEqual(created, {
    id: created.id,
    scope: groupA,
    scopeKey: serializeUnifiedScopeKey(groupA),
    kind: 'episode',
    subjectId: 'user',
    content: ' chronicle ',
    epistemic: 'observed',
    portable: true,
    status: 'active',
    confidence: 0.8,
    importance: 0.5,
    provenance,
    supersedesId: null,
    tags: ['event'],
    embedding: [0.6, 0.8],
    embeddingModel: 'example-model',
    createdAt: 1_000,
    updatedAt: 1_000,
    lastAccessedAt: null,
    expiresAt: 1_200,
    version: 1,
  })
  assert.deepEqual(await store.getEntry(created.id), created)
  assert.equal(await store.getEntry('missing'), null)

  await store.hybridSearch({ viewerScope: groupA, queryText: 'chronicle', now: 1_025 })
  const updated = await store.upsertEntry(memory(groupA, { id: created.id, confidence: -2, importance: 2, now: 1_050 }))
  assert.equal(updated.content, 'memory')
  assert.equal(updated.confidence, 0)
  assert.equal(updated.importance, 1)
  assert.equal(updated.version, 2)
  assert.equal(updated.createdAt, 1_000)
  assert.equal(updated.updatedAt, 1_050)
  assert.equal(updated.lastAccessedAt, 1_025)
  assert.equal(updated.embedding, null)
  assert.equal(updated.embeddingModel, null)
  assert.equal(updated.expiresAt, null)
  assert.deepEqual(updated.tags, [])
  assert.deepEqual(await store.getEntry(created.id), updated)
})

test('superseding and upserting commit together and reject missing or foreign IDs', async t => {
  const { store } = openMemoryStore(t)
  const previous = await store.upsertEntry(memory(groupA, { id: 'previous' }))
  const foreign = await store.upsertEntry(memory(otherAgent, { id: 'foreign' }))
  const replacement = memory(groupB, { id: 'replacement', supersedesId: previous.id, now: 2_000 })

  for (const supersedesId of ['missing', foreign.id]) {
    await assert.rejects(store.upsertEntry({ ...replacement, supersedesId }), /must exist under the same agent/u)
  }
  await assert.rejects(store.upsertEntry({ ...replacement, supersedesId: replacement.id! }), /supersede itself/u)
  await assert.rejects(store.upsertEntry(memory(groupA, { id: foreign.id })), /belongs to another agent/u)
  await assert.rejects(store.upsertEntry({ ...replacement, epistemic: 'invalid' as LongTermMemoryInput['epistemic'] }), /CHECK constraint failed/u)
  assert.equal(await store.getEntry('replacement'), null)
  assert.deepEqual(await store.getEntry(previous.id), previous)
  assert.deepEqual(await store.getEntry(foreign.id), foreign)

  const saved = await store.upsertEntry(replacement)
  assert.equal(saved.supersedesId, previous.id)
  assert.deepEqual(await store.getEntry(previous.id), { ...previous, status: 'superseded', updatedAt: 2_000, version: 2 })
  assert.deepEqual(entryIds(await store.listEntries({ viewerScope: owner })), [saved.id])
  assert.deepEqual(entryIds(await store.listEntries({ viewerScope: groupA, statuses: ['superseded'] })), [previous.id])
})

test('list and search enforce agent, trust domain, scope and portability', async t => {
  const { db, store } = openMemoryStore(t)
  await store.upsertEntry(memory(groupA, { id: 'own-scene', now: 1_000 }))
  await store.upsertEntry(memory(groupB, { id: 'portable-scene', portable: true, now: 1_100 }))
  await store.upsertEntry(memory(groupB, { id: 'private-scene', now: 1_200 }))
  await store.upsertEntry(memory(owner, { id: 'owner-domain', portable: true, now: 1_300 }))
  await store.upsertEntry(memory(otherAgent, { id: 'foreign-agent', portable: true, now: 1_400 }))

  const ownerIds = ['owner-domain', 'private-scene', 'portable-scene', 'own-scene']
  assert.deepEqual(entryIds(await store.listEntries({ viewerScope: owner })), ownerIds)
  assert.deepEqual(hitIds(await store.hybridSearch({ viewerScope: owner, queryText: 'memory' })), ownerIds)

  // Public queries must omit this owner row before decoding its payload.
  db.prepare('UPDATE long_term_memories SET provenance_json = ? WHERE id = ?').run('{', 'owner-domain')
  const publicViewer = { viewerScope: groupA }
  assert.deepEqual(entryIds(await store.listEntries(publicViewer)), ['own-scene'])
  assert.deepEqual(hitIds(await store.hybridSearch({ ...publicViewer, queryText: 'memory' })), ['own-scene'])

  const crossScope = { ...publicViewer, includePortableCrossScope: true }
  assert.deepEqual(entryIds(await store.listEntries(crossScope)), ['portable-scene', 'own-scene'])
  assert.deepEqual(hitIds(await store.hybridSearch({ ...crossScope, queryText: 'memory' })), ['portable-scene', 'own-scene'])
  const invalidViewer = { viewerScope: { ...groupA, scopeId: ' ' } }
  await assert.rejects(store.listEntries(invalidViewer), /Invalid scopeId/u)
  await assert.rejects(store.hybridSearch({ ...invalidViewer, queryText: 'memory' }), /Invalid scopeId/u)
})

test('list and search honor filters, expiry and result limits', async t => {
  const { store } = openMemoryStore(t)
  for (let now = 1; now <= 501; now++) {
    await store.upsertEntry(memory(groupA, { id: `entry-${now}`, now }))
  }
  await store.upsertEntry(memory(groupA, { id: 'older', kind: 'episode', subjectId: 'target', now: 510 }))
  await store.upsertEntry(memory(groupA, {
    id: 'current', kind: 'episode', subjectId: 'target', supersedesId: 'older', now: 520, expiresAt: 550,
  }))
  await store.upsertEntry(memory(groupA, { id: 'same-subject', subjectId: 'target', now: 525 }))
  await store.upsertEntry(memory(groupA, { id: 'same-kind', kind: 'episode', subjectId: 'other', now: 530 }))

  const viewer = { viewerScope: groupA }
  assert.equal((await store.listEntries(viewer)).length, 50)
  assert.equal((await store.listEntries({ ...viewer, limit: 600 })).length, 500)
  assert.deepEqual(entryIds(await store.listEntries({ ...viewer, limit: 0 })), ['same-kind'])
  assert.deepEqual(await store.listEntries({ ...viewer, statuses: [] }), [])
  assert.deepEqual(await store.listEntries({ ...viewer, kinds: [] }), [])

  const byKindAndSubject = { ...viewer, kinds: ['episode'] as const, subjectId: 'target' }
  assert.deepEqual(entryIds(await store.listEntries({ ...byKindAndSubject, now: 549 })), ['current'])
  assert.deepEqual(await store.listEntries({ ...byKindAndSubject, now: 550 }), [])
  assert.deepEqual(entryIds(await store.listEntries({ ...byKindAndSubject, statuses: ['superseded'] })), ['older'])
  const query = { ...byKindAndSubject, queryText: 'memory' }
  assert.deepEqual(hitIds(await store.hybridSearch({ ...query, now: 549 })), ['current'])
  assert.deepEqual(await store.hybridSearch({ ...query, now: 550 }), [])
  assert.deepEqual(await store.hybridSearch(query), [])

  const broadQuery = { ...viewer, queryText: 'memory' }
  assert.equal((await store.hybridSearch(broadQuery)).length, 10)
  assert.equal((await store.hybridSearch({ ...broadQuery, limit: 200 })).length, 100)
  assert.deepEqual(hitIds(await store.hybridSearch({ ...broadQuery, limit: -1 })), ['same-kind'])
})

test('canonical BM25 retrieves CJK bigrams from content and tags', async t => {
  const { store } = openMemoryStore(t)
  await store.upsertEntry(memory(groupA, { id: 'cjk-content', content: '周末在星露谷组队联机' }))
  await store.upsertEntry(memory(groupA, { id: 'cjk-tags', content: 'Multiplayer setup', tags: ['星露谷联机'] }))
  await store.upsertEntry(memory(groupA, { id: 'unrelated', content: '蓝莓派' }))

  const hits = await store.hybridSearch({ viewerScope: groupA, queryText: '星露谷联机' })
  assert.deepEqual(hitIds(hits), ['cjk-tags', 'cjk-content'])
  assert.ok(hits.every(hit => hit.bm25Score > 0 && hit.vectorScore === 0 && hit.entry.lastAccessedAt === null))
})

test('vector search filters dimensions, models and nonpositive similarities and touches only returned hits', async t => {
  const { store } = openMemoryStore(t)
  const entries = [
    { id: 'exact', embedding: [1, 0], embeddingModel: 'model-a' },
    { id: 'unlabeled', embedding: [0.8, 0.6] },
    { id: 'other-model', embedding: [1, 0], embeddingModel: 'model-b' },
    { id: 'wrong-dimension', embedding: [1, 0, 0], embeddingModel: 'model-a' },
    { id: 'opposite', embedding: [-1, 0], embeddingModel: 'model-a' },
    { id: 'orthogonal', embedding: [0, 1], embeddingModel: 'model-a' },
    { id: 'zero', embedding: [0, 0] },
    { id: 'no-vector' },
  ]
  for (const entry of entries) await store.upsertEntry(memory(groupA, { ...entry, content: 'solar energy' }))

  const query = { viewerScope: groupA, queryText: 'sunlight power', queryEmbedding: [1, 0] }
  assert.deepEqual(hitIds(await store.hybridSearch(query)).sort(), ['exact', 'other-model', 'unlabeled'])
  assert.deepEqual(await store.hybridSearch({ ...query, queryEmbedding: [] }), [])
  const modeledQuery = { ...query, embeddingModel: 'model-a' }
  const hits = await store.hybridSearch(modeledQuery)
  assert.deepEqual(hitIds(hits), ['exact', 'unlabeled'])
  assert.equal(hits[0]?.vectorScore, 1)
  assert.ok(Math.abs(hits[1]!.vectorScore - 0.8) < 1e-12)
  assert.ok(hits.every(hit => hit.bm25Score === 0))

  const touched = await store.hybridSearch({ ...modeledQuery, limit: 1, now: 2_000 })
  assert.deepEqual(hitIds(touched), ['exact'])
  assert.equal(touched[0]?.entry.lastAccessedAt, 2_000)
  assert.equal((await store.getEntry('exact'))?.lastAccessedAt, 2_000)
  assert.equal((await store.getEntry('exact'))?.updatedAt, 1_000)
  assert.equal((await store.getEntry('exact'))?.version, 1)
  assert.equal((await store.getEntry('unlabeled'))?.lastAccessedAt, null)
  await store.hybridSearch({ ...modeledQuery, limit: 1, now: 1_900 })
  assert.equal((await store.getEntry('exact'))?.lastAccessedAt, 2_000)
})

test('RRF promotes dual-channel hits and breaks tied scores by importance and update time', async t => {
  const { store } = openMemoryStore(t)
  await store.upsertEntry(memory(groupA, { id: 'lexical', content: 'orchard orchard orchard', importance: 0.95 }))
  await store.upsertEntry(memory(groupA, { id: 'dual', content: 'orchard', embedding: [0.8, 0.6], importance: 0.1 }))
  const vector = memory(groupA, { id: 'vector', content: 'canopy', embedding: [1, 0], importance: 0.9, now: 1_100 })
  await store.upsertEntry(vector)

  const query = { viewerScope: groupA, queryText: 'orchard', queryEmbedding: [1, 0] }
  const hits = await store.hybridSearch(query)
  assert.deepEqual(hitIds(hits), ['dual', 'lexical', 'vector'])
  assert.deepEqual(hits.map(hit => hit.rrfScore), [2 / 62, 1 / 61, 1 / 61])
  const [dual, lexical, vectorOnly] = hits
  assert.ok(dual && lexical && vectorOnly)
  assert.ok(lexical.bm25Score > dual.bm25Score && dual.bm25Score > 0)
  assert.ok(vectorOnly.vectorScore > dual.vectorScore && dual.vectorScore > 0)
  assert.equal(lexical.vectorScore, 0)
  assert.equal(vectorOnly.bm25Score, 0)

  await store.upsertEntry({ ...vector, importance: 0.95, now: 1_200 })
  assert.deepEqual(hitIds(await store.hybridSearch(query)), ['dual', 'vector', 'lexical'])
})

test('redactions honor the entry and provenance scenes, with monotonic cutoffs and global opt-out', async t => {
  const { db, store } = openMemoryStore(t)
  const subjectId = 'user-x'
  const scopeKey = serializeUnifiedScopeKey(groupA)
  const authorA = { sourceScopeKey: scopeKey, authorId: subjectId, occurredAt: 1_000 }
  const authorB = { ...authorA, sourceScopeKey: serializeUnifiedScopeKey(groupB) }
  await store.upsertEntry(memory(groupA, { id: 'a-subject', subjectId, portable: true }))
  await store.upsertEntry(memory(groupA, { id: 'a-author', provenance: authorA, portable: true }))
  await store.upsertEntry(memory(groupA, { id: 'a-unrelated', subjectId: 'user-y' }))
  await store.upsertEntry(memory(groupB, { id: 'b-subject', subjectId }))
  await store.upsertEntry(memory(groupB, { id: 'b-author', provenance: authorB }))
  await store.upsertEntry(memory(groupB, { id: 'b-copy-from-a', provenance: authorA }))
  await store.upsertEntry(memory(otherAgent, { id: 'different-agent', subjectId }))

  const scopedRule = { agentId: groupA.agentId, subjectId, scopeKey, disabled: false, erasedBeforeAt: 1_100, updatedAt: 1_200 }
  assert.deepEqual(await store.recordRedaction(scopedRule), scopedRule)
  assert.deepEqual(entryIds(await store.listEntries({ viewerScope: groupA, limit: 1 })), ['a-unrelated'])
  const groupBQuery = { viewerScope: groupB, queryText: 'memory', includePortableCrossScope: true }
  assert.deepEqual(entryIds(await store.listEntries(groupBQuery)), ['b-author', 'b-subject'])
  assert.deepEqual(hitIds(await store.hybridSearch(groupBQuery)), ['b-author', 'b-subject'])
  await assert.rejects(store.upsertEntry(memory(groupA, { subjectId, now: 1_100 })), /redacted/u)
  await assert.rejects(store.upsertEntry(memory(groupA, { provenance: authorA, now: 1_300 })), /redacted/u)
  await assert.rejects(store.upsertEntry(memory(groupB, { id: 'a-subject', now: 1_300 })), /redacted/u)
  await store.upsertEntry(memory(groupA, { id: 'a-after-erasure', subjectId, now: 1_300 }))

  const disabledRule = { ...scopedRule, disabled: true, updatedAt: 1_400 }
  assert.deepEqual(await store.recordRedaction({ ...disabledRule, erasedBeforeAt: 900 }), disabledRule)
  assert.deepEqual(await store.getRedactions(groupA.agentId, subjectId), [disabledRule])
  assert.deepEqual(hitIds(await store.hybridSearch({ viewerScope: groupA, queryText: 'memory' })), ['a-unrelated'])
  await assert.rejects(store.upsertEntry(memory(groupA, { subjectId, now: 1_500 })), /redacted/u)
  await assert.rejects(store.upsertEntry(memory(groupA, { provenance: { ...authorA, occurredAt: 1_500 }, now: 1_500 })), /redacted/u)
  await assert.rejects(store.upsertEntry(memory(groupB, { provenance: { ...authorA, occurredAt: 1_500 }, now: 1_500 })), /redacted/u)
  await store.upsertEntry(memory(groupB, { id: 'b-new', subjectId, provenance: { ...authorB, occurredAt: 1_500 }, now: 1_500 }))
  assert.deepEqual(hitIds(await store.hybridSearch(groupBQuery)), ['b-new', 'b-author', 'b-subject'])

  assert.deepEqual(await store.purgeSubject(groupA.agentId, subjectId, groupA, 1_600), { redactedEntries: 3 })
  assert.deepEqual(await store.getRedactions(groupA.agentId, subjectId), [{
    ...disabledRule, erasedBeforeAt: 1_600, updatedAt: 1_600,
  }])
  await assert.rejects(store.upsertEntry(memory(groupA, { subjectId, now: 1_700 })), /redacted/u)

  const globalRule = { ...scopedRule, scopeKey: null, disabled: true, updatedAt: 1_700 }
  assert.deepEqual(await store.recordRedaction(globalRule), globalRule)
  assert.deepEqual((await store.getRedactions(groupA.agentId)).map(rule => rule.scopeKey), [null, scopeKey])
  assert.deepEqual(await store.getRedactions(groupA.agentId, 'unmatched'), [])
  assert.equal(db.prepare('SELECT scope_key FROM memory_redactions WHERE agent_id = ? AND scope_key = ?').get(groupA.agentId, '')?.scope_key, '')
  assert.deepEqual(await store.hybridSearch(groupBQuery), [])
  assert.deepEqual(entryIds(await store.listEntries({ viewerScope: owner, statuses: ['active', 'redacted'] })), ['a-unrelated'])
  assert.deepEqual(entryIds(await store.listEntries({ viewerScope: otherAgent })), ['different-agent'])
  await assert.rejects(store.upsertEntry(memory(groupB, { subjectId, now: 1_800 })), /redacted/u)
  await assert.rejects(store.upsertEntry(memory(groupB, { provenance: { ...authorB, occurredAt: 1_800 }, now: 1_800 })), /redacted/u)
})

test('retention archives expired, stale and overflow rows and physically purges old inactive rows', async t => {
  const { db, store } = openMemoryStore(t)
  const policy = { maxActiveEntriesPerScope: 3, archiveAfterMs: 100, purgeArchivedAfterMs: 300 }
  await store.upsertEntry(memory(groupA, { id: 'old-archive', now: 100 }))
  assert.deepEqual(await store.applyRetention(groupA, policy, 300), { archived: 1, purged: 0 })
  await store.upsertEntry(memory(groupA, { id: 'old-superseded', now: 300 }))
  await store.upsertEntry(memory(groupA, { id: 'stale', supersedesId: 'old-superseded', importance: 0.3, now: 400 }))
  await store.upsertEntry(memory(groupA, { id: 'valuable', importance: 0.85, now: 500 }))
  await store.upsertEntry(memory(groupA, { id: 'recalled', content: 'nightingale', now: 500 }))
  await store.upsertEntry(memory(groupA, { id: 'recent', importance: 0.6, now: 940 }))
  await store.upsertEntry(memory(groupA, { id: 'overflow', now: 970 }))
  await store.upsertEntry(memory(groupA, { id: 'expired', importance: 1, now: 980, expiresAt: 1_000 }))
  await store.upsertEntry(memory(groupB, { id: 'other-scene', now: 100 }))
  assert.deepEqual(hitIds(await store.hybridSearch({ viewerScope: groupA, queryText: 'nightingale', now: 990 })), ['recalled'])

  assert.deepEqual(await store.applyRetention(groupA, policy, 1_000), { archived: 3, purged: 2 })
  assert.deepEqual(entryIds(await store.listEntries({ viewerScope: groupA })), ['recent', 'recalled', 'valuable'])
  const archives = await store.listEntries({ viewerScope: groupA, statuses: ['archived'] })
  assert.deepEqual(entryIds(archives), ['expired', 'overflow', 'stale'])
  assert.ok(archives.every(entry => entry.version === 2 && entry.updatedAt === 1_000))
  assert.equal(await store.getEntry('old-archive'), null)
  assert.equal(await store.getEntry('old-superseded'), null)
  assert.equal((await store.getEntry('other-scene'))?.status, 'active')

  const count = db.prepare('SELECT COUNT(*) AS count FROM long_term_memories WHERE scope_key = ?')
  const scopeKey = serializeUnifiedScopeKey(groupA)
  assert.equal(count.get(scopeKey)?.count, 6)
  const overflowOnly = { ...policy, archiveAfterMs: 0 }
  assert.deepEqual(await store.applyRetention(groupA, overflowOnly, 1_299), { archived: 0, purged: 0 })
  assert.deepEqual(await store.applyRetention(groupA, overflowOnly, 1_300), { archived: 0, purged: 3 })
  assert.equal(count.get(scopeKey)?.count, policy.maxActiveEntriesPerScope)
  assert.deepEqual(await store.listEntries({ viewerScope: groupA, statuses: ['archived'] }), [])
})

test('subject purge persists scrubbed rows and a scoped erasure cutoff across a database reopen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-long-term-memory-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filename = join(dir, 'memory.sqlite')
  const subjectId = 'user-x'
  const scopeKey = serializeUnifiedScopeKey(groupA)
  const author = { authorId: subjectId, sourceScopeKey: scopeKey, occurredAt: 1_000, receiptId: 'receipt' }
  const payload = { content: 'sensitive memory', embedding: [1, 0], tags: ['sensitive-tag'] }

  const db = openUnifiedSqliteDatabase({ filename })
  try {
    applyUnifiedSqliteMigrations(db)
    const store = createSqliteLongTermMemoryStore(db)
    await store.upsertEntry(memory(groupA, { ...payload, id: 'a-subject', subjectId }))
    await store.upsertEntry(memory(groupA, {
      ...payload, id: 'a-author', epistemic: 'observed', provenance: { ...author, excerpt: payload.content },
    }))
    await store.upsertEntry(memory(groupA, { id: 'unrelated', supersedesId: 'a-author', now: 1_050 }))
    await store.upsertEntry(memory(groupB, { ...payload, id: 'b-subject', subjectId }))
    await store.upsertEntry(memory(otherAgent, { ...payload, id: 'foreign-subject', subjectId }))
    await assert.rejects(store.purgeSubject(groupA.agentId, subjectId, otherAgent, 1_200), /scope must belong/u)
    assert.deepEqual(await store.purgeSubject(groupA.agentId, subjectId, groupA, 1_200), { redactedEntries: 2 })
  } finally {
    db.close()
  }

  const reopened = openUnifiedSqliteDatabase({ filename })
  try {
    applyUnifiedSqliteMigrations(reopened)
    const store = createSqliteLongTermMemoryStore(reopened)
    const persisted = reopened.prepare('SELECT status, content, tags_json, embedding_json FROM long_term_memories WHERE id = ?')
    for (const [id, version] of [['a-subject', 2], ['a-author', 3]] as const) {
      assert.deepEqual({ ...persisted.get(id) }, { status: 'redacted', content: '', tags_json: '[]', embedding_json: null })
      const entry = await store.getEntry(id)
      assert.ok(entry)
      assert.equal(entry.status, 'redacted')
      assert.equal(entry.version, version)
      assert.equal(entry.updatedAt, 1_200)
      assert.equal(entry.content, '')
      assert.equal(entry.embedding, null)
      assert.deepEqual(entry.tags, [])
    }
    assert.deepEqual((await store.getEntry('a-author'))?.provenance, author)
    assert.deepEqual(await store.getRedactions(groupA.agentId, subjectId), [{
      agentId: groupA.agentId, subjectId, scopeKey, disabled: false, erasedBeforeAt: 1_200, updatedAt: 1_200,
    }])
    assert.deepEqual(entryIds(await store.listEntries({ viewerScope: groupA, statuses: ['redacted'] })), [])
    assert.deepEqual(hitIds(await store.hybridSearch({ viewerScope: groupB, queryText: 'sensitive' })), ['b-subject'])
    assert.equal((await store.getEntry('unrelated'))?.status, 'active')
    assert.equal((await store.getEntry('foreign-subject'))?.content, payload.content)
    await assert.rejects(store.upsertEntry(memory(groupA, { id: 'a-subject', subjectId, now: 1_201 })), /redacted/u)
    await assert.rejects(store.upsertEntry(memory(groupA, { subjectId, now: 1_200 })), /redacted/u)
    await store.upsertEntry(memory(groupA, { id: 'a-fresh', subjectId, now: 1_201 }))

    assert.deepEqual(await store.purgeSubject(groupA.agentId, subjectId, undefined, 1_300), { redactedEntries: 4 })
    assert.equal((await store.getEntry('b-subject'))?.content, '')
    assert.equal((await store.getEntry('a-fresh'))?.status, 'redacted')
    assert.equal((await store.getEntry('foreign-subject'))?.status, 'active')
    assert.deepEqual((await store.getRedactions(groupA.agentId, subjectId)).map(rule => rule.scopeKey), [null, scopeKey])
  } finally {
    reopened.close()
  }
})
