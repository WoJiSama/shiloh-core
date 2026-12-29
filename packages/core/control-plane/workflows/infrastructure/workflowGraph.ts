import { createHash } from 'node:crypto'
import { parse, stringify } from 'yaml'
import type { WorkflowEdge, WorkflowGraph, WorkflowHandoff, WorkflowTaskBook, WorkflowBinding, WorkflowLane, WorkflowDefinition, WorkflowTrigger, ExecutionMode, ExecutionPlan, WorkflowRun, WorkflowStep, WorkflowNode } from '../../../contracts/workflows.js'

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

function validateNode(value: unknown, lanes?: readonly WorkflowLane[]) {
  const node = record(value, ['id', 'kind', 'label', 'x', 'y', 'goal', 'target', 'condition', 'loopLimit', 'cost', 'agentId', 'triggerMode', 'schedule', ...(lanes ? ['laneId', 'fresh', 'mode', 'coordinator'] : [])])
  id(node.id)
  text(node.label, 256)
  if (lanes) {
    choice(node.kind,['action','coordinator','if','approval','trigger','finish','notify'])
    const lane=lanes.find(item=>item.id===node.laneId)
    if (!lane || Object.hasOwn(node,'target') || Object.hasOwn(node,'agentId')) reject('Only lanes bind actors')
    if (node.mode!==undefined) validateMode(node.mode)
    if (node.fresh!==undefined && typeof node.fresh!=='boolean') reject('Invalid isolation')
    if (node.kind==='action' && ['human','system'].includes(lane.binding.kind)) reject('An action needs an executor')
    if (node.kind==='coordinator') {
      if (lane.binding.kind==='human') reject('Coordinator cannot use a manual lane')
      const f=record(node.coordinator,['deviceIds','laneIds','tools','maxChildren','maxParallel','maxBudget','maxQuestions'])
      for (const field of ['deviceIds','laneIds','tools']) {
        const values=f[field]
        array(values,64)
        values.forEach(value=>id(value))
        if (new Set(values).size!==values.length) reject('Duplicate coordinator target')
      }
      for (const tool of f.tools as string[]) choice(tool,['agy','codex','deepseekHarness'])
      const targets=f.laneIds as string[]
      if (!targets.length || targets.some(key=>key===lane.id || !lanes.some(l=>l.id===key))) reject('Invalid coordinator lane')
      integer(f.maxChildren,1,32)
      integer(f.maxParallel,1,Math.min(8,f.maxChildren))
      integer(f.maxBudget,1,1e9)
      if (f.maxQuestions!==undefined) integer(f.maxQuestions,0,4)
      text(node.goal,4096)
    } else if (node.coordinator!==undefined) reject('Unexpected coordinator')
  } else choice(node.kind, ['trigger', 'cli', 'agent', 'if', 'approval', 'finish'])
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
    if (!['cli','agent','action','coordinator'].includes(String(node.kind))) reject('Unexpected node budget')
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
    if (node.kind !== 'if' && node.kind !== 'cli' && node.kind !== 'action') reject('Unexpected loop bound')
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
    (edge.from === edge.to && graph.nodes.some(node => node.id === edge.from && (node.kind === 'cli' || node.kind === 'action'))))
}

export function validateGraph(value: unknown): WorkflowGraph {
  const input = record(value, ['id', 'title', 'nodes', 'edges', 'limits','version','lanes','projectId'])
  let lanes:WorkflowLane[]|undefined
  if(input.version===2) {
    array(input.lanes,64)
    if(!input.lanes.length) reject('Missing lanes')
    lanes=input.lanes.map(validateLane)
    if(new Set(lanes.map(l=>l.id)).size!==lanes.length) reject('Duplicate lane')
    if(input.projectId!==undefined) id(input.projectId)
  } else if(input.version!==undefined || input.lanes!==undefined || input.projectId!==undefined) reject('Unsupported workflow version')
  id(input.id)
  text(input.title, 256)
  const limits = record(input.limits, ['maxSteps', 'maxBudget', 'maxTimeMs'])
  integer(limits.maxSteps, 1, 256)
  integer(limits.maxBudget, 0, 1e9)
  integer(limits.maxTimeMs, 1000, 7 * 24 * 60 * 60_000)
  array(input.nodes, 64)
  array(input.edges, 192)
  input.nodes.forEach(node=>validateNode(node,lanes))
  input.edges.forEach(validateEdge)
  const graph = input as unknown as WorkflowGraph
  if (lanes) checkFence(graph, Object.fromEntries(lanes.map(l=>[l.id,l.binding])))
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

const modes = ['review','auto','fast'] as const
export function validateMode(mode:unknown):asserts mode is ExecutionMode { choice(mode,modes) }
export function restrictMode(base:ExecutionMode,...requested:(ExecutionMode|undefined)[]) {
  return requested.reduce<ExecutionMode>((current,next)=>next && modes.indexOf(next)<modes.indexOf(current)?next:current,base)
}
function validateBinding(value:unknown):WorkflowBinding {
  const b=record(value,['kind','target','deviceId','personaId','repositoryId','model'])
  switch(b.kind) {
    case 'cli': {
      record(b,['kind','target','repositoryId'])
      validateNode({id:'lane',label:'executor',kind:'cli',target:b.target})
      if (b.repositoryId!==undefined) id(b.repositoryId)
      const target=b.target as NonNullable<WorkflowNode['target']>
      if (target.tool==='agy' && (target.permission!=='read-only'||target.continueSession)) reject('Unsupported CLI capability')
      break
    }
    case 'role':
      record(b,['kind','personaId','deviceId'])
      id(b.personaId)
      if (b.deviceId!==undefined) id(b.deviceId)
      break
    case 'model':
      record(b,['kind','model'])
      text(b.model,128)
      break
    case 'system': case 'human': record(b,['kind']); break
    default: reject('Invalid lane binding')
  }
  return b as WorkflowBinding
}
function validateLane(value:unknown) {
  const lane=record(value,['id','label','binding','mode','continueSession'])
  id(lane.id)
  text(lane.label,256)
  if(lane.mode!==undefined) validateMode(lane.mode)
  if(lane.continueSession!==undefined && typeof lane.continueSession!=='boolean') reject('Invalid lane continuity')
  validateBinding(lane.binding)
  return lane as WorkflowLane
}
function checkFence(graph:WorkflowGraph,bindings:Record<string,WorkflowBinding>) {
  for (const node of graph.nodes) {
    const fence=node.coordinator
    if(!fence) continue
    if(fence.maxBudget>graph.limits.maxBudget) reject('Coordinator exceeds run budget')
    for (const key of fence.laneIds) {
      const b=bindings[key]
      if(!b || b.kind==='human'||b.kind==='system') reject('Invalid dispatch destination')
      if(b.kind==='cli' && (!fence.deviceIds.includes(b.target.deviceId) || !fence.tools.includes(b.target.tool) ||
        b.target.allowNativeSubagents || (b.target.permission!=='read-only' && (!graph.projectId || !b.repositoryId)))) reject('Outside dispatch fence')
      if(b.kind==='role' && b.deviceId && !fence.deviceIds.includes(b.deviceId)) reject('Outside device fence')
    }
  }
}
export function convertWorkflowGraph(value:unknown):WorkflowGraph {
  const graph=structuredClone(validateGraph(value))
  if(graph.version===2) return graph
  const lanes:WorkflowLane[]=[]
  const mapping=new Map<string,string>()
  const nodes=graph.nodes.map(({target,agentId,kind,...node},i):WorkflowNode=>{
    const binding:WorkflowBinding=target ? {kind:'cli',target} : kind==='agent' ? {kind:'role',personaId:agentId??'default'} :
      {kind:kind==='approval'?'human':'system'}
    const key=hashWorkflowValue(binding)
    let laneId=mapping.get(key)
    if(!laneId) {
      laneId='lane-'+(lanes.length+1)
      mapping.set(key,laneId)
      lanes.push({id:laneId,label:target?.tool??agentId??binding.kind,binding,
        ...(target?{continueSession:target.continueSession===true}:{})})
    }
    return {...node,kind:kind==='cli'||kind==='agent'?'action':kind,laneId,x:lanes.findIndex(l=>l.id===laneId)*260+56,y:72+i*134}
  })
  return validateGraph({...graph,version:2,lanes,nodes})
}
export function resolveExecutionPlan(definition:Pick<WorkflowDefinition,'graph'|'revision'|'hash'>,input:WorkflowTrigger,
  policy:{mode:ExecutionMode;revision:number}):ExecutionPlan {
  const {graph,revision,hash}=definition
  const lanes=graph.lanes??[]
  const replacements=input.bindings===undefined ? {} : record(input.bindings,lanes.map(l=>l.id))
  if (input.mode!==undefined) validateMode(input.mode)
  if (graph.version===2 && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(input.requestId)) reject('Unsafe task identifier')
  const bindings=Object.fromEntries(lanes.map(lane=>{
    const binding=Object.hasOwn(replacements,lane.id)?validateBinding(replacements[lane.id]):lane.binding
    if ((['human','system'].includes(lane.binding.kind) || ['human','system'].includes(binding.kind)) && lane.binding.kind!==binding.kind)
      reject('Incompatible lane binding')
    return [lane.id,binding]
  }))
  checkFence(graph,bindings)
  const snapshot={revision,hash,bindings,mode:restrictMode(policy.mode,input.mode),policyRevision:policy.revision,
    ...(graph.projectId ? {projectId:graph.projectId}:{})}
  return {...snapshot,fingerprint:hashWorkflowValue({...snapshot,taskBook:input.taskBook})}
}
export function effectiveNode(run:WorkflowRun, step:WorkflowStep):WorkflowNode {
  const original=run.graph.nodes.find(item=>item.id===step.nodeId)!
  if(!run.plan) return original
  const laneId=step.childLaneId??original.laneId!
  const binding=run.plan.bindings[laneId]!
  if(!step.childId && original.kind!=='action' && original.kind!=='coordinator') return original
  const node:WorkflowNode=step.childId?{id:original.id,kind:'action',label:original.label,laneId,goal:step.childGoal!,fresh:true}:original
  if(binding.kind==='cli') {
    const lane=run.graph.lanes!.find(item=>item.id===laneId)!
    const target={...binding.target,continueSession:!node.fresh && binding.target.tool!=='agy' && lane.continueSession!==false}
    if(original.kind==='coordinator') target.allowNativeSubagents=false
    if(node.kind==='coordinator') { target.permission='read-only';target.continueSession=false }
    return {...node,kind:'cli',target}
  }
  return {...node,kind:'agent',agentId:binding.kind==='role'?binding.personaId:'platform'}
}
export function executionMode(run:WorkflowRun,node:WorkflowNode):ExecutionMode {
  return restrictMode(run.plan?.mode??'auto',run.graph.lanes?.find(l=>l.id===node.laneId)?.mode,node.mode)
}
export function boundTargets(graph:WorkflowGraph) {
  return graph.lanes ? graph.lanes.flatMap(l=>l.binding.kind==='cli'?[l.binding.target]:[]) :
    graph.nodes.flatMap(n=>n.target?[n.target]:[])
}
