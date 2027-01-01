import { isDeepStrictEqual } from 'node:util'
import {
  BusinessTaskError,
  type TaskWorkflowLaneProgress,
  type TaskWorkflowPolicy,
  type TaskWorkflowProgress,
} from '../../../contracts/businessTasks.js'
import type { WorkflowGraph, WorkflowLane, WorkflowNode } from '../../../contracts/workflows.js'
import { loopEdges, reachable, validateGraph, WorkflowError } from './workflowGraph.js'

function validateTaskGraph(value: unknown): WorkflowGraph {
  try {
    return validateGraph(value)
  } catch (error) {
    if (error instanceof WorkflowError) throw new BusinessTaskError('validation_error')
    throw error
  }
}

function invalidTransition(): never {
  throw new BusinessTaskError('invalid_state_transition')
}

function requireUnchanged<T>(previous: T | undefined, next: T | undefined) {
  if (previous === undefined || next === undefined || !isDeepStrictEqual(previous, next)) {
    throw new BusinessTaskError('workflow_frozen_conflict')
  }
}

function executionBinding(lane: WorkflowLane) {
  return { binding: lane.binding, mode: lane.mode, continueSession: lane.continueSession }
}

function activate(lanes: TaskWorkflowLaneProgress[], node: WorkflowNode) {
  const laneId = node.laneId ?? null
  let lane = lanes.find(candidate => candidate.laneId === laneId)
  if (!lane) {
    lane = { laneId, completedNodeIds: [], active: [] }
    lanes.push(lane)
  }
  if (!lane.active.some(active => active.nodeId === node.id)) {
    lane.active.push({ nodeId: node.id, state: node.kind === 'approval' ? 'approval' : 'running' })
  }
}

export const taskWorkflowPolicy: TaskWorkflowPolicy = {
  validateGraph: validateTaskGraph,

  validateEdit({ state, graph, progress, replacement }) {
    if (state === 'PENDING') return validateTaskGraph(replacement)
    if (state !== 'RUNNING' && state !== 'WAITING') {
      invalidTransition()
    }
    if (!graph || !progress) throw new BusinessTaskError('workflow_frozen_conflict')
    const next = validateTaskGraph(replacement)
    if (graph.id !== next.id || graph.version !== next.version || graph.projectId !== next.projectId) {
      throw new BusinessTaskError('workflow_frozen_conflict')
    }
    for (const lane of progress.lanes) {
      const frozenNodes = new Set([...lane.completedNodeIds, ...lane.active.map(node => node.nodeId)])
      for (const id of frozenNodes) {
        requireUnchanged(graph.nodes.find(node => node.id === id), next.nodes.find(node => node.id === id))
      }
      if (lane.laneId !== null && frozenNodes.size > 0) {
        const previousLane = graph.lanes?.find(candidate => candidate.id === lane.laneId)
        const nextLane = next.lanes?.find(candidate => candidate.id === lane.laneId)
        requireUnchanged(previousLane && executionBinding(previousLane), nextLane && executionBinding(nextLane))
      }
    }
    for (const id of progress.traversedEdgeIds) {
      requireUnchanged(graph.edges.find(edge => edge.id === id), next.edges.find(edge => edge.id === id))
    }
    return next
  },

  start({ graph, workflowRevision, runId, attempt }) {
    const trigger = graph.nodes.find(node => node.kind === 'trigger')
    if (!trigger) invalidTransition()
    const progress: TaskWorkflowProgress = {
      runId, attempt, workflowRevision, lanes: [], traversedEdgeIds: [], loopCounts: {}, steps: 0,
    }
    activate(progress.lanes, trigger)
    return progress
  },

  advance({ graph, workflowRevision, progress, command }) {
    const next = structuredClone(progress)
    next.workflowRevision = workflowRevision
    const node = graph.nodes.find(candidate => candidate.id === command.nodeId)
    const lane = next.lanes.find(candidate => candidate.laneId === (node?.laneId ?? null))
    const active = lane?.active.find(candidate => candidate.nodeId === command.nodeId)
    if (!node || !lane || !active) invalidTransition()
    if (command.action === 'resume') {
      if (active.state === 'running') invalidTransition()
      active.state = 'running'
      return next
    }
    if (active.state !== 'running') invalidTransition()
    if (command.action === 'wait') {
      active.state = command.wait
      return next
    }

    const bounded = loopEdges(graph)
    const forward = graph.edges.filter(edge => !bounded.includes(edge))
    if (next.lanes.some(candidate => candidate.active.some(other =>
      other.nodeId !== node.id && reachable(forward, other.nodeId, node.id)))) {
      invalidTransition()
    }
    if (next.steps >= graph.limits.maxSteps) invalidTransition()
    const outgoing = graph.edges.filter(edge => edge.from === node.id)
    let selected = outgoing
    if (node.kind === 'if') {
      selected = outgoing.filter(edge => edge.when === (command.verdict ?? 'INCONCLUSIVE'))
    } else {
      const selfLoop = bounded.find(edge => edge.from === node.id && edge.to === node.id)
      if (selfLoop) {
        if (command.verdict === 'FAIL') selected = [selfLoop]
        else if (command.verdict === 'PASS') selected = outgoing.filter(edge => edge !== selfLoop)
        else selected = []
      }
    }
    const loop = selected.find(edge => bounded.includes(edge))
    const count = loop && Object.hasOwn(next.loopCounts, loop.id) ? next.loopCounts[loop.id]! : 0
    if ((node.kind !== 'finish' && selected.length === 0) || (loop && count >= node.loopLimit!)) {
      active.state = 'verification'
      return next
    }
    if (loop) next.loopCounts[loop.id] = count + 1
    next.steps++
    lane.active = lane.active.filter(candidate => candidate !== active)
    if (!lane.completedNodeIds.includes(node.id)) lane.completedNodeIds.push(node.id)
    for (const edge of selected) {
      if (!next.traversedEdgeIds.includes(edge.id)) next.traversedEdgeIds.push(edge.id)
      activate(next.lanes, graph.nodes.find(candidate => candidate.id === edge.to)!)
    }
    return next
  },
}
