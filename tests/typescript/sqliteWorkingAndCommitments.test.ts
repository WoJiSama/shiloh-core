import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'

import type { CommitmentCreateInput, UnifiedScopeKey, WorkingMessageInput } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteCommitmentStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteCommitmentStore.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { createSqliteWorkingMemoryStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteWorkingMemoryStore.js'

const groupA: UnifiedScopeKey = { trustDomain: 'public', agentId: 'shiloh', scopeKind: 'group', scopeId: 'group-a' }
const groupB: UnifiedScopeKey = { ...groupA, scopeId: 'group-b' }
const otherAgent: UnifiedScopeKey = { ...groupA, agentId: 'other' }
const owner: UnifiedScopeKey = { ...groupA, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'owner' }
const privateChat: UnifiedScopeKey = { ...groupA, scopeKind: 'private', scopeId: 'alice:private' }
const device: UnifiedScopeKey = { ...owner, scopeKind: 'device', scopeId: 'desktop/1' }

const proof = '0123456789abcdef'.repeat(4)
const claimOptions = { now: 100, leaseOwner: 'worker-1', leaseDurationMs: 20 }

function memoryDatabase(t: TestContext) {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  t.after(() => db.close())
  applyUnifiedSqliteMigrations(db, 0)
  return db
}

function message(scope: UnifiedScopeKey, overrides: Partial<WorkingMessageInput> = {}): WorkingMessageInput {
  return { scope, senderId: 'alice', senderName: 'Alice', role: 'user', text: 'Hello', createdAt: 100, ...overrides }
}

function commitment(target: UnifiedScopeKey, overrides: Partial<CommitmentCreateInput> = {}): CommitmentCreateInput {
  return {
    target, agentId: target.agentId, trustDomain: target.trustDomain, createdBy: 'alice',
    kind: 'reminder', riskTier: 'L1_SAFE_WRITE', title: 'Reminder', payloadJson: '{"text":"Hello"}',
    scheduleAt: 100, now: 50, ...overrides,
  }
}

test('working memory deduplicates by scope and platform ID without consuming a sequence', async t => {
  const store = createSqliteWorkingMemoryStore(memoryDatabase(t))
  const untrimmed = { ...groupA, agentId: ' shiloh ', scopeId: ' group-a ' }
  const first = await store.appendMessage(message(untrimmed, {
    id: 'first', platformMessageId: '', attachmentsJson: '[{"type":"image"}]', replyToMessageId: 'previous',
  }))
  assert.deepEqual(first, {
    inserted: true,
    record: {
      id: 'first', scopeKey: serializeUnifiedScopeKey(groupA), scope: groupA, seq: 1,
      senderId: 'alice', senderName: 'Alice', role: 'user', text: 'Hello',
      attachmentsJson: '[{"type":"image"}]', platformMessageId: '', replyToMessageId: 'previous',
      createdAt: 100, recalledAt: null, expiresAt: null,
    },
  })
  assert.deepEqual(await store.appendMessage(message(groupA, {
    id: 'duplicate', platformMessageId: '', text: 'Changed', createdAt: 200,
  })), { inserted: false, record: first.record })
  assert.deepEqual(await store.getSession(groupA), {
    scopeKey: first.record.scopeKey, scope: groupA, activeSummary: '', summaryThroughSeq: 0,
    lastSeq: 1, metadataJson: '{}', version: 1, createdAt: 100, updatedAt: 100,
  })

  const otherScope = await store.appendMessage(message(groupB, { platformMessageId: '' }))
  assert.equal(otherScope.inserted, true)
  assert.equal(otherScope.record.seq, 1)
  assert.deepEqual(otherScope.record.scope, groupB)
  const second = await store.appendMessage(message(groupA, { createdAt: 300 }))
  assert.equal(second.record.seq, 2)
  assert.match(second.record.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
  assert.equal(second.record.platformMessageId, null)
  assert.equal((await store.getSession(groupA))?.updatedAt, 300)
  await assert.rejects(store.appendMessage(message({ ...groupA, scopeKind: 'device' })), /Public trustDomain/)
})

test('a failed message insert rolls back both sequence allocation and session creation', async t => {
  const store = createSqliteWorkingMemoryStore(memoryDatabase(t))
  await store.appendMessage(message(groupA, { id: 'existing' }))
  await assert.rejects(store.appendMessage(message(groupA, { id: 'existing', createdAt: 200 })), /UNIQUE constraint/)
  await assert.rejects(store.appendMessage(message(groupB, { id: 'existing' })), /UNIQUE constraint/)
  assert.equal(await store.getSession(groupB), null)
  assert.equal((await store.getSession(groupA))?.updatedAt, 100)
  assert.equal((await store.appendMessage(message(groupA))).record.seq, 2)
})

test('working history preserves the first recall and paginates visible messages in sequence order', async t => {
  const store = createSqliteWorkingMemoryStore(memoryDatabase(t))
  await store.appendMessage(message(groupA, { expiresAt: 100 }))
  await store.appendMessage(message(groupA, { platformMessageId: 'recalled' }))
  await store.appendMessage(message(groupA, { expiresAt: 101 }))
  await store.appendMessage(message(groupA))
  await store.appendMessage(message(groupA, { expiresAt: 99 }))
  await store.appendMessage(message(groupA))
  await store.appendMessage(message(groupB, { platformMessageId: 'recalled' }))

  assert.equal(await store.markRecalled(groupA, 'missing', 120), false)
  assert.equal(await store.markRecalled(groupA, 'recalled', 120), true)
  assert.equal(await store.markRecalled(groupA, 'recalled', 121), false)
  assert.equal((await store.listRecentMessages(groupB))[0]?.recalledAt, null)
  assert.deepEqual((await store.listRecentMessages(groupA)).map(row => row.seq), [1, 3, 4, 5, 6])

  const latest = await store.listRecentMessages(groupA, { now: 100, limit: 2 })
  assert.deepEqual(latest.map(row => row.seq), [4, 6])
  const older = await store.listRecentMessages(groupA, { now: 100, limit: 2, beforeSeq: 4 })
  assert.deepEqual(older.map(row => row.seq), [3])
  const newer = await store.listRecentMessages(groupA, { now: 100, limit: 2, afterSeq: 1 })
  assert.deepEqual(newer.map(row => row.seq), [3, 4])
  const between = await store.listRecentMessages(groupA, { now: 100, limit: 1, afterSeq: 1, beforeSeq: 6 })
  assert.deepEqual(between.map(row => row.seq), [4])
  const withRecalls = await store.listRecentMessages(groupA, { now: 100, includeRecalled: true })
  assert.deepEqual(withRecalls.map(row => [row.seq, row.recalledAt]), [[2, 120], [3, null], [4, null], [6, null]])
  assert.deepEqual((await store.listRecentMessages(groupA, { limit: 0 })).map(row => row.seq), [6])
  assert.deepEqual(await store.listRecentMessages(groupA, { beforeSeq: 0 }), [])

  assert.deepEqual(await store.pruneExpired(100), { deletedMessages: 2 })
  assert.deepEqual(await store.pruneExpired(101), { deletedMessages: 1 })
  assert.deepEqual(await store.pruneExpired(101), { deletedMessages: 0 })
  assert.deepEqual((await store.listRecentMessages(groupA)).map(row => row.seq), [4, 6])
  assert.equal((await store.getSession(groupA))?.lastSeq, 6)
})

test('working history defaults to 30 messages and caps each page at 500', async t => {
  const store = createSqliteWorkingMemoryStore(memoryDatabase(t))
  for (let index = 0; index < 502; index++) await store.appendMessage(message(groupA))

  const recent = await store.listRecentMessages(groupA)
  assert.deepEqual(recent.map(row => row.seq), Array.from({ length: 30 }, (_, i) => i + 473))
  const capped = await store.listRecentMessages(groupA, { limit: 1000 })
  assert.deepEqual(capped.map(row => row.seq), Array.from({ length: 500 }, (_, i) => i + 3))
})

test('summary CAS handles session creation, stale versions and concurrent saves', async t => {
  const store = createSqliteWorkingMemoryStore(memoryDatabase(t))
  const initial = { scope: groupA, activeSummary: 'Initial', summaryThroughSeq: 0, now: 50 }
  const conflict = { ok: false, reason: 'version_conflict' }
  assert.equal(await store.getSession(groupA), null)
  assert.deepEqual(await store.saveSummary({ ...initial, expectedVersion: 1 }), conflict)

  const created = await store.saveSummary({ ...initial, expectedVersion: 0, metadataJson: '{"source":"import"}' })
  assert.deepEqual(created, {
    ok: true,
    session: {
      scope: groupA, scopeKey: serializeUnifiedScopeKey(groupA), activeSummary: 'Initial', summaryThroughSeq: 0,
      lastSeq: 0, metadataJson: '{"source":"import"}', version: 1, createdAt: 50, updatedAt: 50,
    },
  })
  assert.deepEqual(await store.saveSummary({ ...initial, expectedVersion: 0 }), conflict)
  assert.equal((await store.appendMessage(message(groupA))).record.seq, 1)
  assert.equal((await store.getSession(groupA))?.version, 1)

  const update = { ...initial, activeSummary: 'First message', summaryThroughSeq: 1, expectedVersion: 1, now: 110 }
  const [winner, loser] = await Promise.all([
    store.saveSummary(update),
    store.saveSummary({ ...update, activeSummary: 'Stale draft', metadataJson: '{"stale":true}' }),
  ])
  assert.ok(winner.ok)
  assert.equal(winner.session.version, 2)
  assert.equal(winner.session.summaryThroughSeq, 1)
  assert.equal(winner.session.lastSeq, 1)
  assert.equal(winner.session.metadataJson, '{"source":"import"}')
  assert.deepEqual(loser, conflict)
  assert.deepEqual(await store.getSession(groupA), winner.session)
  const metadataUpdate = await store.saveSummary({ ...update, expectedVersion: 2, metadataJson: '{"source":"updated"}' })
  assert.ok(metadataUpdate.ok)
  assert.equal(metadataUpdate.session.metadataJson, '{"source":"updated"}')
  assert.equal(metadataUpdate.session.version, 3)
})

test('working memory subject purges honor agent and scope and scope purge returns both counts', async t => {
  const store = createSqliteWorkingMemoryStore(memoryDatabase(t))
  await store.appendMessage(message(groupA, { id: 'alice-a' }))
  await store.appendMessage(message(groupA, { id: 'bob-a', senderId: 'bob' }))
  await store.appendMessage(message(groupB, { id: 'alice-b' }))
  await store.appendMessage(message(groupB, { id: 'bob-b', senderId: 'bob' }))
  await store.appendMessage(message(otherAgent, { id: 'alice-other' }))

  assert.deepEqual(await store.purgeSubject('shiloh', 'alice', groupA), { deletedMessages: 1 })
  assert.deepEqual((await store.listRecentMessages(groupA)).map(row => row.id), ['bob-a'])
  assert.deepEqual((await store.listRecentMessages(groupB)).map(row => row.id), ['alice-b', 'bob-b'])
  assert.deepEqual(await store.purgeSubject('shiloh', 'alice'), { deletedMessages: 1 })
  assert.deepEqual(await store.purgeSubject('shiloh', 'alice'), { deletedMessages: 0 })
  assert.equal((await store.getSession(groupA))?.lastSeq, 2)
  assert.deepEqual((await store.listRecentMessages(otherAgent)).map(row => row.id), ['alice-other'])

  assert.deepEqual(await store.purgeScope(groupA), { deletedMessages: 1, deletedSessions: 1 })
  assert.deepEqual(await store.purgeScope(groupA), { deletedMessages: 0, deletedSessions: 0 })
  assert.equal(await store.getSession(groupA), null)
  assert.deepEqual(await store.listRecentMessages(groupA), [])
  assert.deepEqual((await store.listRecentMessages(groupB)).map(row => row.id), ['bob-b'])
})

test('file-backed WAL preserves working memory and dispatch state across reopen', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'shiloh-unified-storage-'))
  const filename = join(directory, 'unified.sqlite')
  try {
    const db = openUnifiedSqliteDatabase({ filename })
    try {
      applyUnifiedSqliteMigrations(db, 0)
      assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
      const working = createSqliteWorkingMemoryStore(db)
      const commitments = createSqliteCommitmentStore(db)
      await working.appendMessage(message(device, { id: 'durable', platformMessageId: 'platform' }))
      await working.markRecalled(device, 'platform', 101)
      const saved = await working.saveSummary({
        scope: device, activeSummary: 'Persisted', summaryThroughSeq: 1, expectedVersion: 1, now: 102,
      })
      assert.ok(saved.ok)
      await commitments.create(commitment(device, { id: 'dispatch' }))
      await commitments.claimDue(claimOptions)
      assert.ok(await commitments.beginExecution({
        id: 'dispatch', leaseOwner: claimOptions.leaseOwner, preDispatchProofSha256: proof, now: 101,
      }))
    } finally {
      db.close()
    }

    const reopened = openUnifiedSqliteDatabase({ filename })
    try {
      assert.equal(applyUnifiedSqliteMigrations(reopened, 1), 30)
      assert.equal(reopened.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
      const working = createSqliteWorkingMemoryStore(reopened)
      const commitments = createSqliteCommitmentStore(reopened)
      const duplicate = await working.appendMessage(message(device, { platformMessageId: 'platform', createdAt: 200 }))
      assert.equal(duplicate.inserted, false)
      assert.equal(duplicate.record.id, 'durable')
      assert.equal(duplicate.record.recalledAt, 101)
      const session = await working.getSession(device)
      assert.equal(session?.activeSummary, 'Persisted')
      assert.equal(session?.summaryThroughSeq, 1)
      assert.equal(session?.lastSeq, 1)
      assert.equal(session?.version, 2)
      assert.equal((await working.appendMessage(message(device, { createdAt: 201 }))).record.seq, 2)

      const recovered = await commitments.get('dispatch')
      assert.equal(recovered?.status, 'executing')
      assert.equal(recovered?.preDispatchProofSha256, proof)
      assert.deepEqual(await commitments.reapExpiredLeases(121), { requeued: 0, markedUnknown: 1 })
      assert.deepEqual(await commitments.claimDue({ ...claimOptions, now: 122 }), [])
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('commitments persist owner, private, group and device targets and support combined list filters', async t => {
  const store = createSqliteCommitmentStore(memoryDatabase(t))
  const inputs = [
    commitment(owner, { id: 'owner' }),
    commitment(privateChat, { id: 'private', scheduleAt: 80, now: 40, riskTier: 'L0_READ' }),
    commitment(groupA, { id: 'group', scheduleAt: 90, now: 20 }),
    commitment(device, { id: 'device', scheduleAt: 80, now: 30, maxAttempts: 5 }),
    commitment(groupA, { id: 'other-creator', scheduleAt: 90, now: 10, createdBy: 'bob' }),
    commitment(otherAgent, { id: 'other-agent', scheduleAt: 110 }),
  ]
  for (const input of inputs) {
    const { record, created } = await store.create(input)
    assert.equal(created, true)
    assert.deepEqual(record.target, input.target)
    assert.equal(record.targetScopeKey, serializeUnifiedScopeKey(input.target))
    assert.equal(record.trustDomain, input.trustDomain)
    assert.equal(record.status, 'pending')
    assert.equal(record.version, 1)
    assert.equal(record.attempts, 0)
    assert.equal(record.maxAttempts, input.maxAttempts ?? 3)
    assert.equal(record.payloadJson, input.payloadJson)
    assert.deepEqual(await store.get(record.id), record)
  }
  assert.equal(await store.get('missing'), null)
  assert.deepEqual((await store.list()).map(row => row.id), ['device', 'private', 'other-creator', 'group', 'owner', 'other-agent'])
  assert.deepEqual((await store.list({ agentId: 'shiloh', limit: 2 })).map(row => row.id), ['device', 'private'])
  assert.deepEqual((await store.list({
    agentId: 'shiloh', target: groupA, createdBy: 'alice', statuses: ['awaiting_approval', 'pending'], limit: 5,
  })).map(row => row.id), ['group'])
  assert.deepEqual((await store.list({ target: privateChat })).map(row => row.id), ['private'])
  assert.deepEqual((await store.list({ target: device })).map(row => row.id), ['device'])
  assert.deepEqual(await store.list({ statuses: [] }), [])
  assert.deepEqual(await store.list({ limit: 0 }), [])
  await assert.rejects(store.create(commitment(device, { trustDomain: 'public' })), /trustDomain must match/)
  await assert.rejects(store.create(commitment({ ...device, trustDomain: 'public' })), /Public trustDomain/)
})

test('commitment idempotency is per agent and an omitted key permits distinct commitments', async t => {
  const store = createSqliteCommitmentStore(memoryDatabase(t))
  const original = await store.create(commitment(owner, { idempotencyKey: '', title: 'Original' }))
  assert.equal(original.created, true)
  assert.match(original.record.id, /^[0-9a-f-]{36}$/)
  await assert.rejects(store.create(commitment(device, { idempotencyKey: '', title: 'Replacement' })), /another scope/u)
  assert.deepEqual(await store.create(commitment(owner, { idempotencyKey: '', title: 'Replacement' })), {
    record: original.record, created: false,
  })
  const differentAgent = await store.create(commitment(otherAgent, { idempotencyKey: '' }))
  assert.equal(differentAgent.created, true)
  assert.notEqual(differentAgent.record.id, original.record.id)
  assert.equal((await store.create(commitment(owner))).created, true)
  assert.equal((await store.create(commitment(owner))).created, true)
  assert.equal((await store.list()).length, 4)
})

test('L2 commitments require approval and rejection leaves a cancelled record', async t => {
  const store = createSqliteCommitmentStore(memoryDatabase(t))
  const approved = await store.create(commitment(privateChat, { id: 'approved', riskTier: 'L2_CONFIRM_REQUIRED' }))
  const rejected = await store.create(commitment(device, { id: 'rejected', riskTier: 'L2_CONFIRM_REQUIRED' }))
  assert.equal(approved.record.status, 'awaiting_approval')
  assert.equal(rejected.record.status, 'awaiting_approval')
  assert.deepEqual(await store.claimDue(claimOptions), [])
  assert.equal((await store.get('approved'))?.attempts, 0)

  const cancelled = await store.reject('rejected', 'Declined by owner', 101)
  assert.equal(cancelled?.status, 'cancelled')
  assert.equal(cancelled?.failureReason, 'Declined by owner')
  assert.equal(await store.approve('rejected', 102), null)
  assert.equal(await store.reject('rejected', 'Duplicate rejection', 102), null)
  assert.deepEqual(await store.get('rejected'), cancelled)
  assert.equal((await store.approve('approved', 102))?.status, 'pending')
  assert.equal(await store.approve('approved', 102), null)
  assert.equal(await store.reject('approved', 'Already approved', 102), null)
  assert.deepEqual((await store.claimDue({ ...claimOptions, now: 103 })).map(row => row.id), ['approved'])
})

test('claims honor due time and agent, default to 20 and cap each batch at 100', async t => {
  const store = createSqliteCommitmentStore(memoryDatabase(t))
  for (let i = 124; i >= 0; i--) {
    await store.create(commitment(groupA, { id: `due-${i}`, scheduleAt: i }))
  }
  await store.create(commitment(otherAgent, { id: 'other', scheduleAt: 0 }))
  await store.create(commitment(groupA, { id: 'future', scheduleAt: 201 }))

  const options = { ...claimOptions, agentId: groupA.agentId, now: 200 }
  const first = await store.claimDue(options)
  assert.deepEqual(first.map(row => row.scheduleAt), Array.from({ length: 20 }, (_, i) => i))
  const second = await store.claimDue({ ...options, limit: 1000 })
  assert.deepEqual(second.map(row => row.scheduleAt), Array.from({ length: 100 }, (_, i) => i + 20))
  const last = await store.claimDue(options)
  assert.deepEqual(last.map(row => row.scheduleAt), [120, 121, 122, 123, 124])
  assert.deepEqual(await store.claimDue(options), [])
  assert.equal((await store.get('future'))?.status, 'pending')
  assert.deepEqual((await store.claimDue({ ...claimOptions, now: 200 })).map(row => row.id), ['other'])
})

test('two-phase dispatch requires a live owned lease and records proof before completing', async t => {
  const store = createSqliteCommitmentStore(memoryDatabase(t))
  const id = 'one-shot'
  const leaseOwner = claimOptions.leaseOwner
  await store.create(commitment(privateChat, { id }))
  const [claimed] = await store.claimDue(claimOptions)
  assert.equal(claimed?.id, id)
  assert.equal(claimed.status, 'claimed')
  assert.equal(claimed.leaseOwner, leaseOwner)
  assert.equal(claimed.leaseUntil, 120)
  assert.equal(claimed.attempts, 1)
  assert.equal(claimed.version, 2)

  const execution = { id, leaseOwner, preDispatchProofSha256: proof, now: 125 }
  assert.equal(await store.beginExecution({ ...execution, now: 110, preDispatchProofSha256: '' }), null)
  assert.equal(await store.beginExecution({ ...execution, now: 110, preDispatchProofSha256: 'z'.repeat(64) }), null)
  assert.equal(await store.beginExecution({ ...execution, now: 110, leaseOwner: 'other-worker' }), null)
  assert.equal(await store.renewLease(id, 'other-worker', 145, 110), false)
  assert.equal(await store.renewLease(id, leaseOwner, 145, 120), true)
  assert.equal(await store.beginExecution({ ...execution, leaseOwner: 'other-worker' }), null)
  const executing = await store.beginExecution(execution)
  assert.equal(executing?.status, 'executing')
  assert.equal(executing.preDispatchProofSha256, proof)
  assert.equal(executing.leaseUntil, 145)
  assert.equal(executing.version, claimed.version + 1)
  assert.deepEqual(await store.get(id), executing)
  assert.equal(await store.beginExecution(execution), null)
  assert.deepEqual(await store.claimDue({ ...claimOptions, now: 126 }), [])
  assert.equal(await store.renewLease(id, leaseOwner, 165, 145), true)

  const result = { id, leaseOwner, resultJson: '{"delivered":true}', now: 146 }
  assert.equal(await store.complete({ ...result, leaseOwner: 'other-worker' }), null)
  const completed = await store.complete(result)
  assert.equal(completed?.status, 'completed')
  assert.equal(completed.leaseOwner, null)
  assert.equal(completed.leaseUntil, null)
  assert.equal(completed.preDispatchProofSha256, proof)
  assert.equal(completed.resultJson, result.resultJson)
  assert.equal(completed.version, executing.version + 1)
  assert.equal(await store.renewLease(id, leaseOwner, 185, 147), false)
  assert.equal(await store.cancel(id, 'Too late', 147), null)
  assert.deepEqual(await store.get(id), completed)
})

test('recurring completion stores the result and resets the next occurrence', async t => {
  const store = createSqliteCommitmentStore(memoryDatabase(t))
  const id = 'recurring'
  const leaseOwner = claimOptions.leaseOwner
  await store.create(commitment(device, { id, kind: 'recurring_task', cronExpr: '0 * * * *' }))
  await store.claimDue(claimOptions)
  const executing = await store.beginExecution({ id, leaseOwner, preDispatchProofSha256: proof.toUpperCase(), now: 101 })
  assert.ok(executing)
  const resultJson = '{"occurrence":1}'
  const next = await store.complete({ id, leaseOwner, resultJson, nextScheduleAt: 200, now: 102 })
  assert.equal(next?.status, 'pending')
  assert.equal(next.scheduleAt, 200)
  assert.equal(next.cronExpr, '0 * * * *')
  assert.equal(next.attempts, 0)
  assert.equal(next.leaseOwner, null)
  assert.equal(next.leaseUntil, null)
  assert.equal(next.preDispatchProofSha256, null)
  assert.equal(next.resultJson, resultJson)
  assert.equal(next.version, executing.version + 1)
  assert.deepEqual(await store.claimDue({ ...claimOptions, now: 199 }), [])
  const [claimedAgain] = await store.claimDue({ ...claimOptions, now: 200 })
  assert.equal(claimedAgain?.id, id)
  assert.equal(claimedAgain.attempts, 1)
})

test('lease reaping requeues expired claims and quarantines expired dispatched work', async t => {
  const store = createSqliteCommitmentStore(memoryDatabase(t))
  const leaseOwner = claimOptions.leaseOwner
  await store.create(commitment(groupA, { id: 'claimed' }))
  await store.create(commitment(groupA, { id: 'executing' }))
  await store.claimDue(claimOptions)
  const executing = await store.beginExecution({ id: 'executing', leaseOwner, preDispatchProofSha256: proof, now: 110 })
  assert.ok(executing)
  assert.deepEqual(await store.reapExpiredLeases(120), { requeued: 0, markedUnknown: 0 })
  assert.equal(await store.renewLease('executing', leaseOwner, 130, 121), false)
  assert.equal(await store.beginExecution({ id: 'claimed', leaseOwner, preDispatchProofSha256: proof, now: 121 }), null)
  assert.equal(await store.complete({ id: 'executing', leaseOwner, now: 121 }), null)
  assert.equal(await store.fail({ id: 'executing', leaseOwner, reason: 'Expired worker', retryAt: 122, now: 121 }), null)

  assert.deepEqual(await store.reapExpiredLeases(121), { requeued: 1, markedUnknown: 1 })
  assert.deepEqual(await store.reapExpiredLeases(121), { requeued: 0, markedUnknown: 0 })
  const requeued = await store.get('claimed')
  assert.equal(requeued?.status, 'pending')
  assert.equal(requeued.leaseOwner, null)
  assert.equal(requeued.leaseUntil, null)
  assert.equal(requeued.version, 3)
  const unknown = await store.get('executing')
  assert.equal(unknown?.status, 'unknown')
  assert.equal(unknown.failureReason, 'execution_lease_expired')
  assert.equal(unknown.leaseOwner, null)
  assert.equal(unknown.leaseUntil, null)
  assert.equal(unknown.preDispatchProofSha256, proof)
  assert.equal(unknown.version, executing.version + 1)

  const reclaimed = await store.claimDue({ ...claimOptions, now: 122, leaseOwner: 'worker-2' })
  assert.deepEqual(reclaimed.map(row => [row.id, row.attempts, row.leaseOwner]), [['claimed', 2, 'worker-2']])
  assert.deepEqual(await store.claimDue({ ...claimOptions, now: 123 }), [])
  assert.equal(await store.complete({ id: 'claimed', leaseOwner, now: 123 }), null)
  assert.deepEqual(await store.get('executing'), unknown)
})

test('explicit unknown transitions clear leases and allow completion after reconciliation', async t => {
  const store = createSqliteCommitmentStore(memoryDatabase(t))
  const leaseOwner = claimOptions.leaseOwner
  for (const id of ['owner-reports', 'scheduler-reports']) await store.create(commitment(groupA, { id }))
  await store.claimDue(claimOptions)
  for (const id of ['owner-reports', 'scheduler-reports']) {
    assert.ok(await store.beginExecution({ id, leaseOwner, preDispatchProofSha256: proof, now: 101 }))
  }
  const report = { id: 'owner-reports', leaseOwner, reason: 'Missing receipt', now: 102 }
  assert.equal(await store.markUnknown({ ...report, leaseOwner: 'other-worker' }), null)
  const unknown = await store.markUnknown(report)
  assert.equal(unknown?.status, 'unknown')
  assert.equal(unknown.failureReason, 'Missing receipt')
  assert.equal(unknown.leaseOwner, null)
  assert.equal(unknown.leaseUntil, null)
  assert.equal(await store.markUnknown(report), null)
  assert.equal((await store.markUnknown({ id: 'scheduler-reports', reason: 'Operator review', now: 102 }))?.status, 'unknown')
  assert.equal(await store.fail({ id: report.id, leaseOwner, reason: 'Retry', retryAt: 103, now: 103 }), null)
  assert.deepEqual(await store.claimDue({ ...claimOptions, now: 103 }), [])

  assert.equal(await store.complete({ id: report.id, leaseOwner: 'reconciler', now: 104 }), null)
  const reconciled = await store.reconcile({ id: report.id, expectedVersion: unknown.version, actorId: 'reconciler',
    source: 'receipt', evidenceSha256: 'b'.repeat(64), now: 104, outcome: 'completed' })
  assert.equal(reconciled?.status, 'completed')
  assert.equal(reconciled.resultJson, null)
  assert.equal(reconciled.preDispatchProofSha256, proof)
  assert.equal(reconciled.version, unknown.version + 1)
  assert.deepEqual(await store.claimDue({ ...claimOptions, now: 105 }), [])
})

test('failure requeues only within the attempt budget and clears the old dispatch proof on retry', async t => {
  const store = createSqliteCommitmentStore(memoryDatabase(t))
  const id = 'retry'
  const leaseOwner = claimOptions.leaseOwner
  await store.create(commitment(groupA, { id, maxAttempts: 2 }))
  await store.claimDue(claimOptions)
  assert.ok(await store.beginExecution({ id, leaseOwner, preDispatchProofSha256: proof, now: 101 }))
  const failure = { id, leaseOwner, reason: 'Destination refused delivery', retryAt: 200, now: 102 }
  assert.equal(await store.fail({ ...failure, leaseOwner: 'other-worker' }), null)
  const retry = await store.fail(failure)
  assert.equal(retry?.status, 'pending')
  assert.equal(retry.scheduleAt, 200)
  assert.equal(retry.failureReason, failure.reason)
  assert.equal(retry.attempts, 1)
  assert.equal(retry.leaseOwner, null)
  assert.equal(retry.leaseUntil, null)
  assert.equal(retry.preDispatchProofSha256, null)
  assert.deepEqual(await store.claimDue({ ...claimOptions, now: 199 }), [])

  const [lastAttempt] = await store.claimDue({ ...claimOptions, now: 200 })
  assert.equal(lastAttempt?.attempts, 2)
  const failed = await store.fail({ ...failure, reason: 'Attempts exhausted', retryAt: 300, now: 201 })
  assert.equal(failed?.status, 'failed')
  assert.equal(failed.scheduleAt, 200)
  assert.equal(failed.failureReason, 'Attempts exhausted')
  assert.equal(failed.leaseOwner, null)
  assert.deepEqual(await store.claimDue({ ...claimOptions, now: 300 }), [])

  await store.create(commitment(groupA, { id: 'no-retry', now: 301 }))
  await store.claimDue({ ...claimOptions, now: 301 })
  assert.equal((await store.fail({ id: 'no-retry', leaseOwner, reason: 'Permanent error', now: 302 }))?.status, 'failed')
})

test('cancellation and subject purge preserve completed and cancelled records and honor target scope', async t => {
  const store = createSqliteCommitmentStore(memoryDatabase(t))
  const leaseOwner = claimOptions.leaseOwner
  await store.create(commitment(groupA, { id: 'completed', riskTier: 'L0_READ' }))
  await store.claimDue(claimOptions)
  const completed = await store.complete({ id: 'completed', leaseOwner, now: 101 })
  assert.equal(completed?.status, 'completed')

  await store.create(commitment(groupA, { id: 'cancelled' }))
  const cancelled = await store.cancel('cancelled', 'User cancelled', 101)
  assert.equal(cancelled?.status, 'cancelled')
  assert.equal(cancelled.failureReason, 'User cancelled')
  assert.equal(await store.cancel('cancelled', 'Duplicate', 102), null)
  assert.equal(await store.cancel('completed', 'Too late', 102), null)

  await store.create(commitment(groupA, { id: 'executing' }))
  await store.claimDue({ ...claimOptions, now: 102 })
  assert.ok(await store.beginExecution({ id: 'executing', leaseOwner, preDispatchProofSha256: proof, now: 103 }))
  await store.create(commitment(groupA, { id: 'pending' }))
  await store.create(commitment(groupA, { id: 'awaiting', riskTier: 'L2_CONFIRM_REQUIRED' }))
  await store.create(commitment(groupB, { id: 'another-target' }))
  await store.create(commitment(groupA, { id: 'another-creator', createdBy: 'bob' }))
  await store.create(commitment(otherAgent, { id: 'another-agent' }))

  assert.deepEqual(await store.purgeSubject('shiloh', 'alice', groupA, 104), { cancelled: 2 })
  for (const id of ['executing', 'pending', 'awaiting']) {
    const purged = await store.get(id)
    assert.equal(purged?.status, id === 'executing' ? 'unknown' : 'cancelled')
    assert.equal(purged.leaseOwner, null)
    assert.equal(purged.leaseUntil, null)
    assert.equal(purged.updatedAt, 104)
  }
  assert.equal(await store.complete({ id: 'executing', leaseOwner, now: 105 }), null)
  assert.equal((await store.get('another-target'))?.status, 'pending')
  assert.deepEqual(await store.purgeSubject('shiloh', 'alice', undefined, 105), { cancelled: 1 })
  assert.deepEqual(await store.purgeSubject('shiloh', 'alice', undefined, 106), { cancelled: 0 })
  for (const row of [completed, cancelled]) {
    const erased = await store.get(row.id)
    assert.equal(erased?.status, row.status)
    assert.equal(erased.title, '[REDACTED]')
    assert.equal(erased.payloadJson, '{}')
  }
  assert.equal((await store.get('another-creator'))?.status, 'pending')
  assert.equal((await store.get('another-agent'))?.status, 'pending')
})
