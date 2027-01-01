import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import type { KernelToolDefinition } from '../../../packages/plugin-sdk/contracts/agentKernel.js'
import type { WorkDispatcher } from '../../../packages/plugin-sdk/contracts/pluginSdk.js'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError, type AgentConsoleService, type AgentConsoleJson } from '../../../packages/core/contracts/agentConsole.js'
import type { PlatformAgentDefinition, PlatformIdentity, PlatformDelegationPolicy, PlatformDelegationPolicies } from '../../../packages/core/contracts/platformIdentity.js'
import type { ExternalSessionKey as Key } from '../../../packages/core/contracts/externalSession.js'
import type { ExecutionRecord } from '../../../packages/core/contracts/execution.js'
import type { Job } from '../../../packages/core/contracts/deviceProtocolV2.js'
import { discoverSessionFiles, readSessionWindow } from '../../../packages/core/control-plane/jobs/localSessionDiscovery.js'
import { SubscriptionCliJobExecutor, type CliProfile } from '../../../packages/core/control-plane/jobs/subscriptionCliJobExecutor.js'
import { WorkScheduler, priorities } from '../../../packages/core/control-plane/jobs/workScheduler.js'
import { createExternalSessions } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteExternalSessions.js'
import { createWriterLocks } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteWriterLocks.js'
import type { ExecutionStore } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import { authorizePlatformDelegation, createPlatformDelegationParent } from '../modules/runtime/domain/platformIdentity.js'
import { v2JobSubject, v2TurnSubject, type createStandaloneDeviceV2 } from './standaloneDeviceV2.js'

import { automationSubject, createAutomationDispatcher, type AutomationDispatchInput } from './automationDispatcher.js'
import type { createStandaloneAccountPool } from './standaloneAccountPool.js'
import { experienceFingerprint, type createStandaloneExperience, type ExperienceScope } from './standaloneExperience.js'
import type { createStandaloneQuota } from './standaloneQuota.js'

type Capability = 'session.index' | 'session.collect' | 'cli.resume' | 'cli.turn'
type RoleBinding = {sessionId:string;personaId:string;revision:number;focusDeviceId:string|null}
type Intent = { key: Key; capability: Capability; prompt?: string; requestId?:string; role?:RoleBinding }
type Authorized = Intent & { generation: number; profile: string; initiatingAgentId?:string; experienceGeneration?:number }
type Local = { workspaceId: string; profileId: string; provider: Key['provider']; exports: string; cli?: CliProfile; experience?:{repositoryId:string;path:string;environment?:Record<string,string>;major?:number} }
type Cli = Pick<SubscriptionCliJobExecutor,'probe'|'run'|'inspect'|'recover'>
interface Options {
  db: DatabaseSync
  identity: PlatformIdentity
  executions: ExecutionStore
  now(): number
  signal: AbortSignal
  allowsText(text: string): boolean
  env: Readonly<Record<string,string | undefined>>
  send: ReturnType<typeof createStandaloneDeviceV2>['sendJob']
  liveDevice?: ReturnType<typeof createStandaloneDeviceV2>
  online(id: string): boolean
  allowed(id: string, capability: string): boolean
  quota?: ReturnType<typeof createStandaloneQuota>
  accountPool?: ReturnType<typeof createStandaloneAccountPool>
  experience?: ReturnType<typeof createStandaloneExperience>
  experienceScope?(sessionId?:string,personaId?:string):ExperienceScope
  workspaceSessions?: {bind(id:string,personaId:string,revision?:number):RoleBinding|undefined}
  executor?: Cli
  policies?: Partial<PlatformDelegationPolicies>
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const invalid = (): never => { throw new AgentConsoleError('invalid_request') }
const deny = (): never => { throw new AgentConsoleError('forbidden') }
const conflict = (): never => { throw new AgentConsoleError('conflict') }
const valid = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(v)
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u
const providers = ['codex','claude','agy','ide']
const operations: Capability[] = ['session.index','session.collect','cli.resume','cli.turn']
const usesModel = (capability: Capability) => capability === 'cli.resume' || capability === 'cli.turn'
const policyVersion = 'job-readonly-v1'
const idlePrompt = 'Review the current work in this session in read-only mode. Summarize pending work and blockers. Do not modify files, repository state, or remote services.'
const fields = ['deviceId','profileId','workspaceId','sessionId','provider']
function shape(data: unknown, keys?: string[]) {
  if (data === null || typeof data !== 'object' || Array.isArray(data) ||
      keys && (Object.keys(data).length !== keys.length || keys.some(k => !Object.hasOwn(data,k)))) return invalid()
  return data as Record<string,unknown>
}
function parseKey(value: unknown): Key {
  const row = shape(value,fields)
  if (!fields.every(k => valid(row[k])) || !providers.includes(String(row.provider))) return invalid()
  return Object.fromEntries(fields.map(k => [k,row[k]])) as unknown as Key
}
function localSettings(json: string | undefined): Local[] {
  if (!json) return []
  const rows: unknown = JSON.parse(json)
  if (!Array.isArray(rows) || rows.length > 32) return invalid()
  const ids = new Set<string>()
  return rows.map(value => {
    const item = shape(value)
    const { workspaceId,profileId,provider,exports,cli,experience } = shape(item,
      ['workspaceId','profileId','provider','exports',...item.cli ? ['cli'] : [],...item.experience?['experience']:[]])
    if (!valid(workspaceId) || !valid(profileId) || !valid(provider) || !providers.includes(provider) ||
        typeof exports !== 'string' || !exports || ids.has(workspaceId)) return invalid()
    ids.add(workspaceId)
    const local: Local = { workspaceId,profileId,provider: provider as Key['provider'],exports }
    if (cli) {
      const { root,executable,sha256,version } = shape(cli,['root','executable','sha256','version'])
      if (provider !== 'codex' || typeof root !== 'string' || typeof executable !== 'string' ||
          typeof sha256 !== 'string' || typeof version !== 'string') return invalid()
      local.cli = { root,executable,sha256,version,profileId,workspaceId }
    }
    if (experience) {
      const criteria=shape(experience)
      const {repositoryId,path,environment,major}=shape(criteria,['repositoryId','path',
        ...Object.hasOwn(criteria,'environment')?['environment']:[],...Object.hasOwn(criteria,'major')?['major']:[]])
      if (!valid(repositoryId) || typeof path!=='string' || path.length>256 ||
          path.split('/').some(part=>!part || part==='.' || part==='..' || /[\\:\p{Cc}]/u.test(part)) ||
          (major!==undefined && (typeof major!=='number' || !Number.isSafeInteger(major) || major<0))) return invalid()
      if (environment!==undefined) {
        const env=shape(environment)
        if (Object.keys(env).length>16 || !Object.entries(env).every(([k,v])=>valid(k) && valid(v))) return invalid()
      }
      local.experience={repositoryId,path,...environment===undefined?{}:{environment:environment as Record<string,string>},
        ...major===undefined?{}:{major}}
    }
    return local
  })
}
const asJson = (value: unknown) => JSON.parse(JSON.stringify(value)) as AgentConsoleJson
const resource = (key: Key) => digest(JSON.stringify([key.deviceId,key.profileId,key.provider,key.sessionId]))
const binding = (key: Key) => digest(JSON.stringify([resource(key),key.workspaceId]))
function wireJob(taskId: string, executionId: string, leaseGeneration: number, expiresAt: number, data: Intent): Job {
  if (data.capability === 'cli.turn') throw new Error('live turn requires an offer')
  return {
    type:'job', taskId, executionId, leaseGeneration, expiresAt, capability:data.capability,
    profileId:data.key.profileId,workspaceId:data.key.workspaceId,sessionId:data.key.sessionId,
  }
}

/** A registered profile is closed to the primary agent, including when no affinity matches. */
function jobAgents(config:string|undefined, identity:PlatformIdentity, allowsText:Options['allowsText']) {
  const values:unknown=JSON.parse(config||'[]')
  if (!Array.isArray(values) || values.length>64 || (values.length > 0 && !allowsText(JSON.stringify(values)))) return invalid()
  const agents=new Set<string>([identity.agentId])
  const rows=values.map((value):PlatformAgentDefinition & {operations:readonly Capability[]}=>{
    const raw=shape(value)
    const {agentId,specialization,profileId,affinity,operations:permitted}=shape(raw,
      ['agentId','specialization','profileId','operations',...raw.affinity?['affinity']:[]])
    if(!Array.isArray(permitted) || !permitted.length || new Set(permitted).size!==permitted.length ||
      !permitted.every(name=>operations.includes(name)))return invalid()
    if (!valid(agentId) || agentId.includes(':') || agents.has(agentId) || !valid(profileId) ||
      typeof specialization!=='string' || !specialization.trim() || specialization.length>100 || /[\p{Cc}\p{Cf}]/u.test(specialization)) return invalid()
    agents.add(agentId)
    const limits=affinity ? shape(affinity) : {}
    if (affinity && !Object.keys(limits).length) return invalid()
    for(const [dimension,ids] of Object.entries(limits)){
      if(!['deviceIds','workspaceIds'].includes(dimension) || !Array.isArray(ids) || !ids.length ||
        ids.length>128 || !ids.every(valid) || new Set(ids).size!==ids.length)return invalid()
    }
    return {tenantId:identity.tenantId,ownerUserId:identity.ownerUserId,agentId,specialization,profileId,operations:permitted,
      affinity:limits as NonNullable<PlatformAgentDefinition['affinity']>}
  })
  return (key:Pick<Key,'profileId'|'deviceId'|'workspaceId'>) => {
    const bound=rows.filter(row=>row.profileId===key.profileId)
    if(!bound.length)return undefined
    const matches=bound.filter(({affinity})=>(!affinity?.deviceIds || affinity.deviceIds.includes(key.deviceId)) &&
      (!affinity?.workspaceIds || affinity.workspaceIds.includes(key.workspaceId)))
    return matches.length===1?matches[0]:null
  }
}

export function createStandaloneWorkDispatcher(options: Options) {
  const { db,identity,executions,now,signal,allowsText } = options
  const { tenantId,ownerUserId,principalId,agentId,deviceId:self } = identity
  const scope = { tenantId,ownerUserId }
  const ids = [tenantId,ownerUserId] as const
  const resident=jobAgents(options.env.SHILOH_JOB_AGENTS,identity,allowsText)
  const expiredAuthority = (agent=agentId) => !!db.prepare("SELECT 1 FROM memory_redactions WHERE agent_id=? AND subject_id IN (?,?) AND disabled=1 AND scope_key=''")
    .get(agent,principalId,ownerUserId)
  const sessions = createExternalSessions(db,identity,now)
  const locks = createWriterLocks(db,scope,now)
  const scheduler = new WorkScheduler()
  const automation=createAutomationDispatcher({db,identity,executions,signal,now,allowsText,
    ...options.policies?{policies:options.policies}:{}})
  const inspections=new Set<string>()
  function inspect(request:AutomationDispatchInput,ensure:()=>void,settle:(status:ReturnType<typeof automation.execute>,providerContacted?:boolean)=>void) {
    const {taskId}=request
    if(inspections.has(taskId))return
    inspections.add(taskId)
    const remove=()=>{inspections.delete(taskId)}
    // Queue saturation leaves the durable request pending for the next host tick.
    if(!scheduler.submit({...identity,signal,profileId:'event:'+request.ruleId,
      priority:request.event==='cron'?priorities.due:priorities.background,
      preserveInteractive:request.event==='idle_quota_window',dropped:remove,
      async run(){
        try {
          if (request.idleTarget) {
            const result=await executeIdle(request,ensure)
            settle(result.status,result.providerContacted)
          } else settle(automation.execute(request,ensure))
        } finally {remove()}
      }
    }))remove()
  }
  const profiles = localSettings(options.env.SHILOH_SESSION_WORKSPACES)
  const cli: Cli = options.executor ?? new SubscriptionCliJobExecutor({db,now,profiles:profiles.flatMap(p => p.cli ? [p.cli] : [])})
  cli.recover()
  const verified = new Set<string>()
  const controllers = new Map<string,AbortController>()
  const livePrompts = new Map<string,{prompt:string; deadline:number}>()
  const recentErrors = new Map<string,{executionId:string;fingerprint:string;generation:number;deadline:number}>()
  const local = (key:Key) => key.deviceId === self ? profiles.find(p => p.workspaceId === key.workspaceId &&
    p.profileId === key.profileId && p.provider === key.provider) : undefined
  const signature = (key: Key) => {
    const receiver=resident(key)
    return digest(JSON.stringify([local(key) ?? [key.deviceId,key.profileId,key.workspaceId],options.quota?.cliBinding(key),
      ...receiver?[receiver]:[]]))
  }
  const lookup = (taskId:string) => ({...scope,taskId})
  const row = (taskId:string): Authorized | null => {
    const record = db.prepare('SELECT * FROM job_intents WHERE tenant_id=? AND owner_user_id=? AND task_id=?').get(...ids,taskId)
    if (!record) return null
    const intent = JSON.parse(String(record.request_json)) as Intent
    const prompt = livePrompts.get(taskId)?.prompt ?? intent.prompt
    return {...intent,...prompt !== undefined ? {prompt} : {}, generation:Number(record.generation),profile:String(record.profile_digest)}
  }
  const runHistory = (taskId: string) => executions.listExecutions(scope).filter(r => r.taskId === taskId).sort((a,b) => a.attempt-b.attempt)
  const reason = (run: ExecutionRecord, code: string) => {
    db.prepare('INSERT OR REPLACE INTO execution_reasons VALUES (?,?,?,?)').run(...ids,run.executionId,code)
  }
  const pending = (taskId:string) => db.prepare("SELECT approval_id FROM execution_approvals WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND status='pending'")
    .get(...ids, taskId)?.approval_id as string | undefined
  function experienceContext(role?:RoleBinding) {
    return options.experienceScope?.(role?.sessionId,role?.personaId)
  }
  function roleCurrent(intent:Authorized) {
    try {
      if (intent.role && (!options.workspaceSessions?.bind(intent.role.sessionId,intent.role.personaId,intent.role.revision) ||
          intent.role.focusDeviceId!==intent.key.deviceId)) return false
      if (intent.experienceGeneration!==undefined) {
        const scope=experienceContext(intent.role)
        if (!scope || options.experience?.capture(scope).generation!==intent.experienceGeneration) return false
      }
      return true
    } catch { return false }
  }
  function current(intent: Authorized, deadline: number) {
    const { key,capability } = intent
    const receiver=resident(key)
    if(receiver===null || (receiver && (!receiver.operations.includes(capability) || expiredAuthority(receiver.agentId))) ||
      (intent.initiatingAgentId!==undefined && intent.initiatingAgentId!==agentId)) return false
    if (signal.aborted || expiredAuthority() || now() >= deadline || signature(key) !== intent.profile || sessions.generation(key) !== intent.generation) return false
    if (key.deviceId === self ? !local(key) : !options.allowed(key.deviceId,capability === 'cli.turn' ? 'cli.turn.v1' : capability)) return false
    if (capability === 'session.collect') return sessions.hasGrant(key,'console')
    if (usesModel(capability) && (!roleCurrent(intent) || options.accountPool?.eligibleCli(key)===false)) return false
    if (capability === 'cli.turn') return key.deviceId !== self && key.provider === 'codex' && !!options.liveDevice &&
      (sessions.modelGrantedUntil(key) ?? 0) >= deadline && !!intent.prompt && allowsText(intent.prompt)
    if (capability !== 'cli.resume') return true
    return key.provider === 'codex' && !!local(key)?.cli && verified.has(intent.profile) && verifiedSessions.has(binding(key)) &&
      (sessions.modelGrantedUntil(key) ?? 0) >= deadline && !!intent.prompt && allowsText(intent.prompt)
  }
  function check(input: Authorized, taskId:string, executionId:string, correlationId:string, deadlineMs:number) {
    if (!current(input,deadlineMs)) return deny()
    const { key,capability } = input
    const risk = capability === 'session.index' ? 'L0_READ' : 'L2_CONFIRM_REQUIRED'
    const policy: PlatformDelegationPolicy = { operations:[capability],risks:[risk],data:{
      execute:['ordinary'],read:['ordinary','personal'],leave_device:['ordinary','personal'],
      send_to_model: usesModel(capability) ? ['personal'] : [],
    } }
    const root = {identity,taskId:'owner-'+taskId,executionId:'origin-'+executionId,trustDomain:'owner' as const,
      sessionId:key.sessionId,profileId:key.profileId,workspaceId:key.workspaceId,correlationId}
    const parent = createPlatformDelegationParent(root,{deadlineMs,signal,budgetUnits:1},policy)
    const decision = authorizePlatformDelegation({parent,context:{...root,identity:{...identity,agentId:resident(key)?.agentId??agentId,deviceId:key.deviceId},
      taskId,executionId,parentTaskId:root.taskId,parentExecutionId:root.executionId},deadlineMs,budgetUnits:1,signal,
      operation:capability,risk,policies:{owner:policy,initiatingAgent:policy,receivingAgent:policy,task:policy,device:policy,
        trustDomain:policy,...options.policies},
      dataAccess:[{dimension:'execute',sensitivity:'ordinary'},{dimension:'read',sensitivity:capability==='session.index'?'ordinary':'personal'},
        {dimension:'leave_device',sensitivity:capability==='session.index'?'ordinary':'personal'},
        ...usesModel(capability) ? [{dimension:'send_to_model' as const,sensitivity:'personal' as const}] : []]})
    if (!decision.allowed) return deny()
  }
  function submitted(requestId:string,signature:string) {
    const match=db.prepare(`SELECT t.task_id AS taskId, a.approval_id AS approvalId,
      json_extract(j.request_json,'$.requestDigest') AS requestDigest
      FROM execution_tasks t JOIN job_intents j USING(tenant_id,owner_user_id,task_id)
      JOIN execution_approvals a USING(tenant_id,owner_user_id,task_id)
      WHERE t.tenant_id=? AND t.owner_user_id=? AND t.principal_id=? AND a.attempt=1
        AND json_extract(j.request_json,'$.initiatingAgentId')=?
        AND json_extract(j.request_json,'$.requestId')=?`).get(...ids,principalId,agentId,requestId)
    if (!match) return undefined
    if (match.requestDigest!==signature) return conflict()
    return {taskId:String(match.taskId),approvalId:String(match.approvalId)}
  }
  function submit(request: Intent) {
    const key = parseKey(request.key)
    const {capability,requestId,role}=request
    let prompt=request.prompt
    if (!operations.includes(capability) || !allowsText(JSON.stringify(key)) ||
        (requestId!==undefined && !uuid.test(requestId)) || (role && !usesModel(capability)) || (usesModel(capability)
        ? !uuid.test(key.sessionId) || typeof prompt !== 'string' || !prompt.trim() || prompt.length>16384 || /[\u0000]/u.test(prompt)
        : prompt !== undefined)) return invalid()
    const requestDigest=digest(JSON.stringify([key,capability,prompt,role??null]))
    if (requestId) {
      if (expiredAuthority() || signal.aborted) return deny()
      const prior=submitted(requestId,requestDigest)
      if (prior) return prior
    }
    const generation = sessions.generation(key)
    const taskId = randomUUID(), correlationId = randomUUID(), approvalId = randomUUID()
    const requestedAt=now()
    const deadlineMs = Math.min(requestedAt+300_000,usesModel(capability) ? sessions.modelGrantedUntil(key) ?? 0 : Infinity)
    const profile=signature(key)
    check({key,capability,generation,profile,initiatingAgentId:agentId,...prompt===undefined?{}:{prompt},...role?{role}:{}},
      taskId,randomUUID(),correlationId,deadlineMs)
    let experienceGeneration:number|undefined
    if (prompt && options.experience && !resident(key)) {
      const scope=experienceContext(role)
      if (scope) {
        const ticket=options.experience.capture(scope)
        const note=options.experience.briefing(ticket,{...local(key)?.experience,goal:prompt})
        if (note.reference && prompt.length+note.reference.length+2<=16384) {
          prompt=prompt+'\n\n'+note.reference
          experienceGeneration=ticket.generation
        }
      }
    }
    const data: Intent = {key,capability,...prompt === undefined ? {} : {prompt},...role?{role}:{}}
    const intent = {...data,initiatingAgentId:agentId,generation,profile,
      ...experienceGeneration===undefined?{}:{experienceGeneration}}
    check(intent,taskId,randomUUID(),correlationId,deadlineMs)
    for (const [id, entry] of livePrompts) if (entry.deadline <= now()) livePrompts.delete(id)
    const ephemeral = capability==='cli.turn' || experienceGeneration!==undefined
    if (ephemeral && livePrompts.size >= 32) throw new AgentConsoleError('unavailable')
    const subject = capability === 'cli.turn'
      ? v2TurnSubject(taskId,key.profileId,key.workspaceId,key.sessionId,digest(prompt!))
      : key.deviceId !== self
      ? v2JobSubject(wireJob(taskId,'proposed',1,deadlineMs,data),capability === 'session.index' ? 'L0_READ' : 'L2_CONFIRM_REQUIRED')
      : 'job:' + digest(JSON.stringify([taskId,intent,identity,policyVersion,deadlineMs]))
    let prior:ReturnType<typeof submitted>
    const duplicate=new Error('duplicate submission')
    try {
      executions.createTask({ ...identity,agentId:resident(key)?.agentId??agentId,deviceId:key.deviceId,taskId,workspaceId:key.workspaceId,correlationId,
        deadlineMs,now:requestedAt,budgetUnits:3,maxAttempts:3,policyVersion,subject },() => {
          if (requestId && (prior=submitted(requestId,requestDigest))) throw duplicate
          db.prepare('INSERT INTO job_intents VALUES (?,?,?,?,?,?)').run(...ids,taskId,
            JSON.stringify({key,capability,initiatingAgentId:agentId,...role?{role}:{},
              ...experienceGeneration===undefined?{}:{experienceGeneration},
              ...!ephemeral && prompt!==undefined?{prompt}:{},
              ...requestId?{requestId,requestDigest}:{}}),generation,intent.profile)
          // The task and its first approval become visible together.
          db.prepare(`INSERT INTO execution_approvals
            (tenant_id,owner_user_id,approval_id,task_id,attempt,status,requested_at)
            VALUES (?,?,?,?,1,'pending',?)`).run(...ids,approvalId,taskId,requestedAt)
        })
    } catch (error) {
      if (error===duplicate && prior) return prior
      throw error
    }
    if (ephemeral) livePrompts.set(taskId,{prompt:prompt!,deadline:deadlineMs})
    return {taskId,approvalId}
  }

  function idleCliReady(target:NonNullable<AutomationDispatchInput['idleTarget']>,workspaceId:string,deadline:number) {
    if (target.deviceId!==self || target.provider!=='codex' || target.template!=='review_pending_work' ||
        !uuid.test(target.sessionId)) return false
    const key={deviceId:self,provider:target.provider,profileId:target.profileId,sessionId:target.sessionId,workspaceId}
    if (resident(key)!==undefined) return false
    const intent={key,capability:'cli.resume' as const,prompt:idlePrompt,generation:sessions.generation(key),profile:signature(key)}
    return current(intent,deadline)
  }
  async function executeIdle(input:AutomationDispatchInput,ensure:()=>void) {
    const result=(status:'failed'|'unknown'|'succeeded'|'pending',providerContacted=false)=>({status,providerContacted})
    const target=input.idleTarget!
    const task=executions.getTask(lookup(input.taskId))
    if (!task || task.subject!==automationSubject(input) || task.policyVersion!==input.policyVersion ||
        task.deadlineMs!==input.deadlineMs || task.workspaceId!==input.workspaceId || task.agentId!==agentId ||
        task.principalId!==principalId || task.deviceId!==self || task.budgetUnits!==1 || task.maxAttempts!==1) return result('failed')
    const key={deviceId:self,provider:target.provider,profileId:target.profileId,sessionId:target.sessionId,workspaceId:task.workspaceId}
    const intent:Authorized={key,capability:'cli.resume',prompt:idlePrompt,generation:sessions.generation(key),profile:signature(key)}
    const executionId='idle-'+input.taskId
    const guard=()=>{
      ensure()
      if (!idleCliReady(target,input.workspaceId,input.deadlineMs) || !current(intent,input.deadlineMs)) return deny()
      check(intent,task.taskId,executionId,task.correlationId,task.deadlineMs)
    }
    const previous=executions.getExecution({...scope,executionId})
    if (previous?.status==='succeeded' || previous?.status==='failed') return result(previous.status,true)
    if (previous?.status==='unknown' || previous?.status==='running') return result('unknown',true)
    if (previous?.status==='cancelled') return result('failed')
    let run=previous
    let started=false
    let monitor:ReturnType<typeof setInterval>|undefined
    try {
      guard()
      if (!run) {
        const approvalId='idle-'+input.taskId
        const priorApproval=executions.getApproval({...scope,approvalId})
        if (!priorApproval) executions.requestApproval({...task,approvalId,expectedAttempt:1,now:now()})
        guard()
        run=executions.approveAndDispatch({...scope,approvalId,executionId,now:now(),leaseExpiresAt:task.deadlineMs},record=>{
          const spent=db.prepare('UPDATE execution_tasks SET remaining_budget=0 WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND remaining_budget=1')
            .run(...ids,task.taskId)
          if (!spent.changes) return deny()
          locks.acquire('session',resource(key),record.executionId)
        })
      }
      guard()
      const lease={...scope,executionId,deviceId:self,leaseGeneration:run.leaseGeneration}
      if (executions.startExecution({...lease,now:now()})!=='started') return result('pending')
      started=true
      const cancellation=new AbortController()
      const stop=AbortSignal.any([signal,cancellation.signal,AbortSignal.timeout(Math.max(1,task.deadlineMs-now()))])
      monitor=setInterval(()=>{try{guard()}catch{cancellation.abort()}},250)
      monitor.unref()
      const response=await cli.run({...lease,taskId:task.taskId,workspaceId:task.workspaceId,profileId:key.profileId,
        sessionId:key.sessionId,prompt:idlePrompt,signal:stop,expiresAt:task.deadlineMs,modelEgress:true})
      guard()
      stop.throwIfAborted()
      reason(run,response.reason)
      executions.acceptReceipt({...lease,now:now(),status:response.status,evidenceSha256:response.evidenceSha256})
      if (response.status!=='unknown') unlock(run,intent)
      return result(response.status,true)
    } catch {
      if (run) {
        executions.cancelTask({...lookup(task.taskId),now:now()})
        if (!started) unlock(run,intent)
      }
      return result(started?'unknown':'failed',started)
    } finally {
      if (monitor) clearInterval(monitor)
    }
  }

  function saveWindow(deviceId:string, job: Job, wire: string) {
    const intent = row(job.taskId)
    if (!intent || intent.key.deviceId !== deviceId || job.capability !== intent.capability || job.sessionId !== intent.key.sessionId ||
        job.workspaceId !== intent.key.workspaceId || job.profileId !== intent.key.profileId || !current(intent,job.expiresAt) ||
        !allowsText(wire)) return deny()
    sessions.ingest(intent.key,wire,job.capability==='session.collect',intent.generation)
  }
  function readLocal(key: Key, body:boolean) {
    const profile = local(key)
    if (!profile) return deny()
    const stream = digest(JSON.stringify([resource(key),key.workspaceId,body,signature(key)]))
    const prior = db.prepare('SELECT * FROM session_cursors WHERE tenant_id=? AND owner_user_id=? AND stream=?').get(...ids,stream)
    const window = readSessionWindow(profile.exports,key.sessionId,body,prior ?
      {epoch:Number(prior.epoch),offset:Number(prior.offset),fingerprint:String(prior.fingerprint)} : {epoch:0,offset:0})
    return { wire:window.wire, commit() {
      db.prepare('INSERT OR REPLACE INTO session_cursors VALUES (?,?,?,?,?,?)')
        .run(...ids,stream,window.epoch,window.offset,window.fingerprint)
    } }
  }
  function unlock(run: ExecutionRecord,intent:Intent) {
    if (usesModel(intent.capability)) locks.release('session',resource(intent.key),run.executionId)
  }
  function experienceFor(intent:Authorized) {
    if (!options.experience || resident(intent.key)) return undefined
    const scope=experienceContext(intent.role)
    if (!scope) return undefined
    return {service:options.experience,ticket:options.experience.capture(scope)}
  }

  async function execute(run: ExecutionRecord, intent:Authorized, controller:AbortController) {
    const binding = {...scope,executionId:run.executionId,deviceId:run.deviceId,leaseGeneration:run.leaseGeneration}
    if (controller.signal.aborted || !row(run.taskId) || !current(intent,run.deadlineMs) ||
        run.agentId!==(resident(intent.key)?.agentId??agentId) || executions.getExecution(binding)?.status!=='queued') return conflict()
    if (run.deviceId !== self) {
      const live = intent.capability === 'cli.turn' ? options.liveDevice : undefined
      const dispatched = options.online(run.deviceId) && (live
        ? live.offerTurn(run.deviceId,{taskId:run.taskId,executionId:run.executionId,leaseGeneration:run.leaseGeneration,
          expiresAt:run.deadlineMs,profileId:intent.key.profileId,workspaceId:intent.key.workspaceId,sessionId:intent.key.sessionId},
          intent.prompt!,()=>current(intent,run.deadlineMs),
          status=>{ if (status === 'failed' || status === 'succeeded') unlock(run,intent) })
        : options.send(run.deviceId,wireJob(run.taskId,run.executionId,run.leaseGeneration,run.deadlineMs,intent)))
      if (!dispatched) {
        reason(run,'device_unavailable')
        executions.cancelTask({...run,now:now()})
        unlock(run,intent)
        return
      }
      // A successful send starts a lease. Hold the concurrency slot until the
      // authoritative record changes, including cancellation and lost receipts.
      const stop = AbortSignal.any([signal,controller.signal])
      try {
        while (true) {
          const status = executions.getExecution(binding)?.status
          if (status !== 'queued' && status !== 'running') {
            if (status === 'failed' || status === 'succeeded') unlock(run,intent)
            return
          }
          if (stop.aborted || !current(intent,run.deadlineMs) || live && !live.turnState(run.executionId)) return conflict()
          await delay(200,undefined,{ signal:stop })
        }
      } catch (error) {
        if (live) {
          live.revokeTurn(run.executionId)
          const status = executions.getExecution(binding)?.status
          executions.cancelTask({...run,now:now()})
          if (status === 'queued') unlock(run,intent)
        }
        throw error
      }
    }
    if (executions.startExecution({...binding,now:now()}) !== 'started') return conflict()
    if (intent.capability !== 'cli.resume') {
      try {
        const batch = readLocal(intent.key,intent.capability === 'session.collect')
        executions.acceptReceipt({...binding,now:now(),status:'succeeded',evidenceSha256:digest(batch.wire)},() => {
          saveWindow(self,wireJob(run.taskId,run.executionId,run.leaseGeneration,run.deadlineMs,intent),batch.wire)
          batch.commit()
        })
      } catch {
        executions.acceptReceipt({...binding,now:now(),status:'failed',evidenceSha256:digest('session_boundary')})
        reason(run,'session_boundary')
      }
      return
    }
    const allowedProfile = local(intent.key)
    if (!allowedProfile?.cli || !discoverSessionFiles(allowedProfile.exports).some(s=>s.sessionId===intent.key.sessionId)) {
      executions.acceptReceipt({...binding,now:now(),status:'failed',evidenceSha256:digest('session_unavailable')})
      reason(run,'session_unavailable')
      unlock(run,intent)
      return
    }
    const deadline = AbortSignal.timeout(Math.max(1,run.deadlineMs-now()))
    const stop = AbortSignal.any([signal,controller.signal,deadline])
    const monitor = setInterval(() => {
      try {
        if (!row(run.taskId) || !current(intent,run.deadlineMs) || executions.getExecution(binding)?.status !== 'running') controller.abort()
      } catch { controller.abort() }
    },250)
    monitor.unref()
    try {
      // Capture before the asynchronous wait so forgetting cannot revive an observation.
      let experience:ReturnType<typeof experienceFor>
      try { experience=experienceFor(intent) } catch { experience=undefined }
      let prompt=intent.prompt!
      const recent=recentErrors.get(run.taskId)
      if (experience && recent && recent.generation===experience.ticket.generation && run.attempt>1 &&
          runHistory(run.taskId).at(-2)?.executionId===recent.executionId) {
        try {
          const note=experience.service.exactFingerprint(experience.ticket,{executionId:recent.executionId,
            fingerprint:recent.fingerprint,query:{...local(intent.key)?.experience,goal:prompt},nextRoundApproved:true})
          if (note && prompt.length+note.reference.length+2<=16384 && allowsText(note.reference)) {
            prompt=prompt+'\n\n'+note.reference
          }
        } catch { /* Optional references never change the approved operation. */ }
      }
      const result = await cli.run({...binding,taskId:run.taskId,profileId:intent.key.profileId,workspaceId:run.workspaceId,
        sessionId:intent.key.sessionId,prompt,signal:stop,expiresAt:run.deadlineMs,modelEgress:true})
      reason(run,result.reason)
      if (stop.aborted || !current(intent,run.deadlineMs)) return conflict()
      executions.acceptReceipt({...binding,now:now(),status:result.status,evidenceSha256:result.evidenceSha256})
      if (result.status !== 'unknown') unlock(run,intent)
      if (result.status==='failed' && result.errorText) {
        try {
          if (experience) {
            const {service,ticket}=experience
            service.observeError(ticket,run.executionId,result.errorText,local(intent.key)?.experience)
            recentErrors.delete(run.taskId)
            recentErrors.set(run.taskId,{executionId:run.executionId,fingerprint:experienceFingerprint(result.errorText),
              generation:ticket.generation,deadline:run.deadlineMs})
            if (recentErrors.size>128) recentErrors.delete(recentErrors.keys().next().value!)
          }
        } catch { /* Optional references never change execution settlement. */ }
      }
    } finally { clearInterval(monitor) }
  }
  function dropped(run: ExecutionRecord, intent:Intent) {
    const state = executions.getExecution(run)?.status
    if (state === 'queued' || state === 'running') {
      executions.cancelTask({...run,now:now()})
      if (state === 'queued') unlock(run,intent)
      reason(run,state==='queued'?'dispatch_cancelled':'awaiting_evidence')
    }
    controllers.delete(run.executionId)
  }
  function approvalCurrent(taskId:string,approvalId:string) {
    const task=executions.getTask(lookup(taskId)), intent=row(taskId)
    return !!(task && intent && task.cancelledAt===null && task.remainingBudget>0 &&
      task.agentId===(resident(intent.key)?.agentId??agentId) && pending(taskId)===approvalId &&
      task.principalId===principalId && task.policyVersion===policyVersion && current(intent,task.deadlineMs))
  }
  function approve(taskId:string,approvalId:string,claim?:()=>void) {
    const task = executions.getTask(lookup(taskId))
    const intent = row(taskId)
    if (!task || !intent || task.agentId!==(resident(intent.key)?.agentId??agentId) || pending(taskId)!==approvalId || task.principalId!==principalId || task.policyVersion!==policyVersion) return conflict()
    if (!approvalCurrent(taskId,approvalId)) return conflict()
    const executionId = randomUUID()
    check(intent,taskId,executionId,task.correlationId,task.deadlineMs)
    const run = executions.approveAndDispatch({...scope,approvalId,executionId,leaseExpiresAt:task.deadlineMs,now:now()}, record => {
      claim?.()
      if (!db.prepare('UPDATE execution_tasks SET remaining_budget=remaining_budget-1 WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND remaining_budget>0')
          .run(...ids,taskId).changes) return deny()
      if (usesModel(intent.capability)) {
        locks.acquire('session',resource(intent.key),record.executionId)
        if (intent.capability === 'cli.resume') options.quota?.reserveCli(intent.key,record.executionId)
      }
    })
    const controller = new AbortController()
    controllers.set(executionId,controller)
    const stop = AbortSignal.any([controller.signal,signal])
    if (!scheduler.submit({...run,profileId:intent.key.profileId,signal:stop,priority:intent.capability==='session.index'?priorities.background:priorities.explicit,
      run:async () => {
        try { await execute(run,intent,controller) } finally { controllers.delete(executionId) }
      },dropped:()=>dropped(run,intent)})) dropped(run,intent)
    return executionId
  }
  function cancel(taskId:string) {
    const intent = row(taskId)
    const run = runHistory(taskId).at(-1)
    if (!intent || (!pending(taskId) && run?.status !== 'queued' && run?.status !== 'running')) return conflict()
    if (run) controllers.get(run.executionId)?.abort()
    if (run && intent.capability === 'cli.turn') {
      options.liveDevice?.interruptTurn(run.executionId)
      options.liveDevice?.revokeTurn(run.executionId)
    }
    livePrompts.delete(taskId)
    executions.cancelTask({...lookup(taskId),now:now()})
    if (run?.status === 'queued') unlock(run,intent)
  }
  function rejectApproval(taskId:string, approvalId:string, claim:()=>void) {
    if (!approvalCurrent(taskId,approvalId)) return conflict()
    const cancelled = executions.cancelTask({...lookup(taskId),now:now()},()=>{
      if (!approvalCurrent(taskId,approvalId)) return conflict()
      claim()
    })
    if (!cancelled) return conflict()
    livePrompts.delete(taskId)
  }
  function retry(taskId:string) {
    const intent = row(taskId)
    const previous = runHistory(taskId).at(-1)
    if (!intent || !previous || previous.status !== 'failed' || pending(taskId) || !current(intent,previous.deadlineMs)) return conflict()
    return executions.requestApproval({...lookup(taskId),now:now(),approvalId:randomUUID(),expectedAttempt:previous.attempt+1})
  }
  function reconcile(taskId:string,executionId:string) {
    const intent = row(taskId)
    const run = executions.getExecution({...scope,executionId})
    if (!run || run.taskId !== taskId || run.status!=='unknown' || run.deviceId!==self || !intent ||
        intent.capability!=='cli.resume' || expiredAuthority() || expiredAuthority(run.agentId) || resident(intent.key)===null ||
        run.agentId!==(resident(intent.key)?.agentId??agentId) || signature(intent.key)!==intent.profile ||
        intent.generation!==sessions.generation(intent.key) || !sessions.hasGrant(intent.key,'console') || !verified.has(intent.profile)) return conflict()
    const result = cli.inspect(executionId)
    if (!result || result.status === 'unknown') return conflict()
    executions.reconcile({...scope,executionId,now:now(),status:result.status,source:'read_only',verifiedBy:principalId,
      evidenceSha256:result.evidenceSha256})
    unlock(run,intent)
  }
  function expire() {
    const at = now()
    for (const [id,error] of recentErrors) if (error.deadline<=at) recentErrors.delete(id)
    options.liveDevice?.prune()
    for (const [id, entry] of livePrompts) if (entry.deadline <= at) livePrompts.delete(id)
    db.prepare(`UPDATE external_session_windows AS w SET messages=NULL WHERE messages IS NOT NULL AND EXISTS (
      SELECT 1 FROM external_session_consent c WHERE c.authority=w.authority AND c.workspace=w.workspace AND c.expires_at<=?)`).run(at)
    for (const task of executions.listTasks(scope)) {
      if (task.deadlineMs>at || !row(task.taskId)) continue
      if (pending(task.taskId)) cancel(task.taskId)
      db.prepare("UPDATE job_intents SET request_json=json_remove(request_json,'$.prompt') WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND json_type(request_json,'$.prompt') IS NOT NULL")
        .run(...ids,task.taskId)
    }
  }
  function brief() {
    const runs = executions.listExecutions(scope)
    const unknown = runs.filter(r => r.status==='unknown').length
    const active = runs.filter(r => r.status==='running' || r.status==='queued').length
    const waiting = Number(db.prepare("SELECT COUNT(*) AS n FROM execution_approvals WHERE tenant_id=? AND owner_user_id=? AND status='pending'").get(...ids)?.n ?? 0)
    const unfinished = sessions.list().filter(s => s.briefing && !s.archived && s.count > 0 &&
      !runs.some(r => {
        const key = row(r.taskId)
        return key?.capability === 'cli.resume' && r.status === 'succeeded' && (r.finishedAt ?? 0)>=s.updatedAt &&
          resource(key.key)===resource(s) && s.workspaceId===r.workspaceId
      })).length
    return [
      ...unknown ? ['- '+unknown+' 项执行结果待核实，核实前请勿重试。'] : [],
      ...waiting ? ['- 任务中心有 '+waiting+' 项等待审批。'] : [],
      ...active ? ['- '+active+' 项作业仍在执行或排队。'] : [],
      ...unfinished ? ['- 疑似待续接的外部会话有 '+unfinished+' 个，可在任务中心展开。'] : [],
    ]
  }
  function matchesRole(taskId:string,role:RoleBinding) {
    const bound=row(taskId)?.role
    return !!bound && bound.sessionId===role.sessionId && bound.personaId===role.personaId
  }
  function snapshot(role?:RoleBinding) {
    const all = executions.listExecutions(scope)
    const repairPlans=new Map(db.prepare('SELECT task_id,plan_id FROM repair_grants WHERE tenant_id=? AND owner_user_id=?').all(...ids)
      .map(r=>[String(r.task_id),String(r.plan_id)]))
    const eventTasks=new Map<string,{ruleId:string;event:string}>()
    for(const r of db.prepare("SELECT task_id,json_extract(request,'$.event') AS event,rule_id FROM automation_deliveries WHERE tenant_id=? AND owner_user_id=? AND request IS NOT NULL AND result<>'associated'").all(...ids)){
      eventTasks.set(String(r.task_id),{ruleId:String(r.rule_id),event:String(r.event)})
    }
    const branches = new Map<string, { node:string; dependencies:string[] }>()
    for (const row of db.prepare('SELECT execution_id,definition_json FROM execution_dags WHERE tenant_id=? AND owner_user_id=?').all(...ids)) {
      const definition=JSON.parse(String(row.definition_json)) as {nodes:{id:string;dependsOn:string[]}[]}
      for(const node of definition.nodes) branches.set('dag:'+digest(JSON.stringify([row.execution_id,node.id])),{node:node.id,dependencies:node.dependsOn})
    }
    const tasks = executions.listTasks(scope).reverse().filter(task=>!role || matchesRole(task.taskId,role)).map(task => {
      const intent = row(task.taskId)
      const runs = all.filter(r => r.taskId===task.taskId).sort((a,b)=>a.attempt-b.attempt)
      const last = runs.at(-1)
      const code = last && db.prepare('SELECT reason FROM execution_reasons WHERE tenant_id=? AND owner_user_id=? AND execution_id=?')
        .get(...ids,last.executionId)?.reason
      const approvalId = pending(task.taskId)
      const job = intent && { capability:intent.capability,profileId:intent.key.profileId,sessionId:intent.key.sessionId,
        modelEgress:usesModel(intent.capability),...intent.prompt && approvalId && current(intent,task.deadlineMs) ? {prompt:intent.prompt} : {} }
      const branch=branches.get(task.taskId)
      const evidencePending=!!(branch && last?.status==='unknown' && db.prepare("SELECT 1 FROM execution_dag_receipt_data WHERE tenant_id=? AND owner_user_id=? AND execution_id=? AND json_extract(data_json,'$.conflict')=1")
        .get(...ids,last.executionId))
      return {...task,...repairPlans.has(task.taskId)?{repairPlan:repairPlans.get(task.taskId)}:{},...eventTasks.has(task.taskId)?{event:eventTasks.get(task.taskId)}:{},...branch?{branch:{...branch,evidencePending}}:{},status:approvalId ? 'pending' as const : executions.getTaskStatus(task),...code ? {reason:code} : {},...approvalId && intent ? {approvalId} : {},
        ...job ? {job} : {},runs:runs.map(r=>({...r,receipts:executions.listReceipts(r)}))}
    })
    if (role) return {tasks,nativeSessions:true,selfDeviceId:self,sessions:[]}
    const suggestion=(options.accountPool??options.quota)?.selectCli(profiles.filter(p=>p.cli && verified.has(signature({
      ...p,deviceId:self,sessionId:'probe'
    }))).map(({profileId,provider})=>({profileId,provider,deviceId:self})))
    return {tasks,nativeSessions:true,selfDeviceId:self,quota:options.quota && {...options.quota.summary(),suggestion},sessions:sessions.list().map(s=>({...s,modelGrantedUntil:sessions.modelGrantedUntil(s),
      nativeReview:s.deviceId===self && s.provider==='codex',
      nativeVerified:!!local(s)?.cli && verified.has(signature(s)) && verifiedSessions.has(binding(s)),
      remoteTurn:s.deviceId!==self && s.provider==='codex' && !!options.liveDevice && options.allowed(s.deviceId,'cli.turn.v1'),
      remoteWatch:s.deviceId!==self && !!options.liveDevice && options.allowed(s.deviceId,'session.watch.v1') &&
        options.allowed(s.deviceId,'session.live.v1'),
      remoteInterrupt:s.deviceId!==self && !!options.liveDevice && options.allowed(s.deviceId,'cli.interrupt.v1'),
      remoteIde:s.deviceId!==self && !!options.liveDevice && options.allowed(s.deviceId,'workspace.open_ide.v1')}))}
  }
  const verifiedSessions = new Set<string>()
  async function discover(guard:()=>void) {
    for (const p of profiles) {
      const key = {deviceId:self,profileId:p.profileId,workspaceId:p.workspaceId,provider:p.provider}
      const receiver=resident(key)
      if (receiver===null || (receiver && !receiver.operations.includes('session.index')) || expiredAuthority(receiver?.agentId))continue
      const files = discoverSessionFiles(p.exports)
      if (files.length>128) throw new AgentConsoleError('unavailable')
      for (const s of sessions.list()) if (s.deviceId===self && s.workspaceId===p.workspaceId) verifiedSessions.delete(binding(s))
      if (p.cli && (!receiver || receiver.operations.includes('cli.resume'))) {
        const result = await cli.probe(p.profileId,p.workspaceId)
        guard()
        options.quota?.probe(self,p.cli.version,p.cli.sha256,result)
        const sig = signature({...key,sessionId:'probe'})
        verified.delete(sig)
        if (result.supported) verified.add(sig)
      }
      for (const {sessionId} of files) {
        guard()
        const full = {...key,sessionId}
        const task = submit({key:full,capability:'session.index'})
        approve(task.taskId,task.approvalId)
        if (p.cli) verifiedSessions.add(binding(full))
      }
    }
  }
  function changeConsent(key:Key, value?: {content:boolean;model:boolean;expiresAt:number}) {
    if (value) {
      if (expiredAuthority()) return deny()
      if (value.expiresAt>now()+86_400_000) return invalid()
      sessions.grant({...key,...value})
    } else sessions.revoke(key)
    for (const task of executions.listTasks(scope)) {
      const data = row(task.taskId)
      if (!data || data.key.workspaceId!==key.workspaceId || data.key.deviceId!==key.deviceId || data.key.profileId!==key.profileId) continue
      const run = runHistory(task.taskId).at(-1)
      if (pending(task.taskId) || run?.status==='running' || run?.status==='queued') cancel(task.taskId)
    }
  }
  async function action(value:unknown, guard:()=>void, requestSignal:AbortSignal) {
    const data = shape(value)
    const {taskId,approvalId,executionId,capability,prompt,content,model,expiresAt,archived,briefing} = data
    const exact = (...names:string[]) => shape(data,['action',...names])
    if (data.action === 'discover') {
      exact()
      await discover(guard)
    } else if (data.action === 'submit') {
      exact('key','capability',...usesModel(capability as Capability)?['prompt']:[],
        ...Object.hasOwn(data,'requestId')?['requestId']:[],...Object.hasOwn(data,'role')?['role']:[])
      if (Object.hasOwn(data,'requestId') && (typeof data.requestId!=='string' || !uuid.test(data.requestId))) return invalid()
      let role:RoleBinding|undefined
      if (Object.hasOwn(data,'role')) {
        const input=shape(data.role,['sessionId','personaId','revision'])
        if (!valid(input.sessionId) || !valid(input.personaId) || typeof input.revision!=='number' ||
            !Number.isSafeInteger(input.revision)) return invalid()
        const bound=options.workspaceSessions?.bind(input.sessionId,input.personaId,input.revision)
        if (!bound) return deny()
        role={sessionId:bound.sessionId,personaId:bound.personaId,revision:bound.revision,focusDeviceId:bound.focusDeviceId}
      }
      const key = parseKey(data.key)
      if (typeof capability !== 'string' || !operations.includes(capability as Capability)) return invalid()
      const submitted = submit({key,capability:capability as Capability,...typeof prompt==='string'?{prompt}:{},
        ...typeof data.requestId==='string'?{requestId:data.requestId}:{},...role?{role}:{}})
      if (capability==='cli.turn' || data.requestId) return {ok:true,...submitted}
    } else if (data.action === 'grant') {
      exact('key','content','model','expiresAt')
      if (typeof content!=='boolean' || typeof model!=='boolean' || typeof expiresAt!=='number') return invalid()
      changeConsent(parseKey(data.key),{content,model,expiresAt})
    } else if (data.action === 'revoke') {
      exact('key')
      changeConsent(parseKey(data.key))
    } else if (data.action === 'display') {
      exact('key','archived','briefing')
      if (typeof archived!=='boolean' || typeof briefing!=='boolean') return invalid()
      sessions.setDisplay(parseKey(data.key),{archived,briefing})
    } else if (data.action === 'open_ide') {
      exact('key')
      const key = parseKey(data.key)
      if (expiredAuthority() || key.deviceId === self || !sessions.hasGrant(key,'console') ||
          !options.allowed(key.deviceId,'workspace.open_ide.v1')) return deny()
      const opened = !!await options.liveDevice?.openIde(key.deviceId,key.workspaceId,key.profileId,requestSignal)
      return {ok:true,opened}
    } else if (!valid(taskId)) return invalid()
    else if (data.action==='approve' && valid(approvalId)) {
      exact('taskId','approvalId')
      const executionId = approve(taskId,approvalId)
      if (row(taskId)?.capability==='cli.turn') return {ok:true,executionId}
    } else if (data.action==='interrupt') {
      exact('taskId')
      const run = runHistory(taskId).at(-1)
      if (!run || row(taskId)?.capability !== 'cli.turn' || !options.liveDevice?.interruptTurn(run.executionId)) return conflict()
    } else if (data.action==='reconcile' && valid(executionId)) {
      exact('taskId','executionId')
      reconcile(taskId,executionId)
    } else if (data.action==='retry') {
      exact('taskId')
      retry(taskId)
    } else if (data.action==='cancel') {
      exact('taskId')
      cancel(taskId)
    } else return invalid()
    return {ok:true}
  }

  const services:AgentConsoleService[] = AGENT_CONSOLE_SERVICES.filter(s=>s.operation.startsWith('tasks.')).map(service=>({
    ...service,
    async handle(request,context) {
      const guard = () => {context.ensureCurrent(); if (signal.aborted) deny()}
      guard()
      try {
        let result:unknown
        if (service.operation==='tasks.watch') {
          const {executionId,watchId,epoch,seq} = request.query
          const keys = Object.keys(request.query)
          if (!valid(executionId) || keys.length !== 1 && (keys.length !== 4 || !valid(watchId) ||
              !/^[1-9][0-9]{0,14}$/u.test(epoch ?? '') || !/^(?:-1|0|[1-9][0-9]{0,14})$/u.test(seq ?? ''))) return invalid()
          const run = executions.getExecution({...scope,executionId})
          const intent = run && row(run.taskId)
          if (!intent || intent.capability !== 'cli.turn' || !roleCurrent(intent) || !sessions.hasGrant(intent.key,'console')) return deny()
          const stream = options.liveDevice?.watchTurn(executionId,watchId ? {watchId,epoch:Number(epoch),seq:Number(seq)} : undefined,
            context.signal,async () => {
              try {
                guard()
                await context.reauthorize?.()
                guard()
                return roleCurrent(intent) && sessions.hasGrant(intent.key,'console')
              } catch { return false }
            })
          if (!stream) return conflict()
          return {kind:'sse',stream}
        }
        const query=request.query??{}
        let role:RoleBinding|undefined
        if (Object.keys(query).length) {
          const {sessionId,personaId}=query
          if (Object.keys(query).length!==2 || !valid(sessionId) || !valid(personaId)) return invalid()
          role=options.workspaceSessions?.bind(sessionId,personaId)
          if (!role) return deny()
          if (service.operation!=='tasks.list') {
            const {action,taskId}=shape(request.body)
            if (!valid(taskId) || !matchesRole(taskId,role) ||
                !['approve','cancel','reconcile','retry','interrupt'].includes(String(action))) return deny()
          }
        }
        if (service.operation==='tasks.list') result=snapshot(role)
        else if (service.operation==='tasks.read') {
          const {key}=shape(request.body,['key'])
          result={messages:sessions.read(parseKey(key),'console')}
        } else result=await action(request.body,guard,context.signal)
        guard()
        if (!allowsText(JSON.stringify(result))) return deny()
        return {kind:'json',value:asJson(result)}
      } catch (error) {
        if (error instanceof AgentConsoleError) throw error
        return conflict()
      }
    },
  }))
  const tool: KernelToolDefinition = {
    name:'delegate_work',riskTier:'L1_SAFE_WRITE',ownerUserId,
    description:'Request a bounded job in Task Center. A separate owner approval is required. A task ID is not proof of completion.',
    parameters:{type:'object',additionalProperties:false,required:['key','capability'],properties:{
      key:{type:'object',additionalProperties:false,required:fields,properties:Object.fromEntries(fields.map(k=>[k,{type:'string'}]))},
      capability:{type:'string',enum:operations},prompt:{type:'string',maxLength:16384}}},
    async execute(input,context) {
      const refused = {status:'failed' as const,content:'Delegation denied'}
      if (context.senderId!==ownerUserId || context.scope.agentId!==agentId || context.trustDomain!=='owner' ||
          context.scope.trustDomain!=='owner' || (context.scope.ownerUserId!==undefined && context.scope.ownerUserId!==ownerUserId) ||
          context.signal?.aborted || context.taskId || context.executionId || context.delegationDepth) return refused
      await context.ensureCurrent()
      try {
        const {capability,prompt,key} = shape(input,['key','capability',...usesModel(input.capability as Capability)?['prompt']:[]])
        if (typeof capability!=='string' || !operations.includes(capability as Capability)) return refused
        const result = submit({key:parseKey(key),capability:capability as Capability,...typeof prompt==='string'?{prompt}:{}})
        return {status:'succeeded',content:JSON.stringify({taskId:result.taskId,status:'awaiting_approval'})}
      } catch {return refused}
    },
  }
  function work(host:WorkDispatcher):WorkDispatcher {
    return { async dispatch(request) {
      if (signal.aborted || request.signal.aborted || request.tenantId!==tenantId || request.ownerUserId!==ownerUserId ||
          !allowsText(JSON.stringify(request.input))) return deny()
      // Plugins have their own capability allowlist. They cannot route a string
      // into the owner's CLI scheduler or bypass host egress checks.
      const result = await host.dispatch(request)
      if (!allowsText(JSON.stringify(result))) return deny()
      return result
    }}
  }
  return {scheduler,inspect,idleCliReady,services,tool,sessions,work,brief,expire,snapshot,submit,approve,approvalCurrent,rejectApproval,cancel,retry,reconcile,saveWindow,changeConsent,
    discover:()=>discover(()=>{ if(signal.aborted) deny() }),
    async close() {
      livePrompts.clear()
      recentErrors.clear()
      for (const controller of controllers.values()) controller.abort()
      await scheduler.close()
    }}
}
