import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createButlerMemoryConsolidator } from '../../packages/core/butler/memory/infrastructure/butlerMemoryConsolidator.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { UNIFIED_SQLITE_MIGRATIONS } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'memory-boundary'
const qqScope: UnifiedScopeKey = { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'qq:account:one:10' }
const webScope: UnifiedScopeKey = { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:one', ownerUserId: 'owner:1' }
const content = 'Kingfisher observation'

function entry(scope: UnifiedScopeKey, id: string, now = 100) {
  return { id, scope, kind: 'episode', content, epistemic: 'reported', portable: true, now,
    subjectId: 'member', provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), occurredAt: now },
    embedding: [1, 0], embeddingModel: 'test' } as const
}

test('portable memory remains local across receiving accounts, channels and conversations', async t => {
  const storage = createSqliteUnifiedStorage()
  t.after(() => storage.close())
  await storage.longTerm.upsertEntry(entry(qqScope, 'source'))
  const variants = [
    { ...qqScope, scopeId: 'qq:account:two:10' },
    { ...qqScope, scopeId: 'qq:account:one:20' },
    { ...qqScope, scopeId: 'another-channel:account:one:10' },
    { ...qqScope, scopeKind: 'channel' as const },
  ]
  for (const viewerScope of variants) {
    const options = { viewerScope, includePortableCrossScope: true }
    assert.deepEqual(await storage.longTerm.listEntries(options), [])
    assert.deepEqual(await storage.longTerm.hybridSearch({ ...options, queryText: 'Kingfisher' }), [])
    assert.deepEqual(await storage.longTerm.hybridSearch({
      ...options, queryText: '', queryEmbedding: [1, 0], embeddingModel: 'test',
    }), [])
  }
  assert.equal((await storage.longTerm.listEntries({ viewerScope: qqScope }))[0]?.id, 'source')
})

test('v10 keeps historical portable public memories in their proven source scene', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-memory-v10-'))
  const filename = join(dir, 'memory.sqlite')
  const old = openUnifiedSqliteDatabase({ filename })
  const source = serializeUnifiedScopeKey(qqScope)
  const otherScope = { ...qqScope, scopeId: 'qq:account:two:10' }
  try {
    old.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)')
    for (const migration of UNIFIED_SQLITE_MIGRATIONS.filter(({ version }) => version < 10)) {
      old.exec(migration.sql)
      old.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(migration.version, migration.name, 1)
    }
    const insert = old.prepare(`
      INSERT INTO long_term_memories (id, scope_key, trust_domain, agent_id, scope_kind, scope_id, kind, content,
         epistemic, portable, provenance_json, created_at, updated_at)
      VALUES (?, ?, 'public', ?, 'group', ?, 'episode', ?, 'reported', 1, ?, 1, 1)
    `)
    const provenance = JSON.stringify({ sourceScopeKey: source, occurredAt: 1 })
    insert.run('legitimate', source, agentId, qqScope.scopeId, content, provenance)
    insert.run('historic-copy', serializeUnifiedScopeKey(otherScope), agentId, otherScope.scopeId, content, provenance)
  } finally {
    old.close()
  }
  const storage = createSqliteUnifiedStorage({ filename })
  t.after(async () => { await storage.close(); rmSync(dir, { recursive: true, force: true }) })
  assert.equal((await storage.health()).schemaVersion, 16)
  const originals = await storage.longTerm.listEntries({ viewerScope: qqScope })
  assert.equal(originals[0]?.id, 'legitimate')
  assert.equal(originals[0]?.portable, false)
  assert.equal(originals[0]?.scopeKey, source)
  assert.deepEqual(await storage.longTerm.listEntries({ viewerScope: otherScope, includePortableCrossScope: true }), [])
  assert.deepEqual(await storage.longTerm.hybridSearch({
    viewerScope: otherScope, includePortableCrossScope: true, queryText: 'Kingfisher',
  }), [])
})

test('owner IDs and real sessions partition working messages, summaries, previews and durable memories', async t => {
  const storage = createSqliteUnifiedStorage()
  t.after(() => storage.close())
  const legacy: UnifiedScopeKey = { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:one' }
  const scopes = [webScope, { ...webScope, scopeId: 'web:two' }, { ...webScope, ownerUserId: 'owner:2' }, legacy]
  for (const [i, scope] of scopes.entries()) {
    await storage.working.appendMessage({ id: String(i), scope, role: 'user', senderName: 'Owner',
      senderId: scope.ownerUserId ?? 'legacy', text: 'message-' + i, platformMessageId: 'same', createdAt: 100 })
    const session = await storage.working.getSession(scope)
    assert.ok(session)
    assert.equal((await storage.working.saveSummary({ scope, expectedVersion: session.version,
      activeSummary: 'summary-' + i, summaryThroughSeq: 1, now: 100 })).ok, true)
    await storage.longTerm.upsertEntry(entry(scope, 'entry-' + i))
  }
  for (const [i, scope] of scopes.entries()) {
    const messages = await storage.working.listRecentMessages(scope)
    assert.deepEqual(messages.map(message => message.text), ['message-' + i])
    assert.equal((await storage.working.getSession(scope))?.activeSummary, 'summary-' + i)
    const results = await storage.longTerm.listEntries({ viewerScope: scope, includePortableCrossScope: true })
    assert.deepEqual(results.map(item => item.id), ['entry-' + i])
  }
  for (const [ownerUserId, ids] of [['owner:1', ['web:one', 'web:two']], ['owner:2', ['web:one']]] as const) {
    const sessions = await storage.working.listWebSessions!({ ownerUserId, agentId, now: 100, limit: 5 })
    assert.deepEqual(sessions.map(session => session.scope.scopeId), ids)
    assert.ok(sessions.every(session => session.scope.ownerUserId === ownerUserId))
  }
  const legacySessions = await storage.working.listSessions!({ agentId, trustDomain: 'owner' })
  assert.deepEqual(legacySessions.map(session => session.scope), [legacy])
  await assert.rejects(storage.longTerm.upsertEntry(entry(webScope, 'entry-2')), /another scope/)
})

test('a deletion and re-enable on another SQLite connection fence in-flight model drafts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-memory-deletion-'))
  const filename = join(dir, 'memory.sqlite')
  const storage = createSqliteUnifiedStorage({ filename })
  const other = createSqliteUnifiedStorage({ filename })
  t.after(async () => { await storage.close(); await other.close(); rmSync(dir, { recursive: true, force: true }) })
  await storage.working.appendMessage({ scope: webScope, id: 'source', senderId: 'member', senderName: 'Member',
    text: content, role: 'user', createdAt: 200 })
  let enteredEmbedding!: () => void
  let resumeEmbedding!: () => void
  const embeddingStarted = new Promise<void>(resolve => { enteredEmbedding = resolve })
  const embeddingResumed = new Promise<void>(resolve => { resumeEmbedding = resolve })
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, ownerUserId: webScope.ownerUserId!, scopedOwner: true,
    getSettings: () => ({ enabled: true, idleThresholdMs: 0, minMessagesToConsolidate: 1, maxMessagesPerPass: 20,
      updateRollingSummary: true, extractFacts: true, embedNewMemories: true }),
    modelProvider: {
      async *streamCompletion() {
        yield { type: 'text_delta', delta: JSON.stringify({ summary: content, memories: [
          { kind: 'episode', content, sourceMessageId: 'source' },
        ] }) }
      },
    },
    embeddingPort: {
      configured: true,
      async embed() {
        enteredEmbedding()
        await embeddingResumed
        return { model: 'test', vector: [1, 0] }
      },
    },
  })
  const initialGeneration = await storage.longTerm.getDeletionGeneration!(agentId)
  const run = consolidator.consolidateScope(webScope, { force: true, now: 300 })
  await Promise.race([embeddingStarted, run.then(() => { throw new Error('Extraction ended before embedding') })])
  await other.redactSubject!({ agentId, subjectId: 'member', scope: webScope, now: 100, disabled: true })
  await other.longTerm.recordRedaction({ agentId, subjectId: 'member', scopeKey: serializeUnifiedScopeKey(webScope),
    updatedAt: 101, erasedBeforeAt: 100, disabled: false })
  assert.equal(await other.longTerm.getDeletionGeneration!(agentId), initialGeneration + 2)
  resumeEmbedding()
  assert.equal((await run).skippedReason, 'memory_deleted')
  assert.deepEqual(await storage.longTerm.listEntries({ viewerScope: webScope }), [])
  assert.equal((await storage.working.getSession(webScope))?.activeSummary, '')
  await assert.rejects(storage.longTerm.upsertEntry({
    ...entry(webScope, 'stale'), expectedDeletionGeneration: initialGeneration,
  }), /memory_deletion_generation_conflict/)
  assert.equal((await storage.longTerm.upsertEntry(entry(webScope, 'new', 310))).id, 'new')
})
