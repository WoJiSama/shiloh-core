import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { PetAction, PetReply, PetState } from '../../../packages/core/contracts/deviceProtocolV2.js'
import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import { boundTargets, hashWorkflowValue, id, record } from '../../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'
import { platformRecords } from '../../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'
import type { PlatformAuthority } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import type { SqlDatabase } from '../../../packages/core/contracts/persistence.js'
import type { WorkflowEngine } from '../../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'
import type { WorkflowDecision, WorkflowRun } from '../../../packages/core/contracts/workflows.js'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { PlatformDeviceView } from './platformDevices.js'
import type { platformInbox } from './platformPolicy.js'
import type { createDrafts } from './platformDrafts.js'
import type { createPlatformConversation } from './platformConversation.js'
import { messageFile, type MessageFile } from './platformAttachments.js'

type Control = {db:SqlDatabase;auth:PlatformAuthority;signal:AbortSignal;allowsText(text:string):boolean
  devices:PlatformDeviceView;engine:WorkflowEngine;draft:ReturnType<typeof createDrafts>
  conversation:ReturnType<typeof createPlatformConversation>;inbox:()=>ReturnType<typeof platformInbox>
  schedule(id:string):void;decide(actor:AuthorizationContext,id:string,decision:WorkflowDecision):Promise<WorkflowRun>}
type Ticket={deviceId:string;expires:number;file:MessageFile;purpose:'draft'|'chat'}
type Current={state:PetState;key:string;expires:number}
const deny=():never=>{throw new AgentConsoleError('forbidden')}
const lifetime=90_000
export function createPlatformPet(options:Control) {
  const {db,auth,signal,devices,engine,allowsText}=options
  const tickets=new Map<string,Ticket>()
  const current=new Map<string,Current>()
  const busy=new Set<string>()
  const seen=new Map<string,number>()
  const access=platformRecords(db,auth.scope,'execution_policies')
  const files=platformRecords(db,auth.scope,'attachment_records')
  const key=(deviceId:string)=>hashWorkflowValue(['pet',deviceId])
  let revision=Date.now(),successUntil=0,alertUntil=0
  let updating:Promise<void>|undefined
  async function allowed(deviceId:string) {
    return !signal.aborted && devices.transferAllowed(deviceId) && (await access.get(key(deviceId)))?.state==='pet'
  }
  async function view() {
    const devicesAllowed=await access.list<{deviceId:string}>('pet',1000)
    return {deviceIds:devicesAllowed.map(row=>row.value.deviceId).filter(deviceId=>devices.transferAllowed(deviceId))}
  }
  function clear(deviceId:string) {
    current.delete(deviceId)
    for(const [k,ticket] of tickets) if(ticket.deviceId===deviceId) tickets.delete(k)
  }
  async function change(input:unknown) {
    const {deviceId,enabled}=record(input,['deviceId','enabled'])
    id(deviceId)
    if(typeof enabled!=='boolean'||enabled && !devices.transferAllowed(deviceId)) return deny()
    const old=await access.get(key(deviceId))
    await access.put(key(deviceId),enabled?'pet':'revoked',{deviceId},old?.revision)
    clear(deviceId)
    if(!enabled && devices.petDevices().includes(deviceId))
      devices.sendPet(deviceId,{type:'pet_state',enabled:false,revision:++revision,state:'idle',reason:'quiet'})
    return view()
  }
  async function upload(req:IncomingMessage,body:unknown) {
    const {deviceId,filename,contentBase64,purpose}=record(body,['deviceId','filename','contentBase64','purpose'])
    id(deviceId)
    const token=/^Bearer ([!-~]{1,512})$/u.exec(req.headers.authorization??'')?.[1]
    if(!devices.secure(req)|| !token || !devices.authenticate(deviceId,token)||!devices.petDevices().includes(deviceId)||
      !await allowed(deviceId)||!['chat','draft'].includes(String(purpose))||tickets.size>=16 ||
      [...tickets.values()].filter(item=>item.deviceId===deviceId).length>=2) return deny()
    if(purpose!=='draft'&&purpose!=='chat') return deny()
    const file=messageFile(filename,contentBase64,allowsText,purpose)
    const attachmentId=randomUUID(), expires=Date.now()+lifetime
    tickets.set(attachmentId,{deviceId,expires,file,purpose})
    try { await files.put(attachmentId,'pet-pending',{deviceId,purpose,digest:file.digest,expires,metadata:file.metadata}) }
    catch(error) { tickets.delete(attachmentId);throw error }
    return {attachmentId}
  }
  async function publish() {
    const now=Date.now()
    for(const [k,t] of tickets) if(t.expires<=now) tickets.delete(k)
    for(const [k,t] of seen) if(t<=now) seen.delete(k)
    const ids=devices.petDevices()
    for(const deviceId of current.keys()) if(!ids.includes(deviceId)) clear(deviceId)
    if(!ids.length) return
    const {pending,active}=await options.inbox()
    const waiting=pending[0]
    for(const deviceId of ids) {
      if(!await allowed(deviceId)) { clear(deviceId);continue }
      const reason=waiting?(waiting.reason==='loop_limit'?'loop':'approval'):now<alertUntil?'priority':'quiet'
      const state=reason!=='quiet'?'alert':active?'working':now<successUntil?'success':'idle'
      const digest=hashWorkflowValue([state,reason,waiting])
      const previous=current.get(deviceId)
      if(previous?.key===digest && previous.expires>now+5000) continue
      const frame:PetState={type:'pet_state',enabled:true,revision:++revision,state,reason,
        ...(waiting?{runId:waiting.runId,stepId:waiting.stepId,challenge:randomUUID(),
          ...(allowsText(waiting.title)?{title:waiting.title.slice(0,200)}:{})}:{})}
      if(devices.sendPet(deviceId,frame)) current.set(deviceId,{state:frame,key:digest,expires:now+lifetime})
    }
  }
  const refresh=()=>updating??=publish().catch(()=>{}).finally(()=>{updating=undefined})
  const timer=setInterval(()=>void refresh(),1000)
  timer.unref()
  const close=()=>{clearInterval(timer);current.clear();tickets.clear();seen.clear();return updating}
  signal.addEventListener('abort',close,{once:true})
  async function processAction(deviceId:string,action:PetAction):Promise<string> {
    if(!devices.petDevices().includes(deviceId) || !await allowed(deviceId) || !allowsText(JSON.stringify(action))) return deny()
    const actor=await auth.authenticatedOwner('device',deviceId,signal)
    const token=hashWorkflowValue([deviceId,action.requestId])
    if(seen.has(token)||seen.size>=4096) return deny()
    seen.set(token,Date.now()+lifetime)
    if(['approve','reject','add_round'].includes(action.action)) {
      const challenge=current.get(deviceId)
      if(!challenge||!action.runId||!action.stepId||!action.challenge||challenge.expires<=Date.now()||
        challenge.state.challenge!==action.challenge||action.runId!==challenge.state.runId||action.stepId!==challenge.state.stepId||
        (action.action==='add_round' && challenge.state.reason!=='loop') || !await allowed(deviceId)) return deny()
      current.delete(deviceId)
      const run=await options.decide(actor,action.runId,{stepId:action.stepId,
        action:action.action==='reject'?'stop':action.action==='add_round'?'add_round':'approve'})
      return run.status
    }
    if(action.action==='status') {
      if(action.runId) {
        const run=await engine.getRun(actor,action.runId)
        return [run.graph.title,run.status,run.steps.length].join(' · ')
      }
      const {active,pending,online}=await options.inbox()
      return JSON.stringify({active,pending:pending.length,online})
    }
    if(action.action==='workflow'||action.action==='device') {
      const workflowId=action.action==='device'?action.message:action.target
      if(!workflowId && action.action==='workflow')
        return (await engine.list(actor)).map(d=>d.graph.title+' · '+d.graph.id).join('\n')||'[]'
      id(workflowId)
      const {graph,hash,revision}=await engine.get(actor,workflowId)
      if(action.action==='device' && (!action.target || !devices.online().includes(action.target) ||
        !boundTargets(graph).some(target=>target.deviceId===action.target))) return deny()
      const run=await engine.trigger(actor,workflowId,{requestId:token,hash,revision})
      options.schedule(run.id)
      return run.id
    }
    let file:MessageFile|undefined
    if(action.attachmentId) {
      const ticket=tickets.get(action.attachmentId)
      if(!ticket || ticket.deviceId!==deviceId || ticket.expires<=Date.now() || ticket.purpose!==action.action) return deny()
      tickets.delete(action.attachmentId)
      await files.put(action.attachmentId,'pet-used',{deviceId,digest:ticket.file.digest,metadata:ticket.file.metadata},1)
      file=ticket.file
    }
    if(action.action==='draft') {
      const prompt=[action.message,file?.text].filter(Boolean).join('\n')
      const {graph}=await options.draft(actor,{prompt,requestId:token})
      return graph.title+' · '+graph.id
    }
    if(action.action!=='chat'||!action.message?.trim()&&!file) return deny()
    const active=(await options.conversation.workspace()).sessions.find(session=>session.focusDeviceId===deviceId)
    return options.conversation.replyWeb(actor,{id:active?.sessionId??'default',turnId:token,text:action.message?.trim()||'Review the attached file.',
      ...(active?{personaId:active.personaId,revision:active.revision}:{}),...(file?{files:[file]}:{})},'Owner')
  }
  devices.onPet(async(deviceId,action):Promise<PetReply>=>{
    const failure={type:'pet_reply' as const,requestId:action.requestId,ok:false,message:'unavailable'}
    if(busy.has(deviceId)) return failure
    busy.add(deviceId)
    try {
      const message=await processAction(deviceId,action)
      if(!message||!allowsText(message)||!await allowed(deviceId)) return failure
      return {...failure,ok:true,message:message.slice(0,3000)}
    } catch {return failure}
    finally {busy.delete(deviceId);void refresh()}
  })
  return {view,change,upload,close,refresh,alert(){alertUntil=Date.now()+10_000;void refresh()},
    success(){successUntil=Date.now()+3000;void refresh()}}
}
