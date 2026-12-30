import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import {
  createSqliteLivingMemoryStore,
  formatVibeSamplesForPrompt,
} from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteLivingMemoryStore.js'
import {
  applyUnifiedSqliteMigrations,
  getUnifiedSqliteSchemaVersion,
  UNIFIED_SQLITE_MIGRATIONS,
} from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { statedVibePreferences } from '../../packages/core/butler/memory/domain/livingMemoryExtraction.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'shiloh-living-test'
const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' }
const ownerDeviceScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'device', scopeId: 'phone-1' }
const groupAScope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'group-a' }
const groupBScope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'group-b' }

test('schema v28 migrates cleanly from v1 and drops legacy shiloh_journal_entries and open_loops', () => {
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
    assert.equal(upgraded, 30)
    assert.equal(getUnifiedSqliteSchemaVersion(db), 30)

    // Re-applying is idempotent
    assert.equal(applyUnifiedSqliteMigrations(db, 300), 30)

    const tables = (db.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
        'open_loops', 'shiloh_inner_state', 'shiloh_journal_entries', 'vibe_feedback_samples'
      ) ORDER BY name
    `).all() as { name: string }[]).map(row => row.name)
    assert.deepEqual(tables, ['shiloh_inner_state', 'vibe_feedback_samples'])
  } finally {
    db.close()
  }

  // Upgrade path for an old database that already created shiloh_journal_entries and open_loops at v6
  const legacyDb = openUnifiedSqliteDatabase({ filename: ':memory:' })
  try {
    legacyDb.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
      CREATE TABLE shiloh_journal_entries (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        day_key TEXT NOT NULL,
        entry_text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_journal_agent_day ON shiloh_journal_entries (agent_id, day_key DESC);
      CREATE TABLE open_loops (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        trust_domain TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        context_excerpt TEXT NOT NULL DEFAULT '',
        follow_up_after INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        source_message_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX idx_open_loops_due ON open_loops (agent_id, scope_key, subject_id, status, follow_up_after);
      CREATE INDEX idx_open_loops_expires ON open_loops (status, expires_at);
    `)
    const pre27 = UNIFIED_SQLITE_MIGRATIONS.filter(m => m.version < 27)
    for (const migration of pre27) {
      legacyDb.exec(migration.sql)
      legacyDb.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, 100)
    }
    assert.equal(applyUnifiedSqliteMigrations(legacyDb, 200), 30)
    assert.equal(legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'shiloh_journal_entries'").get(), undefined)
    assert.equal(legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_journal_agent_day'").get(), undefined)
    assert.equal(legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'open_loops'").get(), undefined)
    assert.equal(legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_open_loops_due'").get(), undefined)
    assert.equal(legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_open_loops_expires'").get(), undefined)
  } finally {
    legacyDb.close()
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
    assert.equal(await left.getEnergyMoodState(agentId), null)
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
      right.updateEnergyMoodState(agentId, 220, current => ({ ...current, energy: 63 })),
    ])
    await assert.rejects(left.updateInnerState(agentId, 230, current => ({ ...current, agentId: 'other' })), /agentId/)
    await assert.rejects(left.upsertInnerState({ ...state, energy: Infinity }), /energy/)
    await left.upsertInnerState({ ...state, agentId: 'other', energy: 0 })
    await Promise.all([first.close(), second.close()])
    const reopened = createSqliteUnifiedStorage({ filename })
    try {
      assert.deepEqual(await reopened.living!.getInnerState(agentId), {
        ...state, energy: 63, dailyWakeCount: 2, updatedAt: 220,
      })
      assert.deepEqual(await reopened.living!.getEnergyMoodState(agentId), { agentId, energy: 63, mood, updatedAt: 220 })
      assert.equal((await reopened.living!.getEnergyMoodState('other'))?.energy, 0)
    } finally {
      await reopened.close()
    }
  } finally {
    await Promise.all([first.close(), second.close()])
    await rm(dir, { recursive: true, force: true })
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

test('fallback vibe extraction requires durable feedback', async () => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:' })
  try {
    const source = async (text: string) => (await storage.working.appendMessage({
      scope: ownerScope, senderId: 'owner', senderName: 'Owner', role: 'user', text, createdAt: 1,
    })).record
    const once = await source('这次别这么客气，直接说')
    const separate = await source('以后再谈。别这么客气。')
    const recurring = await source('以后别这么客气，直接说')
    const results = statedVibePreferences(undefined, [once, separate, recurring])
    assert.deepEqual(results.map(item => item.source.id), [recurring.id])
  } finally {
    await storage.close()
  }
})

test('vibe sample capacity includes disabled records and evicts the oldest automatic sample', async () => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:' })
  try {
    const store = storage.living!
    const sample = (id: string, at: number) => ({ id, agentId, preferredExample: `表达 ${id}`, createdAt: at })
    for (const [id, at] of [['old', 1], ['new', 2]] as const) {
      await storage.working.appendMessage({
        id, scope: ownerScope, senderId: 'owner', senderName: 'Owner', role: 'user', text: '以后用这个语气', createdAt: at,
      })
      await store.saveVibeSample({ ...sample(id + '-vibe', at), scopeKind: 'owner', sourceMessageId: id, enabled: false })
    }
    for (let index = 0; index < 48; index++) await store.saveVibeSample({ ...sample(String(index), 3), enabled: false })
    const original = await store.saveVibeSample({ ...sample('duplicate', 3), preferredExample: ' 表达 ０！ ' })
    assert.equal(original.id, '0')
    await store.saveVibeSample(sample('manual-49', 4))
    const retained = await store.listVibeSamples({ agentId, limit: 100 })
    assert.equal(retained.length, 50)
    assert.equal(retained.some(item => item.id === 'old-vibe'), false)
    assert.equal(retained.some(item => item.id === 'new-vibe'), true)
    await assert.rejects(store.saveVibeSample({ ...sample('new-vibe', 5), scopeKind: 'group' }), /vibe_sample_scope_invalid/u)
    const edited = await store.saveVibeSample({ ...sample('new-vibe', 5), note: '编辑' })
    assert.equal(edited.sourceMessageId, 'new')
    await store.saveVibeSample(sample('manual-50', 5))
    await assert.rejects(store.saveVibeSample(sample('manual-51', 6)), /vibe_sample_capacity/u)
    assert.equal((await store.listVibeSamples({ agentId, limit: 100 })).length, 50)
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
      openLoopsDeleted: 0,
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
