import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { PetAction, PetReply, PetState } from '../../../packages/core/contracts/deviceProtocolV2.js'
import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import { boundTargets, hashWorkflowValue, id, record, WorkflowError } from '../../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'
import { platformRecords } from '../../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'
import type { PlatformAuthority } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import type { SqlDatabase } from '../../../packages/core/contracts/persistence.js'
import type { WorkflowEngine } from '../../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'
import type { WorkflowDecision, WorkflowRun } from '../../../packages/core/contracts/workflows.js'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { PlatformDeviceView } from './platformDevices.js'
import type { platformInbox } from './platformPolicy.js'
import type { createDrafts } from './platformDrafts.js'
import { ConversationError, ConversationTurnError, type createPlatformConversation } from './platformConversation.js'
import { messageFile, type MessageFile } from './platformAttachments.js'
import { modelChatError, ModelChatTimeoutError } from './platformModels.js'

type Control = {db:SqlDatabase;auth:PlatformAuthority;signal:AbortSignal;allowsText(text:string):boolean
  devices:PlatformDeviceView;engine:WorkflowEngine;draft:ReturnType<typeof createDrafts>
  conversation:ReturnType<typeof createPlatformConversation>;inbox:()=>ReturnType<typeof platformInbox>
  schedule(id:string):void;decide(actor:AuthorizationContext,id:string,decision:WorkflowDecision):Promise<WorkflowRun>}
type Ticket={deviceId:string;expires:number;file:MessageFile;purpose:'draft'|'chat'}
type Current={state:PetState;key:string;expires:number}
type Request={fingerprint:string;reply:Promise<PetReply>;expires:number}
type PetErrorCode=NonNullable<PetReply['errorCode']>
const deny=():never=>{throw new AgentConsoleError('forbidden')}
const lifetime=90_000
const replyLifetime=5*60_000

const failureMessages: Record<PetErrorCode,string> = {
  no_model:'No model is available for this request.',
  budget_exhausted:'The daily model budget is exhausted.',
  rate_limited:'The model provider is limiting requests. Try again shortly.',
  busy:'Another request is already running for this device.',
  timeout:'The request timed out. Check the conversation before sending again.',
  turn_unknown:'The model may have processed this request. Check the conversation before sending again.',
  unauthorized:'The request is not authorized. Check device access and model credentials.',
  invalid_request:'The request or attachment is invalid or has expired.',
  unavailable:'The Hub could not complete this request. Try again shortly.',
}

function failure(requestId:string, errorCode:PetErrorCode):PetReply {
  return {type:'pet_reply',requestId,ok:false,message:failureMessages[errorCode],errorCode}
}

function actionError(error:unknown):PetErrorCode {
  if (error instanceof ConversationTurnError) {
    if (error.timedOut || error.code === 'turn_lease_expired') return 'timeout'
    if (error.code === 'turn_inflight') return 'busy'
    if (error.code === 'turn_unknown') return 'turn_unknown'
  }
  if (error instanceof ModelChatTimeoutError) return 'timeout'
  const modelCode = modelChatError(error)?.code
  if (modelCode === 'turn_unknown' || modelCode === 'no_model' || modelCode === 'budget_exhausted' || modelCode === 'rate_limited' || modelCode === 'unauthorized') return modelCode
  if (error instanceof Error && ['AbortError','TimeoutError'].includes(error.name)) return 'timeout'
  if (error instanceof AgentConsoleError || error instanceof WorkflowError || error instanceof ConversationError) {
    switch (error.code) {
      case 'forbidden': case 'unauthorized': case 'not_found': return 'unauthorized'
      case 'conflict': return 'busy'
      case 'invalid_request': case 'validation_error': return 'invalid_request'
    }
  }
  return 'unavailable'
}

function success(requestId:string, text:string):PetReply {
  let message=text.slice(0,3000).replace(/[\uD800-\uDBFF]$/u,'')
  // JSON escapes can expand control characters beyond the WebSocket frame limit.
  if (Buffer.byteLength(JSON.stringify(message))>15_000) message=message.slice(0,2400).replace(/[\uD800-\uDBFF]$/u,'')
  return {type:'pet_reply',requestId,ok:true,message,...(message.length<text.length?{truncated:true}:{})}
}

export function createPlatformPet(options:Control) {
  const {db,auth,signal,devices,engine,allowsText}=options
  const tickets=new Map<string,Ticket>()
  const current=new Map<string,Current>()
  const busy=new Set<string>()
  const requests=new Map<string,Request>()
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
    for(const [k,request] of requests) if(request.expires<=now) requests.delete(k)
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
  const close=()=>{clearInterval(timer);current.clear();tickets.clear();requests.clear();return updating}
  signal.addEventListener('abort',close,{once:true})
  async function processAction(deviceId:string,action:PetAction,token:string):Promise<string> {
    const actor=await auth.authenticatedOwner('device',deviceId,signal)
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
      if(!ticket || ticket.deviceId!==deviceId || ticket.expires<=Date.now() || ticket.purpose!==action.action) {
        throw new AgentConsoleError('invalid_request')
      }
      tickets.delete(action.attachmentId)
      await files.put(action.attachmentId,'pet-used',{deviceId,digest:ticket.file.digest,metadata:ticket.file.metadata},1)
      file=ticket.file
    }
    if(action.action==='draft') {
      const prompt=[action.message,file?.text].filter(Boolean).join('\n')
      const {graph}=await options.draft(actor,{prompt,requestId:token})
      return graph.title+' · '+graph.id
    }
    if(action.action!=='chat'||!action.message?.trim()&&!file) throw new AgentConsoleError('invalid_request')
    const {sessions}=await options.conversation.workspace()
    const active=sessions.find(session=>session.focusDeviceId===deviceId)
    const sessionId=active?.sessionId??'default'
    const binding=active??await options.conversation.sessionBinding(sessionId)
    return options.conversation.replyWeb(actor,{id:sessionId,turnId:token,text:action.message?.trim()||'Review the attached file.',
      personaId:binding.personaId,revision:binding.revision,...(file?{files:[file]}:{})},'Owner')
  }
  async function execute(deviceId:string,action:PetAction,token:string):Promise<PetReply> {
    busy.add(deviceId)
    try {
      const message=await processAction(deviceId,action,token)
      if (!message || !allowsText(message)) return failure(action.requestId,'unavailable')
      return success(action.requestId,message)
    } catch (error) {return failure(action.requestId,actionError(error))}
    finally {busy.delete(deviceId);void refresh()}
  }
  devices.onPet(async(deviceId,action):Promise<PetReply>=>{
    const { requestId }=action
    try {
      if (!devices.petDevices().includes(deviceId) || !await allowed(deviceId)) return failure(requestId,'unauthorized')
      if (!allowsText(JSON.stringify(action))) return failure(requestId,'invalid_request')
      const token=hashWorkflowValue([deviceId,requestId])
      const fingerprint=hashWorkflowValue(action)
      let request=requests.get(token)
      if (request && request.expires>Date.now()) {
        if (request.fingerprint!==fingerprint) return failure(requestId,'invalid_request')
      } else {
        if (busy.has(deviceId) || requests.size>=4096) return failure(requestId,'busy')
        request={fingerprint,reply:execute(deviceId,action,token),expires:Infinity}
        requests.set(token,request)
        const pending=request
        void pending.reply.then(()=>{pending.expires=Date.now()+replyLifetime})
      }
      const reply=await request.reply
      return await allowed(deviceId) ? reply : failure(requestId,'unauthorized')
    } catch (error) {return failure(requestId,actionError(error))}
  })
  return {view,change,upload,close,refresh,busy:()=>busy.size>0,
    retain:()=>busy.size>0 || tickets.size>0 || requests.size>0 || current.size>0,alert(){alertUntil=Date.now()+10_000;void refresh()},
    success(){successUntil=Date.now()+3000;void refresh()}}
}
