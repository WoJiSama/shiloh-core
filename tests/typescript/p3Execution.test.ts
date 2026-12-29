import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migrate } from '../../packages/core/storage-sql/sql/infrastructure/schema.js'
import {
  createSqlExecutionStore, createSqlPlatformHostStore, executionTables,
  type ExecutionHooks,
} from '../../packages/core/storage-sql/execution/infrastructure/execution.js'

const scope = { tenantId: 'tenant', ownerUserId: 'owner', actorUserId: 'actor' }
const identity = { ...scope, agentId: 'agent', principalId: 'principal', deviceId: 'device' }
const domains = { session: 'session', worktree: 'worktree', refs: 'refs' }
const evidenceSha256 = 'a'.repeat(64)
const payload = { type: 'job', executionId: 'run' }

async function fixture(hooks?: ExecutionHooks) {
  const db = await openDatabase(':memory:')
  await migrate(db, 'apply', [{ version: 27, tables: executionTables }])
  const store = createSqlExecutionStore(db, hooks)
  async function pending(suffix = '') {
    const taskId = 'task' + suffix
    const approvalId = 'approval' + suffix
    await store.createTask({ ...identity, taskId, subject: 'approved subject', workspaceId: 'workspace',
      correlationId: 'correlation', policyVersion: 'v1', deadlineMs: 50, budgetUnits: 3, maxAttempts: 2, now: 0 })
    await store.requestApproval({ ...scope, taskId, approvalId, expectedAttempt: 1, now: 1 })
    return { ...scope, taskId, approvalId, executionId: 'run' + suffix, now: 2, leaseExpiresAt: 10, dispatchPayload: payload, writeLocks: domains, budgetUnits: 2 }
  }
  return { db, store, pending }
}

test('approval CAS, budget writes, three domain locks, lease and intent roll back together', async t => {
  const { db, store, pending } = await fixture()
  t.after(() => db.close())
  const input = await pending()
  await assert.rejects(store.approveAndDispatch(input, { async budget(tx) {
    await tx.execute('UPDATE sql_exec_scope SET actor_user_id=?', ['blocked'])
    throw new Error('reservation refused')
  } }), /reservation refused/)
  assert.equal((await store.getApproval(input))?.status, 'pending')
  assert.equal((await store.getTask(input))?.remainingBudget, 3)
  assert.equal(await store.getLease({ ...input, leaseGeneration: 1 }), null)
  assert.equal(await store.getDispatchIntent(input), null)
  assert.equal((await db.one('SELECT actor_user_id FROM sql_exec_scope'))?.actor_user_id, 'actor')

  const attempts = await Promise.allSettled([store.approveAndDispatch(input), store.approveAndDispatch(input)])
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1)
  assert.deepEqual(await store.getDispatchIntent(input), { payload, state: 'ready' })
  assert.equal((await store.getTask(input))?.remainingBudget, 1)
  assert.equal((await db.query('SELECT lock_domain FROM sql_exec_write_locks')).length, 3)
  const competing = await pending('2')
  await assert.rejects(store.approveAndDispatch(competing))
  assert.equal((await store.getApproval(competing))?.status, 'pending')
  assert.equal(await store.getExecution({ ...input, tenantId: 'other' }), null)
})

test('device receipts commit once and unknown runs keep locks until verified reconciliation', async t => {
  const { db, store, pending } = await fixture()
  t.after(() => db.close())
  const run = await pending()
  await store.approveAndDispatch(run)
  const binding = { ...run, deviceId: identity.deviceId, leaseGeneration: 1, now: 4 }
  await assert.rejects(store.startExecution({ ...binding, dispatchPayload: 7 }), /committed dispatch intent/)
  assert.equal(await store.startExecution({ ...binding, dispatchPayload: payload }), 'started')
  assert.equal(await store.startExecution(binding), 'duplicate')
  const receipt = { ...binding, evidenceSha256, status: 'unknown' as const, now: 5 }
  await assert.rejects(store.acceptReceipt(receipt, { async evidence() { throw new Error('evidence failed') } }), /evidence failed/)
  assert.equal(await store.getTaskStatus(run), 'running')
  assert.deepEqual(await Promise.all([store.acceptReceipt(receipt), store.acceptReceipt(receipt)]), ['accepted', 'duplicate'])
  assert.deepEqual(await store.acceptReceipt({ ...receipt, now: 25 }), 'duplicate')
  await assert.rejects(store.acceptReceipt({ ...receipt, status: 'failed' }), /Conflicting execution receipt/)
  assert.equal(await store.getTaskStatus(run), 'unknown')
  const competing = await pending('2')
  await assert.rejects(store.approveAndDispatch(competing))
  await store.reconcile({ ...receipt, now: 6, status: 'failed', source: 'manual', verifiedBy: scope.actorUserId })
  assert.equal((await store.listReceipts(run)).length, 2)
  await store.approveAndDispatch(competing)
})

test('host generations fence dispatch and recovery refunds only an unclaimed intent', async t => {
  const events: string[] = []
  const { db, store, pending } = await fixture({ async budget(_tx, run, event) { events.push(run.executionId + ':' + event) } })
  t.after(() => db.close())
  const host = createSqlPlatformHostStore(db)
  const hostInput = { ...scope, hostId: 'runtime', now: 0, expiresAt: 8 }
  const lease = await host.acquire(hostInput)
  assert(lease)
  assert.equal(await host.acquire(hostInput), null)
  const active = await pending()
  const ready = await pending('2')
  await store.approveAndDispatch({ ...active, hostLease: lease })
  await store.approveAndDispatch({ ...ready, hostLease: lease, writeLocks: { session: 's2', worktree: 'w2', refs: 'r2' } })
  await store.startExecution({ ...active, now: 3, deviceId: identity.deviceId, leaseGeneration: 1, hostLease: lease })
  const replacement = await host.acquire({ ...hostInput, now: 8, expiresAt: 40 })
  assert(replacement)
  assert.equal(replacement.generation, lease.generation + 1)
  assert.equal(await host.release({ ...scope, ...lease, now: 8 }), false)
  await assert.rejects(store.startExecution({ ...ready, now: 8, deviceId: identity.deviceId, leaseGeneration: 1, hostLease: lease }), /stale/)
  assert.equal(await store.recover({ ...scope, now: 8, hostLease: replacement }), 2)
  assert.equal(await store.recover({ ...scope, now: 9, hostLease: replacement }), 0)
  assert.equal((await store.getExecution(active))?.status, 'unknown')
  assert.equal((await store.getExecution(ready))?.status, 'cancelled')
  assert.equal((await store.getTask(ready))?.remainingBudget, 3)
  assert.deepEqual(events, ['run:reserve', 'run2:reserve', 'run:dispatch', 'run:freeze', 'run2:refund'])
})
