import { randomUUID } from 'node:crypto'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { WorkflowGraph, WorkflowNode, WorkflowEdge } from '../../../packages/core/contracts/workflows.js'
import type { WorkflowEngine } from '../../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'
import { hashWorkflowValue, id, record, reject, validateGraph, WorkflowError } from '../../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'
import type { openPlatformModels } from './platformModels.js'
import type { platformPolicy } from './platformPolicy.js'
import type { ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'

/** The model can propose text and ordering, never devices, shell capabilities or permissions. */
export function createDrafts(engine:WorkflowEngine,models:Awaited<ReturnType<typeof openPlatformModels>>,
  policy:ReturnType<typeof platformPolicy>,documents:ScopedDocuments,schedule:(id:string)=>void) {
  return async function draft(actor:AuthorizationContext,input:unknown) {
    const {prompt,projectId,requestId=randomUUID()}=record(input,['prompt','projectId','requestId'])
    id(requestId)
    if (projectId!==undefined) id(projectId)
    if (typeof prompt!=='string' || !prompt.trim() || Buffer.byteLength(prompt)>8192 || !models.allowsText(prompt)) reject('Invalid goal')
    const key=hashWorkflowValue([actor.tenantId,actor.actorUserId,actor.source,requestId])
    const fingerprint=hashWorkflowValue([prompt,projectId])
    const draftId='draft-'+key.slice(0,32)
    const old=await documents.read<{graph:WorkflowGraph;fingerprint:string}>('lane_draft',draftId)
    if(old && old.value.fingerprint!==fingerprint) throw new WorkflowError('conflict')
    const before=await policy.read()
    async function generate(goal:string) {
      let steps:unknown[]=[goal]
      if(models.endpointRefs.some(ref=>ref.startsWith('config:model:')) || (await models.privateChannels?.())?.some(row=>row.enabled)) {
        const response=await models.chat(goal,actor.signal,[{role:'system',
          content:'Return JSON only: {"steps":["goal"]}. Decompose the request into 1-8 precise sequential tasks for a reviewer. Each goal must fit 3000 UTF-8 bytes.'}])
        const proposal=record(JSON.parse(response),['steps'])
        if(!Array.isArray(proposal.steps) || !proposal.steps.length || proposal.steps.length>8) reject('Invalid proposal')
        steps=proposal.steps
      }
      const nodes:WorkflowNode[]=[{id:'start',kind:'trigger',laneId:'control',label:'Start',triggerMode:'manual',y:70}]
      const edges:WorkflowEdge[]=[]
      let previous='start'
      for(const [i,step] of steps.entries()) {
        if(typeof step!=='string'||!step.trim()||Buffer.byteLength(step)>4096) reject('Invalid task')
        const key='task-'+i
        nodes.push({id:key,kind:'action',laneId:'author',label:'Step '+(i+1),goal:step,y:200+i*130})
        edges.push({id:'next-'+i,from:previous,to:key})
        previous=key
      }
      const y=200+steps.length*130
      nodes.push({id:'verify',kind:'action',laneId:'review',label:'Verify',goal:'Evaluate the last handoff against the goal. Begin with PASS or FAIL.',y},
        {id:'check',kind:'if',laneId:'control',label:'Check',condition:{kind:'verdict'},loopLimit:2,y:y+130},
        {id:'end',kind:'finish',laneId:'control',label:'Finish',y:y+260})
      edges.push({id:'review',from:previous,to:'verify'},{id:'evaluate',from:'verify',to:'check'},
        {id:'pass',from:'check',to:'end',when:'PASS'},{id:'repair',from:'check',to:previous,when:'FAIL'})
      return validateGraph({version:2,id:draftId,title:goal.slice(0,60),...(projectId?{projectId}:{}),
        lanes:[{id:'control',label:'Control',binding:{kind:'system'}},
          {id:'author',label:'Author',binding:{kind:'role',personaId:'default'}},
          {id:'review',label:'Reviewer',binding:{kind:'model',model:'model'}}],
        nodes,edges,limits:{maxSteps:48,maxBudget:24,maxTimeMs:3600000}})
    }
    const graph=old?.value.graph??await generate(prompt)
    actor.signal.throwIfAborted()
    if(!old) await documents.save('lane_draft',draftId,{graph,fingerprint},0)
    if(actor.source!=='console' || before.mode!=='fast' || (await policy.read()).revision!==before.revision) return {graph}
    let definition=await engine.get(actor,graph.id).catch(error=>{ if(error instanceof WorkflowError && error.code==='not_found') return undefined; throw error })
    if(!definition) definition=await engine.save(actor,graph,0)
    if(definition.hash!==hashWorkflowValue(graph)) throw new WorkflowError('conflict')
    const run=await engine.trigger(actor,graph.id,{requestId:key,hash:definition.hash,revision:definition.revision})
    schedule(run.id)
    return {graph,definition,run}
  }
}
