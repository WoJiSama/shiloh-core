import { randomUUID } from 'node:crypto'
import type { AuthorizationContext, Authorizer, Permission } from '../../../contracts/authorization.js'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../contracts/persistence.js'
import type {
  WorkflowBlackboard, WorkflowClaim, WorkflowCompletion, WorkflowDecision, WorkflowDefinition, WorkflowEdge,
  ExecutionMode, WorkflowGrant, WorkflowGraph, WorkflowHandoff, WorkflowNode, WorkflowRun, WorkflowStep, WorkflowTrigger, WorkflowVerdict,
} from '../../../contracts/workflows.js'
import { effectiveNode, executionMode, resolveExecutionPlan, restrictMode, hashWorkflowValue, id, integer, loopEdges, reachable, record, reject, validateGraph, validateHandoff,
  validateTaskBook, WorkflowError } from './workflowGraph.js'

export { workflowTables } from '../../../contracts/workflows.js'
export { exportWorkflowGraph, importWorkflowGraph, WorkflowError } from './workflowGraph.js'
export { workflowTemplates } from './workflowTemplates.js'

type WorkflowScope = DataScope | AuthorizationContext
type Numeric = string | number | bigint
type StoredDefinition = {
  graph_json: string; graph_hash: string; revision_no: Numeric; grant_generation: Numeric; grant_until_ms: Numeric
}
type StoredRevision = Pick<StoredDefinition, 'graph_json' | 'graph_hash' | 'revision_no'>
type StoredRun = { request_hash: string; run_json: string }

type Options = {
  now?: () => number
  policy?: (tx:SqlExecutor) => Promise<{mode:ExecutionMode;revision:number}>
  persistRun?: (tx:SqlExecutor,scope:DataScope,run:WorkflowRun,initial:boolean,nowMs:number) => Promise<void>
  leaseMs?: number
  authorizer?: Authorizer & { assertCurrent?(tx: SqlExecutor, scope: AuthorizationContext): Promise<void> }
  /** Borrow the same SQL transaction for a durable dispatch intent and execution/lease locks. */
  onReconcileTx?: (tx: SqlExecutor, scope: DataScope, runId: string, step: WorkflowStep, decision: WorkflowDecision, nowMs: number) => Promise<void>
  onClaimTx?: (tx: SqlExecutor, scope: DataScope, claim: WorkflowClaim, nowMs: number) => Promise<void>
  onCompleteTx?: (tx: SqlExecutor, scope: DataScope, claim: WorkflowClaim, result: WorkflowCompletion, nowMs: number) => Promise<{ outcome: 'settled' | 'expired_unknown' }>
}

const filter = 'tenant_id=? AND owner_user_id=?'
const ownerKey = (scope: DataScope) => [scope.tenantId, scope.ownerUserId] as const
const scopeKey = (scope: DataScope) => [...ownerKey(scope), scope.actorUserId] as const
const terminal = (step: WorkflowStep) => step.state === 'SUCCEEDED' || step.state === 'STOPPED' || step.resolution === 'replaced'
const activeApproval = (definition: WorkflowDefinition, run: WorkflowRun, now: number) =>
  definition.hash === run.hash && definition.grantGeneration === run.grantGeneration && definition.grantExpiresMs > now

function deserialize(row: StoredDefinition): WorkflowDefinition {
  return { graph: JSON.parse(row.graph_json) as WorkflowGraph, hash: row.graph_hash, revision: Number(row.revision_no),
    grantGeneration: Number(row.grant_generation), grantExpiresMs: Number(row.grant_until_ms) }
}

async function scopeLock(tx: SqlExecutor, scope: DataScope) {
  const clause = tx.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE actor_user_id=VALUES(actor_user_id)' :
    'ON CONFLICT (tenant_id,owner_user_id,lock_id) DO UPDATE SET actor_user_id=excluded.actor_user_id'
  await tx.execute('INSERT INTO workflow_scope_lock (tenant_id,owner_user_id,actor_user_id,lock_id) VALUES (?,?,?,?) ' +
    clause, [...scopeKey(scope), 'engine'])
}

function nodeFor(run: WorkflowRun, step: WorkflowStep) {
  return effectiveNode(run,step)
}

function enqueue(run: WorkflowRun, nodeId: string, inputId: string | undefined) {
  const pending = run.steps.find(step => !step.childId && step.nodeId === nodeId && step.state === 'READY')
  if (pending) {
    if (inputId && !pending.inputIds.includes(inputId)) pending.inputIds.push(inputId)
    return
  }
  run.steps.push({ id: randomUUID(), nodeId, state: 'READY', inputIds: inputId ? [inputId] : [] })
}

function sendEdges(run: WorkflowRun, step: WorkflowStep, edges: readonly WorkflowEdge[]) {
  if (step.childId) return
  const kind = nodeFor(run, step).kind
  const inherited = (kind === 'if' || kind === 'approval') && step.inputIds.length > 0
  for (const edge of edges) {
    if (inherited) for (const inputId of step.inputIds) enqueue(run, edge.to, inputId)
    else enqueue(run, edge.to, step.id)
  }
}

function inputOutputs(run: WorkflowRun, step: WorkflowStep) {
  return step.inputIds.flatMap(inputId => {
    const input = run.steps.find(candidate => candidate.id === inputId)
    return input?.output ? [{ stepId: input.id, nodeId: input.nodeId, output: input.output }] : []
  })
}

function blackboard(run: WorkflowRun, step: WorkflowStep): WorkflowBlackboard {
  return {
    trigger: run.taskBook ? { taskBook: run.taskBook } : {},
    shared: run.steps.flatMap(candidate => candidate.state === 'SUCCEEDED' && candidate.output
      ? [{ stepId: candidate.id, nodeId: candidate.nodeId, output: candidate.output }] : []).slice(-16),
    input: inputOutputs(run, step),
  }
}

function upstreamLive(run: WorkflowRun, step: WorkflowStep, forward: readonly WorkflowEdge[]) {
  return run.steps.some(other => other.id !== step.id && !terminal(other) && other.nodeId !== step.nodeId &&
    reachable(forward, other.nodeId, step.nodeId))
}

function ifVerdict(run: WorkflowRun, step: WorkflowStep, node: WorkflowNode): WorkflowVerdict {
  const condition = node.condition!
  const outputs = inputOutputs(run, step)
  if (!outputs.length || outputs.length !== step.inputIds.length) return 'INCONCLUSIVE'
  const verdicts = outputs.map(({ output }): WorkflowVerdict => {
    if (condition.kind === 'verdict') return output.verdict ?? 'INCONCLUSIVE'
    if (condition.kind === 'exit-code') {
      if (output.exitCode === undefined) return 'INCONCLUSIVE'
      return output.exitCode === condition.expected ? 'PASS' : 'FAIL'
    }
    if (output.ciGreen === undefined) return 'INCONCLUSIVE'
    return output.ciGreen ? 'PASS' : 'FAIL'
  })
  if (verdicts.includes('INCONCLUSIVE')) return 'INCONCLUSIVE'
  return verdicts.includes('FAIL') ? 'FAIL' : 'PASS'
}

function routeIf(run: WorkflowRun, step: WorkflowStep, node: WorkflowNode, verdict: WorkflowVerdict) {
  step.verdict = verdict
  const next = run.graph.edges.filter(edge => edge.from === step.nodeId && edge.when === verdict)
  const bounded = loopEdges(run.graph).find(edge => next.includes(edge))
  if (bounded && (run.loopCounts[bounded.id] ?? 0) >= node.loopLimit!) {
    step.state = 'WAITING_APPROVAL'
    step.waitReason = 'loop_limit'
    return
  }
  if (!next.length) {
    step.state = 'WAITING_APPROVAL'
    step.waitReason = 'inconclusive'
    return
  }
  if (bounded) run.loopCounts[bounded.id] = (run.loopCounts[bounded.id] ?? 0) + 1
  step.state = 'SUCCEEDED'
  delete step.waitReason
  sendEdges(run, step, next)
}

function finishNode(run: WorkflowRun, step: WorkflowStep) {
  step.state = 'SUCCEEDED'
  delete step.waitReason
  sendEdges(run, step, run.graph.edges.filter(edge => edge.from === step.nodeId))
}

function finishAction(run: WorkflowRun, step: WorkflowStep, success: boolean) {
  const node = nodeFor(run, step)
  const loop = loopEdges(run.graph).find(edge => edge.from === node.id && edge.to === node.id)
  if (!loop || (success && step.output?.verdict === 'PASS')) {
    if (success) {
      step.state = 'SUCCEEDED'
      sendEdges(run, step, run.graph.edges.filter(edge => edge.from === node.id && edge !== loop))
    }
    return
  }
  if (success && step.output?.verdict !== 'FAIL') {
    step.state = 'WAITING_APPROVAL'
    step.waitReason = 'inconclusive'
    return
  }
  if ((run.loopCounts[loop.id] ?? 0) >= node.loopLimit!) {
    step.state = 'WAITING_APPROVAL'
    step.waitReason = 'loop_limit'
    return
  }
  run.loopCounts[loop.id] = (run.loopCounts[loop.id] ?? 0) + 1
  // The same completed write's authorization never carries into the next loop occurrence.
  if (!success) step.resolution = 'replaced'
  enqueue(run, node.id, step.id)
}

function joinChildren(run:WorkflowRun,step:WorkflowStep) {
  const parent=run.steps.find(s=>s.id===step.parentStepId)!
  const children=run.steps.filter(s=>s.parentStepId===parent.id && !s.resolution && s.phase!=='plan')
  if(parent.joined || !children.length || !children.every(s=>s.state==='SUCCEEDED') ||
    run.steps.some(s=>s.parentStepId===parent.id && !terminal(s))) return
  parent.joined=true
  const summary=children.map(s=>s.output?.summary??s.childGoal).join('\n')
  // The coordinator proposal is private. Only the reviewed child results cross lanes.
  parent.output={summary:Array.from(summary).slice(0,250).join('')}
  finishNode(run,parent)
}
function resumeChild(run:WorkflowRun,step:WorkflowStep,answer:string) {
  if(!step.childId || !step.questions?.length || !answer.trim() || Buffer.byteLength(answer)>1024 || answer.includes('\0'))
    throw new WorkflowError('invalid_request')
  const text=step.childGoal+'\n'+answer
  if(Buffer.byteLength(text)>8192) reject('Answer too large')
  step.resolution='replaced'
  step.state='SUCCEEDED'
  delete step.waitReason
  run.steps.push({id:randomUUID(),nodeId:step.nodeId,state:'READY',inputIds:[step.parentStepId!],
    childId:step.childId,parentStepId:step.parentStepId!,childLaneId:step.childLaneId!,childGoal:text,questions:[...step.questions]})
}

function updateStatus(run: WorkflowRun) {
  if (run.status === 'STOPPED') return
  if (run.pauseReason || run.steps.some(step => !terminal(step) &&
      (step.state === 'FAILED' || step.state === 'UNKNOWN' || step.state === 'WAITING_APPROVAL'))) {
    run.status = 'PAUSED'
  } else if (run.steps.every(terminal)) run.status = 'SUCCEEDED'
  else run.status = 'RUNNING'
}

export function expiredMerge(step: WorkflowStep, now: number) {
  // Older reviewing rows have no deadline. They require fresh human confirmation too.
  return step.mergeState === 'reviewing' && (step.mergeLeaseUntilMs ?? 0) <= now
}

function expire(run: WorkflowRun, now: number) {
  for (const step of run.steps) {
    if (step.state === 'RUNNING' && step.leaseUntilMs! <= now) step.state = 'UNKNOWN'
    if (expiredMerge(step, now)) {
      step.mergeState = 'expired'
      delete step.mergeApproved
      delete step.mergeLeaseUntilMs
    }
  }
  if ((run.status === 'RUNNING' || run.status === 'PAUSED') && now >= run.deadlineMs) run.pauseReason = 'deadline'
}

function advance(run: WorkflowRun, definition: WorkflowDefinition, now: number) {
  expire(run, now)
  if (run.status === 'STOPPED' || run.pauseReason) {
    updateStatus(run)
    return
  }
  const forward = run.graph.edges.filter(edge => !loopEdges(run.graph).includes(edge))
  // Automatic nodes are bounded by the same total step limit as dispatched work.
  for (const step of run.steps) {
    if (step.state !== 'READY' || upstreamLive(run, step, forward)) continue
    const node = nodeFor(run, step)
    const mode = executionMode(run,node)
    const needsApproval = node.kind === 'approval' ||
      (node.coordinator && mode==='review') ||
      (node.target?.permission==='approve-write' && step.phase==='execute') ||
      (node.target?.permission === 'worktree' && (run.plan ? mode!=='fast' : !activeApproval(definition, run, now)))
    if (needsApproval && !step.approved) {
      step.state = 'WAITING_APPROVAL'
      step.waitReason = 'approval'
      continue
    }
    if (node.kind === 'cli' || node.kind === 'agent') continue
    if (run.dispatchedSteps >= run.graph.limits.maxSteps) {
      run.pauseReason = 'steps_limit'
      break
    }
    run.dispatchedSteps++
    if (node.kind === 'if') routeIf(run, step, node, ifVerdict(run, step, node))
    else finishNode(run, step)
  }
  updateStatus(run)
}

function sameWorkspace(a: WorkflowNode, b: WorkflowNode) {
  return !!a.target && !!b.target && a.target.deviceId === b.target.deviceId && a.target.workspaceId === b.target.workspaceId
}

function compatibleSession(run: WorkflowRun, step: WorkflowStep, node: WorkflowNode) {
  if (!node.target?.continueSession) return
  if (run.plan) {
    if (node.fresh || step.childId) return
    const source = [...run.steps].reverse().find(s=>s.state==='SUCCEEDED' && !s.childId && s.phase!=='plan' &&
      nodeFor(run,s).laneId===node.laneId && nodeFor(run,s).kind==='cli')
    if (!source || !source.output?.sessionRef || nodeFor(run,source).fresh) return
    const target=nodeFor(run,source).target
    if (target?.permission===node.target.permission && sameWorkspace(node,nodeFor(run,source)) &&
      target.tool===node.target.tool) return source.output.sessionRef
    return
  }
  for (const inputId of [...step.inputIds].reverse()) {
    const source = run.steps.find(input => input.id === inputId)
    if (!source?.output?.sessionRef) continue
    const previous = nodeFor(run, source)
    if (sameWorkspace(node, previous) && node.target.tool === previous.target?.tool) return source.output.sessionRef
  }
}

function claimView(run: WorkflowRun, step: WorkflowStep): WorkflowClaim {
  const node = nodeFor(run, step)
  const sessionRef = compatibleSession(run, step, node)
  const effective = node.target?.permission === 'approve-write'
    ? { ...node, target: { ...node.target, permission: step.phase === 'plan' ? 'read-only' as const : 'worktree' as const,
      ...(step.phase === 'plan' ? { allowNativeSubagents: false, continueSession: false } : {}) } } : node
  const binding=node.laneId && run.plan?.bindings[node.laneId]
  if (binding && effective.target && (!sessionRef || step.phase==='plan')) {
    effective.target={...effective.target,continueSession:false}
  }
  const board=blackboard(run,step)
  if (run.plan) {
    // Native session identifiers are private to their lane and never part of a handoff.
    const safe=(items:WorkflowBlackboard['input'])=>items.map(({output:{sessionRef:_,...output},...item})=>({...item,output}))
    board.shared=step.childId?[]:safe(board.shared)
    board.input=step.childId?(step.phase==='execute'?safe(board.input.filter(row=>run.steps.some(s=>s.id===row.stepId && s.childId===step.childId && s.phase==='plan'))):[]):safe(board.input)
    if(step.childId) board.trigger={}
  }
  return { runId: run.id, stepId: step.id, leaseId: step.leaseId!, leaseUntilMs: step.leaseUntilMs!,
    ...(step.childId?{childId:step.childId}:{}),
    ...(binding?{laneId:node.laneId!,binding,mode:executionMode(run,node)}:{}),
    ...(run.plan?.projectId && binding && binding.kind==='cli' ? {workspace:{projectId:run.plan.projectId,
      repositoryId:binding.repositoryId??binding.target.workspaceId,...(step.childId?{childId:step.childId}:{}),
      ...(node.fresh && !step.childId?{fresh:true,childId:step.id}:{})}}:{}),
    node: effective, blackboard: board, ...(step.phase ? { phase: step.phase } : {}),
    ...(sessionRef && step.phase !== 'plan' ? { sessionRef } : {}) }
}

/** A read-side hint only. claim() still checks policy, leases and eligibility under lock. */
export function workflowNeedsDispatch(run: WorkflowRun, now: number) {
  if (run.status === 'STOPPED' || run.status === 'SUCCEEDED') return false
  if (run.steps.some(step => expiredMerge(step, now) || step.state === 'RUNNING' && step.leaseUntilMs! <= now)) return true
  if (run.pauseReason) return false
  if (now >= run.deadlineMs || run.steps.some(step => step.mergeApproved && step.mergeState === 'pending')) return true
  if (!run.steps.some(step => step.state === 'READY')) return false
  const loops = loopEdges(run.graph)
  const forward = run.graph.edges.filter(edge => !loops.includes(edge))
  return run.steps.some(step => step.state === 'READY' && !upstreamLive(run, step, forward))
}

export class WorkflowEngine {
  private readonly now: () => number
  private readonly leaseMs: number

  constructor(private readonly db: SqlDatabase, private readonly options: Options = {}) {
    this.now = options.now ?? Date.now
    this.leaseMs = options.leaseMs ?? 10 * 60_000
    integer(this.leaseMs, 1, 24 * 60 * 60_000)
  }

  private async authorize(scope: WorkflowScope, permission: Permission, workflowId: string) {
    id(workflowId)
    for (const value of scopeKey(scope)) id(value)
    if ('role' in scope) {
      scope.signal.throwIfAborted()
      if (scope.trustDomain !== 'owner' || (scope.role !== 'owner' && scope.role !== 'member') || scope.actorUserId !== scope.ownerUserId) throw new WorkflowError('forbidden')
      await this.options.authorizer?.authorize(scope, permission, { kind: 'workflow', id: workflowId })
    }
  }

  private authorizeCurrent(tx: SqlExecutor, scope: WorkflowScope) {
    if (!('role' in scope)) return
    scope.signal.throwIfAborted()
    return this.options.authorizer?.assertCurrent?.(tx, scope)
  }

  private definition(executor: SqlExecutor, scope: DataScope, workflowId: string, locked = false) {
    return executor.one<StoredDefinition>('SELECT * FROM workflow_definitions WHERE ' + filter + ' AND workflow_id=?' +
      (locked ? executor.forUpdate : ''), [...ownerKey(scope), workflowId])
  }

  private runRow(executor: SqlExecutor, scope: DataScope, runId: string, locked = false) {
    id(runId)
    return executor.one<StoredRun>('SELECT request_hash,run_json FROM workflow_runs WHERE ' + filter + ' AND run_id=?' +
      (locked ? executor.forUpdate : ''), [...ownerKey(scope), runId])
  }

  private async writeRun(tx: SqlExecutor, scope: DataScope, run: WorkflowRun, now: number) {
    await this.options.persistRun?.(tx,scope,run,false,now)
    await tx.execute('UPDATE workflow_runs SET actor_user_id=?,state_code=?,run_json=? WHERE ' +
      filter + ' AND run_id=?', [scope.actorUserId, run.status, JSON.stringify(run), ...ownerKey(scope), run.id])
  }

  async list(scope: WorkflowScope) {
    await this.authorize(scope, 'read', 'workflows')
    const rows = await this.db.query<StoredDefinition>('SELECT * FROM workflow_definitions WHERE ' + filter +
      ' ORDER BY workflow_id', ownerKey(scope))
    return rows.map(deserialize)
  }

  async get(scope: WorkflowScope, workflowId: string) {
    await this.authorize(scope, 'read', workflowId)
    const row = await this.definition(this.db, scope, workflowId)
    if (!row) throw new WorkflowError('not_found')
    return deserialize(row)
  }

  async save(scope: WorkflowScope, input: WorkflowGraph, expectedRevision?: number) {
    const graph = structuredClone(validateGraph(input))
    await this.authorize(scope, 'write', graph.id)
    if (expectedRevision !== undefined) integer(expectedRevision, 0, Number.MAX_SAFE_INTEGER)
    const hash = hashWorkflowValue(graph)
    return this.db.transaction(async tx => {
      await this.authorizeCurrent(tx, scope)
      await scopeLock(tx, scope)
      const previous = await this.definition(tx, scope, graph.id, true)
      const oldRevision = Number(previous?.revision_no ?? 0)
      if (expectedRevision !== undefined && oldRevision !== expectedRevision) throw new WorkflowError('conflict')
      if (previous?.graph_hash === hash) return deserialize(previous)
      const row = { graph, hash, revision: oldRevision + 1, grantGeneration: Number(previous?.grant_generation ?? 0) + 1, grantExpiresMs: 0 }
      const json = JSON.stringify(graph)
      await tx.execute(`INSERT INTO workflow_revisions (tenant_id,owner_user_id,actor_user_id,workflow_id,
        revision_no,graph_hash,graph_json) VALUES (?,?,?,?,?,?,?)`, [...scopeKey(scope), graph.id, row.revision, hash, json])
      if (previous) {
        await tx.execute('UPDATE workflow_definitions SET actor_user_id=?,graph_json=?,graph_hash=?,revision_no=?,grant_generation=?,grant_until_ms=0 WHERE ' +
          filter + ' AND workflow_id=?', [scope.actorUserId, json, hash, row.revision, row.grantGeneration, ...ownerKey(scope), graph.id])
      } else {
        await tx.execute(`INSERT INTO workflow_definitions (tenant_id,owner_user_id,actor_user_id,workflow_id,graph_json,graph_hash,
          revision_no,grant_generation,grant_until_ms) VALUES (?,?,?,?,?,?,?,?,?)`,
        [...scopeKey(scope), graph.id, json, hash, row.revision, row.grantGeneration, 0])
      }
      return row
    })
  }

  async revisions(scope: WorkflowScope, workflowId: string) {
    await this.authorize(scope, 'read', workflowId)
    const rows = await this.db.query<StoredRevision>('SELECT revision_no,graph_hash,graph_json FROM workflow_revisions WHERE ' +
      filter + ' AND workflow_id=? ORDER BY revision_no DESC LIMIT 100', [...ownerKey(scope), workflowId])
    return rows.map(row => ({ graph: JSON.parse(row.graph_json) as WorkflowGraph, hash: row.graph_hash, revision: Number(row.revision_no) }))
  }

  async grant(scope: WorkflowScope, workflowId: string, input: WorkflowGrant) {
    const { hash, expectedGeneration, expiresMs } = input
    await this.authorize(scope, 'approve', workflowId)
    integer(expiresMs, 1, Number.MAX_SAFE_INTEGER)
    if (expiresMs <= this.now()) reject('Grant already expired')
    return this.setGrant(scope, workflowId, expectedGeneration, expiresMs, hash)
  }

  async revoke(scope: WorkflowScope, workflowId: string, expectedGeneration: number) {
    await this.authorize(scope, 'approve', workflowId)
    return this.setGrant(scope, workflowId, expectedGeneration, 0)
  }

  private async setGrant(scope: WorkflowScope, workflowId: string, generation: number, expiresMs: number, hash?: string) {
    integer(generation, 1, Number.MAX_SAFE_INTEGER)
    return this.db.transaction(async tx => {
      await this.authorizeCurrent(tx, scope)
      await scopeLock(tx, scope)
      const previous = await this.definition(tx, scope, workflowId, true)
      if (!previous) throw new WorkflowError('not_found')
      const definition = deserialize(previous)
      if (definition.grantGeneration !== generation || (hash !== undefined && definition.hash !== hash)) {
        throw new WorkflowError('conflict')
      }
      definition.grantGeneration++
      definition.grantExpiresMs = expiresMs
      await tx.execute('UPDATE workflow_definitions SET actor_user_id=?,grant_generation=?,grant_until_ms=? WHERE ' +
        filter + ' AND workflow_id=?', [scope.actorUserId, definition.grantGeneration, expiresMs, ...ownerKey(scope), workflowId])
      return definition
    })
  }

  async trigger(scope: WorkflowScope, workflowId: string, input: WorkflowTrigger, expectedHash?:string) {
    record(input, ['requestId', 'taskBook','bindings','revision','hash','mode'])
    if(input.revision!==undefined) integer(input.revision,1,Number.MAX_SAFE_INTEGER)
    if((input.revision===undefined)!==(input.hash===undefined)) reject('Expected revision and hash')
    const { requestId } = input
    id(requestId)
    const taskBook = input.taskBook === undefined ? undefined : structuredClone(validateTaskBook(input.taskBook))
    await this.authorize(scope, 'execute', workflowId)
    const requestHash = hashWorkflowValue({ workflowId, taskBook, revision:input.revision, hash:input.hash, bindings:input.bindings, mode:input.mode })
    return this.db.transaction(async tx => {
      await this.authorizeCurrent(tx, scope)
      await scopeLock(tx, scope)
      const old = await this.runRow(tx, scope, requestId, true)
      if (old) {
        if (old.request_hash !== requestHash) throw new WorkflowError('conflict')
        return JSON.parse(old.run_json) as WorkflowRun
      }
      const row = await this.definition(tx, scope, workflowId, true)
      if (!row) throw new WorkflowError('not_found')
      const definition = deserialize(row)
      if(input.revision!==undefined && input.revision!==definition.revision) {
        const previous=await tx.one<StoredRevision>('SELECT revision_no,graph_hash,graph_json FROM workflow_revisions WHERE '+
          filter+' AND workflow_id=? AND revision_no=?',[...ownerKey(scope),workflowId,input.revision])
        if(!previous || previous.graph_hash!==input.hash) throw new WorkflowError('conflict')
        Object.assign(definition,{graph:validateGraph(JSON.parse(previous.graph_json)),revision:input.revision,hash:previous.graph_hash,grantExpiresMs:0})
      }
      if (definition.hash!==hashWorkflowValue(definition.graph) || expectedHash && definition.hash!==expectedHash ||
          input.hash!==undefined && input.hash!==definition.hash) {
        throw new WorkflowError('conflict')
      }
      const now = this.now()
      const run: WorkflowRun = { id: requestId, workflowId, graph: definition.graph, hash: definition.hash,
        grantGeneration: definition.grantGeneration, status: 'RUNNING', createdMs: now, deadlineMs: now + definition.graph.limits.maxTimeMs,
        steps: [], budgetUsed: 0, dispatchedSteps: 0, loopCounts: {}, ...(taskBook ? { taskBook } : {}) }
      if(run.graph.version===2) {
        if(!input.revision && !expectedHash) reject('Select a saved revision')
        const policy=await this.options.policy?.(tx)??{mode:'auto',revision:0}
        if('source' in scope && scope.source!=='console' && scope.source!=='device') policy.mode=restrictMode(policy.mode,'auto')
        run.plan=resolveExecutionPlan(definition,input,policy)
      } else if (input.bindings!==undefined || input.mode!==undefined) reject('Convert legacy graph first')
      enqueue(run, run.graph.nodes.find(node => node.kind === 'trigger')!.id, undefined)
      advance(run, definition, now)
      await this.options.persistRun?.(tx,scope,run,true,now)
      await tx.execute('INSERT INTO workflow_runs (tenant_id,owner_user_id,actor_user_id,run_id,workflow_id,request_hash,state_code,run_json,created_ms) VALUES (?,?,?,?,?,?,?,?,?)',
        [...scopeKey(scope), requestId, workflowId, requestHash, run.status, JSON.stringify(run), now])
      return run
    })
  }

  private async accessRun(scope: WorkflowScope, runId: string, permission: Permission) {
    // The initial read resolves the immutable workflow ID for per-resource authorization.
    const row = await this.runRow(this.db, scope, runId)
    if (!row) throw new WorkflowError('not_found')
    const run = JSON.parse(row.run_json) as WorkflowRun
    await this.authorize(scope, permission, run.workflowId)
    return run
  }

  async getRun(scope: WorkflowScope, runId: string) {
    const observed = await this.accessRun(scope, runId, 'read')
    const now = this.now()
    if (observed.steps.some(step => expiredMerge(step, now) || step.state === 'RUNNING' && step.leaseUntilMs! <= now) ||
        ((observed.status === 'RUNNING' || observed.status === 'PAUSED') && !observed.pauseReason && now >= observed.deadlineMs)) {
      return this.changeRun(scope, runId, 'read', run => { updateStatus(run); return run })
    }
    return observed
  }

  async listRuns(scope: WorkflowScope, workflowId: string) {
    await this.authorize(scope, 'read', workflowId)
    const rows = await this.db.query<StoredRun>('SELECT run_json FROM workflow_runs WHERE ' + filter +
      ' AND workflow_id=? ORDER BY created_ms DESC,run_id LIMIT 100', [...ownerKey(scope), workflowId])
    return rows.map(row => JSON.parse(row.run_json) as WorkflowRun)
  }

  private async changeRun<T>(scope: WorkflowScope, runId: string, permission: Permission,
    change: (run: WorkflowRun, definition: WorkflowDefinition, now: number, tx: SqlExecutor) => Promise<T> | T) {
    await this.accessRun(scope, runId, permission)
    return this.db.transaction(async tx => {
      await this.authorizeCurrent(tx, scope)
      await scopeLock(tx, scope)
      const row = await this.runRow(tx, scope, runId, true)
      if (!row) throw new WorkflowError('not_found')
      const run = JSON.parse(row.run_json) as WorkflowRun
      const current = await this.definition(tx, scope, run.workflowId, true)
      if (!current) throw new WorkflowError('not_found')
      const definition = deserialize(current)
      const now = this.now()
      await this.expireTx(tx, scope, run, now)
      await this.checkPolicy(tx,run,definition)
      const result = await change(run, definition, now, tx)
      if (JSON.stringify(run)!==row.run_json) await this.writeRun(tx, scope, run, now)
      return result
    })
  }

  private async checkPolicy(tx:SqlExecutor,run:WorkflowRun,definition:WorkflowDefinition) {
    if(!run.plan) return
    const policy=await this.options.policy?.(tx)
    const changed=run.grantGeneration!==definition.grantGeneration || (policy && policy.revision!==run.plan.policyRevision)
    if(changed) {
      run.plan.mode=restrictMode(run.plan.mode,policy?.mode,'auto')
      if(policy) run.plan.policyRevision=policy.revision
      run.grantGeneration=definition.grantGeneration
      for(const step of run.steps) {
        if(step.mergeState==='pending') delete step.mergeApproved
        if(step.state==='READY' && step.approved) { delete step.approved;step.state='WAITING_APPROVAL';step.waitReason='approval' }
      }
    }
  }

  private async expireTx(tx: SqlExecutor, scope: DataScope, run: WorkflowRun, now: number) {
    const timedOut = run.steps.filter(step => step.state === 'RUNNING' && step.leaseUntilMs! <= now)
    expire(run, now)
    for (const step of timedOut) {
      await this.options.onCompleteTx?.(tx, scope, claimView(run, step), { leaseId: step.leaseId!, status: 'unknown' }, now)
    }
  }

  async claim(scope: WorkflowScope, runId: string, eligible?: (claim: WorkflowClaim) => boolean) {
    return this.changeRun(scope, runId, 'execute', async (run, definition, now, tx) => {
      advance(run, definition, now)
      if (run.status === 'STOPPED' || run.pauseReason) return
      const loops = loopEdges(run.graph)
      const forward = run.graph.edges.filter(edge => !loops.includes(edge))
      for (const step of run.steps) {
        if (step.state !== 'READY' || upstreamLive(run, step, forward)) continue
        const node = nodeFor(run, step)
        if (node.kind !== 'cli' && node.kind !== 'agent') continue
        if (node.target?.permission === 'approve-write' && !step.phase) step.phase = 'plan'
        if (step.parentStepId) {
          const parent=run.steps.find(s=>s.id===step.parentStepId)!
          const fence=nodeFor(run,parent).coordinator!
          const siblings=run.steps.filter(s=>s.parentStepId===parent.id)
          if (siblings.filter(s=>s.state==='RUNNING'||s.state==='UNKNOWN').length>=fence.maxParallel) continue
          if(siblings.reduce((n,s)=>n+Number(!!s.leaseId)+Number(!!s.consulted),0)>=fence.maxBudget) {run.pauseReason='budget_limit';updateStatus(run);return}
        }
        if (run.steps.some(other => other.id !== step.id && (other.state === 'RUNNING' || other.state === 'UNKNOWN') &&
            !(step.childId && other.childId && step.childId!==other.childId && run.plan?.projectId) &&
            sameWorkspace(node, nodeFor(run, other)) &&
            (node.target?.permission !== 'read-only' || nodeFor(run, other).target?.permission !== 'read-only'))) continue
        const leased: WorkflowStep = { ...step, state: 'RUNNING', leaseId: randomUUID(),
          leaseUntilMs: Math.min(run.deadlineMs, now + this.leaseMs) }
        const claim = claimView(run, leased)
        if (eligible && eligible(claim) !== true) continue
        const cost = node.cost ?? 1
        if (run.dispatchedSteps >= run.graph.limits.maxSteps) run.pauseReason = 'steps_limit'
        else if (run.budgetUsed + cost > run.graph.limits.maxBudget) run.pauseReason = 'budget_limit'
        if (run.pauseReason) {
          updateStatus(run)
          return
        }
        Object.assign(step, leased)
        run.dispatchedSteps++
        run.budgetUsed += cost
        updateStatus(run)
        await this.options.onClaimTx?.(tx, scope, claim, now)
        return claim
      }
    })
  }

  async reserveConsultation(scope:WorkflowScope,claim:WorkflowClaim) {
    return this.changeRun(scope,claim.runId,'execute',run=>{
      const step=run.steps.find(s=>s.id===claim.stepId && s.childId && s.leaseId===claim.leaseId && s.state==='RUNNING')
      if(!step||step.consulted||!run.plan||run.pauseReason||run.status==='STOPPED') return
      const parent=run.steps.find(s=>s.id===step.parentStepId)!
      const node=nodeFor(run,parent)
      const fence=node.coordinator!
      const binding=run.plan.bindings[node.laneId!]!
      const used=run.steps.filter(s=>s.parentStepId===parent.id).reduce((n,s)=>n+Number(!!s.leaseId)+Number(!!s.consulted),0)
      if(binding.kind==='cli'||(step.questions?.length??0)>=(fence.maxQuestions??2) || used>=fence.maxBudget ||
        run.budgetUsed>=run.graph.limits.maxBudget || run.dispatchedSteps>=run.graph.limits.maxSteps) return
      step.consulted=true
      run.budgetUsed++
      run.dispatchedSteps++
      return {binding,goal:node.goal!}
    })
  }

  async claimMerge(scope:WorkflowScope,runId:string) {
    return this.changeRun(scope,runId,'execute',(run,_definition,now)=>{
      if(!run.plan?.projectId || run.status==='STOPPED' || run.pauseReason || now>=run.deadlineMs) return
      const step=run.steps.find(s=>s.mergeState==='pending' && s.mergeApproved && s.waitReason==='merge')
      if(!step || !step.childId || !step.childLaneId) return
      const binding=run.plan.bindings[step.childLaneId]!
      if(binding.kind!=='cli'||!binding.repositoryId) throw new WorkflowError('conflict')
      step.mergeState='reviewing'
      step.mergeLeaseUntilMs=Math.min(run.deadlineMs,now+120_000)
      step.mergeAttempt=(step.mergeAttempt??0)+1
      return {projectId:run.plan.projectId,runId,stepId:step.id,childId:step.childId,repositoryId:binding.repositoryId,
        attempt:step.mergeAttempt,deadline:step.mergeLeaseUntilMs}
    })
  }
  async finishMerge(scope:WorkflowScope,runId:string,stepId:string,attempt:number,heads?:{task:string;child:string}) {
    const updated=await this.changeRun(scope,runId,'execute',(run,definition,now)=>{
      const step=run.steps.find(s=>s.id===stepId)
      if(!step || step.mergeState!=='reviewing' || attempt!==step.mergeAttempt || run.status==='STOPPED') return
      delete step.mergeLeaseUntilMs
      delete step.mergeApproved
      if(!heads) step.mergeState='conflict'
      else {
        step.mergeState='integrated'
        step.mergeHeads=heads
        step.state='SUCCEEDED'
        delete step.waitReason
        joinChildren(run,step)
      }
      advance(run,definition,now)
      return run
    })
    // Commit expiry before rejecting a stale review acknowledgement.
    if (!updated) throw new WorkflowError('conflict')
    return updated
  }

  async complete(scope: WorkflowScope, runId: string, stepId: string, result: WorkflowCompletion) {
    id(stepId)
    record(result, ['leaseId', 'status', 'output', 'notStarted','dispatch','question'])
    if (result.notStarted !== undefined && (result.notStarted !== true || result.status !== 'failure')) reject('Invalid dispatch proof')
    const { leaseId, status } = result
    id(leaseId)
    if (status !== 'success' && status !== 'failure' && status !== 'unknown') reject('Invalid completion status')
    const output = result.output === undefined ? undefined : structuredClone(validateHandoff(result.output))
    const completion: WorkflowCompletion = { leaseId, status, ...(output ? { output } : {}),
      ...(result.notStarted ? { notStarted: true } : {}) }
    const completionHash = hashWorkflowValue({...completion,dispatch:result.dispatch,question:result.question})
    const run = await this.changeRun(scope, runId, 'execute', async (run, definition, now, tx) => {
      const step = run.steps.find(item => item.id === stepId)
      if (!step || step.leaseId !== leaseId) throw new WorkflowError('conflict')
      const next = status === 'success' ? 'SUCCEEDED' : status === 'failure' ? 'FAILED' : 'UNKNOWN'
      if (step.state !== 'RUNNING') {
        if (step.completionHash === completionHash) return run
        // expireTx may already have frozen a lease. Archive the matching late result
        // without consuming it as a handoff, including after a prior read observed expiry.
        if (step.state === 'UNKNOWN' && this.options.onCompleteTx) {
          const late = await this.options.onCompleteTx(tx, scope, claimView(run, step), completion, now)
          if (late.outcome !== 'expired_unknown') throw new WorkflowError('conflict')
          updateStatus(run)
          return run
        }
        // Persist a newly observed expired lease before reporting its rejected completion.
        updateStatus(run)
        return undefined
      }
      const settlement = await this.options.onCompleteTx?.(tx, scope, claimView(run, step), completion, now)
      if (settlement?.outcome === 'expired_unknown') {
        step.state = 'UNKNOWN'
        updateStatus(run)
        return run
      }
      if (completion.notStarted) run.budgetUsed = Math.max(0, run.budgetUsed - (nodeFor(run, step).cost ?? 1))
      step.completionHash = completionHash
      step.state = next
      if (output) step.output = output
      if (run.status !== 'STOPPED') {
        if(next==='SUCCEEDED' && result.question && step.childId) {
          const question=record(result.question,['text','answer'])
          if(typeof question.text!=='string'|| !question.text.trim() || Buffer.byteLength(question.text)>1024) reject('Invalid question')
          const parent=run.steps.find(s=>s.id===step.parentStepId)!
          const max=nodeFor(run,parent).coordinator!.maxQuestions??2
          step.questions=[...step.questions??[],question.text]
          step.state='WAITING_APPROVAL'
          step.waitReason='question'
          if(step.questions.length<=max && typeof question.answer==='string') resumeChild(run,step,question.answer)
        } else if (next==='SUCCEEDED' && nodeFor(run,step).coordinator) {
          this.expandCoordinator(run,step,result.dispatch)
        } else if (step.childId && next==='SUCCEEDED' && step.phase!=='plan') {
          const node=nodeFor(run,step)
          if(node.target && node.target.permission!=='read-only') {
            step.mergeState='pending'
            step.mergeApproved=executionMode(run,node)==='fast'
            step.state='WAITING_APPROVAL'
            step.waitReason='merge'
          } else joinChildren(run,step)
        } else if (next === 'SUCCEEDED' && step.phase === 'plan') {
          const write: WorkflowStep = { id: randomUUID(), nodeId: step.nodeId, state: 'WAITING_APPROVAL',
            inputIds: [...step.inputIds, step.id], phase: 'execute', waitReason: 'approval',
            ...(step.childId?{childId:step.childId,parentStepId:step.parentStepId!,childLaneId:step.childLaneId!,childGoal:step.childGoal!}:{}) }
          run.steps.push(write)
        } else if (!completion.notStarted && !step.childId && !nodeFor(run,step).coordinator && next !== 'UNKNOWN' && step.phase !== 'plan') {
          finishAction(run, step, next === 'SUCCEEDED')
        } else if (next === 'SUCCEEDED') finishNode(run, step)
      }
      advance(run, definition, now)
      return run
    })
    if (!run) throw new WorkflowError('conflict')
    return run
  }

  private expandCoordinator(run:WorkflowRun,step:WorkflowStep,dispatch:WorkflowCompletion['dispatch']) {
    const node=nodeFor(run,step), fence=node.coordinator!
    if (!Array.isArray(dispatch) || !dispatch.length || dispatch.length>fence.maxChildren || dispatch.length>fence.maxBudget ||
        dispatch.length+run.budgetUsed>run.graph.limits.maxBudget ||
        dispatch.length+run.dispatchedSteps>run.graph.limits.maxSteps) throw new WorkflowError('invalid_request')
    if (step.childId || step.joined) reject('Nested dispatch forbidden')
    for(const job of dispatch) {
      record(job,['laneId','goal'])
      if(!fence.laneIds.includes(job.laneId) || typeof job.goal!=='string'||!job.goal.trim() ||
         Buffer.byteLength(job.goal)>4096 || job.goal.includes('\0')) reject('Invalid subtask')
      const childId=randomUUID()
      run.steps.push({id:childId,childId,parentStepId:step.id,nodeId:step.nodeId,
        childLaneId:job.laneId,childGoal:job.goal,state:'READY',inputIds:[step.id]})
    }
  }

  async decide(scope: WorkflowScope, runId: string, decision: WorkflowDecision) {
    await this.accessRun(scope, runId, 'approve')
    return this.db.transaction(async tx => {
      await this.authorizeCurrent(tx, scope)
      return this.decideTx(tx, scope, runId, decision)
    })
  }

  /** Caller verifies authorization on the supplied transaction before consuming its approval nonce. */
  async decideTx(tx: SqlExecutor, scope: DataScope, runId: string, decision: WorkflowDecision) {
    record(decision, ['action', 'stepId','answer'])
    if (!['approve', 'retry', 'add_round', 'stop', 'mark_not_executed','settle_late_success','settle_executed_failure','answer'].includes(decision.action)) reject('Invalid decision')
    if (decision.stepId !== undefined) id(decision.stepId)
    await scopeLock(tx, scope)
    const row = await this.runRow(tx, scope, runId, true)
    if (!row) throw new WorkflowError('not_found')
    const run = JSON.parse(row.run_json) as WorkflowRun
    const current = await this.definition(tx, scope, run.workflowId, true)
    if (!current) throw new WorkflowError('not_found')
    const definition = deserialize(current)
    const now = this.now()
    await this.expireTx(tx, scope, run, now)
    await this.checkPolicy(tx,run,definition)
    const executedFailure = decision.action === 'settle_executed_failure'
    const reconciling = decision.action === 'mark_not_executed' || decision.action === 'settle_late_success' || executedFailure
    const apply = async () => {
      if (decision.action === 'stop') {
        if (run.status === 'SUCCEEDED' || run.status==='STOPPED' && !!decision.stepId) throw new WorkflowError('conflict')
        if (decision.stepId && !run.steps.some(step => step.id === decision.stepId && !terminal(step) &&
          (step.state === 'WAITING_APPROVAL' && !step.mergeApproved || !run.plan && (!('source' in scope) || !['channel','device'].includes(String(scope.source)))))) {
          throw new WorkflowError('conflict')
        }
        run.status = 'STOPPED'
        for (const step of run.steps) if (step.state === 'READY' || step.state === 'WAITING_APPROVAL') step.state = 'STOPPED'
        return run
      }
      const frozen = run.status === 'STOPPED' || !!run.pauseReason
      if (run.status === 'SUCCEEDED' || (!reconciling && frozen) || (executedFailure && !this.options.onReconcileTx) ||
          (decision.action === 'settle_late_success' && (!frozen || !this.options.onReconcileTx))) {
        throw new WorkflowError('conflict')
      }
      const state = decision.action === 'retry' ? 'FAILED' :
        reconciling ? 'UNKNOWN' : 'WAITING_APPROVAL'
      const candidates = run.steps.filter(step => !step.resolution && step.state === state)
      const step = decision.stepId ? candidates.find(candidate => candidate.id === decision.stepId) :
        candidates.length === 1 ? candidates[0] : undefined
      if (!step) throw new WorkflowError('conflict')
      step.decisionRevision=(step.decisionRevision??0)+1
      if (decision.action==='answer') {
        if(step.waitReason!=='question'||typeof decision.answer!=='string') throw new WorkflowError('conflict')
        resumeChild(run,step,decision.answer)
      } else if (decision.action === 'approve') {
        if(step.waitReason==='question') throw new WorkflowError('conflict')
        if(step.waitReason==='merge') {
          if(step.mergeApproved || step.mergeState==='reviewing' || (step.mergeState!=='expired' && (step.mergeAttempt??0)>=3)) throw new WorkflowError('conflict')
          step.mergeApproved=true
          step.mergeState='pending'
        } else if (step.waitReason === 'approval') {
          step.approved = true
          step.state = 'READY'
          delete step.waitReason
        } else {
          const node = nodeFor(run, step)
          if (node.kind === 'cli' || node.kind === 'agent') {
            step.state = 'SUCCEEDED'
            delete step.waitReason
            sendEdges(run, step, run.graph.edges.filter(edge => edge.from === step.nodeId && edge.to !== step.nodeId))
          } else {
            if (!run.graph.edges.some(edge => edge.from === step.nodeId && edge.when === 'PASS')) throw new WorkflowError('conflict')
            routeIf(run, step, node, 'PASS')
          }
        }
      } else if (reconciling) {
        await this.options.onReconcileTx?.(tx, scope, runId, step, decision, now)
        if (decision.action === 'settle_late_success') {
          // A receipt proves execution, not a complete handoff. Never route edges from it.
          step.state = 'SUCCEEDED'
          updateStatus(run)
          return run
        }
        step.state = 'FAILED'
        if (executedFailure) {
          // This is a paid terminal failure, never an authorization to retry.
          run.status = 'STOPPED'
          for (const other of run.steps) if (other.state === 'READY' || other.state === 'WAITING_APPROVAL') other.state = 'STOPPED'
          return run
        }
        run.budgetUsed = Math.max(0,run.budgetUsed-(nodeFor(run,step).cost??1))
      } else if (decision.action === 'retry') {
        step.resolution = 'replaced'
        run.steps.push({ id: randomUUID(), nodeId: step.nodeId, state: 'READY', inputIds: [...step.inputIds],
          ...(step.childId?{childId:step.childId,parentStepId:step.parentStepId!,childLaneId:step.childLaneId!,childGoal:step.childGoal!}:{}),
          ...(step.phase ? { phase: step.phase } : {}), ...(!run.plan && step.approved ? { approved: true } : {}) })
      } else {
        const edge = loopEdges(run.graph).find(edge => edge.from === step.nodeId)
        if (!edge || step.waitReason !== 'loop_limit') throw new WorkflowError('conflict')
        run.loopCounts[edge.id] = (run.loopCounts[edge.id] ?? 0) + 1
        step.state = 'SUCCEEDED'
        delete step.waitReason
        sendEdges(run, step, [edge])
      }
      advance(run, definition, now)
      return run
    }
    const result = await apply()
    await this.writeRun(tx, scope, run, now)
    return result
  }
}
