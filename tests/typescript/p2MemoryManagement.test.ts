import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createJarvisBuiltinTools } from '../../apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.js'
import type { KernelToolContext } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import { createOwnerMemoryHandlers } from '../../apps/server/bootstrap/ownerMemoryManagement.js'
import type { AgentConsoleContext, AgentConsoleJson } from '../../packages/core/contracts/agentConsole.js'
import { createSqlMemoryStorage, memoryTables } from '../../packages/core/storage-sql/memory/infrastructure/memory.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migrate } from '../../packages/core/storage-sql/sql/infrastructure/schema.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import type { LongTermMemoryInput, UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

const agentId = 'memory-agent'
const ownerUserId = 'memory-owner'
const scope: UnifiedScopeKey = { agentId, ownerUserId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:default' }
const extraScope: UnifiedScopeKey = { ...scope, scopeId: 'web:research' }
const time = 10_000

function input(content: string, overrides: Partial<LongTermMemoryInput> = {}): LongTermMemoryInput {
  const entryScope = overrides.scope ?? scope
  return { scope: entryScope, content, kind: 'self_note', epistemic: 'confirmed', now: time,
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(entryScope), occurredAt: time }, ...overrides }
}

async function getStorage(t: TestContext, backend: 'sqlite' | 'sql') {
  if (backend === 'sqlite') {
    const storage = createSqliteUnifiedStorage({ filename: ':memory:' })
    t.after(() => storage.close())
    return storage
  }
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migrate(db, 'apply', [{ version: 27, tables: memoryTables }])
  return createSqlMemoryStorage(db, { tenantId: 'tenant', ownerUserId, actorUserId: ownerUserId })
}

for (const backend of ['sqlite', 'sql'] as const) {
  test(`${backend} atomically deduplicates equivalent active memories and respects deletion generations`, async t => {
    const { longTerm } = await getStorage(t, backend)
    const first = await longTerm.upsertEntry(input('First memory', {
      expiresAt: time + 100, embeddingModel: 'same', embedding: [1, 0], tags: ['keep'],
    }))
    const distinct = await longTerm.upsertEntry(input('First memory', { scope: extraScope }))
    const differentSubject = await longTerm.upsertEntry(input('First memory', { subjectId: 'different' }))
    const [exact, semantic] = await Promise.all([
      longTerm.upsertEntry(input(' FIRST  MEMORY ', { deduplicate: 'refresh', now: time + 1, expiresAt: time + 1_000 })),
      longTerm.upsertEntry(input('Near duplicate', { deduplicate: 'refresh', now: time + 2, embedding: [0.98, 0.02], embeddingModel: 'same' })),
    ])
    for (const entry of [exact, semantic]) {
      assert.equal(entry.id, first.id)
      assert.equal(entry.content, first.content)
      assert.equal(entry.expiresAt, first.expiresAt)
      assert.deepEqual(entry.tags, first.tags)
    }
    assert.notEqual(distinct.id, first.id)
    assert.notEqual(differentSubject.id, first.id)
    const differentModel = await longTerm.upsertEntry(input('Independent vector', {
      deduplicate: 'refresh', now: time + 3, embedding: [1, 0], embeddingModel: 'other',
    }))
    assert.notEqual(differentModel.id, first.id)
    assert.deepEqual(await longTerm.getHealth!({ viewerScope: scope, now: time + 3, ownerWide: true }),
      { active: 4, missingEmbeddings: 2, peakScopeEntries: 3 })
    const fence = await longTerm.getDeletionGeneration!(agentId)
    await longTerm.redactEntry!(first.id, { agentId, now: time + 4 })
    await assert.rejects(longTerm.upsertEntry(input(first.content, {
      deduplicate: 'refresh', expectedDeletionGeneration: fence,
    })), /memory_deletion_generation_conflict|Memory deletion generation changed/u)
    const expired = await longTerm.upsertEntry(input('Old appointment', { expiresAt: time + 1 }))
    const replacement = await longTerm.upsertEntry(input(expired.content, { now: time + 2, deduplicate: 'refresh' }))
    assert.notEqual(replacement.id, expired.id)
  })

  test(`${backend} keeps keyword-only hits along with bounded vectors and pages by real totals`, async t => {
    const { longTerm } = await getStorage(t, backend)
    for (let i = 0; i < 205; i++) {
      await longTerm.upsertEntry(input('Unrelated', { id: `vector-${i}`, embedding: [1, 0], embeddingModel: 'same' }))
    }
    const lexical = await longTerm.upsertEntry(input('Cerulean invoice', { id: 'keyword' }))
    const search = { viewerScope: scope, now: time, queryText: 'invoice', queryEmbedding: [1, 0],
      embeddingModel: 'same', touchAccess: false, limit: 2 }
    const results = await longTerm.hybridSearchPage!(search)
    assert.equal(results.total, 201)
    assert.equal(results.items.find(hit => hit.entry.id === lexical.id)?.vectorScore, 0)
    assert.ok((await longTerm.hybridSearchPage!({ ...search, offset: 200 })).items.length === 1)
    assert.equal((await longTerm.getEntry(lexical.id))?.lastAccessedAt, null)
    assert.equal((await longTerm.listEntriesPage!({ viewerScope: scope, offset: 205, limit: 5 })).total, 206)
    assert.deepEqual((await longTerm.listEntries({ viewerScope: scope, missingEmbedding: true })).map(entry => entry.id), ['keyword'])
  })

  test(`${backend} decodes only the vector window and the returned keyword row`, async t => {
    const { longTerm } = await getStorage(t, backend)
    const vector = [0.735, 0.25]
    for (let i = 0; i < 202; i++) {
      await longTerm.upsertEntry(input('Unrelated', { id: `window-${i}`, now: time + i, embedding: vector, embeddingModel: 'same' }))
    }
    await longTerm.upsertEntry(input('Unique invoice', { id: 'older-keyword', now: time - 1, embedding: vector, embeddingModel: 'same' }))
    await longTerm.upsertEntry(input('Incompatible', { id: 'other-model', now: time + 205, embedding: vector, embeddingModel: 'other' }))
    await longTerm.upsertEntry(input('Wrong dimensions', { id: 'wrong-dimensions', now: time + 206, embedding: [0.735], embeddingModel: 'same' }))
    const parse = JSON.parse
    let decoded = 0
    t.mock.method(JSON, 'parse', (json: string) => {
      if (json === '[0.735,0.25]' || json === '[0.735]' || json.includes('"embedding":[0.735')) decoded++
      return parse(json)
    })
    const query = { viewerScope: scope, now: time + 207, queryText: 'invoice', queryEmbedding: vector,
      embeddingModel: 'same', touchAccess: false, limit: 2 }
    const result = await longTerm.hybridSearchPage!(query)
    assert.equal(result.total, 201)
    const older = result.items.find(hit => hit.entry.id === 'older-keyword')
    assert.ok(older)
    assert.equal(older.vectorScore, 0)
    assert.deepEqual(older.entry.embedding, vector)
    assert.equal(decoded, 201)
  })

  test(`${backend} only restores a current archived memory and reindexes the keyword hit`, async t => {
    const { longTerm } = await getStorage(t, backend)
    const entry = await longTerm.upsertEntry(input('Cerulean invoice'))
    const archived = await longTerm.setEntryStatus!(entry.id, {
      scope, status: 'archived', expectedVersion: entry.version, now: time + 1,
    })
    assert.ok(archived)
    const search = { viewerScope: scope, now: time + 2, queryText: 'invoice', touchAccess: false }
    assert.equal((await longTerm.hybridSearch(search)).length, 0)
    assert.equal((await longTerm.hybridSearch({ ...search, statuses: ['archived'] }))[0]?.entry.id, entry.id)
    assert.equal(await longTerm.setEntryStatus!(entry.id, {
      scope, status: 'active', expectedVersion: entry.version, now: time + 2,
    }), null)
    assert.ok(await longTerm.setEntryStatus!(entry.id, {
      scope, status: 'active', expectedVersion: archived.version, now: time + 2,
    }))
    assert.equal((await longTerm.hybridSearch(search))[0]?.entry.id, entry.id)
  })
}

test('remember validates integer TTL, avoids egress for exact content, and resolves semantic duplicates', async t => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:' })
  t.after(() => storage.close())
  let now = time
  let calls = 0
  const tool = createJarvisBuiltinTools({ storage, ownerUserId, agentId, now: () => now,
    embeddingPort: { configured: true, async embed() { calls++; return { model: 'model', vector: [1, 0] } } },
  }).find(tool => tool.name === 'jarvis_memory_remember')!
  const context: KernelToolContext = { turnId: 'turn', platform: 'web', scope, senderId: ownerUserId,
    senderName: 'Owner', trustDomain: 'owner', taskFirst: false, isCurrent: () => true, async ensureCurrent() {} }
  for (const expiresInDays of [0, 1.5, 3651, '2', null]) {
    await assert.rejects(tool.execute({ content: 'Remember this', expiresInDays }, context), /expiresInDays/u)
  }
  assert.equal(calls, 0)
  const result = await tool.execute({ content: 'Remember this', expiresInDays: 2 }, context)
  assert.equal(result.status, 'succeeded')
  const { id } = result.data as { id: string }
  assert.equal((await storage.longTerm.getEntry(id))?.expiresAt, time + 2 * 86_400_000)
  now++
  const exact = await tool.execute({ content: ' REMEMBER   THIS ', expiresInDays: 7 }, context)
  assert.equal((exact.data as { id: string }).id, id)
  assert.equal(calls, 1)
  now++
  const semantic = await tool.execute({ content: 'Never forget this', expiresInDays: 1 }, context)
  assert.equal((semantic.data as { id: string }).id, id)
  assert.equal(calls, 2)
  assert.equal((await storage.longTerm.getEntry(id))?.expiresAt, time + 2 * 86_400_000)
  assert.equal((await storage.longTerm.getEntry(id))?.updatedAt, now)
})

test('owner management lists true totals, refuses outside scope, and applies scoped backfill approval', async t => {
  const storage = await getStorage(t, 'sqlite')
  await storage.working.appendMessage({ scope: extraScope, role: 'user', text: 'Create session', senderId: ownerUserId, senderName: 'Owner', createdAt: time })
  const first = await storage.longTerm.upsertEntry(input('Cerulean invoice', { scope: extraScope }))
  await storage.longTerm.upsertEntry(input('Another entry', { scope: extraScope }))
  const hidden = await storage.longTerm.upsertEntry(input('Different owner', { scope: { ...extraScope, ownerUserId: 'other' } }))
  const controller = new AbortController()
  const context: AgentConsoleContext = { signal: controller.signal, isCurrent: () => !controller.signal.aborted,
    ensureCurrent: () => controller.signal.throwIfAborted(), principal: { id: ownerUserId, username: null, via: 'session' } }
  let sent = 0
  let eraseDuringRequest = false
  const handlers = createOwnerMemoryHandlers({ storage, agentId, ownerUserId, ownerOnly: true, scopedOwner: true, now: () => time + 1,
    authorizeEmbedding: target => target.scopeId === extraScope.scopeId,
    embeddingPort: { configured: true, model: 'model', async embed() {
      sent++
      if (eraseDuringRequest) await storage.longTerm.redactEntry!(first.id, { agentId })
      return { model: 'model', vector: [1, 0] }
    }, async embedBatch() { return [] } },
  })
  const run = (operation: string, query: Record<string, string> = {}, body: AgentConsoleJson = null, params: Record<string, string> = {}) =>
    handlers[`jarvis.memories.${operation}`]!({ query, params, body, pathname: '/api/jarvis/memories', method: 'GET' }, context)
  const page = await run('read', { sessionId: 'research', offset: '1', limit: '1' })
  assert.equal(page?.kind, 'json')
  const value = page.value as { total: number; memories: unknown[]; health: { active: number; missingEmbeddings: number; canBackfill: boolean } }
  assert.equal(value.total, 2)
  assert.equal(value.memories.length, 1)
  assert.deepEqual(value.health, { active: 2, missingEmbeddings: 2, peakScopeEntries: 2, softQuota: 500, canBackfill: true })
  const foreign = await run('read', { id: hidden.id })
  assert.equal(foreign?.kind, 'json')
  assert.deepEqual((foreign.value as { memories: unknown[] }).memories, [])
  await assert.rejects(run('read', { sessionId: 'does-not-exist' }), /not_found/u)
  await assert.rejects(run('backfill', {}, { sessionId: 'research', confirmed: false }), /invalid_request/u)
  await assert.rejects(run('backfill', {}, { sessionId: 'research', confirmed: true, limit: 21 }), /invalid_request/u)
  await assert.rejects(run('backfill', {}, { sessionId: 'default', confirmed: true }), /forbidden/u)
  assert.equal(sent, 0)
  eraseDuringRequest = true
  await assert.rejects(run('backfill', {}, { sessionId: 'research', confirmed: true }), /conflict/u)
  assert.equal(sent, 1)
  assert.equal((await storage.longTerm.getEntry(first.id))?.embedding, null)
})
