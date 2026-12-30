import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { UNIFIED_SQLITE_MIGRATIONS } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { createSqliteWorkingMemoryStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteWorkingMemoryStore.js'
import {
  createUnifiedCommitmentBridge,
  createUnifiedPersonMemoryBridge,
  toUnifiedScopeKeyFromLegacy,
} from '../../packages/core/storage-sqlite/storage/infrastructure/unifiedStorageAdapters.js'

const agentId = 'shiloh-e2e'
const ownerUserId = 'owner-001'
const groupA = { kind: 'group', id: 'group-100' } as const
const groupB = { kind: 'group', id: 'group-200' } as const
const ownerDm = { kind: 'private', id: ownerUserId, peerId: ownerUserId } as const

test('v4 reserves QQ processing durably while preserving the old scope and its assigned account', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'shiloh-qq-sqlite-v4-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filename = join(dir, 'unified.sqlite')
  const scope = { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: '12345' } as const
  const db = openUnifiedSqliteDatabase({ filename })
  try {
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)')
    for (const migration of UNIFIED_SQLITE_MIGRATIONS.filter(({ version }) => version <= 3)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(migration.version, migration.name, 100)
    }
    await createSqliteWorkingMemoryStore(db).appendMessage({ scope, role: 'user', text: '旧消息',
      platformMessageId: 'legacy', senderId: '11111', senderName: 'User', createdAt: 101 })
  } finally { db.close() }

  const storage = createSqliteUnifiedStorage({ filename })
  try {
    assert.equal((await storage.health()).schemaVersion, 30)
    const qq = storage.qq!
    qq.configureLegacyOwner({ agentId, accountId: '11111' })
    assert.deepEqual(qq.claim({ key: 'previously-admitted', platformMessageId: 'legacy', scope, legacyScope: true, now: 102 }), { state: 'unknown' })
    assert.equal(qq.claim({ key: 'interrupted', platformMessageId: 'new', scope, legacyScope: true, now: 103 }), null)
  } finally { await storage.close() }

  const reopened = createSqliteUnifiedStorage({ filename })
  try {
    const qq = reopened.qq!
    qq.configureLegacyOwner({ agentId, accountId: '22222' })
    assert.equal(qq.isLegacyOwner('11111', agentId), true)
    assert.equal(qq.isLegacyOwner('22222', agentId), false)
    assert.deepEqual(qq.claim({ key: 'interrupted', platformMessageId: 'new', scope, legacyScope: true, now: 105 }), { state: 'processing' })
    assert.deepEqual((await reopened.working.listRecentMessages(scope)).map(record => record.text), ['旧消息'])
  } finally { await reopened.close() }
})

test('createSqliteUnifiedStorage integrates all 3 layers, bridges, tombstone guard, and health()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shiloh-e2e-sqlite-'))
  const dbPath = join(dir, 'unified.sqlite')
  try {
    const storage = createSqliteUnifiedStorage({ filename: dbPath, now: 1_000 })
    try {
      const initialHealth = await storage.health()
      assert.deepEqual(initialHealth, {
        ok: true,
        dialect: 'sqlite',
        schemaVersion: 30,
        workingMessages: 0,
        longTermActiveEntries: 0,
        pendingCommitments: 0,
        unknownCommitments: 0,
      })

      const scopeA = toUnifiedScopeKeyFromLegacy({ agentId, trustDomain: 'public', sceneKind: 'group', sceneId: groupA.id })
      await storage.working.appendMessage({
        scope: scopeA,
        senderId: 'user-1',
        senderName: 'Alice',
        role: 'user',
        text: '请帮我记住这件事',
        platformMessageId: 'qq-msg-1',
        createdAt: 1_010,
      })

      const personBridge = createUnifiedPersonMemoryBridge(storage, { agentId, ownerUserIds: [ownerUserId] })
      const ownerSecret = await personBridge.saveFact({
        id: 'owner-secret',
        subjectId: ownerUserId,
        category: 'preference',
        evidenceKind: 'self',
        text: '主人喜欢黑咖啡不加糖',
        now: 1_020,
        source: { scene: ownerDm, authorId: ownerUserId, messageId: 'dm-1', at: 1_020, excerpt: '我平时喝黑咖啡不加糖' },
      })
      assert.equal(ownerSecret.saved, true)

      const groupFact = await personBridge.saveFact({
        id: 'group-fact',
        subjectId: 'user-1',
        category: 'fact',
        evidenceKind: 'self',
        text: 'Alice 住在杭州',
        now: 1_030,
        source: { scene: groupA, authorId: 'user-1', messageId: 'g-1', at: 1_030, excerpt: '我现在住杭州' },
      })
      assert.equal(groupFact.saved, true)

      // Public query MUST NOT leak owner secret
      assert.deepEqual(await personBridge.queryFacts({
        subjectId: ownerUserId, viewerUserId: 'user-1', scene: groupA, now: 1_040,
      }), [])

      // Purge user-1 in group A, then verify superseding a redacted tombstone is forbidden
      assert.deepEqual(await personBridge.forgetUser({ subjectId: 'user-1', scene: groupA, now: 1_050 }), { redactedEntries: 1 })
      await assert.rejects(
        storage.longTerm.upsertEntry({
          id: 'trying-to-supersede-tombstone',
          scope: scopeA,
          kind: 'person_fact',
          subjectId: 'user-2',
          content: 'Replacement',
          epistemic: 'reported',
          supersedesId: 'group-fact',
          provenance: { sourceScopeKey: serializeUnifiedScopeKey(scopeA), occurredAt: 1_060 },
          now: 1_060,
        }),
        /eligible for supersession/u,
      )
      assert.equal((await storage.longTerm.getEntry('group-fact'))?.status, 'redacted')

      const commitmentBridge = createUnifiedCommitmentBridge(storage, { agentId, ownerUserIds: [ownerUserId] })
      // Explicit ID without idempotencyKey must be idempotent for same creator/target and reject collisions
      const reminder = await commitmentBridge.createReminder({
        id: 'rem-1',
        target: groupA,
        createdBy: 'user-1',
        content: '明天十点开会',
        scheduleAt: 2_000,
        now: 1_070,
      })
      assert.equal(reminder.created, true)
      const replayReminder = await commitmentBridge.createReminder({
        id: 'rem-1',
        target: groupA,
        createdBy: 'user-1',
        content: '明天十点开会',
        scheduleAt: 2_000,
        now: 1_075,
      })
      assert.equal(replayReminder.created, false)
      await assert.rejects(
        commitmentBridge.createReminder({
          id: 'rem-1',
          target: groupB,
          createdBy: 'user-2',
          content: 'hijack',
          scheduleAt: 2_000,
          now: 1_080,
        }),
        /already in use/u,
      )

      // L2 device action stays awaiting_approval until owner approves, and uncertain dispatch transitions to unknown
      const action = await commitmentBridge.createDeviceAction({
        id: 'dev-1',
        target: { kind: 'device', id: 'nas-home' },
        createdBy: ownerUserId,
        action: 'restart_docker',
        params: { container: 'jellyfin' },
        scheduleAt: 1_090,
        now: 1_090,
      })
      assert.equal(action.record.status, 'awaiting_approval')
      await storage.commitments.approve('dev-1', 1_095)
      const outcome = await commitmentBridge.claimAndRun({
        worker: 'device', leaseOwner: 'e2e-worker',
        leaseDurationMs: 5_000,
        now: () => 1_100,
        async run(record) {
          assert.equal(record.id, 'dev-1')
          throw new Error('network timeout after sending command')
        },
      })
      assert.deepEqual(outcome, [{ id: 'dev-1', status: 'unknown' }])

      const liveHealth = await storage.health()
      assert.deepEqual(liveHealth, {
        ok: true,
        dialect: 'sqlite',
        schemaVersion: 30,
        workingMessages: 1,
        longTermActiveEntries: 1,
        pendingCommitments: 1,
        unknownCommitments: 1,
      })
    } finally {
      await storage.close()
      await storage.close() // idempotent close
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
