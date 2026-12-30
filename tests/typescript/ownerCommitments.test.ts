import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createOwnerCommitmentService, OwnerCommitmentRequestError } from '../../apps/server/bootstrap/ownerCommitments.js'
import { commitmentRetentionMs } from '../../packages/core/contracts/modules/storage/domain/commitmentManagement.js'
import { createSqlMemoryStorage, memoryTables } from '../../packages/core/storage-sql/memory/infrastructure/memory.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migrate } from '../../packages/core/storage-sql/sql/infrastructure/schema.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import type { CommitmentCreateInput, UnifiedCommitmentStore } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'

const now = Date.UTC(2026, 11, 30)
const identity = { tenantId: 'tenant', actorUserId: 'owner', ownerUserId: 'owner' }
const scope = { trustDomain: 'owner', scopeKind: 'owner', scopeId: 'owner', agentId: 'agent' } as const
const reminder = {
  agentId: 'agent', target: scope, trustDomain: 'owner', kind: 'reminder', createdBy: 'owner',
  riskTier: 'L1_SAFE_WRITE', title: 'Owner reminder', payloadJson: '{}', scheduleAt: now, now,
} satisfies CommitmentCreateInput

const backends = {
  'SQLite': async (t: TestContext) => {
    const storage = createSqliteUnifiedStorage({ filename: ':memory:', now })
    t.after(() => storage.close())
    return storage.commitments
  },
  'SQL': async (t: TestContext) => {
    const db = await openDatabase(':memory:')
    t.after(() => db.close())
    await migrate(db, 'apply', [{ version: 27, tables: memoryTables }])
    return createSqlMemoryStorage(db, identity).commitments
  },
}

async function execute(store: UnifiedCommitmentStore, id: string) {
  assert.equal((await store.claimDue({ id, now, leaseOwner: 'worker', leaseDurationMs: 5_000 })).length, 1)
  const running = await store.beginExecution({ id, now, leaseOwner: 'worker', preDispatchProofSha256: 'b'.repeat(64) })
  assert.equal(running?.status, 'executing')
}

const matches = (statusCode: number) => (error: unknown) => error instanceof OwnerCommitmentRequestError && error.statusCode === statusCode

for (const [name, fixture] of Object.entries(backends)) {
  test(`${name} owner commitment listing and versioned cancellation check ownership`, async t => {
    const commitments = await fixture(t)
    const service = createOwnerCommitmentService({ commitments, agentId: 'agent', ownerUserId: 'owner',
      legacyAgentIds: ['legacy'], now: () => now,
    })
    await commitments.create({ ...reminder, id: 'own' })
    await commitments.create({ ...reminder, id: 'legacy', agentId: 'legacy', target: { ...scope, agentId: 'legacy' } })
    await commitments.create({ ...reminder, id: 'foreign', createdBy: 'other', target: { ...scope, scopeId: 'other' } })
    await commitments.create({ ...reminder, id: 'spoof', createdBy: 'other', agentId: 'legacy', target: { ...scope, agentId: 'legacy' } })
    assert.deepEqual((await service.list()).commitments.map(item => item.id), ['legacy', 'own'])
    await assert.rejects(service.mutate('foreign', 'cancel', { expectedVersion: 1 }, 'owner'), matches(404))
    await assert.rejects(service.mutate('own', 'cancel', { expectedVersion: 1 }, 'other'), matches(404))
    await assert.rejects(service.mutate('own', 'cancel', { expectedVersion: 1, actorId: 'owner' }, 'owner'), matches(400))
    assert.equal((await service.mutate('own', 'cancel', { expectedVersion: 1 }, 'owner')).status, 'cancelled')
    await assert.rejects(service.mutate('own', 'cancel', { expectedVersion: 1 }, 'owner'), matches(409))
  })

  test(`${name} verified outcomes freeze replay and survive terminal cleanup`, async t => {
    const commitments = await fixture(t)
    const service = createOwnerCommitmentService({ commitments, agentId: 'agent', ownerUserId: 'owner', now: () => now })
    await commitments.create({ ...reminder, id: 'ambiguous' })
    await execute(commitments, 'ambiguous')
    const running = await commitments.get('ambiguous')
    await assert.rejects(service.mutate('ambiguous', 'cancel', { expectedVersion: running?.version }, 'owner'), matches(409))
    const unknown = await commitments.markUnknown({ id: 'ambiguous', now, reason: 'external_timeout' })
    assert.ok(unknown)
    await assert.rejects(service.mutate('ambiguous', 'retry', { expectedVersion: unknown.version }, 'owner'), matches(409))
    await assert.rejects(service.mutate('ambiguous', 'reconcile', {
      expectedVersion: unknown.version, outcome: 'failed', evidenceSha256: 'unverified',
    }, 'owner'), matches(400))
    const verified = await service.mutate('ambiguous', 'reconcile', {
      expectedVersion: unknown.version, outcome: 'failed', evidenceSha256: 'a'.repeat(64),
    }, 'owner')
    assert.deepEqual(verified.allowedActions, [])
    await assert.rejects(service.mutate('ambiguous', 'retry', { expectedVersion: verified.version }, 'owner'), matches(409))

    const draft = { ...reminder, id: 'aged', idempotencyKey: 'one-only' }
    await commitments.create(draft)
    await commitments.cancel('aged', 'finished', now)
    assert.equal(await commitments.cleanupTerminal?.(now + commitmentRetentionMs - 1), 0)
    assert.equal(await commitments.cleanupTerminal?.(now + commitmentRetentionMs), 1)
    assert.equal(await commitments.get('aged'), null)
    assert.equal((await commitments.get('ambiguous'))?.status, 'failed')
    await assert.rejects(commitments.create(draft), /retired/u)
    await assert.rejects(commitments.create({ ...draft, id: 'different' }), /retired/u)
    await assert.rejects(commitments.create({ ...draft, idempotencyKey: 'different' }), /retired/u)
  })

  test(`${name} manual retry is limited to confirmed failed owner reminders and preserves occurrence`, async t => {
    const commitments = await fixture(t)
    const service = createOwnerCommitmentService({ commitments, agentId: 'agent', ownerUserId: 'owner', now: () => now + 5_000 })
    const restricted = createOwnerCommitmentService({
      commitments, agentId: 'agent', ownerUserId: 'owner', requirePlatformDispatch: true, now: () => now + 5_000,
    })
    await commitments.create({ ...reminder, id: 'failed' })
    await execute(commitments, 'failed')
    const failed = await commitments.fail({ id: 'failed', now, leaseOwner: 'worker', reason: 'owner_delivery_confirmed_failed' })
    assert.ok(failed)
    await assert.rejects(restricted.mutate('failed', 'retry', { expectedVersion: failed.version }, 'owner'), matches(409))
    const retried = await service.mutate('failed', 'retry', { expectedVersion: failed.version }, 'owner')
    assert.equal(retried.status, 'pending')
    assert.equal(retried.occurrenceAt, now)
    assert.equal(retried.scheduleAt, now + 5_000)
    assert.equal(retried.attempts, 0)
  })
}

test('SQL platform worker requires current owner provenance and never claims snapshots', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migrate(db, 'apply', [{ version: 27, tables: memoryTables }])
  const storage = createSqlMemoryStorage(db, identity)
  const store = storage.commitments
  const authorized = { ...reminder, target: { ...scope, ownerUserId: 'owner' }, platformDispatch: true }
  const { record: source } = await store.create({ ...authorized, id: 'authorized' })
  await store.create({ ...authorized, id: 'other-creator', createdBy: 'other' })
  await store.create({ ...authorized, id: 'legacy-no-owner', target: scope })
  await store.create({ ...authorized, id: 'not-authorized', platformDispatch: false })
  await storage.importSnapshot({ importId: 'prior-commitments', commitments: [{ ...source, id: 'imported' }] })
  const due = { now, agentId: 'agent', leaseOwner: 'platform', leaseDurationMs: 1000, platformOwnerUserId: 'owner' }
  assert.deepEqual(await store.claimDue({ ...due, platformOwnerUserId: 'other' }), [])
  assert.deepEqual((await store.claimDue(due)).map(record => record.id), ['authorized'])
  assert.equal((await store.get('imported'))?.imported, true)
  assert.equal((await store.get('imported'))?.status, 'pending')
  await execute(store, 'not-authorized')
  await store.reapExpiredLeases(now + 10_000, { agentId: 'agent', ownerUserId: 'owner' })
  assert.equal((await store.get('authorized'))?.status, 'pending')
  assert.equal((await store.get('not-authorized'))?.status, 'executing')
})
