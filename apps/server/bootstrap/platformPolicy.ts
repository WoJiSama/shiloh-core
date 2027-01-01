import { expiredMerge } from '../../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import type { ExecutionMode, WorkflowRun } from '../../../packages/core/contracts/workflows.js'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { PlatformAuthority } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { platformRecords, type RecordTable } from '../../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'
import { hashWorkflowValue, integer, record, validateMode, WorkflowError } from '../../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'

export function platformPolicy(db:SqlDatabase,auth:PlatformAuthority) {
  const scope=auth.scope
  async function read(tx:SqlExecutor=db) {
    const row=await platformRecords(tx,scope,'execution_policies').get<{mode:ExecutionMode}>('global',tx!==db)
    const mode=row?.state==='active'?row.value.mode:'auto'
    validateMode(mode)
    return {mode,revision:row?.revision??0}
  }
  async function change(actor:AuthorizationContext,body:unknown) {
    const {mode,expectedRevision,confirmFast}=record(body,['mode','expectedRevision','confirmFast'])
    validateMode(mode)
    integer(expectedRevision,0,Number.MAX_SAFE_INTEGER)
    if(actor.source!=='console'|| (mode==='fast' && confirmFast!==true)) throw new WorkflowError('forbidden')
    return db.transaction(async tx=>{
      await auth.assertCurrent(tx,actor)
      const old=await read(tx)
      if(old.revision!==expectedRevision) throw new WorkflowError('conflict')
      const saved=await platformRecords(tx,scope,'execution_policies').put('global','active',{mode},old.revision)
      await platformRecords(tx,scope,'platform_events').put('policy-'+saved.revision,'mode',{mode})
      return {mode,revision:saved.revision}
    })
  }
  return {read,change}
}

export function childViews(run:WorkflowRun) {
  const children=new Map<string,WorkflowRun['steps'][number]>()
  for(const step of run.steps) if(step.childId && !step.resolution) children.set(step.childId,step)
  return Array.from(children,([id,step])=>({
    id,runId:run.id,parentStepId:step.parentStepId!,stepId:step.id,laneId:step.childLaneId!,goal:step.childGoal!,
    status:step.state,waitReason:step.waitReason,mergeState:step.mergeState,questions:step.questions??[],summary:step.output?.summary,
    ...(run.plan?.projectId ? {branch:'shiloh/subtask/'+run.id+'/'+id}:{}),
  }))
}

// The engine holds the owner scope lock. These projections and the execution ledger
// commit with the run, so reconnecting clients never see a half-dispatched tree.
export async function persistRun(tx:SqlExecutor,scope:DataScope,run:WorkflowRun,initial:boolean,now=Date.now()) {
  async function project(table:RecordTable,id:string,state:string,value:unknown) {
    const records=platformRecords(tx,scope,table)
    const old=await records.get(id)
    if(old?.state===state && JSON.stringify(old.value)===JSON.stringify(value)) return
    return records.put(id,state,value,old?.revision,now)
  }
  if(initial && run.plan) await platformRecords(tx,scope,'workflow_plans').put(run.id,'sealed',run.plan,0,now)
  const pending=run.steps.filter(s=>s.state==='WAITING_APPROVAL')
  const snapshot={runId:run.id,workflowId:run.workflowId,steps:run.steps.length,used:run.budgetUsed,
    pending:pending.map(s=>s.id),stateHash:hashWorkflowValue(run)}
  if(!await project('platform_events',hashWorkflowValue(['run',run.id]),run.status,snapshot)) return
  for(const step of run.steps) {
    if(step.waitReason||step.approved||step.state==='STOPPED'||step.decisionRevision)
      await project('owner_decisions',step.id,step.state,{runId:run.id,stepId:step.id,revision:step.decisionRevision??0,reason:step.waitReason})
    if(step.childId && step.questions?.length)
      await project('coordinator_questions',step.id,step.waitReason==='question'?'waiting':'answered',
        {runId:run.id,childId:step.childId,questions:step.questions})
    if(step.childId && step.mergeState)
      await project('coordinator_merges',step.id,step.mergeState,{runId:run.id,childId:step.childId,heads:step.mergeHeads,attempt:step.mergeAttempt,leaseUntilMs:step.mergeLeaseUntilMs})
    if(step.childId && step.leaseId)
      await project('coordinator_reservations',step.id,step.state,{runId:run.id,childId:step.childId,leaseId:step.leaseId})
    if(step.state==='SUCCEEDED' && step.verdict)
      await project('evaluation_records',step.id,step.verdict,{runId:run.id,nodeId:step.nodeId,verdict:step.verdict})
  }
  for(const child of childViews(run)) await project('coordinator_children',child.id,child.status,child)
}

export async function platformInbox(db:SqlDatabase,scope:DataScope,online:number) {
  const runs=(await db.query<{run_json:string}>("SELECT run_json FROM workflow_runs WHERE tenant_id=? AND owner_user_id=? "+
    "AND state_code IN ('RUNNING','PAUSED') ORDER BY created_ms DESC LIMIT 500",[scope.tenantId,scope.ownerUserId]))
    .map(row=>JSON.parse(row.run_json) as WorkflowRun)
  const now=Date.now()
  const pending=runs.filter(run=>!run.pauseReason && run.deadlineMs>now).flatMap(run=>run.steps.filter(step=>step.state==='WAITING_APPROVAL' && (!step.mergeApproved || expiredMerge(step,now))).map(step=>({
    runId:run.id,stepId:step.id,title:run.graph.title,reason:step.waitReason,revision:step.decisionRevision??0,
  })))
  const sessions=runs.flatMap(run=>run.steps.flatMap(step=>{
    if(step.state!=='RUNNING') return []
    const node=run.graph.nodes.find(n=>n.id===step.nodeId)!
    const lane=run.plan?.bindings[step.childLaneId??node.laneId!]
    const target=lane?.kind==='cli'?lane.target:node.target
    return target?[{id:step.id,runId:run.id,nodeId:step.childId??node.id,deviceId:target.deviceId,tool:target.tool,workspaceId:target.workspaceId,profileId:step.childLaneId??node.laneId??node.id,sessionId:step.id,provider:target.tool,remoteTurn:false,remoteWatch:false,remoteInterrupt:false,remoteIde:false}]:[]
  }))
  const active=runs.filter(run=>run.status==='RUNNING').length
  const revision=parseInt(hashWorkflowValue([pending,sessions,online,active]).slice(0,12),16)
  return {pending,online,active,sessions,revision}
}
