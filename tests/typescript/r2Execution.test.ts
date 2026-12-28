import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ExecutionTaskInput } from '../../packages/core/contracts/execution.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { createExecutionStore, EXECUTION_SCHEMA_SQL } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'

const scope = { tenantId: 'tenant', ownerUserId: 'owner' }
const task: ExecutionTaskInput = {
  ...scope, taskId: 'parent', agentId: 'agent', principalId: 'principal', subject: 'operation',
  workspaceId: 'workspace', deviceId: 'device', correlationId: 'correlation', policyVersion: 'policy-1',
  deadlineMs: 100, budgetUnits: 3, maxAttempts: 2, now: 1,
}
const binding = { ...scope, executionId: 'parent-run', deviceId: task.deviceId, leaseGeneration: 1, now: 5 }
const digest = 'a'.repeat(64)
const child = {
  ...task, taskId: 'child', parentTaskId: task.taskId, parentExecutionId: binding.executionId,
  deviceId: 'different-device', agentId: 'different-agent', subject: 'child-operation', budgetUnits: 2, now: 6,
}

function withStore(run: (store: ReturnType<typeof createExecutionStore>, db: ReturnType<typeof openUnifiedSqliteDatabase>) => void): void {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  try {
    db.exec(EXECUTION_SCHEMA_SQL)
    run(createExecutionStore(db), db)
  } finally {
    db.close()
  }
}

function dispatch(store: ReturnType<typeof createExecutionStore>, taskId = task.taskId, executionId = binding.executionId, now = 2) {
  const approvalId = `approval-${taskId}`
  store.requestApproval({ ...scope, taskId, approvalId, expectedAttempt: 1, now })
  return store.approveAndDispatch({ ...scope, approvalId, executionId, leaseExpiresAt: 80, now: now + 1 })
}

test('approval and dispatch use one transaction, scoped reads, and a device-bound start CAS', () => withStore((store, db) => {
  store.createTask(task)
  const approval = store.requestApproval({ ...scope, taskId: task.taskId, approvalId: 'first', expectedAttempt: 1, now: 2 })
  const dispatchInput = { ...scope, approvalId: approval.approvalId, executionId: binding.executionId, leaseExpiresAt: 80, now: 3 }
  db.exec("CREATE TRIGGER reject_lease BEFORE INSERT ON execution_leases BEGIN SELECT RAISE(ABORT, 'simulated failure'); END")
  assert.throws(() => store.approveAndDispatch(dispatchInput), /simulated failure/)
  assert.equal(store.getApproval(approval)?.status, 'pending')
  assert.equal(store.getExecution(binding), null)
  db.exec('DROP TRIGGER reject_lease')
  assert.equal(store.approveAndDispatch(dispatchInput).status, 'queued')
  assert.throws(() => store.approveAndDispatch({ ...dispatchInput, executionId: 'secondary' }), /pending/)
  assert.throws(() => store.startExecution({ ...binding, deviceId: 'wrong-device' }), /binding mismatch/)
  assert.throws(() => store.startExecution({ ...binding, leaseGeneration: 2 }), /binding mismatch/)
  assert.equal(store.startExecution(binding), 'started')
  assert.equal(store.startExecution({ ...binding, now: 6 }), 'duplicate')
  assert.equal(store.getExecution(binding)?.startedAt, binding.now)
  assert.equal(store.getExecution({ ...binding, ownerUserId: 'wrong-owner' }), null)
  assert.deepEqual(store.listExecutions({ ...scope, tenantId: 'wrong-tenant' }), [])
  assert.deepEqual(store.listTasks({ ...scope, tenantId: 'wrong-tenant' }), [])
}))

test('unknown outcomes freeze, exact receipts deduplicate, and only confirmed failure permits retry', () => withStore((store, db) => {
  store.createTask(task)
  dispatch(store)
  const receipt = { ...binding, now: 7, status: 'unknown' as const, evidenceSha256: digest, artifactId: 'artifact' }
  assert.throws(() => store.acceptReceipt(receipt), /not running/)
  store.startExecution(binding)
  assert.equal(store.acceptReceipt(receipt), 'accepted')
  assert.equal(store.acceptReceipt({ ...receipt, now: 8 }), 'duplicate')
  assert.throws(() => store.acceptReceipt({ ...receipt, status: 'succeeded' }), /conflicting/)
  assert.throws(() => db.exec("UPDATE execution_receipts SET status = 'succeeded'"), /immutable/)
  assert.throws(() => db.exec('DELETE FROM execution_receipts'), /immutable/)
  const retry = { ...scope, taskId: task.taskId, approvalId: 'retry', expectedAttempt: 2, now: 10 }
  assert.throws(() => store.requestApproval(retry), /confirmed failure/)
  const resolved = store.reconcile({
    ...scope, executionId: binding.executionId, status: 'failed', source: 'read_only', verifiedBy: 'verifier',
    evidenceSha256: 'b'.repeat(64), now: 9,
  })
  assert.equal(resolved.status, 'failed')
  assert.deepEqual(store.listReceipts(binding).map(entry => entry.status), ['unknown', 'failed'])
  assert.equal(store.requestApproval(retry).attempt, 2)
  const record = store.approveAndDispatch({ ...retry, executionId: 'retry-run', leaseExpiresAt: 60 })
  assert.equal(record.attempt, 2)
  assert.equal(record.leaseGeneration, 2)
  assert.throws(() => store.startExecution({ ...binding, executionId: record.executionId }), /binding mismatch/)
}))

test('independent child tasks require live parent authority and spend parent budget atomically', () => withStore(store => {
  store.createTask(task)
  dispatch(store)
  assert.throws(() => store.createTask(child), /live parent/)
  store.startExecution(binding)
  assert.throws(() => store.createTask({ ...child, taskId: task.taskId }), /independent child/)
  assert.throws(() => store.createTask({ ...child, workspaceId: 'wrong-workspace' }), /live parent/)
  assert.throws(() => store.createTask({ ...child, principalId: 'wrong-principal' }), /live parent/)
  store.createTask(child)
  assert.throws(() => store.createTask({ ...child, taskId: 'second-child' }), /budget/)
  assert.equal(store.getTask(task)?.remainingBudget, 1)
  const childRun = dispatch(store, child.taskId, 'child-run', 7)
  store.startExecution({ ...childRun, now: 9 })
  store.acceptReceipt({ ...binding, now: 10, status: 'succeeded', evidenceSha256: digest })
  assert.equal(store.getTaskStatus(task), 'running')
  store.acceptReceipt({ ...scope, executionId: childRun.executionId, deviceId: childRun.deviceId, leaseGeneration: childRun.leaseGeneration, now: 11, status: 'failed', evidenceSha256: digest })
  assert.equal(store.getTaskStatus(task), 'failed')
}))

test('parent cancellation revokes descendants and refuses stale terminal results', () => withStore(store => {
  store.createTask(task)
  dispatch(store)
  store.startExecution(binding)
  store.createTask(child)
  const childRun = dispatch(store, child.taskId, 'child-run', 7)
  assert.equal(store.cancelTask({ ...task, now: 10 }), 2)
  assert.equal(store.getExecution(binding)?.status, 'unknown')
  assert.equal(store.getExecution(childRun)?.status, 'cancelled')
  assert.equal(store.getLease(childRun)?.revokedAt, 10)
  assert.throws(() => store.startExecution({ ...childRun, now: 11 }), /revoked/)
  assert.throws(() => store.acceptReceipt({ ...binding, now: 11, status: 'succeeded', evidenceSha256: digest }), /revoked/)
  assert.equal(store.getTaskStatus(task), 'unknown')
}))

test('lease expiry and recovery preserve uncertainty and reject stale work', () => withStore(store => {
  store.createTask(task)
  dispatch(store)
  store.startExecution(binding)
  store.createTask(child)
  const childRun = dispatch(store, child.taskId, 'child-run', 7)
  assert.equal(store.expireLeases({ ...scope, now: 80 }), 2)
  assert.equal(store.getExecution(binding)?.status, 'unknown')
  assert.equal(store.getExecution(childRun)?.status, 'cancelled')
  const recoveredTask = { ...task, taskId: 'recovered-task' }
  store.createTask(recoveredTask)
  const recovered = dispatch(store, recoveredTask.taskId, 'recovered-run')
  assert.equal(store.recover({ ...scope, now: 81 }), 1)
  assert.equal(store.getExecution(recovered)?.status, 'unknown')
  assert.equal(store.getLease(recovered)?.revokedAt, 81)
  assert.equal(store.recover({ ...scope, now: 82 }), 0)
}))
