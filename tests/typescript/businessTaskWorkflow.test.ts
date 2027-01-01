import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TaskWorkflowProgress, TaskWorkflowProgressCommand } from '../../packages/core/contracts/businessTasks.js'
import type { WorkflowGraph } from '../../packages/core/contracts/workflows.js'
import { taskWorkflowPolicy as policy } from '../../packages/core/control-plane/workflows/infrastructure/taskWorkflowHotEdit.js'

const limits = { maxSteps: 20, maxBudget: 10, maxTimeMs: 2000 }
const legacy: WorkflowGraph = {
  id: 'legacy', title: 'Legacy workflow', limits,
  nodes: [
    { id: 'start', kind: 'trigger', label: 'Start' },
    { id: 'approval', kind: 'approval', label: 'Approve' },
    { id: 'finish', kind: 'finish', label: 'Finish' },
  ],
  edges: [
    { id: 'request', from: 'start', to: 'approval' },
    { id: 'approved', from: 'approval', to: 'finish' },
  ],
}
const graph: WorkflowGraph = {
  id: 'workflow', title: 'Task workflow', version: 2, limits,
  lanes: [
    { id: 'system', label: 'System', binding: { kind: 'system' } },
    { id: 'model', label: 'Model', binding: { kind: 'model', model: 'first' } },
  ],
  nodes: [
    { id: 'start', kind: 'trigger', label: 'Start', laneId: 'system' },
    { id: 'prepare', kind: 'action', label: 'Prepare', laneId: 'model' },
    { id: 'check', kind: 'if', label: 'Check', laneId: 'system', condition: { kind: 'verdict' }, loopLimit: 1 },
    { id: 'finish', kind: 'finish', label: 'Finish', laneId: 'system' },
  ],
  edges: [
    { id: 'begin', from: 'start', to: 'prepare' },
    { id: 'check-work', from: 'prepare', to: 'check' },
    { id: 'loop', from: 'check', to: 'prepare', when: 'FAIL' },
    { id: 'pass', from: 'check', to: 'finish', when: 'PASS' },
    { id: 'uncertain', from: 'check', to: 'finish', when: 'INCONCLUSIVE' },
  ],
}

const start = (workflow: WorkflowGraph = graph) =>
  policy.start({ graph: policy.validateGraph(workflow), workflowRevision: 1, runId: 'run', attempt: 1 })
const advance = (progress: TaskWorkflowProgress, command: TaskWorkflowProgressCommand,
  workflow: WorkflowGraph = graph, workflowRevision = 1) =>
  policy.advance({ graph: workflow, workflowRevision, progress, command })
const complete = (progress: TaskWorkflowProgress, nodeId: string, workflow: WorkflowGraph = graph) =>
  advance(progress, { action: 'complete', nodeId }, workflow)
const active = (progress: TaskWorkflowProgress) => progress.lanes.flatMap(lane => lane.active)
const edit = (progress: TaskWorkflowProgress, replacement: WorkflowGraph) =>
  policy.validateEdit({ state: 'RUNNING', graph, progress, replacement })

test('pending tasks mount or replace valid legacy and v2 workflows', () => {
  assert.equal(policy.validateEdit({ state: 'PENDING', graph: null, progress: null, replacement: legacy }), legacy)
  assert.equal(policy.validateEdit({ state: 'PENDING', graph: legacy, progress: null, replacement: graph }), graph)
  assert.throws(() => policy.validateEdit({
    state: 'PENDING', graph: null, progress: null, replacement: { ...graph, edges: [] },
  }), { code: 'validation_error' })
  for (const state of ['FAILED', 'CLOSED', 'CANCELLED'] as const) {
    assert.throws(() => policy.validateEdit({ state, graph, progress: null, replacement: graph }),
      { code: 'invalid_state_transition' })
  }
})

test('edits freeze then-current nodes, traversed edges and lane execution bindings', () => {
  const changedLanes: WorkflowGraph = {
    ...graph,
    lanes: [
      { id: 'system', label: 'System renamed', binding: { kind: 'system' } },
      { id: 'model', label: 'Model', binding: { kind: 'model', model: 'second' } },
    ],
  }
  assert.equal(edit(start(), changedLanes), changedLanes)
  const progress = complete(start(), 'start')
  assert.throws(() => edit(progress, changedLanes), { code: 'workflow_frozen_conflict' })
  for (const id of ['start', 'prepare']) {
    assert.throws(() => edit(progress, {
      ...graph, nodes: graph.nodes.map(node => node.id === id ? { ...node, label: 'Changed' } : node),
    }), { code: 'workflow_frozen_conflict' })
  }
  assert.throws(() => edit(progress, {
    ...graph, edges: graph.edges.map(edge => edge.id === 'begin' ? { ...edge, id: 'changed' } : edge),
  }), { code: 'workflow_frozen_conflict' })
})

test('loop counts survive hot edits and completing a check follows the replacement exit', () => {
  let progress = complete(complete(start(), 'start'), 'prepare')
  progress = advance(progress, { action: 'complete', nodeId: 'check', verdict: 'FAIL' })
  assert.deepEqual(active(progress), [{ nodeId: 'prepare', state: 'running' }])
  assert.deepEqual(progress.loopCounts, { loop: 1 })
  progress = complete(progress, 'prepare')
  progress = advance(progress, { action: 'complete', nodeId: 'check', verdict: 'FAIL' })
  assert.deepEqual(active(progress), [{ nodeId: 'check', state: 'verification' }])
  const replacement: WorkflowGraph = {
    ...graph,
    nodes: [...graph.nodes, { id: 'new-finish', kind: 'finish', label: 'New finish', laneId: 'system' }],
    edges: graph.edges.map(edge => edge.id === 'pass' ? { ...edge, id: 'new-pass', to: 'new-finish' } : edge),
  }
  const latest = policy.validateEdit({ state: 'WAITING', graph, progress, replacement })
  const resumed = advance(progress, { action: 'resume', nodeId: 'check' }, latest, 2)
  const completed = advance(resumed, { action: 'complete', nodeId: 'check', verdict: 'PASS' }, latest, 2)
  assert.deepEqual(active(completed), [{ nodeId: 'new-finish', state: 'running' }])
  assert.equal(completed.workflowRevision, 2)
  assert.deepEqual(completed.loopCounts, { loop: 1 })
  assert.deepEqual(completed.traversedEdgeIds, ['begin', 'check-work', 'loop', 'new-pass'])
  assert.deepEqual(active(progress), [{ nodeId: 'check', state: 'verification' }])
})

test('approval and verification waits freeze nodes and require trusted resume', () => {
  const progress = complete(start(legacy), 'start', legacy)
  assert.deepEqual(active(progress), [{ nodeId: 'approval', state: 'approval' }])
  assert.throws(() => complete(progress, 'approval', legacy), { code: 'invalid_state_transition' })
  const resumed = advance(progress, { action: 'resume', nodeId: 'approval' }, legacy)
  const waiting = advance(resumed, { action: 'wait', nodeId: 'approval', wait: 'verification' }, legacy)
  assert.deepEqual(active(waiting), [{ nodeId: 'approval', state: 'verification' }])
  for (const pointer of [progress, waiting]) {
    assert.throws(() => policy.validateEdit({
      state: 'WAITING', graph: legacy, progress: pointer,
      replacement: { ...legacy, nodes: legacy.nodes.map(node => node.kind === 'approval' ? { ...node, label: 'Changed' } : node) },
    }), { code: 'workflow_frozen_conflict' })
  }
  assert.deepEqual(active(complete(resumed, 'approval', legacy)), [{ nodeId: 'finish', state: 'running' }])
})

test('fan-out records both traversals and a converging step waits for its active predecessor', () => {
  const parallel: WorkflowGraph = {
    ...legacy,
    nodes: [
      legacy.nodes[0]!,
      { id: 'prepare', kind: 'agent', label: 'Prepare' },
      { id: 'collect', kind: 'agent', label: 'Collect' },
      legacy.nodes[2]!,
    ],
    edges: [
      { id: 'prepare-direct', from: 'start', to: 'prepare' },
      { id: 'collect-direct', from: 'start', to: 'collect' },
      { id: 'collect-prepared', from: 'prepare', to: 'collect' },
      { id: 'done', from: 'collect', to: 'finish' },
    ],
  }
  const branched = complete(start(parallel), 'start', parallel)
  assert.deepEqual(branched.traversedEdgeIds, ['prepare-direct', 'collect-direct'])
  assert.throws(() => complete(branched, 'collect', parallel), { code: 'invalid_state_transition' })
  const joined = complete(branched, 'prepare', parallel)
  assert.deepEqual(active(joined), [{ nodeId: 'collect', state: 'running' }])
  assert.deepEqual(joined.traversedEdgeIds, ['prepare-direct', 'collect-direct', 'collect-prepared'])
})
