import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { AGENT_CONSOLE_SERVICES,AgentConsoleError,type AgentConsoleGuard,type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { PlatformIdentity } from '../../../packages/core/contracts/platformIdentity.js'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import type { ExecutionStore } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import { createAutomationCron,type CronSpec } from './automationCron.js'
import { AutomationWebhookError,createAutomationWebhook,AUTOMATION_WEBHOOK_MAX_BODY_BYTES,type WebhookSpec,type WebhookEvent } from './automationWebhook.js'
import { automationSubject,automationInspectionReport,type AutomationDispatchInput } from './automationDispatcher.js'

import { validIdleQuotaSpec, type IdleQuotaSpec, type createStandaloneIdleQuota } from './standaloneIdleQuota.js'

type Rule={id:string;workspaceId:string;repositoryId:string;targetRef:string;source:WebhookSpec | IdleQuotaSpec | ({kind:'cron'}&CronSpec)}
type Bound=Rule & {version:string}
interface Options {
  inspect: ReturnType<typeof import('./standaloneWorkDispatcher.js').createStandaloneWorkDispatcher>['inspect']
  db:DatabaseSync;identity:PlatformIdentity;executions:ExecutionStore;signal:AbortSignal
  idleQuota?:ReturnType<typeof createStandaloneIdleQuota>
  idleCliReady?:ReturnType<typeof import('./standaloneWorkDispatcher.js').createStandaloneWorkDispatcher>['idleCliReady']
  now():number;allowsText(text:string):boolean;env:Readonly<Record<string,string|undefined>>
}
const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex')
const invalid=():never=>{throw new AgentConsoleError('invalid_request')}
const forbidden=():never=>{throw new AgentConsoleError('forbidden')}
const object=(value:unknown,keys:string[],optional:string[]=[]):value is Record<string,unknown> =>
  !!value && typeof value==='object' && !Array.isArray(value) && keys.every(k=>Object.hasOwn(value,k)) &&
  Object.keys(value).every(k=>keys.includes(k)||optional.includes(k))

export function createStandaloneAutomation(options:Options) {
  const {db,identity,executions,signal,now,allowsText,env}=options
  const {tenantId,ownerUserId,agentId,principalId}=identity
  const scope={tenantId,ownerUserId},ids=[tenantId,ownerUserId] as const
  const hooks=createAutomationWebhook({now})
  const cron=createAutomationCron({db,scope,now})
  const config:unknown=JSON.parse(env.SHILOH_AUTOMATION_RULES||'[]')
  if (!Array.isArray(config)||config.length>64) return invalid()
  const rules=new Map<string,Bound>()
  const references=new Set<string>()
  function validate(input:Rule) {
    if (!object(input,['id','workspaceId','repositoryId','targetRef','source']) ||
        ![input.id,input.workspaceId,input.repositoryId,input.targetRef].every(v=>typeof v==='string') ||
        !/^[a-zA-Z0-9_-]{1,64}$/u.test(input.id) || !allowsText(JSON.stringify(input)) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/u.test(input.workspaceId) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$/u.test(input.repositoryId) ||
        !/^refs\/(?:heads|tags|pull)\/[a-zA-Z0-9_./-]{1,200}$/u.test(input.targetRef) ||
        input.targetRef.includes('..') || input.targetRef.includes('//') || !input.source) return invalid()
    const {source}=input
    if (source.kind==='cron') {
      if (!object(source,['kind','expression','timezone','missed','retrigger','concurrency'])) return invalid()
      cron.validate(source)
    } else if (source.kind==='idle_quota_window') {
      if (!validIdleQuotaSpec(source)) return invalid()
    } else {
      if (!object(source,['kind','events','secretEnv','hosts'],['trustedProxies']) ||
        !/^SHILOH_HOOK_[A-Z0-9_]{1,64}$/u.test(source.secretEnv) || references.has(source.secretEnv)) return invalid()
      hooks.validate(source)
      references.add(source.secretEnv)
    }
    const canonical={id:input.id,workspaceId:input.workspaceId,repositoryId:input.repositoryId,targetRef:input.targetRef,
      source:source.kind==='idle_quota_window'?Object.fromEntries(Object.entries(source).sort(([a],[b])=>a.localeCompare(b))) as IdleQuotaSpec:source}
    return {...canonical,version:digest(JSON.stringify(['inspection-v1',identity,source.kind==='idle_quota_window'?canonical:input]))}
  }
  for(const input of config as Rule[]) {
    const rule=validate(input)
    if (rules.has(rule.id)) return invalid()
    rules.set(rule.id,rule)
  }
  const dynamicFilter='tenant_id=? AND owner_user_id=? AND agent_id=?'
  function currentRules() {
    const current=new Map(rules)
    if (!options.idleQuota) return current
    for (const row of db.prepare('SELECT rule_json FROM idle_quota_rules WHERE '+dynamicFilter).all(...ids,agentId)) {
      const rule=validate(JSON.parse(String(row.rule_json)) as Rule)
      if (!current.has(rule.id)) current.set(rule.id,rule)
    }
    return current
  }
  const live=()=>!signal.aborted && !db.prepare("SELECT 1 FROM memory_redactions WHERE agent_id=? AND subject_id IN (?,?) AND disabled=1 AND scope_key=''")
    .get(agentId,principalId,ownerUserId)
  const approved=(rule:Bound)=>live() && !!db.prepare('SELECT 1 FROM automation_rules WHERE tenant_id=? AND owner_user_id=? AND agent_id=? AND rule_id=? AND version=?')
    .get(...ids,agentId,rule.id,rule.version)
  const finish=(rule:Bound,input:AutomationDispatchInput,guard:()=>void)=>{
    guard()
    options.inspect(input,()=>{
      signal.throwIfAborted()
      if (!approved(rule) || input.policyVersion!==rule.version || input.ruleId!==rule.id || input.workspaceId!==rule.workspaceId ||
          input.repositoryId!==rule.repositoryId || input.targetRef!==rule.targetRef ||
          (rule.source.kind==='idle_quota_window' && options.idleQuota?.current(rule.id,rule.source,input.taskId)!==true)) return forbidden()
    },(result,providerContacted)=>{
      const key={...scope,taskId:input.taskId}
      if (rule.source.kind==='idle_quota_window' && result!=='pending') {
        const usage=result==='unknown'?'unknown':providerContacted?result:'not_started'
        options.idleQuota?.complete(input.taskId,usage)
      }
      if (result==='failed' && executions.getTaskStatus(key)==='pending') executions.cancelTask({...key,now:now()})
      db.prepare("UPDATE automation_deliveries SET result=? WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND result='pending'")
        .run(result,...ids,input.taskId)
    })
  }
  function submit(rule:Bound,event:WebhookEvent,hash:string,guard:()=>void,idle?:{key:string;resetAt:number}) {
    guard()
    if (!approved(rule) || rule.repositoryId!==event.repositoryId || rule.targetRef!==event.targetRef) return forbidden()
    const delivery=digest(event.deliveryId)
    const seen=db.prepare('SELECT task_id,delivery_hash,body_hash FROM automation_deliveries WHERE tenant_id=? AND owner_user_id=? AND rule_id=? AND (delivery_hash=? OR body_hash=?)')
      .all(...ids,rule.id,delivery,hash)
    if(seen.length) {
      if (seen.length!==1 || seen[0]!.body_hash!==hash) throw new AgentConsoleError('conflict')
      return String(seen[0]!.task_id)
    }
    const linked=event.sha && rule.source.kind==='github' && db.prepare('SELECT task_id FROM automation_expected_events WHERE tenant_id=? AND owner_user_id=? AND repository_id=? AND target_ref=? AND sha=?')
      .get(...ids,event.repositoryId,event.targetRef,event.sha)?.task_id
    const at=now(),taskId=linked?String(linked):randomUUID()
    const source=rule.source
    const idleTarget=idle && source.kind==='idle_quota_window' && source.provider==='codex' && source.sessionId && source.template
      ? {deviceId:source.deviceId,profileId:source.profileId,sessionId:source.sessionId,provider:source.provider,template:source.template} : undefined
    if (idleTarget && options.idleCliReady?.(idleTarget,rule.workspaceId,Math.min(at+60_000,idle!.resetAt))!==true) return undefined
    const request:AutomationDispatchInput={taskId,ruleId:rule.id,workspaceId:rule.workspaceId,repositoryId:rule.repositoryId,
      targetRef:rule.targetRef,event:event.event,...idleTarget?{idleTarget}:{},...event.sha?{sha:event.sha}:{},untrusted:event.untrusted,
      policyVersion:rule.version,deadlineMs:Math.min(at+60000,idle?.resetAt??Infinity)}
    if (!allowsText(JSON.stringify(request))) return forbidden()
    function persist() {
      if (idle && rule.source.kind==='idle_quota_window') options.idleQuota!.claim(rule.id,rule.source,idle.key,taskId)
      db.prepare('INSERT INTO automation_deliveries VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(...ids,rule.id,delivery,hash,rule.version,taskId,at,JSON.stringify(request),linked?'associated':'pending')
    }
    if (linked) persist()
    else {
      executions.createTask({...identity,taskId,workspaceId:request.workspaceId,policyVersion:rule.version,now:at,
        correlationId:randomUUID(),subject:automationSubject(request),deadlineMs:request.deadlineMs,maxAttempts:1,budgetUnits:1},persist)
      finish(rule,request,guard)
    }
    return taskId
  }
  function tick() {
    if (!live()) return
    const current=currentRules()
    for(const row of db.prepare("SELECT rule_id,request FROM automation_deliveries WHERE tenant_id=? AND owner_user_id=? AND result='pending' AND request IS NOT NULL ORDER BY received_at LIMIT 64").all(...ids)) {
      const rule=current.get(String(row.rule_id))
      const input=JSON.parse(String(row.request)) as AutomationDispatchInput
      if (rule && approved(rule) && rule.version===input.policyVersion) finish(rule,input,()=>signal.throwIfAborted())
      else {
        executions.cancelTask({...scope,taskId:input.taskId,now:now()})
        if (input.event==='idle_quota_window') {
          const status=executions.getTaskStatus({...scope,taskId:input.taskId})
          options.idleQuota?.complete(input.taskId,status==='unknown'?'unknown':'not_started')
        }
        db.prepare("UPDATE automation_deliveries SET result=? WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND result='pending'")
          .run(executions.getTaskStatus({...scope,taskId:input.taskId}),...ids,input.taskId)
      }
    }
    let interrupted=false
    for(const rule of current.values()) if (rule.source.kind==='cron' && approved(rule)) try {
      cron.tick(rule.version,rule.source,at=>{
        const key=digest(JSON.stringify([rule.version,at]))
        const taskId=submit(rule,{deliveryId:key,event:'cron',repositoryId:rule.repositoryId,targetRef:rule.targetRef,untrusted:true},key,()=>signal.throwIfAborted())
        if (!taskId) return forbidden()
        return taskId
      },taskId=>!['succeeded','failed','cancelled'].includes(executions.getTaskStatus({...scope,taskId})??'unknown'))
    } catch { interrupted=true }
    for (const rule of current.values()) {
      if (rule.source.kind!=='idle_quota_window' || !approved(rule)) continue
      const admission=options.idleQuota?.eligible(rule.id,rule.source)
      if (!admission) continue
      const key=digest(JSON.stringify([rule.id,admission.key]))
      try {
        submit(rule,{deliveryId:key,event:'idle_quota_window',repositoryId:rule.repositoryId,targetRef:rule.targetRef,
          untrusted:true},key,()=>signal.throwIfAborted(),{key:admission.key,resetAt:admission.resetAt})
      } catch { interrupted=true }
    }
    if (interrupted) throw new Error('A scheduled delivery remains pending')
  }
  async function receive(req:IncomingMessage,id:string,read:(limit:number)=>Promise<Buffer>,guard:AgentConsoleGuard) {
    try {
      const rule=currentRules().get(id)
      if (!rule || (rule.source.kind==='cron' || rule.source.kind==='idle_quota_window') || !approved(rule)) {req.resume();return 404}
      guard.ensureCurrent()
      const source=rule.source
      hooks.preflight(req,source)
      const raw=await read(AUTOMATION_WEBHOOK_MAX_BODY_BYTES)
      guard.ensureCurrent()
      const secret=env[source.secretEnv]
      if (!secret || Buffer.byteLength(secret)<32) return 503
      const event=hooks.verify(req,source,raw,secret)
      submit(rule,event,digest(raw),()=>guard.ensureCurrent())
      return 202
    } catch(error) {
      req.resume()
      if (error instanceof AutomationWebhookError) return error.statusCode
      if (error instanceof AgentConsoleError) return error.code==='body_too_large'?413:error.code==='conflict'?409:403
      return 503
    }
  }
  function report() {
    const records=db.prepare('SELECT request,result,received_at AS receivedAt FROM automation_deliveries WHERE tenant_id=? AND owner_user_id=? AND request IS NOT NULL ORDER BY received_at DESC LIMIT 50').all(...ids)
    return {rules:[...currentRules().values()].map(({source,...rule})=>({...rule,approved:approved({...rule,source}),
        source:source.kind==='cron'||source.kind==='idle_quota_window'?source:{kind:source.kind,events:source.events,hosts:source.hosts,trustedProxies:source.trustedProxies??[]}})),
      records:records.map(row=>({receivedAt:row.receivedAt,result:row.result,...automationInspectionReport(JSON.parse(String(row.request)))}))}
  }
  const services:AgentConsoleService[]=AGENT_CONSOLE_SERVICES.filter(s=>s.operation.startsWith('automation.')).map(s=>({
    ...s,async handle(request,context) {
      context.ensureCurrent()
      if(!live()) return forbidden()
      if (s.operation==='automation.decision') {
        const b=request.body
        if (object(b,['action','rule']) && b.action==='propose_idle') {
          if (!options.idleQuota || !object(b.rule,['id','workspaceId','repositoryId','targetRef','source']) ||
            !validIdleQuotaSpec(b.rule.source)) return invalid()
          const {version,...rule}=validate(b.rule as Rule)
          if (rules.has(rule.id)) throw new AgentConsoleError('conflict')
          runSqliteTransaction(db,()=>{
            context.ensureCurrent()
            if (!live()) return forbidden()
            const existing=currentRules()
            if (existing.get(rule.id)?.version===version) return
            if (!existing.has(rule.id) && existing.size>=64) return invalid()
            db.prepare('INSERT OR REPLACE INTO idle_quota_rules VALUES (?,?,?,?,?)')
              .run(...ids,agentId,rule.id,JSON.stringify(rule))
            db.prepare('DELETE FROM automation_rules WHERE '+dynamicFilter+' AND rule_id=?').run(...ids,agentId,rule.id)
          })
        } else {
        if (!object(b,['ruleId','version','approve'])||typeof b.ruleId!=='string'||typeof b.approve!=='boolean') return invalid()
        const rule=currentRules().get(b.ruleId)
        if (!rule || rule.version!==b.version) return forbidden()
        if (b.approve) db.prepare('INSERT OR REPLACE INTO automation_rules VALUES (?,?,?,?,?,?,?)').run(...ids,agentId,rule.id,rule.version,now(),digest(context.principal.id))
        else {
          db.prepare('DELETE FROM automation_rules WHERE tenant_id=? AND owner_user_id=? AND agent_id=? AND rule_id=?').run(...ids,agentId,rule.id)
          if (rule.source.kind==='cron') db.prepare('DELETE FROM automation_cron_state WHERE tenant_id=? AND owner_user_id=? AND rule_id=?')
            .run(...ids,rule.version)
        }
      }
      }
      const value=JSON.stringify(report())
      if (!allowsText(value)) return forbidden()
      return {kind:'json',value:JSON.parse(value)}
    },
  }))
  return {services,tick,receive}
}
