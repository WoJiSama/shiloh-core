import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WorkflowEngine, exportWorkflowGraph, importWorkflowGraph, workflowTables, workflowTemplates } from '../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migrate } from '../../packages/core/storage-sql/sql/infrastructure/schema.js'
import type { WorkflowGraph } from '../../packages/core/contracts/workflows.js'

const scope = { tenantId: 't', ownerUserId: 'o', actorUserId: 'o' }

test('all four built-in templates reach completion with explicit owner decisions and simulated bound receipts', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migrate(db, 'apply', [{ version: 27, tables: workflowTables }])
  const engine = new WorkflowEngine(db)
  const expected: Record<string, string[]> = {
    'requirements-review': ['draft', 'review', 'draft', 'review', 'implement', 'verify'],
    'nightly-ci': ['inspect', 'repair', 'inspect'],
    'dual-review': ['write', 'review', 'write', 'review'],
    'idle-checkup': ['checkup'],
  }
  for (const graph of workflowTemplates({ deviceId: 'worker', workspaceId: 'repo' })) {
    await engine.save(scope, graph)
    let run = await engine.trigger(scope, graph.id, { requestId: graph.id })
    const tasks: string[] = []
    const expectedTasks = expected[graph.id]!
    for (let index = 0; index < expectedTasks.length; index++) {
      const waiting = run.steps.find(step => step.state === 'WAITING_APPROVAL')
      if (waiting) await engine.decide(scope, run.id, { action: 'approve', stepId: waiting.id })
      const claim = await engine.claim(scope, run.id)
      assert(claim)
      assert.equal(claim.node.id, expectedTasks[index])
      if (claim.node.id === 'implement') {
        assert.equal(claim.sessionRef, 'review-3')
        assert.equal(claim.node.target?.allowNativeSubagents, true)
        assert.equal(claim.node.target?.permission, 'worktree')
      }
      const again = tasks.includes(claim.node.id)
      tasks.push(claim.node.id)
      run = await engine.complete(scope, run.id, claim.stepId, { leaseId: claim.leaseId, status: 'success', output: {
        sessionRef: claim.node.id + '-' + index, summary: 'Approved fixture',
        ...(claim.node.id === 'inspect' ? { ciGreen: again } : {}),
        ...(claim.node.id === 'review' ? { verdict: again ? 'PASS' : 'FAIL' } : {}),
      } })
    }
    assert.equal(run.status, 'SUCCEEDED', graph.id)
    assert.deepEqual(tasks, expectedTasks)
  }
})

test('workflow leases, approval generations, import/export and bounded looping', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migrate(db, 'apply', [{ version: 27, tables: workflowTables }])
  let now = 100
  const engine = new WorkflowEngine(db, { now: () => now, leaseMs: 10 })
  for (const graph of workflowTemplates()) {
    assert.deepEqual(importWorkflowGraph(exportWorkflowGraph(graph, 'json'), 'json'), graph)
    assert.deepEqual(importWorkflowGraph(exportWorkflowGraph(graph, 'yaml'), 'yaml'), graph)
    await engine.save(scope, graph)
  }
  const idle = workflowTemplates()[3]!
  await engine.trigger(scope, idle.id, { requestId: 'idle' })
  const [a, b] = await Promise.all([engine.claim(scope, 'idle'), engine.claim(scope, 'idle')])
  assert.ok(a)
  assert.equal(b, undefined)
  now += 20
  await assert.rejects(engine.complete(scope, 'idle', a.stepId, { leaseId: a.leaseId, status: 'success' }), /conflict/)
  assert.equal((await engine.getRun(scope, 'idle')).status, 'PAUSED')
  assert.equal(await engine.claim(scope, 'idle'), undefined)
  assert.equal((await engine.getRun(scope, 'idle')).status, 'PAUSED')
  await assert.rejects(engine.decide(scope, 'idle', { action: 'retry' }), /conflict/)
  await engine.decide(scope, 'idle', { action: 'mark_not_executed' })
  await engine.decide(scope, 'idle', { action: 'retry' })
  assert.ok(await engine.claim(scope, 'idle'))
  assert.equal((await engine.getRun(scope, 'idle')).budgetUsed, 1)

  const nightly = workflowTemplates()[1]!
  const original = await engine.get(scope, nightly.id)
  const grant = await engine.grant(scope, nightly.id, { hash: original.hash, expectedGeneration: original.grantGeneration, expiresMs: 1000 })
  await engine.trigger(scope, nightly.id, { requestId: 'night' })
  await engine.save(scope, { ...nightly, title: 'Edited' })
  const reverted = await engine.save(scope, nightly)
  assert.equal(reverted.hash, original.hash)
  assert.notEqual(reverted.grantGeneration, grant.grantGeneration)
  assert.deepEqual((await engine.revisions(scope, nightly.id)).map(item => [item.revision, item.graph.title]),
    [[3, nightly.title], [2, 'Edited'], [1, nightly.title]])
  const beforeEligibility = await engine.getRun(scope, 'night')
  assert.equal(await engine.claim(scope, 'night', () => false), undefined)
  assert.equal((await engine.getRun(scope, 'night')).budgetUsed, beforeEligibility.budgetUsed)
  for (let round = 0; round < 4; round++) {
    const inspect = await engine.claim(scope, 'night')
    assert.ok(inspect)
    assert.equal(inspect.node.id, 'inspect')
    const result = await engine.complete(scope, 'night', inspect.stepId, { leaseId: inspect.leaseId, status: 'success', output: { ciGreen: false } })
    assert.equal(result.status, 'PAUSED')
    assert.equal(await engine.claim(scope, 'night'), undefined)
    if (round === 3) {
      assert.equal(result.steps.at(-1)?.waitReason, 'loop_limit')
      await engine.decide(scope, 'night', { action: 'add_round' })
    }
    await engine.decide(scope, 'night', { action: 'approve' })
    const repair = await engine.claim(scope, 'night')
    assert.ok(repair)
    assert.equal(repair.node.id, 'repair')
    assert.equal(repair.blackboard.input[0]?.output.ciGreen, false)
    await engine.complete(scope, 'night', repair.stepId, { leaseId: repair.leaseId, status: 'success' })
  }
  const final = await engine.claim(scope, 'night')
  assert.ok(final)
  const done = await engine.complete(scope, 'night', final.stepId, { leaseId: final.leaseId, status: 'success', output: { ciGreen: true } })
  assert.equal(done.status, 'SUCCEEDED')
})

test('CLI self-loop is bounded and each write follows an individually approved read-only plan', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migrate(db, 'apply', [{ version: 27, tables: workflowTables }])
  let now = 100
  const completions: string[] = []
  const engine = new WorkflowEngine(db, { now: () => now, leaseMs: 10,
    onCompleteTx: async (_tx, _scope, claim, result) => { completions.push(claim.phase + ':' + result.status); return { outcome: 'settled' } } })
  const base = workflowTemplates()[3]!
  const cli = base.nodes[1]!
  const loop = { id: 'again', from: cli.id, to: cli.id }
  const graph: WorkflowGraph = { ...base, limits: { ...base.limits, maxSteps: 12, maxBudget: 5 },
    nodes: base.nodes.map(node => node === cli ? { ...node, loopLimit: 1,
    target: { ...cli.target!, permission: 'approve-write', allowNativeSubagents: true } } : node), edges: [...base.edges, loop] }
  await assert.rejects(engine.save(scope, { ...base, edges: [...base.edges, loop] }), /bounded/)
  await engine.save(scope, graph)
  await engine.trigger(scope, graph.id, { requestId: 'run' })
  for (let iteration = 0; iteration < 2; iteration++) {
    const plan = await engine.claim(scope, 'run')
    assert.ok(plan)
    assert.equal(plan.phase, 'plan')
    assert.equal(plan.node.target?.permission, 'read-only')
    assert.equal(plan.node.target?.allowNativeSubagents, false)
    const planned = await engine.complete(scope, 'run', plan.stepId, { leaseId: plan.leaseId, status: 'success',
      output: { summary: 'Reviewed implementation plan' } })
    assert.equal(planned.status, 'PAUSED')
    assert.equal(await engine.claim(scope, 'run'), undefined)
    await assert.rejects(db.transaction(async tx => {
      await engine.decideTx(tx, scope, 'run', { action: 'approve' })
      throw new Error('rolled back nonce')
    }), /rolled back nonce/)
    assert.equal(await engine.claim(scope, 'run'), undefined)
    await db.transaction(tx => engine.decideTx(tx, scope, 'run', { action: 'approve' }))
    const write = await engine.claim(scope, 'run')
    assert.ok(write)
    assert.equal(write.phase, 'execute')
    assert.equal(write.node.target?.permission, 'worktree')
    assert.equal(write.blackboard.input.at(-1)?.output.summary, 'Reviewed implementation plan')
    const result = await engine.complete(scope, 'run', write.stepId, { leaseId: write.leaseId, status: 'success',
      output: { verdict: 'FAIL' } })
    if (iteration === 1) assert.equal(result.steps.at(-1)?.waitReason, 'loop_limit')
  }
  assert.equal(await engine.claim(scope, 'run'), undefined)
  await engine.decide(scope, 'run', { action: 'add_round' })
  const plan = await engine.claim(scope, 'run')
  assert.ok(plan)
  now += 11
  assert.equal(await engine.claim(scope, 'run'), undefined)
  assert.equal(await engine.claim(scope, 'run'), undefined)
  assert.deepEqual(completions, ['plan:success', 'execute:success', 'plan:success', 'execute:success', 'plan:unknown'])
})

test('parallel branches retain successful artifacts and retry only the failed branch', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migrate(db, 'apply', [{ version: 27, tables: workflowTables }])
  const engine = new WorkflowEngine(db)
  const base = workflowTemplates()[3]!
  const cli = base.nodes[1]!
  const a = { ...cli, id: 'a' }, b = { ...cli, id: 'b' }, join = { ...cli, id: 'join' }
  const graph: WorkflowGraph = { ...base, limits: { ...base.limits, maxSteps: 8, maxBudget: 4 },
    nodes: [base.nodes[0]!, a, b, join, base.nodes[2]!],
    edges: [['start', 'a'], ['start', 'b'], ['a', 'join'], ['b', 'join'], ['join', 'done']]
      .map(([from, to]) => ({ id: from + '-' + to, from: from!, to: to! })) }
  await engine.save(scope, graph)
  await engine.trigger(scope, graph.id, { requestId: 'parallel' })
  const left = await engine.claim(scope, 'parallel'), right = await engine.claim(scope, 'parallel')
  assert.ok(left && right)
  await engine.complete(scope, 'parallel', left.stepId, { leaseId: left.leaseId, status: 'success', output: { artifacts: ['retained'] } })
  await engine.complete(scope, 'parallel', right.stepId, { leaseId: right.leaseId, status: 'failure' })
  assert.equal(await engine.claim(scope, 'parallel'), undefined)
  await engine.decide(scope, 'parallel', { action: 'retry', stepId: right.stepId })
  const retry = await engine.claim(scope, 'parallel')
  assert.ok(retry)
  assert.equal(retry.node.id, right.node.id)
  await engine.complete(scope, 'parallel', retry.stepId, { leaseId: retry.leaseId, status: 'success', output: { summary: 'Retried branch' } })
  const merge = await engine.claim(scope, 'parallel')
  assert.ok(merge)
  assert.equal((await engine.getRun(scope, 'parallel')).budgetUsed, 4)
  assert.equal(merge.node.id, 'join')
  assert.deepEqual(merge.blackboard.input.map(({ stepId, output }) => ({ stepId, output })), [
    { stepId: left.stepId, output: { artifacts: ['retained'] } },
    { stepId: retry.stepId, output: { summary: 'Retried branch' } },
  ])
})
