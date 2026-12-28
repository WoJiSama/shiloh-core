import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ExecutionStatus, ExecutionTaskInput } from '../../packages/core/contracts/execution.js'
import { createExecutionStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import { createWriterLocks } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteWriterLocks.js'

test('global erasure revokes execution authority for direct and delegated trees atomically', async t => {
  const storage = createSqliteUnifiedStorage()
  t.after(() => storage.close())
  const redactSubject = storage.redactSubject!
  const db = storage.database
  const store = createExecutionStore(db)
  const scope = { tenantId: 'tenant', ownerUserId: 'owner' }
  const agentId = 'initiator'
  const subjectId = 'principal'
  const task: Omit<ExecutionTaskInput, 'taskId'> = {
    ...scope, agentId, principalId: subjectId, subject: 'operation', workspaceId: 'workspace',
    deviceId: 'device', correlationId: 'correlation', policyVersion: 'policy',
    deadlineMs: 100, budgetUnits: 8, maxAttempts: 2, now: 1,
  }
  const locks = createWriterLocks(db, scope, () => 4)
  const intent = (taskId: string, request: string) => db.prepare('INSERT INTO job_intents VALUES (?, ?, ?, ?, 1, ?)').run(
    scope.tenantId, scope.ownerUserId, taskId, request, 'profile',
  )
  const addTask = (taskId: string, overrides: Partial<ExecutionTaskInput> = {}) =>
    store.createTask({ ...task, taskId, ...overrides })
  function dispatch(taskId: string, start: boolean, now = 5) {
    const approval = store.requestApproval({ ...scope, taskId, approvalId: 'approve-' + taskId, expectedAttempt: 1, now })
    const executionId = 'run-' + taskId
    const run = store.approveAndDispatch({ ...approval, executionId, leaseExpiresAt: 90, now: now + 1 })
    const binding = { ...scope, executionId, leaseGeneration: run.leaseGeneration, deviceId: run.deviceId, now: now + 2 }
    if (start) store.startExecution(binding)
    return binding
  }
  const quota = (executionId: string) => db.prepare('SELECT state FROM quota_executions WHERE execution_id = ?')
    .get(executionId)?.state
  const status = (executionId: string): ExecutionStatus | undefined => store.getExecution({ ...scope, executionId })?.status
  const intentExists = (taskId: string) => !!db.prepare('SELECT 1 FROM job_intents WHERE task_id = ?').get(taskId)

  addTask('direct')
  const running = dispatch('direct', true)
  const child = { agentId: 'worker', parentTaskId: 'direct', parentExecutionId: running.executionId }
  addTask('running-child', { ...child, budgetUnits: 1, now: 8 })
  const runningChild = dispatch('running-child', true, 9)
  addTask('pending-child', { ...child, budgetUnits: 1, now: 8 })
  const pendingChild = store.requestApproval({
    ...scope, taskId: 'pending-child', approvalId: 'pending-child-approval', expectedAttempt: 1, now: 9,
  })
  addTask('delegated', { agentId: 'specialist' })
  intent('delegated', JSON.stringify({ initiatingAgentId: agentId }))
  const queued = dispatch('delegated', false)
  for (const binding of [running, runningChild, queued]) {
    locks.acquire('session', binding.executionId, binding.executionId)
    db.prepare("INSERT INTO quota_executions VALUES (?, ?, ?, 1, 'reserved', NULL)")
      .run(scope.tenantId, scope.ownerUserId, binding.executionId)
  }
  locks.acquire('worktree', 'queued-worktree', queued.executionId)

  for (const outcome of ['succeeded', 'unknown', 'failed'] as const) {
    addTask(outcome)
    const binding = dispatch(outcome, true)
    store.acceptReceipt({ ...binding, status: outcome, evidenceSha256: 'a'.repeat(64), now: 8 })
  }
  const succeededTask = store.getTask({ ...scope, taskId: 'succeeded' })
  const unknown = { ...scope, executionId: 'run-unknown' }
  const unknownRun = db.prepare("SELECT * FROM executions WHERE execution_id = ?").get(unknown.executionId)
  const unknownReceipts = store.listReceipts(unknown)

  addTask('owner-match', { ownerUserId: subjectId, principalId: 'another-principal' })
  addTask('other-subject', { agentId: 'specialist', principalId: 'somebody-else' })
  intent('other-subject', JSON.stringify({ initiatingAgentId: agentId }))
  addTask('other-agent', { agentId: 'other-agent' })
  intent('other-agent', '{')
  const otherAgent = dispatch('other-agent', false)

  addTask('parallel-parent', { agentId: 'other-agent' })
  const parallelRoot = dispatch('parallel-parent', true)
  const parallel = { parentTaskId: 'parallel-parent', parentExecutionId: parallelRoot.executionId, budgetUnits: 1 }
  addTask('parallel-target', parallel)
  const parallelTarget = dispatch('parallel-target', false)
  addTask('parallel-sibling', { ...parallel, agentId: 'other-agent' })
  const parallelSibling = dispatch('parallel-sibling', false)

  const redaction = { agentId, subjectId, now: 20 }
  await redactSubject({
    ...redaction, scope: { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'group' },
  })
  assert.equal(status(queued.executionId), 'queued')
  assert.equal(store.getApproval(pendingChild)?.status, 'pending')
  assert.equal(intentExists('delegated'), true)

  db.exec("CREATE TRIGGER reject_intent_erase BEFORE DELETE ON job_intents BEGIN SELECT RAISE(ABORT, 'simulated failure'); END")
  await assert.rejects(redactSubject(redaction), /simulated failure/)
  assert.equal(status(running.executionId), 'running')
  assert.equal(status(queued.executionId), 'queued')
  assert.equal(store.getApproval(pendingChild)?.status, 'pending')
  assert.equal(quota(queued.executionId), 'reserved')
  assert.equal(locks.owner('session', queued.executionId), queued.executionId)
  assert.equal(store.getLease(queued)?.revokedAt, null)
  db.exec('DROP TRIGGER reject_intent_erase')

  await redactSubject(redaction)
  assert.equal(store.getApproval(pendingChild)?.status, 'cancelled')
  assert.equal(store.getApproval({ ...scope, approvalId: 'approve-delegated' })?.status, 'approved')
  assert.throws(() => store.approveAndDispatch({
    ...pendingChild, executionId: 'ghost', leaseExpiresAt: 90, now: 21,
  }), /pending execution approval/)
  assert.throws(() => store.startExecution({ ...queued, now: 21 }), /expired or revoked/)
  for (const binding of [running, runningChild, queued]) {
    const finalStatus = binding === queued ? 'cancelled' : 'unknown'
    assert.equal(status(binding.executionId), finalStatus)
    assert.equal(store.getLease(binding)?.revokedAt, redaction.now)
    assert.equal(quota(binding.executionId), binding === queued ? 'released' : 'unknown')
    assert.deepEqual(store.listReceipts(binding), [])
  }
  assert.equal(locks.owner('session', queued.executionId), undefined)
  assert.equal(locks.owner('session', running.executionId), running.executionId)
  assert.equal(locks.owner('worktree', 'queued-worktree'), queued.executionId)
  assert.equal(intentExists('delegated'), false)
  assert.equal(intentExists('other-subject'), true)
  assert.equal(intentExists('other-agent'), true)
  assert.equal(store.getTask({ ...scope, taskId: 'other-subject' })?.cancelledAt, null)
  assert.equal(store.getTask({ ...scope, ownerUserId: subjectId, taskId: 'owner-match' })?.cancelledAt, redaction.now)
  assert.equal(status(otherAgent.executionId), 'queued')
  assert.equal(status(parallelRoot.executionId), 'running')
  assert.equal(status(parallelTarget.executionId), 'cancelled')
  assert.equal(status(parallelSibling.executionId), 'queued')
  assert.deepEqual(store.getTask({ ...scope, taskId: 'succeeded' }), succeededTask)
  assert.deepEqual(db.prepare("SELECT * FROM executions WHERE execution_id = ?").get(unknown.executionId), unknownRun)
  assert.deepEqual(store.listReceipts(unknown), unknownReceipts)
  assert.throws(() => store.requestApproval({
    ...scope, taskId: 'failed', approvalId: 'retry-after-erasure', expectedAttempt: 2, now: 21,
  }), /authority closed/)
})
