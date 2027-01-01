import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedScope.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migrate } from '../../packages/core/storage-sql/sql/infrastructure/schema.js'
import { createSqlMemoryStorage, memoryTables } from '../../packages/core/storage-sql/memory/infrastructure/memory.js'

const east: UnifiedScopeKey = { trustDomain: 'public', agentId: 'agent', scopeKind: 'group', scopeId: 'east' }
const west: UnifiedScopeKey = { ...east, scopeId: 'west' }
const identity = { tenantId: 'tenant', ownerUserId: 'owner', actorUserId: 'operator' }
async function fixture() {
  const db = await openDatabase(':memory:')
  await migrate(db, 'apply', [{ version: 27, tables: memoryTables }])
  return { db, storage: createSqlMemoryStorage(db, identity) }
}
function memory(scope: UnifiedScopeKey, id: string, content: string, embedding: readonly number[] = [1, 0]) {
  return { scope, id, subjectId: 'subject', kind: 'episode', epistemic: 'reported', content, embedding,
    embeddingModel: 'model', now: 10, provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), occurredAt: 10, authorId: 'author', excerpt: 'private' } } as const
}

test('Chinese postings and vector RRF are scoped by tenant, owner and exact public scene', async () => {
  const { db, storage } = await fixture()
  try {
    const otherOwner = createSqlMemoryStorage(db, { ...identity, ownerUserId: 'other' })
    const otherTenant = createSqlMemoryStorage(db, { ...identity, tenantId: 'other' })
    await storage.longTerm.upsertEntry(memory(east, 'both', '喜欢北京烤鸭'))
    await storage.longTerm.upsertEntry(memory(east, 'lexical', '北京北京', [0, 1]))
    await storage.longTerm.upsertEntry(memory(east, 'vector', '海边夕阳'))
    await storage.longTerm.upsertEntry(memory(west, 'different-scene', '北京烤鸭'))
    await otherOwner.longTerm.upsertEntry(memory(east, 'both', 'other owner 北京'))
    await otherTenant.longTerm.upsertEntry(memory(east, 'both', 'other tenant 北京'))
    const hits = await storage.longTerm.hybridSearch({ viewerScope: east, queryText: '北京', queryEmbedding: [1, 0], embeddingModel: 'model', now: 100 })
    assert.equal(hits[0]?.entry.id, 'both')
    assert.ok(hits.find(hit => hit.entry.id === 'lexical')!.bm25Score > 0)
    assert.equal(hits.find(hit => hit.entry.id === 'vector')!.bm25Score, 0)
    assert.equal(hits.length, 3)
    assert.equal(hits[0]?.entry.lastAccessedAt, 100)
    assert.equal((await db.one('SELECT actor_user_id FROM p3_memory_entries WHERE tenant_id = ? AND owner_user_id = ? AND record_id = ?',
      ['tenant', 'owner', 'both']))?.actor_user_id, 'operator')
    await assert.rejects(storage.longTerm.hybridSearch({ viewerScope: { ...east, trustDomain: 'owner', ownerUserId: 'other' }, queryText: '北京' }), /owner mismatch/u)
  } finally {
    await db.close()
  }
})

test('subject erasure clears postings, messages, summaries, loops and source-linked feedback and fences stale extraction', async () => {
  const { db, storage } = await fixture()
  try {
    await storage.longTerm.upsertEntry(memory(east, 'erased', '北京烤鸭'))
    await storage.longTerm.upsertEntry(memory(west, 'retained', '北京烤鸭'))
    const first = await storage.working.appendMessage({ id: 'message', scope: east, senderId: 'author',
      senderName: 'Author', role: 'user', text: 'private', createdAt: 10 })
    await storage.working.saveSummary({ scope: east, activeSummary: 'private summary', summaryThroughSeq: first.record.seq, expectedVersion: 1, now: 11 })
    const vibe = { id: 'vibe', agentId: 'agent', preferredExample: 'private phrase', createdAt: 10 }
    await assert.rejects(storage.living.saveVibeSample({ ...vibe, scopeKind: 'owner', sourceMessageId: 'message' }),
      /vibe_sample_source_unavailable/u)
    const ownerScope: UnifiedScopeKey = {
      agentId: 'agent', scopeId: 'web:owner', scopeKind: 'owner', trustDomain: 'owner', ownerUserId: identity.ownerUserId,
    }
    await storage.working.appendMessage({ id: 'owner-message', scope: ownerScope, senderId: 'owner',
      senderName: 'Owner', role: 'user', text: 'private', createdAt: 10 })
    await storage.living.saveVibeSample({ ...vibe, scopeKind: 'owner', sourceMessageId: 'owner-message' })
    await assert.rejects(storage.living.saveVibeSample({ ...vibe, scopeKind: 'group' }), /vibe_sample_scope_invalid/u)
    const generation = await storage.longTerm.getDeletionGeneration!('agent')
    const result = await storage.redactSubject({ agentId: 'agent', scope: east, subjectId: 'author', now: 20 })
    assert.deepEqual(result, { longTermRedacted: 1, openLoopsDeleted: 0, workingPurged: 1, commitmentsCancelled: 0 })
    assert.equal((await storage.longTerm.getEntry('erased'))?.content, '')
    assert.equal((await storage.longTerm.getEntry('erased'))?.provenance.excerpt, undefined)
    assert.equal((await db.query('SELECT record_id FROM p3_memory_postings WHERE record_id = ?', ['erased'])).length, 0)
    assert.equal((await storage.working.getSession(east))?.activeSummary, '')
    assert.equal((await storage.living.listVibeSamples({ agentId: 'agent' }))[0]?.sourceMessageId, 'owner-message')
    await storage.redactSubject({ agentId: 'agent', scope: ownerScope, subjectId: 'owner', now: 20 })
    assert.deepEqual(await storage.living.listVibeSamples({ agentId: 'agent' }), [])
    assert.deepEqual(await storage.longTerm.hybridSearch({ viewerScope: east, queryText: '北京', now: 21 }), [])
    assert.equal((await storage.longTerm.hybridSearch({ viewerScope: west, queryText: '北京', now: 21 }))[0]?.entry.id, 'retained')
    await assert.rejects(storage.longTerm.upsertEntry({ ...memory(west, 'stale', '北京烤鸭'), expectedDeletionGeneration: generation }), /generation/u)
  } finally {
    await db.close()
  }
})

test('working appends and commitment claims serialize within a partition', async () => {
  const { db, storage } = await fixture()
  try {
    const input = { scope: east, platformMessageId: 'platform', senderId: 'subject', senderName: 'Subject',
      role: 'user', text: 'hello', createdAt: 10 } as const
    const messages = await Promise.all([storage.working.appendMessage(input), storage.working.appendMessage(input),
      storage.working.appendMessage({ ...input, platformMessageId: 'second' })])
    assert.deepEqual(messages.map(value => value.inserted), [true, false, true])
    assert.deepEqual((await storage.working.listRecentMessages(east)).map(value => value.seq), [1, 2])
    await storage.commitments.create({ id: 'task', agentId: 'agent', target: east, trustDomain: 'public', createdBy: 'subject',
      kind: 'reminder', riskTier: 'L0_READ', title: 'task', payloadJson: '{}', scheduleAt: 10, now: 10 })
    const claims = await Promise.all(['first', 'second'].map(leaseOwner => storage.commitments.claimDue({ leaseOwner, now: 10, leaseDurationMs: 5 })))
    assert.deepEqual(claims.map(value => value.length), [1, 0])
    assert.ok(await storage.commitments.beginExecution({ id: 'task', leaseOwner: 'first', preDispatchProofSha256: 'a'.repeat(64), now: 11 }))
    assert.deepEqual(await storage.commitments.reapExpiredLeases(16), { requeued: 0, markedUnknown: 1 })
    assert.deepEqual(await storage.commitments.claimDue({ leaseOwner: 'second', now: 16, leaseDurationMs: 5 }), [])
    assert.equal((await storage.commitments.get('task'))?.status, 'unknown')
  } finally {
    await db.close()
  }
})

test('snapshot message batches are insert-only, recheck redactions and rollback earlier batches on failure', async () => {
  const { db, storage } = await fixture()
  try {
    const { record } = await storage.working.appendMessage({ scope: east, senderId: 'subject', senderName: 'User',
      role: 'user', text: 'source', createdAt: 10 })
    const session = await storage.working.getSession(east)
    assert.ok(session)
    const target = createSqlMemoryStorage(db, { ...identity, tenantId: 'target' })
    const messages = Array.from({ length: 130 }, (_, i) => ({ ...record, id: 'batch-' + i, seq: i + 1 }))
    const snapshot = { importId: 'batches', sessions: [{ ...session, lastSeq: 130 }], messages }
    await assert.rejects(target.importSnapshot({ ...snapshot, messages: [...messages.slice(0, -1), { ...messages[0]!, seq: 130 }] }))
    assert.equal(await target.working.getSession(east), null)
    await assert.rejects(target.importSnapshot({ ...snapshot, redactions: [{ agentId: east.agentId, scopeKey: null,
      subjectId: 'subject', disabled: true, erasedBeforeAt: 0, updatedAt: 20 }] }), /redacted/u)
    assert.equal(await target.working.getSession(east), null)
    assert.deepEqual(await target.importSnapshot(snapshot), { imported: true })
    assert.equal(await target.verifySnapshot(snapshot), true)
    const latest = await target.working.listRecentMessages(east, { limit: 3, roles: ['user'] })
    assert.deepEqual(latest.map(row => row.seq), [128,129,130])
    const forward = await target.working.listRecentMessages(east, { limit: 3, afterSeq: 15 })
    assert.deepEqual(forward.map(row => row.seq), [16,17,18])
    assert.deepEqual(await target.working.listRecentMessages(east, { roles: [] }), [])
    const earlier = await target.working.listRecentMessages(east, { limit: 3, beforeSeq: 30 })
    assert.deepEqual(earlier.map(row => row.seq), [27,28,29])
    assert.deepEqual(await target.working.listRecentMessages(east, { roles: ['assistant'] }), [])
    const hidden = createSqlMemoryStorage(db, { ...identity, tenantId: 'expired' })
    await hidden.importSnapshot({ ...snapshot, messages: messages.map((row, i) => i < 20 ? row : { ...row, expiresAt: 50 }) })
    assert.deepEqual((await hidden.working.listRecentMessages(east, { now: 100, limit: 2 })).map(row => row.seq), [19,20])
  } finally { await db.close() }
})

test('snapshot imports rebuild postings atomically and survive exact retry', async () => {
  const { db, storage } = await fixture()
  try {
    const entry = await storage.longTerm.upsertEntry(memory(east, 'imported', '北京烤鸭'))
    const target = createSqlMemoryStorage(db, { ...identity, tenantId: 'target' })
    const snapshot = { importId: 'fixture', entries: [entry] }
    await assert.rejects(target.importSnapshot({ importId: 'bad', entries: [entry, entry] }), /conflicts/u)
    assert.equal(await target.longTerm.getEntry('imported'), null)
    assert.equal(await target.verifySnapshot(snapshot), false)
    assert.deepEqual(await target.importSnapshot(snapshot), { imported: true })
    assert.deepEqual(await target.importSnapshot(snapshot), { imported: false })
    assert.equal(await target.verifySnapshot(snapshot), true)
    await assert.rejects(target.importSnapshot({ ...snapshot, entries: [] }), /reused/u)
    assert.equal((await target.longTerm.hybridSearch({ viewerScope: east, queryText: '北京', now: 100 }))[0]?.entry.id, 'imported')
  } finally {
    await db.close()
  }
})

test('web previews read bounded index pages and skip invisible edges', async t => {
  const {db,storage} = await fixture()
  t.after(() => db.close())
  const scope: UnifiedScopeKey = {agentId:'agent',scopeId:'web:preview',trustDomain:'owner',scopeKind:'owner',ownerUserId:'owner'}
  const {record} = await storage.working.appendMessage({scope,senderId:'owner',senderName:'user',role:'user',text:'x',createdAt:1})
  const session = (await storage.working.getSession(scope))!
  const target = createSqlMemoryStorage(db,{...identity,tenantId:'preview'})
  const messages = Array.from({length:130},(_,i)=>({...record,id:'preview-'+i,seq:i+1,
    role:i===120?'assistant' as const:'user' as const, recalledAt:i<9?1:null, expiresAt:i>120?2:null,
    text:i===9?' ':i===10?'第一条':i===120?'最新回复':'text'}))
  await target.importSnapshot({importId:'preview',sessions:[{...session,lastSeq:130}],messages})
  const queries: string[] = []
  const prepare = DatabaseSync.prototype.prepare
  t.mock.method(DatabaseSync.prototype,'prepare',function(this: DatabaseSync, sql: string) {
    if (/SELECT.*FROM p3_memory_messages/i.test(sql)) queries.push(sql)
    return prepare.call(this,sql)
  })
  const [result] = await target.working.listWebSessions!({agentId:'agent',ownerUserId:'owner',limit:1,now:100,query:'最新'})
  assert.deepEqual([result?.firstUserText,result?.previewText],['第一条','最新回复'])
  assert.equal(queries.length,4)
  assert.ok(queries.every(sql=>/ORDER BY event_ms (ASC|DESC) LIMIT 8/.test(sql)))
})
