import assert from 'node:assert/strict'
import test from 'node:test'

import type { ModelStreamChunk, StreamingModelProvider } from '../../src/contracts/agentKernel.js'
import type { JarvisQuietHoursSettings } from '../../src/contracts/jarvisSettings.js'
import type { UnifiedScopeKey } from '../../src/contracts/unifiedStorage.js'
import { createShilohJournalService } from '../../src/modules/memory/infrastructure/shilohJournalService.js'
import { serializeUnifiedScopeKey } from '../../src/modules/storage/domain/unifiedStorageDomain.js'
import { openUnifiedSqliteDatabase } from '../../src/modules/storage/infrastructure/sqliteDatabase.js'
import {
  createSqliteLivingMemoryStore,
  formatDueOpenLoopPrompt,
  formatVibeSamplesForPrompt,
} from '../../src/modules/storage/infrastructure/sqliteLivingMemoryStore.js'
import {
  applyUnifiedSqliteMigrations,
  getUnifiedSqliteSchemaVersion,
  UNIFIED_SQLITE_MIGRATIONS,
} from '../../src/modules/storage/infrastructure/sqliteMigrations.js'
import { createSqliteUnifiedStorage } from '../../src/modules/storage/infrastructure/sqliteUnifiedStorage.js'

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

test('schema v6 migrates cleanly from v1 through v6 on in-memory SQLite', () => {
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
    assert.equal(upgraded, 6)
    assert.equal(getUnifiedSqliteSchemaVersion(db), 6)

    // Re-applying is idempotent
    assert.equal(applyUnifiedSqliteMigrations(db, 300), 6)

    const tables = (db.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
        'open_loops', 'shiloh_journal_entries', 'vibe_feedback_samples'
      ) ORDER BY name
    `).all() as { name: string }[]).map(row => row.name)
    assert.deepEqual(tables, ['open_loops', 'shiloh_journal_entries', 'vibe_feedback_samples'])
  } finally {
    db.close()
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
