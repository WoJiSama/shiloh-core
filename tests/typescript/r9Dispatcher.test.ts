import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import {
  automationInspectionReport, automationSubject, createAutomationDispatcher,
} from '../../apps/server/bootstrap/automationDispatcher.js'
import { createExecutionStore, EXECUTION_SCHEMA_SQL } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'

const identity = { tenantId: 'tenant', ownerUserId: 'owner', agentId: 'agent', principalId: 'principal', deviceId: 'hub' }

function setup(t: TestContext, overrides: Partial<Parameters<typeof createAutomationDispatcher>[0]> = {}) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(EXECUTION_SCHEMA_SQL + 'CREATE TABLE memory_redactions (agent_id TEXT, subject_id TEXT, disabled INTEGER, scope_key TEXT);')
  const executions = createExecutionStore(db)
  const controller = new AbortController()
  let at = Date.now()
  const input = {
    taskId: 'inspect-task', workspaceId: 'workspace', repositoryId: 'repo', ruleId: 'rule',
    policyVersion: 'v1', deadlineMs: at + 60_000, targetRef: 'refs/heads/main',
    event: 'push', sha: 'a'.repeat(40), untrusted: true,
  }
  executions.createTask({
    ...identity, ...input, subject: automationSubject(input), correlationId: 'correlation',
    budgetUnits: 1, maxAttempts: 1, now: at,
  })
  const dispatcher = createAutomationDispatcher({
    db, identity, executions, now: () => at, signal: controller.signal, allowsText: () => true, ...overrides,
  })
  return { db, executions, input, dispatcher, controller, setTime: (time: number) => { at = time } }
}

test('inspection produces one bound receipt and an independently reproducible metadata report', t => {
  const { executions, input, dispatcher } = setup(t)
  assert.equal(dispatcher.execute(input, () => {}), 'succeeded')
  assert.equal(dispatcher.execute(input, () => {}), 'succeeded')
  const runs = executions.listExecutions(identity)
  assert.equal(runs.length, 1)
  const [run] = runs
  assert.ok(run)
  assert.equal(run.attempt, 1)
  assert.equal(executions.getApproval(run)?.status, 'approved')
  assert.equal(executions.getTask(run)?.remainingBudget, 0)
  const report = automationInspectionReport(input)
  const receipts = executions.listReceipts(run)
  assert.equal(report.revision, 'reported')
  assert.equal(report.acceptance, 'not_evaluated')
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0]?.evidenceSha256, createHash('sha256').update(JSON.stringify(report)).digest('hex'))
  assert.equal(dispatcher.execute({ ...input, targetRef: 'refs/heads/other' }, () => {}), 'failed')
})

test('host approval, policy intersection, deadline, and revocation gate dispatch', t => {
  const state = setup(t)
  const { db, input, dispatcher, executions, setTime } = state
  assert.equal(dispatcher.execute(input, () => { throw new Error('rule disabled') }), 'failed')
  db.prepare('INSERT INTO memory_redactions VALUES (?,?,1,?)').run(identity.agentId, identity.principalId, '')
  assert.equal(dispatcher.execute(input, () => {}), 'failed')
  db.exec('DELETE FROM memory_redactions')
  setTime(input.deadlineMs)
  assert.equal(dispatcher.execute(input, () => {}), 'failed')
  assert.equal(executions.listExecutions(identity).length, 0)

  const denied = setup(t, {
    policies: { device: { operations: ['automation.inspect'], risks: ['L0_READ'],
      data: { execute: ['ordinary'], read: ['ordinary'] } } },
  })
  assert.equal(denied.dispatcher.execute(denied.input, () => {}), 'failed')
  assert.equal(denied.executions.listExecutions(identity).length, 0)
})

test('authority loss after start freezes the attempt without a success receipt', t => {
  const { executions, input, dispatcher, controller } = setup(t)
  const guard = () => {
    if (executions.listExecutions(identity).some(run => run.status === 'running')) controller.abort()
  }
  assert.equal(dispatcher.execute(input, guard), 'unknown')
  assert.equal(dispatcher.execute(input, () => {}), 'unknown')
  const [run] = executions.listExecutions(identity)
  assert.ok(run)
  assert.equal(run.status, 'unknown')
  assert.deepEqual(executions.listReceipts(run), [])
  const lease = executions.getLease(run)
  assert.ok(lease)
  assert.notEqual(lease.revokedAt, null)
})

test('authority loss before start closes the queued lease', t => {
  const { executions, input, dispatcher } = setup(t)
  const guard = () => {
    if (executions.listExecutions(identity).some(run => run.status === 'queued')) throw new Error('rule disabled')
  }
  assert.equal(dispatcher.execute(input, guard), 'failed')
  const [run] = executions.listExecutions(identity)
  assert.ok(run)
  assert.equal(run.status, 'cancelled')
  assert.deepEqual(executions.listReceipts(run), [])
  assert.equal(dispatcher.execute(input, () => {}), 'failed')
})
