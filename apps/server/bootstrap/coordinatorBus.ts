import type { WorkflowClaim, WorkflowCompletion } from '../../../packages/core/contracts/workflows.js'
import { record, reject } from '../../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'

/** In-process MCP endpoint. A tool call exists for one leased parent only.
 * A device, token or project document cannot construct the dispatch authority. */
export function coordinatorBus(claim:WorkflowClaim,signal:AbortSignal,allows:(text:string)=>boolean) {
  const fence=claim.node.coordinator
  if(!fence||claim.childId||claim.node.target && claim.node.target.permission!=='read-only') reject('No dispatch authority')
  const name='dispatch_subtasks'
  const prompt='Return only JSON {"jobs":[{"laneId":"...","goal":"..."}]}. Use only these destinations: '+
    JSON.stringify(fence.laneIds)+'. Maximum jobs: '+Math.min(fence.maxChildren,fence.maxBudget)+
    '. A CLI must put this JSON in the taskBook string of its handoff.'
  let consumed=false
  function call(input:unknown):NonNullable<WorkflowCompletion['dispatch']> {
    const request=record(input,['jsonrpc','id','method','params'])
    signal.throwIfAborted()
    if(consumed || Date.now()>=claim.leaseUntilMs || request.id!==claim.leaseId || request.jsonrpc!=='2.0' ||
        request.method!=='tools/call') reject('Stale dispatch')
    consumed=true
    const params=record(request.params,['name','arguments'])
    const {jobs}=record(params.arguments,['jobs'])
    if(params.name!==name||!Array.isArray(jobs)||!jobs.length||jobs.length>fence!.maxChildren||jobs.length>fence!.maxBudget)
      reject('Dispatch exceeds limits')
    return jobs.map(job=>{
      const {laneId,goal}=record(job,['laneId','goal'])
      if(typeof laneId!=='string'||!fence!.laneIds.includes(laneId)||typeof goal!=='string'||!goal.trim()||
          Buffer.byteLength(goal)>4096||!allows(goal)) reject('Invalid dispatch')
      return {laneId,goal}
    })
  }
  return {prompt,call,submit(result:WorkflowCompletion) {
    const output=result.output?.taskBook
    const text=output && 'content' in output?output.content:result.output?.summary
    const proposal=claim.binding?.kind==='system'?{jobs:claim.node.goal!.split(/\r?\n/u).filter(s=>s.trim())
      .map((goal,i)=>({laneId:fence.laneIds[i%fence.laneIds.length],goal}))}:JSON.parse(text??'')
    return call({jsonrpc:'2.0',id:claim.leaseId,method:'tools/call',params:{name,arguments:proposal}})
  }}
}
export function childQuestion(result:WorkflowCompletion,allows:(text:string)=>boolean) {
  const book=result.output?.taskBook
  const raw=book && 'content' in book?book.content:result.output?.summary
  if(!raw?.trimStart().startsWith('{')) return
  try {
    const {question,category}=record(JSON.parse(raw),['question','category'])
    if(typeof question!=='string'||!question.trim()||Buffer.byteLength(question)>1024||!allows(question)) return
    return {text:question,technical:category==='technical'}
  } catch {return}
}
