import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { ModelStreamChunk, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { JarvisQuietHoursSettings } from '../../packages/plugin-sdk/contracts/jarvisSettings.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createShilohJournalService } from '../../plugins/persona-living/modules/memory/infrastructure/shilohJournalService.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import {
  createSqliteLivingMemoryStore,
  formatDueOpenLoopPrompt,
  formatVibeSamplesForPrompt,
} from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteLivingMemoryStore.js'
import {
  applyUnifiedSqliteMigrations,
  getUnifiedSqliteSchemaVersion,
  UNIFIED_SQLITE_MIGRATIONS,
} from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'shiloh-living-test'
const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' }
const ownerDeviceScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'device', scopeId: 'phone-1' }
const groupAScope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'group-a' }
const groupBScope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'group-b' }

const defaultQuietHours: JarvisQuietHoursSettings = {
  enabled: true,
  sleepFrom: 23,
  sleepTo: 7,
  timezoneOffsetHours: 8,
}

function createFakeProvider(responder: (userPayload: string) => string): {
  provider: StreamingModelProvider
  calls: string[]
} {
  const calls: string[] = []
  const provider: StreamingModelProvider = {
    async *streamCompletion(request): AsyncIterable<ModelStreamChunk> {
      const userMsg = request.messages.find(m => m.role === 'user')
      const content = typeof userMsg?.content === 'string' ? userMsg.content : ''
      calls.push(content)
      yield { type: 'text_delta', delta: responder(content) }
      yield { type: 'done', finishReason: 'stop' }
    },
  }
  return { provider, calls }
}

test('schema v16 migrates cleanly from v1 on in-memory SQLite', () => {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  try {
    db.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      )
    `)
    const v1 = UNIFIED_SQLITE_MIGRATIONS.find(m => m.version === 1)!
    db.exec(v1.sql)
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(v1.version, v1.name, 100)
    assert.equal(getUnifiedSqliteSchemaVersion(db), 1)

    const upgraded = applyUnifiedSqliteMigrations(db, 200)
    assert.equal(upgraded, 16)
    assert.equal(getUnifiedSqliteSchemaVersion(db), 16)

    // Re-applying is idempotent
    assert.equal(applyUnifiedSqliteMigrations(db, 300), 16)

    const tables = (db.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
        'open_loops', 'shiloh_inner_state', 'shiloh_journal_entries', 'vibe_feedback_samples'
      ) ORDER BY name
    `).all() as { name: string }[]).map(row => row.name)
    assert.deepEqual(tables, ['open_loops', 'shiloh_inner_state', 'shiloh_journal_entries', 'vibe_feedback_samples'])
  } finally {
    db.close()
  }
})

test('inner state updates atomically across connections and survives a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shiloh-inner-state-'))
  const filename = join(dir, 'memory.sqlite')
  const first = createSqliteUnifiedStorage({ filename })
  const second = createSqliteUnifiedStorage({ filename })
  try {
    const left = first.living!
    const right = second.living!
    assert.equal(await left.getInnerState(agentId), null)
    await left.recordOwnerReplied(agentId, 90)
    assert.equal(await left.getInnerState(agentId), null)
    const slices = Array.from({ length: 10 }, (_, at) => ({ at, text: `slice ${at}` }))
    const mood = { updatedAt: 100, axes: { joy: 7, anger: 2, sorrow: 3, fear: 1 } }
    const state = await left.updateInnerState(agentId, 100, current => ({
      ...current, currentActivity: 'reading', energy: 64.5, mood, nextWakeAt: 300, deferredThought: 'a thought',
      recentSlices: slices, dailyOutreachDayKey: '2026-12-24', consecutiveUnansweredOutreach: 2,
    }))
    assert.deepEqual(state.recentSlices, slices.slice(-8))
    await Promise.all([
      left.updateInnerState(agentId, 200, current => ({ ...current, dailyWakeCount: current.dailyWakeCount + 1 })),
      right.updateInnerState(agentId, 210, current => ({ ...current, dailyWakeCount: current.dailyWakeCount + 1 })),
      right.recordOwnerReplied(agentId, 220),
    ])
    await assert.rejects(left.updateInnerState(agentId, 230, current => ({ ...current, agentId: 'other' })), /agentId/)
    await assert.rejects(left.upsertInnerState({ ...state, energy: Infinity }), /energy/)
    await left.upsertInnerState({ ...state, agentId: 'other', energy: 0 })
    await Promise.all([first.close(), second.close()])
    const reopened = createSqliteUnifiedStorage({ filename })
    try {
      assert.deepEqual(await reopened.living!.getInnerState(agentId), {
        ...state, consecutiveUnansweredOutreach: 0, dailyWakeCount: 2, updatedAt: 220,
      })
      assert.equal((await reopened.living!.getInnerState('other'))?.energy, 0)
    } finally {
      await reopened.close()
    }
  } finally {
    await Promise.all([first.close(), second.close()])
    await rm(dir, { recursive: true, force: true })
  }
})

test('open loops support dedupe, time windowing, trust-domain isolation, status transitions, expiry, and purge', async () => {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  try {
    applyUnifiedSqliteMigrations(db, 1_000)
    const store = createSqliteLivingMemoryStore(db)

    // Create owner open loop
    const createdOwner = await store.createOpenLoop({
      id: 'loop-owner-1',
      agentId,
      scope: ownerScope,
      subjectId: 'owner-1',
      topic: '明天面试',
      contextExcerpt: '下午三点技术面',
      followUpAfter: 2_000,
      expiresAt: 10_000,
      sourceMessageId: 'msg-1',
      now: 1_000,
    })
    assert.equal(createdOwner.created, true)
    assert.equal(createdOwner.record.status, 'open')

    // Dedupe by normalized topic within active open loops for same (agentId, scopeKey, subjectId)
    const duplicate = await store.createOpenLoop({
      agentId,
      scope: ownerScope,
      subjectId: 'owner-1',
      topic: '明天 面试！',
      followUpAfter: 2_500,
      expiresAt: 12_000,
      now: 1_100,
    })
    assert.equal(duplicate.created, false)
    assert.equal(duplicate.record.id, 'loop-owner-1')

    // Create public open loops in group A and group B for same subjectId
    const groupALoop = await store.createOpenLoop({
      id: 'loop-group-a',
      agentId,
      scope: groupAScope,
      subjectId: 'owner-1',
      topic: '周末爬山',
      followUpAfter: 2_000,
      expiresAt: 8_000,
      now: 1_000,
    })
    assert.equal(groupALoop.created, true)

    await store.createOpenLoop({
      id: 'loop-group-b',
      agentId,
      scope: groupBScope,
      subjectId: 'owner-1',
      topic: '项目汇报',
      followUpAfter: 2_000,
      expiresAt: 8_000,
      now: 1_000,
    })

    // Before followUpAfter -> nothing due
    assert.deepEqual(await store.listDueOpenLoops({ viewerScope: ownerScope, subjectId: 'owner-1', now: 1_999 }), [])
    assert.deepEqual(await store.listDueOpenLoops({ viewerScope: groupAScope, subjectId: 'owner-1', now: 1_999 }), [])

    // Strict isolation: owner viewer sees owner trustDomain across owner scopes (NOT public);
    // public viewer sees ONLY exact scopeKey & public trustDomain
    const ownerDue = await store.listDueOpenLoops({ viewerScope: ownerDeviceScope, subjectId: 'owner-1', now: 2_000 })
    assert.deepEqual(ownerDue.map(l => l.id), ['loop-owner-1'])
    const promptHint = formatDueOpenLoopPrompt(ownerDue[0]!)
    assert.match(promptHint, /明天面试/u)
    assert.match(promptHint, /下午三点技术面/u)

    const groupADue = await store.listDueOpenLoops({ viewerScope: groupAScope, subjectId: 'owner-1', now: 2_000 })
    assert.deepEqual(groupADue.map(l => l.id), ['loop-group-a'])

    // At expiresAt -> no longer returned as due
    assert.deepEqual(await store.listDueOpenLoops({ viewerScope: groupAScope, subjectId: 'owner-1', now: 8_000 }), [])

    // Status transitions: mentioned -> resolved
    const mentioned = await store.updateOpenLoopStatus('loop-owner-1', 'mentioned', 3_000)
    assert.equal(mentioned?.status, 'mentioned')
    assert.deepEqual(await store.listDueOpenLoops({ viewerScope: ownerScope, subjectId: 'owner-1', now: 3_100 }), [])

    const resolved = await store.updateOpenLoopStatus('loop-owner-1', 'resolved', 3_200)
    assert.equal(resolved?.status, 'resolved')

    // Expiry sweep marks group A and group B expired at now=8_000, leaving resolved owner loop untouched
    const expired = await store.expireDueOpenLoops(8_000)
    assert.equal(expired.expiredCount, 2)
    assert.equal(
      (await store.listOpenLoops({ agentId, statuses: ['expired'] })).length,
      2,
    )
    assert.equal(
      (await store.listOpenLoops({ agentId, statuses: ['resolved'] }))[0]?.id,
      'loop-owner-1',
    )

    // Purge by subject + scopeKey only deletes group A
    const purgedGroupA = await store.purgeOpenLoopsBySubject({
      agentId,
      subjectId: 'owner-1',
      scopeKey: serializeUnifiedScopeKey(groupAScope),
    })
    assert.equal(purgedGroupA.deletedCount, 1)
    assert.equal((await store.listOpenLoops({ agentId, subjectId: 'owner-1' })).length, 2)

    // Purge all remaining for subject
    const purgedAll = await store.purgeOpenLoopsBySubject({ agentId, subjectId: 'owner-1' })
    assert.equal(purgedAll.deletedCount, 2)
    assert.deepEqual(await store.listOpenLoops({ agentId, subjectId: 'owner-1' }), [])
  } finally {
    db.close()
  }
})

test('vibe feedback samples support CRUD, persona/scope filtering, enable toggle, and prompt formatting', async () => {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  try {
    applyUnifiedSqliteMigrations(db, 1_000)
    const store = createSqliteLivingMemoryStore(db)

    await store.saveVibeSample({
      id: 'v1',
      agentId,
      personaId: 'default',
      scopeKind: 'any',
      scenarioTag: '安慰',
      badExample: '建议您保持积极心态',
      preferredExample: '今天确实累了，先歇会儿吧',
      note: '别像客服',
      createdAt: 1_000,
    })
    await store.saveVibeSample({
      id: 'v2',
      agentId,
      personaId: 'shiloh-soft',
      scopeKind: 'owner',
      scenarioTag: '道晚安',
      preferredExample: '早点睡呀，明天见',
      createdAt: 2_000,
    })
    await store.saveVibeSample({
      id: 'v3',
      agentId,
      personaId: 'other-persona',
      scopeKind: 'group',
      preferredExample: '群里大家玩得开心',
      createdAt: 3_000,
    })

    // Persona 'shiloh-soft' + scopeKind 'owner' matches v2 (exact) and v1 (default + any), NOT v3
    const filtered = await store.listVibeSamples({
      agentId,
      personaId: 'shiloh-soft',
      scopeKind: 'owner',
      enabledOnly: true,
    })
    assert.deepEqual(filtered.map(s => s.id), ['v2', 'v1'])

    const formatted = formatVibeSamplesForPrompt(filtered, 6)
    assert.deepEqual(formatted, [
      '（道晚安）可以说「早点睡呀，明天见」',
      '（安慰）不要说「建议您保持积极心态」，更适合「今天确实累了，先歇会儿吧」（别像客服）',
    ])

    // Disable v2 and verify enabledOnly filter skips it
    assert.equal(await store.setVibeSampleEnabled('v2', false), true)
    const afterDisable = await store.listVibeSamples({
      agentId,
      personaId: 'shiloh-soft',
      scopeKind: 'owner',
      enabledOnly: true,
    })
    assert.deepEqual(afterDisable.map(s => s.id), ['v1'])

    // Delete v1
    assert.equal(await store.deleteVibeSample('v1'), true)
    assert.equal(await store.deleteVibeSample('nonexistent'), false)
    assert.equal((await store.listVibeSamples({ agentId })).length, 2)
  } finally {
    db.close()
  }
})

test('open loops do not resurrect mentioned or resolved topics before expiry and skip redacted subjects', async () => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: 1_000 })
  try {
    const living = storage.living!
    const created = await living.createOpenLoop({
      id: 'loop-dedupe-1',
      agentId,
      scope: ownerScope,
      subjectId: 'owner-1',
      topic: 'Dentist visit',
      followUpAfter: 2_000,
      expiresAt: 10_000,
      now: 1_000,
    })
    assert.equal(created.created, true)

    await living.updateOpenLoopStatus('loop-dedupe-1', 'mentioned', 2_500)
    const afterMentioned = await living.createOpenLoop({
      agentId,
      scope: ownerScope,
      subjectId: 'owner-1',
      topic: 'dentist visit!',
      followUpAfter: 3_000,
      expiresAt: 12_000,
      now: 3_000,
    })
    assert.equal(afterMentioned.created, false)
    assert.equal(afterMentioned.record.id, 'loop-dedupe-1')

    await living.updateOpenLoopStatus('loop-dedupe-1', 'resolved', 3_500)
    const afterResolved = await living.createOpenLoop({
      agentId,
      scope: ownerScope,
      subjectId: 'owner-1',
      topic: 'Dentist Visit',
      followUpAfter: 4_000,
      expiresAt: 14_000,
      now: 4_000,
    })
    assert.equal(afterResolved.created, false)
    assert.equal(afterResolved.record.id, 'loop-dedupe-1')

    // After original expiresAt, the same topic may be created anew
    const afterExpiry = await living.createOpenLoop({
      id: 'loop-dedupe-2',
      agentId,
      scope: ownerScope,
      subjectId: 'owner-1',
      topic: 'Dentist Visit',
      followUpAfter: 11_000,
      expiresAt: 20_000,
      now: 10_000,
    })
    assert.equal(afterExpiry.created, true)
    assert.equal(afterExpiry.record.id, 'loop-dedupe-2')

    // Redaction enforcement on listDueOpenLoops: scoped erased_before_at, scoped disabled, and global rule
    const groupAScopeKey = serializeUnifiedScopeKey(groupAScope)
    await living.createOpenLoop({
      id: 'loop-ga-alice',
      agentId,
      scope: groupAScope,
      subjectId: 'alice',
      topic: 'Alice old topic',
      followUpAfter: 2_000,
      expiresAt: 20_000,
      now: 1_000,
    })
    await living.createOpenLoop({
      id: 'loop-gb-alice',
      agentId,
      scope: groupBScope,
      subjectId: 'alice',
      topic: 'Alice group B topic',
      followUpAfter: 2_000,
      expiresAt: 20_000,
      now: 1_000,
    })
    await storage.longTerm.recordRedaction({
      agentId,
      subjectId: 'alice',
      scopeKey: groupAScopeKey,
      disabled: false,
      erasedBeforeAt: 1_500,
      updatedAt: 1_500,
    })
    assert.deepEqual(
      await living.listDueOpenLoops({ viewerScope: groupAScope, subjectId: 'alice', now: 3_000 }),
      [],
    )
    // Group B unaffected by Group A scoped redaction
    assert.deepEqual(
      (await living.listDueOpenLoops({ viewerScope: groupBScope, subjectId: 'alice', now: 3_000 })).map(l => l.id),
      ['loop-gb-alice'],
    )
    // Newer loop created after erasedBeforeAt in Group A IS visible until disabled = true
    await living.createOpenLoop({
      id: 'loop-ga-alice-new',
      agentId,
      scope: groupAScope,
      subjectId: 'alice',
      topic: 'Alice new topic',
      followUpAfter: 2_500,
      expiresAt: 20_000,
      now: 2_000,
    })
    assert.deepEqual(
      (await living.listDueOpenLoops({ viewerScope: groupAScope, subjectId: 'alice', now: 3_000 })).map(l => l.id),
      ['loop-ga-alice-new'],
    )
    // Global disabled rule hides loops across all scopes
    await storage.longTerm.recordRedaction({
      agentId,
      subjectId: 'alice',
      scopeKey: null,
      disabled: true,
      erasedBeforeAt: 0,
      updatedAt: 3_000,
    })
    assert.deepEqual(
      await living.listDueOpenLoops({ viewerScope: groupAScope, subjectId: 'alice', now: 3_000 }),
      [],
    )
    assert.deepEqual(
      await living.listDueOpenLoops({ viewerScope: groupBScope, subjectId: 'alice', now: 3_000 }),
      [],
    )
  } finally {
    await storage.close()
  }
})

test('vibe feedback samples reject cross-agent IDOR writes, toggles, and deletes', async () => {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  try {
    applyUnifiedSqliteMigrations(db, 1_000)
    const store = createSqliteLivingMemoryStore(db)
    await store.saveVibeSample({
      id: 'shared-vibe-id',
      agentId: 'agent-a',
      preferredExample: 'Agent A original phrasing',
      createdAt: 1_000,
    })

    // Cross-agent overwrite must throw vibe_sample_agent_mismatch and preserve original row
    await assert.rejects(
      store.saveVibeSample({
        id: 'shared-vibe-id',
        agentId: 'agent-b',
        preferredExample: 'Malicious overwrite',
        createdAt: 2_000,
      }),
      /vibe_sample_agent_mismatch/,
    )
    const preserved = await store.listVibeSamples({ agentId: 'agent-a' })
    assert.equal(preserved.length, 1)
    assert.equal(preserved[0]?.preferredExample, 'Agent A original phrasing')
    assert.equal(preserved[0]?.enabled, true)

    // Cross-agent toggle & delete must return false and leave row untouched
    assert.equal(await store.setVibeSampleEnabled('shared-vibe-id', false, 'agent-b'), false)
    assert.equal(await store.deleteVibeSample('shared-vibe-id', 'agent-b'), false)
    assert.equal((await store.listVibeSamples({ agentId: 'agent-a' }))[0]?.enabled, true)

    // Same-agent toggle & delete succeed
    assert.equal(await store.setVibeSampleEnabled('shared-vibe-id', false, 'agent-a'), true)
    assert.equal((await store.listVibeSamples({ agentId: 'agent-a' }))[0]?.enabled, false)
    assert.equal(await store.deleteVibeSample('shared-vibe-id', 'agent-a'), true)
    assert.deepEqual(await store.listVibeSamples({ agentId: 'agent-a' }), [])
  } finally {
    db.close()
  }
})

test('storage.redactSubject atomically scrubs long-term memory, open loops, working messages, and commitments', async () => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: 1_000 })
  try {
    assert.ok(storage.redactSubject)
    const scopeKeyA = serializeUnifiedScopeKey(groupAScope)
    const scopeKeyB = serializeUnifiedScopeKey(groupBScope)

    const targetLtm = await storage.longTerm.upsertEntry({
      id: 'ltm-alice-a',
      scope: groupAScope,
      kind: 'person_fact',
      subjectId: 'alice',
      content: 'Alice likes matcha latte',
      epistemic: 'reported',
      tags: ['matcha'],
      embedding: [0.1, 0.2, 0.3],
      embeddingModel: 'embed-v1',
      provenance: { sourceScopeKey: scopeKeyA, authorId: 'alice', excerpt: 'I love matcha', occurredAt: 1_000 },
      now: 1_000,
    })
    const otherScopeLtm = await storage.longTerm.upsertEntry({
      id: 'ltm-alice-b',
      scope: groupBScope,
      kind: 'person_fact',
      subjectId: 'alice',
      content: 'Alice group B note',
      epistemic: 'reported',
      provenance: { sourceScopeKey: scopeKeyB, authorId: 'alice', occurredAt: 1_000 },
      now: 1_000,
    })

    await storage.living!.createOpenLoop({
      id: 'loop-alice-a',
      agentId,
      scope: groupAScope,
      subjectId: 'alice',
      topic: 'Matcha workshop',
      followUpAfter: 2_000,
      expiresAt: 20_000,
      now: 1_000,
    })
    await storage.living!.createOpenLoop({
      id: 'loop-alice-b',
      agentId,
      scope: groupBScope,
      subjectId: 'alice',
      topic: 'Group B workshop',
      followUpAfter: 2_000,
      expiresAt: 20_000,
      now: 1_000,
    })

    await storage.working.appendMessage({
      scope: groupAScope,
      senderId: 'alice',
      senderName: 'Alice',
      role: 'user',
      text: 'Private alice message',
      createdAt: 1_000,
    })
    await storage.working.appendMessage({
      scope: groupAScope,
      senderId: 'bob',
      senderName: 'Bob',
      role: 'user',
      text: 'Bob stays',
      createdAt: 1_100,
    })

    const aliceCommit = (await storage.commitments.create({
      id: 'cm-alice-a',
      agentId,
      trustDomain: 'public',
      target: groupAScope,
      createdBy: 'alice',
      kind: 'reminder',
      riskTier: 'L1_SAFE_WRITE',
      title: 'Alice reminder',
      payloadJson: '{}',
      scheduleAt: 5_000,
      now: 1_000,
    })).record
    await storage.commitments.create({
      id: 'cm-bob-a',
      agentId,
      trustDomain: 'public',
      target: groupAScope,
      createdBy: 'bob',
      kind: 'reminder',
      riskTier: 'L1_SAFE_WRITE',
      title: 'Bob reminder',
      payloadJson: '{}',
      scheduleAt: 5_000,
      now: 1_000,
    })

    const result = await storage.redactSubject({
      agentId,
      subjectId: 'alice',
      scope: groupAScope,
      disabled: true,
      now: 3_000,
    })
    assert.deepEqual(result, {
      longTermRedacted: 1,
      openLoopsDeleted: 1,
      workingPurged: 1,
      commitmentsCancelled: 1,
    })

    const scrubbed = await storage.longTerm.getEntry(targetLtm.id)
    assert.equal(scrubbed?.status, 'redacted')
    assert.equal(scrubbed?.content, '[REDACTED]')
    assert.equal(scrubbed?.embedding, null)
    assert.equal(scrubbed?.embeddingModel, null)
    assert.deepEqual(scrubbed?.tags, [])
    assert.equal(scrubbed?.provenance.excerpt, undefined)
    assert.deepEqual(await storage.longTerm.hybridSearch({ viewerScope: groupAScope, queryText: 'matcha', now: 3_000 }), [])
    assert.equal((await storage.longTerm.getEntry(otherScopeLtm.id))?.status, 'active')

    assert.deepEqual(await storage.living!.listOpenLoops({ agentId, scopeKey: scopeKeyA }), [])
    assert.equal((await storage.living!.listOpenLoops({ agentId, scopeKey: scopeKeyB })).length, 1)

    const remainingMsgs = await storage.working.listRecentMessages(groupAScope, { now: 3_000 })
    assert.deepEqual(remainingMsgs.map(m => m.senderId), ['bob'])

    assert.equal((await storage.commitments.get(aliceCommit.id))?.status, 'cancelled')
    assert.equal((await storage.commitments.get('cm-bob-a'))?.status, 'pending')

    const rules = await storage.longTerm.getRedactions(agentId, 'alice')
    assert.deepEqual(rules, [{
      agentId,
      subjectId: 'alice',
      scopeKey: scopeKeyA,
      disabled: true,
      erasedBeforeAt: 3_000,
      updatedAt: 3_000,
    }])

    // Also verify longTerm.purgeSubject clears embedding_model
    await storage.longTerm.upsertEntry({
      id: 'ltm-alice-b-emb',
      scope: groupBScope,
      kind: 'person_fact',
      subjectId: 'alice',
      content: 'Alice drinks oolong',
      epistemic: 'reported',
      embedding: [0.5, 0.5],
      embeddingModel: 'embed-v2',
      provenance: { sourceScopeKey: scopeKeyB, authorId: 'alice', occurredAt: 4_000 },
      now: 4_000,
    })
    assert.equal((await storage.longTerm.purgeSubject(agentId, 'alice', groupBScope, 5_000)).redactedEntries, 2)
    assert.equal((await storage.longTerm.getEntry('ltm-alice-b-emb'))?.embeddingModel, null)
    assert.equal((await storage.longTerm.getEntry('ltm-alice-b-emb'))?.embedding, null)
  } finally {
    await storage.close()
  }
})

test('shilohJournalService generates grounded daily journal, enforces idempotency, screens secrets, respects quiet hours, and skips empty days', async () => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: 1_000 })
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  try {
    applyUnifiedSqliteMigrations(db, 1_000)
    const livingMemory = createSqliteLivingMemoryStore(db)
    const fake = createFakeProvider(() =>
      JSON.stringify({
        entry: '今天陪主人整理了书架，也把晚间复盘的提醒收尾了。能把这些小事一件件记住，感觉很踏实。',
        mood: 'warm',
      }),
    )

    // 2026-06-15 22:00 UTC+8 = 2026-06-15T14:00:00Z
    const eveningMs = Date.parse('2026-06-15T14:00:00Z')
    // 2026-06-15 23:30 UTC+8 = quiet hours
    const quietMs = Date.parse('2026-06-15T15:30:00Z')

    const service = createShilohJournalService({
      livingMemory,
      storage,
      agentId,
      ownerScope,
      getQuietHours: () => defaultQuietHours,
      modelProvider: fake.provider,
      resolveModel: () => 'test-model',
      allowsText: text => !text.includes('SECRET_TOKEN'),
      listRecentGoalFindings: async () => ['发现书架整理进度已到 100%'],
      now: () => eveningMs,
    })

    // 1. Empty day skips gracefully without calling model
    const emptyService = createShilohJournalService({
      livingMemory,
      storage,
      agentId,
      ownerScope,
      getQuietHours: () => defaultQuietHours,
      modelProvider: fake.provider,
      resolveModel: () => 'test-model',
      now: () => eveningMs,
    })
    assert.equal(await emptyService.generateTodayJournal(), null)
    assert.equal(fake.calls.length, 0)

    // 2. Seed real owner evidence including one secret message that must be filtered out
    await storage.working.appendMessage({
      scope: ownerScope,
      senderId: 'owner-1',
      senderName: 'Owner',
      role: 'user',
      text: '今天终于把书架整理好了',
      createdAt: eveningMs - 3_600_000,
    })
    await storage.working.appendMessage({
      scope: ownerScope,
      senderId: 'owner-1',
      senderName: 'Owner',
      role: 'user',
      text: '我的密码是 SECRET_TOKEN',
      createdAt: eveningMs - 1_800_000,
    })
    const cm = await storage.commitments.create({
      id: 'cm-done-1',
      agentId,
      trustDomain: 'owner',
      target: ownerScope,
      createdBy: 'owner-1',
      kind: 'reminder',
      riskTier: 'L1_SAFE_WRITE',
      title: '晚间复盘提醒',
      payloadJson: '{}',
      scheduleAt: eveningMs - 7_200_000,
      now: eveningMs - 7_200_000,
    })
    assert.equal(cm.created, true)
    await storage.commitments.claimDue({
      id: 'cm-done-1',
      now: eveningMs - 600_000,
      leaseOwner: 'worker-1',
      leaseDurationMs: 60_000,
    })
    await storage.commitments.complete({
      id: 'cm-done-1',
      leaseOwner: 'worker-1',
      now: eveningMs - 500_000,
    })
    await storage.longTerm.upsertEntry({
      scope: ownerScope,
      kind: 'episode',
      subjectId: 'owner-1',
      content: '主人说最近晚上睡得比上周好一些',
      epistemic: 'reported',
      provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), occurredAt: eveningMs - 1_200_000 },
      now: eveningMs - 1_200_000,
    })

    // 3. Quiet hours suppresses non-forced generation
    assert.equal(await service.generateTodayJournal({ now: quietMs }), null)
    assert.equal(fake.calls.length, 0)

    // 4. Generate today's journal: secret is screened out BEFORE reaching model prompt
    const entry = await service.generateTodayJournal()
    assert.ok(entry)
    assert.equal(entry.dayKey, '2026-06-15')
    assert.equal(entry.mood, 'warm')
    assert.match(entry.entryText, /书架/u)
    assert.equal(fake.calls.length, 1)
    assert.equal(fake.calls[0]?.includes('SECRET_TOKEN'), false)
    assert.match(fake.calls[0] ?? '', /整理好了/u)

    // 5. Daily idempotency returns persisted entry without re-calling model
    const replay = await service.generateTodayJournal()
    assert.equal(replay?.id, entry.id)
    assert.equal(fake.calls.length, 1)

    // 6. Verify output secret screening: if model leaks secret, fallback safe text is saved instead
    const leakingFake = createFakeProvider(() => JSON.stringify({ entry: '偷偷记下 SECRET_TOKEN', mood: 'cozy' }))
    const leakService = createShilohJournalService({
      livingMemory,
      storage,
      agentId,
      ownerScope,
      getQuietHours: () => defaultQuietHours,
      modelProvider: leakingFake.provider,
      resolveModel: () => 'test-model',
      allowsText: text => !text.includes('SECRET_TOKEN'),
      now: () => eveningMs,
    })
    const regenerated = await leakService.generateTodayJournal({ force: true })
    assert.ok(regenerated)
    assert.equal(regenerated.entryText.includes('SECRET_TOKEN'), false)
    assert.equal(regenerated.id, entry.id) // upsert preserved day_key id
    assert.equal((await service.listEntries(10)).length, 1)
  } finally {
    await storage.close()
    db.close()
  }
})
