import { createHash } from 'node:crypto'
import { parse, stringify } from 'yaml'
import type { WorkflowEdge, WorkflowGraph, WorkflowHandoff, WorkflowTaskBook } from '../../../contracts/workflows.js'

export class WorkflowError extends Error {
  constructor(readonly code: 'invalid_request' | 'forbidden' | 'not_found' | 'conflict', message: string = code) {
    super(message)
  }
}

export function reject(message: string): never { throw new WorkflowError('invalid_request', message) }

export function record(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    reject('Invalid workflow fields')
  }
  return value as Record<string, unknown>
}

export function id(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) reject('Invalid identifier')
}

export function integer(value: unknown, min: number, max: number): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) reject('Invalid numeric bound')
}

function text(value: unknown, max: number): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max || value.includes('\0')) {
    reject('Invalid workflow text')
  }
}

function choice<T extends string>(value: unknown, values: readonly T[]): asserts value is T {
  if (typeof value !== 'string' || !values.includes(value as T)) reject('Invalid workflow option')
}

function array(value: unknown, max: number): asserts value is unknown[] {
  if (!Array.isArray(value) || value.length > max) reject('Invalid workflow array')
}

const verdicts = ['PASS', 'FAIL', 'INCONCLUSIVE'] as const
const hashText = (value: string) => createHash('sha256').update(value).digest('hex')

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}'
  }
  return JSON.stringify(value)
}

export const hashWorkflowValue = (value: unknown) => hashText(canonical(value))

function relativePath(path: unknown) {
  text(path, 512)
  if (!path.split('/').every(part => part && part !== '.' && part !== '..' &&
      !/[\\:\u0000-\u001f<>|"*?]/u.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part) &&
      part === part.trim() && !part.endsWith('.'))) {
    reject('Invalid repository-relative path')
  }
}

export function validateTaskBook(value: unknown): WorkflowTaskBook {
  const input = record(value, ['content', 'path', 'sha256'])
  if (typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(input.sha256)) reject('Invalid task book digest')
  if ((input.content === undefined) === (input.path === undefined)) reject('Choose one task book source')
  if (input.content !== undefined) {
    text(input.content, 8192)
    if (hashText(input.content) !== input.sha256) reject('Task book digest mismatch')
  } else relativePath(input.path)
  return input as WorkflowTaskBook
}

export function validateHandoff(value: unknown): WorkflowHandoff {
  const input = record(value, ['summary', 'taskBook', 'changedFiles', 'errors', 'artifacts', 'exitCode', 'ciGreen', 'verdict', 'sessionRef'])
  if (input.summary !== undefined) text(input.summary, 1024)
  if (input.taskBook !== undefined) validateTaskBook(input.taskBook)
  for (const field of ['changedFiles', 'errors', 'artifacts'] as const) {
    const items = input[field]
    if (items === undefined) continue
    array(items, 16)
    for (const item of items) {
      if (field === 'changedFiles') relativePath(item)
      else if (field === 'artifacts') id(item)
      else text(item, 256)
    }
  }
  if (input.exitCode !== undefined) integer(input.exitCode, 0, 65535)
  if (input.ciGreen !== undefined && typeof input.ciGreen !== 'boolean') reject('Invalid CI evidence')
  if (input.verdict !== undefined) choice(input.verdict, verdicts)
  if (input.sessionRef !== undefined) id(input.sessionRef)
  return input as WorkflowHandoff
}

function validateNode(value: unknown) {
  const node = record(value, ['id', 'kind', 'label', 'x', 'y', 'goal', 'target', 'condition', 'loopLimit', 'cost', 'agentId', 'triggerMode', 'schedule'])
  id(node.id)
  text(node.label, 256)
  choice(node.kind, ['trigger', 'cli', 'agent', 'if', 'approval', 'finish'])
  for (const position of [node.x, node.y]) {
    if (position !== undefined && (typeof position !== 'number' || !Number.isFinite(position) || Math.abs(position) > 1e6)) {
      reject('Invalid node position')
    }
  }
  if (node.goal !== undefined) text(node.goal, 4096)
  if (node.kind === 'cli') {
    const target = record(node.target, ['deviceId', 'workspaceId', 'tool', 'permission', 'allowNativeSubagents', 'continueSession', 'includeExperience'])
    id(target.deviceId)
    id(target.workspaceId)
    choice(target.tool, ['agy', 'codex', 'deepseekHarness'])
    choice(target.permission, ['read-only', 'worktree', 'approve-write'])
    for (const flag of [target.allowNativeSubagents, target.continueSession, target.includeExperience]) {
      if (flag !== undefined && typeof flag !== 'boolean') reject('Invalid CLI option')
    }
    if (target.permission === 'read-only' && target.allowNativeSubagents) reject('Read-only CLI cannot spawn native subagents')
  } else if (node.target !== undefined) reject('CLI target required')
  if (node.agentId !== undefined) {
    if (node.kind !== 'agent') reject('Unexpected agent target')
    id(node.agentId)
  }
  if (node.cost !== undefined) {
    if (node.kind !== 'cli' && node.kind !== 'agent') reject('Unexpected node budget')
    integer(node.cost, 1, 1e9)
  }
  if (node.kind === 'trigger') {
    if (node.triggerMode !== undefined) choice(node.triggerMode, ['manual', 'schedule', 'idle-quota', 'github'])
    if (node.triggerMode === 'schedule') {
      text(node.schedule, 128)
      if (!/^[\d*,/\-]+(?: [\d*,/\-]+){4}$/u.test(node.schedule)) reject('Invalid UTC cron schedule')
    } else if (node.schedule !== undefined) reject('Unexpected schedule')
  } else if (node.triggerMode !== undefined || node.schedule !== undefined) reject('Unexpected trigger settings')
  if (node.kind === 'if') {
    const condition = record(node.condition, ['kind', 'expected', 'goal'])
    choice(condition.kind, ['exit-code', 'ci-green', 'verdict'])
    if (condition.kind === 'exit-code') integer(condition.expected, 0, 65535)
    else if (condition.expected !== undefined) reject('Unexpected exit code')
    if (condition.goal !== undefined) {
      if (condition.kind !== 'verdict') reject('Unexpected verdict goal')
      text(condition.goal, 1024)
    }
  } else if (node.condition !== undefined) reject('Unexpected IF settings')
  if (node.loopLimit !== undefined) {
    if (node.kind !== 'if' && node.kind !== 'cli') reject('Unexpected loop bound')
    integer(node.loopLimit, 1, 32)
  }
}

function validateEdge(value: unknown) {
  const edge = record(value, ['id', 'from', 'to', 'when', 'fromPort', 'toPort'])
  for (const property of [edge.id, edge.from, edge.to]) id(property)
  if (edge.when !== undefined) choice(edge.when, verdicts)
  for (const attachment of [edge.fromPort, edge.toPort]) {
    if (attachment === undefined) continue
    const port = record(attachment, ['side', 'offset'])
    choice(port.side, ['top', 'right', 'bottom', 'left'])
    if (typeof port.offset !== 'number' || !Number.isFinite(port.offset) || port.offset < 0 || port.offset > 1) reject('Invalid edge offset')
  }
}

export function reachable(edges: readonly WorkflowEdge[], from: string, to: string) {
  const pending = [from], visited = new Set<string>()
  while (pending.length) {
    const node = pending.pop()!
    if (node === to) return true
    if (visited.has(node)) continue
    visited.add(node)
    for (const edge of edges) if (edge.from === node) pending.push(edge.to)
  }
  return false
}

export function loopEdges(graph: WorkflowGraph) {
  return graph.edges.filter(edge => (edge.when === 'FAIL' && reachable(graph.edges, edge.to, edge.from)) ||
    (edge.from === edge.to && graph.nodes.some(node => node.id === edge.from && node.kind === 'cli')))
}

export function validateGraph(value: unknown): WorkflowGraph {
  const input = record(value, ['id', 'title', 'nodes', 'edges', 'limits'])
  id(input.id)
  text(input.title, 256)
  const limits = record(input.limits, ['maxSteps', 'maxBudget', 'maxTimeMs'])
  integer(limits.maxSteps, 1, 256)
  integer(limits.maxBudget, 0, 1e9)
  integer(limits.maxTimeMs, 1000, 7 * 24 * 60 * 60_000)
  array(input.nodes, 64)
  array(input.edges, 192)
  input.nodes.forEach(validateNode)
  input.edges.forEach(validateEdge)
  const graph = input as unknown as WorkflowGraph
  const nodes = new Map(graph.nodes.map(node => [node.id, node]))
  const trigger = graph.nodes.filter(node => node.kind === 'trigger')
  if (trigger.length !== 1 || !graph.nodes.some(node => node.kind === 'finish') || nodes.size !== graph.nodes.length ||
      new Set(graph.edges.map(edge => edge.id)).size !== graph.edges.length ||
      new Set(graph.edges.map(edge => JSON.stringify([edge.from, edge.to, edge.when]))).size !== graph.edges.length) {
    reject('Invalid workflow topology')
  }
  for (const edge of graph.edges) {
    const source = nodes.get(edge.from), target = nodes.get(edge.to)
    if (!source || !target || target.kind === 'trigger' || source.kind === 'finish' ||
        (source.kind === 'if') !== (edge.when !== undefined)) reject('Invalid workflow connection')
  }
  const bounded = loopEdges(graph)
  const acyclic = graph.edges.filter(edge => !bounded.includes(edge))
  for (const edge of bounded) {
    if (nodes.get(edge.from)?.loopLimit === undefined ||
        bounded.filter(loop => loop.from === edge.from).length > 1) reject('Each loop needs one bounded return edge')
  }
  if (acyclic.some(edge => reachable(acyclic, edge.to, edge.from))) reject('Unbounded workflow cycle')
  const start = trigger[0]!.id
  for (const node of graph.nodes) {
    if (!reachable(graph.edges, start, node.id)) reject('Unreachable workflow node')
    if (!graph.nodes.some(end => end.kind === 'finish' && reachable(graph.edges, node.id, end.id))) {
      reject('Workflow node cannot reach a finish')
    }
  }
  return graph
}

export function importWorkflowGraph(source: string, format: 'json' | 'yaml') {
  text(source, 262_144)
  if (format !== 'json' && format !== 'yaml') reject('Invalid workflow format')
  let value: unknown
  try { value = format === 'json' ? JSON.parse(source) : parse(source, { maxAliasCount: 0, uniqueKeys: true }) }
  catch { reject('Invalid workflow document') }
  return validateGraph(value)
}

export function exportWorkflowGraph(graph: WorkflowGraph, format: 'json' | 'yaml') {
  if (format !== 'json' && format !== 'yaml') reject('Invalid workflow format')
  const validated = validateGraph(graph)
  return format === 'json' ? JSON.stringify(validated, null, 2) : stringify(validated)
}
