import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createStandaloneDag, executeBatchInspection } from '../../apps/server/bootstrap/standaloneDag.js'
import type { DagNode, DagOutcome } from '../../apps/server/bootstrap/standaloneDag.js'
import { compileScenePack, getScenePackMetadata } from '../../packages/core/control-plane/extensions/infrastructure/scenePack.js'
import { DAG_SCHEMA_SQL } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDagSchema.js'
import { createExecutionStore, EXECUTION_SCHEMA_SQL } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import type { PluginInvocation } from '../../packages/plugin-sdk/contracts/pluginSdk.js'
import { batchInspectionPack, hubBatchHealth } from '../../plugins/batch-inspection/index.js'
import { hubHealth } from '../../plugins/hub-observer/index.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function setup(budgetUnits = 5) {
  const db = new DatabaseSync(':memory:')
  db.exec(EXECUTION_SCHEMA_SQL + DAG_SCHEMA_SQL)
  const executions = createExecutionStore(db)
  let at = 10
  const now = () => at
  const controller = new AbortController()
  const parent = {
    tenantId: 'tenant', ownerUserId: 'owner', agentId: 'agent', principalId: 'principal', deviceId: 'device',
    taskId: 'parent-task', executionId: 'parent-execution', correlationId: 'correlation', policyVersion: 'policy',
    capabilityId: hubBatchHealth.id, signal: controller.signal, input: { scope: 'hub' },
  }
  executions.createTask({ ...parent, deadlineMs: 1_000, subject: 'batch', workspaceId: 'hub', now: now(), budgetUnits, maxAttempts: 1 })
  const approvalId = 'parent-approval'
  executions.requestApproval({ ...parent, approvalId, expectedAttempt: 1, now: now() })
  const run = executions.approveAndDispatch({ ...parent, approvalId, leaseExpiresAt: 900, now: now() })
  executions.startExecution({ ...run, now: now() })
  const dag = createStandaloneDag({ db, executions, now })
  return { db, dag, parent, executions, controller, now, setNow: (next: number) => { at = next } }
}

const nodes: DagNode[] = [
  { id: 'a', capabilityId: 'read.a', input: null, dependsOn: [], maxAttempts: 2 },
  { id: 'b', capabilityId: 'read.b', input: null, dependsOn: [], maxAttempts: 2 },
  { id: 'c', capabilityId: 'read.c', input: null, dependsOn: ['a', 'b'], maxAttempts: 1 },
]

test('independent children start together, preserve receipts and recover a blocked successor', async () => {
  const { db, dag, parent, executions, now } = setup()
  try {
    const calls: string[] = []
    const secondStarted = deferred<void>()
    let fail = true
    const dispatch = async (child: PluginInvocation, inputs: ReadonlyMap<string, unknown>): Promise<DagOutcome> => {
      calls.push(child.capabilityId)
      const run = executions.getExecution(child)!
      assert.equal(run.parentExecutionId, parent.executionId)
      assert.equal(run.parentTaskId, parent.taskId)
      assert.equal(run.correlationId, parent.correlationId)
      assert.equal(executions.getLease(run)?.expiresAt, 900)
      if (child.capabilityId === 'read.a') await secondStarted.promise
      if (child.capabilityId === 'read.b') {
        secondStarted.resolve()
        if (fail) return { status: 'failed' }
      }
      if (child.capabilityId === 'read.c') assert.deepEqual([...inputs], [['a', 'read.a'], ['b', 'read.b']])
      return { status: 'succeeded', output: child.capabilityId }
    }
    const first = await dag.run({ parent, nodes, dispatch })
    assert.equal(first.status, 'failed')
    assert.deepEqual(first.nodes.map(node => node.status), ['succeeded', 'failed', 'blocked'])
    assert.equal(executions.getTask(parent)?.remainingBudget, 1)
    fail = false
    const restored = createStandaloneDag({ db, executions, now })
    const result = await restored.run({ parent, nodes: [...nodes].reverse(), dispatch })
    assert.equal(result.status, 'succeeded')
    assert.deepEqual(result.nodes.map(node => node.attempt), [1, 2, 1])
    assert.deepEqual(calls, ['read.a', 'read.b', 'read.b', 'read.c'])
    assert.equal(result.nodes[0]?.executionId, first.nodes[0]?.executionId)
    assert.equal(executions.getTask(parent)?.remainingBudget, 0)
    assert.equal(executions.listReceipts({ ...parent, executionId: first.nodes[1]!.executionId! })[0]?.status, 'failed')
    assert.equal(executions.listReceipts({ ...parent, executionId: result.nodes[1]!.executionId! })[0]?.leaseGeneration, 2)
  } finally { db.close() }
})

test('cycles and excess budget are rejected before dispatch and the bound subject is immutable', async () => {
  const { db, dag, parent, executions } = setup(2)
  try {
    const dispatch = async (): Promise<DagOutcome> => ({ status: 'succeeded' })
    const leaf = nodes[0]!
    await assert.rejects(dag.run({ parent, nodes: [{ ...leaf, dependsOn: ['a'] }], dispatch }), /cycle/)
    await assert.rejects(dag.run({ parent, nodes, dispatch }), /budget/)
    assert.equal(dag.inspect(parent), null)
    assert.equal(executions.getTask(parent)?.remainingBudget, 2)
    await dag.run({ parent, nodes: [leaf], dispatch })
    await assert.rejects(dag.run({ parent, nodes: [{ ...leaf, input: 'replacement' }], dispatch }), /immutable/)
    await assert.rejects(dag.run({ parent: { ...parent, capabilityId: 'other' }, nodes: [leaf], dispatch }), /immutable/)
    await assert.rejects(dag.run({ parent: { ...parent, principalId: 'other' }, nodes: [leaf], dispatch }), /authority mismatch/)
  } finally { db.close() }
})

test('conflicting multimodal evidence is durable, freezes the branch and can be reconciled', async () => {
  const { db, dag, parent, executions, now } = setup()
  try {
    let calls = 0
    const dispatch = async (child: PluginInvocation): Promise<DagOutcome> => {
      calls++
      return child.capabilityId === 'read.a' && calls < 3 ? {
        status: 'succeeded',
        observations: [{ modality: 'text', claim: 'state', value: 'online' }, { modality: 'image', claim: 'state', value: 'offline' }],
      } : { status: 'succeeded' }
    }
    const pending = await dag.run({ parent, nodes, dispatch })
    assert.equal(pending.status, 'evidence_pending')
    assert.deepEqual(pending.nodes.map(node => node.status), ['evidence_pending', 'succeeded', 'blocked'])
    const first = pending.nodes[0]!
    const unknown = executions.getExecution({ ...parent, executionId: first.executionId! })!
    assert.equal(unknown.status, 'unknown')
    assert.equal(executions.listReceipts(unknown)[0]?.status, 'unknown')
    assert.equal(createStandaloneDag({ db, executions, now }).inspect(parent)?.status, 'evidence_pending')
    assert.equal((await dag.run({ parent, nodes, dispatch })).status, 'evidence_pending')
    assert.equal(calls, 2)
    executions.reconcile({ ...parent, executionId: unknown.executionId, status: 'failed', now: now(), source: 'manual', verifiedBy: 'owner',
      evidenceSha256: '0'.repeat(64) })
    assert.equal((await dag.run({ parent, nodes, dispatch })).status, 'succeeded')
    assert.equal(calls, 4)
  } finally { db.close() }
})

test('retiring the signal freezes the running branch and discards late output', async () => {
  const { db, dag, parent, controller, executions } = setup()
  try {
    const started = deferred<void>()
    const complete = deferred<DagOutcome>()
    const result = dag.run({ parent, nodes: [nodes[0]!], async dispatch() {
      started.resolve()
      return complete.promise
    } })
    await started.promise
    controller.abort(new Error('retired'))
    await assert.rejects(result, /retired/)
    complete.resolve({ status: 'succeeded', output: 'late' })
    assert.deepEqual(dag.inspect(parent)?.nodes.map(node => [node.status, node.output]), [['unknown', null]])
    const current = dag.inspect(parent)!.nodes[0]!
    assert.equal(executions.listReceipts({ ...parent, executionId: current.executionId! }).length, 1)
  } finally { db.close() }
})

test('batch scene compiles with both fixed locks and retries only the failed count', async () => {
  const { db, dag, parent } = setup()
  try {
    const calls: string[] = []
    const plugin = compileScenePack(batchInspectionPack, {
      resolveTool: id => [hubHealth, hubBatchHealth].find(tool => tool.id === id),
      approvedMcp: () => false,
      dispatcher: { dispatch: request => executeBatchInspection(request, dag, async child => {
        assert.equal(child.capabilityId, hubHealth.id)
        const { view } = child.input as { view: string }
        calls.push(view)
        if (view === 'execution' && calls.length === 2) throw new Error('confirmed lookup failed')
        return { metric: view, count: view === 'device' ? 3 : 2 }
      }) },
    })
    assert.ok(getScenePackMetadata(plugin)?.['SKILL.md'])
    assert.ok(getScenePackMetadata(plugin)?.prompts?.length)
    assert.equal(getScenePackMetadata(plugin)?.evals?.length, 2)
    const output = await plugin.invoke({ ...parent, capabilityId: 'batch-inspection.overview' })
    assert.deepEqual(output, {
      status: 'succeeded', unknownExecutions: 2, onlineDevices: 3,
      nodes: [
        { id: 'device', status: 'succeeded', attempt: 1 },
        { id: 'execution', status: 'succeeded', attempt: 2 },
        { id: 'summary', status: 'succeeded', attempt: 1 },
      ],
    })
    assert.deepEqual(calls, ['device', 'execution', 'execution'])
  } finally { db.close() }
})
