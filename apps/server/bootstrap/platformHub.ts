import { coordinatorBus, childQuestion } from './coordinatorBus.js'
import { createPlatformPet } from './platformPet.js'
import { platformPolicy, platformInbox } from './platformPolicy.js'
import { createDrafts } from './platformDrafts.js'
import { createPlatformWorkspaceService } from './platformWorkspace.js'
import { createPlatformNodeOperations } from './platformNodeOperations.js'
import { createPlatformTransfers } from './platformTransfers.js'
import { boundTargets, effectiveNode } from '../../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'
import { platformRecords } from '../../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { PlatformIdentity } from '../../../packages/core/contracts/platformIdentity.js'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { WorkflowClaim, WorkflowCompletion, WorkflowDecision, WorkflowRun } from '../../../packages/core/contracts/workflows.js'
import { HybridCache } from '../../../packages/core/control-plane/cache/infrastructure/hybridCache.js'
import { openDatabase, databaseUrl, poolSettings, type Database } from '../../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform, migrateLog } from '../../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { PlatformAuthority, ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { createSqlMemoryStorage } from '../../../packages/core/storage-sql/memory/infrastructure/memory.js'
import { createSqlPlatformHostStore } from '../../../packages/core/storage-sql/execution/infrastructure/execution.js'
import { AccountPoolRepository, AccountRepository } from '../../../packages/core/storage-sql/accounts/infrastructure/accounts.js'
import { AsyncAccountControlPlane } from '../../../packages/core/storage-sql/accounts/infrastructure/accountControlPlane.js'
import { openPlatformChannels } from './platformChannels.js'
import { openPlatformModels } from './platformModels.js'
import { createPlatformConversation } from './platformConversation.js'
import { platformMemoryOperations } from './platformMemoryOperations.js'
import { createPlatformReminders } from './platformReminders.js'
import { flushPlatformNotices } from './platformNotifications.js'
import { createPlatformPreferences, readPlatformNotificationPolicy } from './platformPreferences.js'
import { createPlatformTriggers } from './platformTriggers.js'
import { createPlatformDevices } from './platformDevices.js'
import { platformEnrollment } from './platformEnrollment.js'
import { createPlatformCli } from './platformCli.js'
import { digest, platformDispatch, WorkflowLive } from './platformDispatch.js'

type Options = {
  identity: PlatformIdentity; dataDir: string; host: Record<string,unknown>; instance: string
  personas?: unknown; bindings?: unknown
  signal: AbortSignal; onLost(): void; env?: NodeJS.ProcessEnv
}
const partition = 'tenant_id=? AND owner_user_id=?'

// Keep the session lock separate from the migration and host-lease transactions.
// A crashed importer leaves its marker in place until verified publication.
async function withStartupLock<T>(db:Database, url:string|undefined, settings:ReturnType<typeof poolSettings>, work:()=>Promise<T>) {
  if (db.dialect==='sqlite') return work()
  const lock=await openDatabase('',url,{...settings,max:1})
  try {
    return await lock.exclusive(async tx=>{
      const mysql=tx.dialect==='mysql'
      const key='shiloh-offline-state-v1'
      const held=mysql ? Number((await tx.one('SELECT GET_LOCK(?,0) AS acquired',[key]))?.acquired)===1 :
        (await tx.one('SELECT pg_try_advisory_lock(1397246275,31) AS acquired'))?.acquired===true
      if (!held) throw new Error('Offline database operation in progress')
      try {
        if (await tx.one("SELECT 1 FROM information_schema.tables WHERE table_name='shiloh_offline_operation' AND table_schema="+
          (mysql?'DATABASE()':'current_schema()'))) throw new Error('Incomplete offline database operation')
        return await work()
      } finally {
        if (mysql) await tx.query('SELECT RELEASE_LOCK(?)',[key])
        else await tx.query('SELECT pg_advisory_unlock(1397246275,31)')
      }
    },{deadlineMs:150000})
  } finally { await lock.close() }
}
const scheduleMatches = (expression:string, now:Date) => {
  const instant = [now.getUTCHours(),now.getUTCDate(),now.getUTCMonth()+1,now.getUTCDay()]
  const parts = expression.split(' ')
  return parts.length === 5 && [now.getUTCMinutes(),...instant].every((n,i) =>
    parts[i]!.split(',').some(item => {
      const [range,step='1']=item.split('/')
      const [lo,hi]=range === '*' ? [0,Infinity] : range!.split('-').map(Number)
      return n >= lo! && n <= (hi ?? lo!) && (n-lo!) % Number(step) === 0
    }))
}

export async function openPlatformHub(options: Options) {
  const { identity, dataDir, instance, host } = options
  const env = options.env ?? process.env
  const url = databaseUrl(env)
  const settings = poolSettings(env)
  const stop = new AbortController()
  const signal = AbortSignal.any([options.signal,stop.signal])
  signal.throwIfAborted()
  const db = await openDatabase(path.join(dataDir,'shiloh-platform.sqlite'),url,settings)
  const drain: (() => unknown)[] = [() => db.close()]
  let closing: Promise<void> | undefined
  function close() {
    return closing ??= (async () => {
      stop.abort()
      const errors:unknown[]=[]
      for (const action of drain.reverse()) {
        try { await action() } catch (error) { errors.push(error) }
      }
      if (errors.length) throw new AggregateError(errors,'Platform shutdown incomplete')
    })()
  }
  try {
    let log:Database=db
    if (env.LOG_DATABASE_URL && env.LOG_DATABASE_URL!==url) {
      log=await openDatabase(path.join(dataDir,'shiloh-log.sqlite'),env.LOG_DATABASE_URL,settings)
      drain.push(()=>log.close())
      await withStartupLock(log,env.LOG_DATABASE_URL,settings,()=>migrateLog(log,'apply'))
    }
    const auth = new PlatformAuthority(db,identity)
    const scope = auth.scope
    const keys = [scope.tenantId,scope.ownerUserId]
    const hosts = createSqlPlatformHostStore(db)
    const acquired = await withStartupLock(db,url,settings,async()=>{
      await migratePlatform(db,'apply')
      return hosts.acquire({...scope,hostId:'platform',now:Date.now(),expiresAt:Date.now()+45000})
    })
    if (!acquired) throw new Error('Platform host already active')
    const lease=acquired
    drain.push(()=>hosts.release({...scope,...lease,now:Date.now()}))
    let expires = lease.expiresAt, renewing=false
    const current = () => !signal.aborted && Date.now() < expires
    const lose = () => { if (!signal.aborted) { stop.abort(); options.onLost() } }
    const heartbeat = setInterval(()=>{
      if (!current()) return lose()
      if (renewing) return
      renewing=true
      const now=Date.now()
      void hosts.renew({...scope,...lease,now,expiresAt:now+45000}).then(ok=>{
        if (ok && current()) expires=now+45000
        else lose()
      },lose).finally(()=>{renewing=false})
    },10000)
    heartbeat.unref()
    drain.push(()=>clearInterval(heartbeat))
    await auth.bootstrap()
    const documents = new ScopedDocuments(db,scope)
    type TransportDocument = { allowInsecureHttp?: boolean; publicOrigin?: string }
    const envAllowInsecureHttp = env.SHILOH_ALLOW_INSECURE_HTTP === '1'
    const envPublicOrigin = env.SHILOH_PUBLIC_ORIGIN?.trim() || undefined
    const storedTransport = await documents.read<TransportDocument>('preferences', 'transport')
    let transportState = {
      allowInsecureHttp: storedTransport?.value.allowInsecureHttp ?? envAllowInsecureHttp,
      publicOrigin: storedTransport?.value.publicOrigin ?? envPublicOrigin,
      revision: storedTransport?.revision ?? 0,
    }
    const validateTransportOrigin = (raw: string | undefined, allowHttp: boolean): string | undefined => {
      if (!raw) return undefined
      if (raw.length > 256 || /[\s\u0000-\u001f\u007f]/u.test(raw)) throw new Error('invalid_request')
      let parsed: URL
      try { parsed = new URL(raw) } catch { throw new Error('invalid_request') }
      const loopback = parsed.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(parsed.hostname)
      const explicitHttp = allowHttp && parsed.protocol === 'http:' && Boolean(parsed.hostname)
      if (parsed.origin !== raw || (parsed.protocol !== 'https:' && !loopback && !explicitHttp)) {
        throw new Error('invalid_request')
      }
      return parsed.origin
    }
    const transport = {
      current: () => ({ ...transportState }),
      read: async () => {
        const latest = await documents.read<TransportDocument>('preferences', 'transport')
        if (latest) {
          transportState = {
            allowInsecureHttp: latest.value.allowInsecureHttp ?? envAllowInsecureHttp,
            publicOrigin: latest.value.publicOrigin ?? envPublicOrigin,
            revision: latest.revision,
          }
        }
        return {
          allowInsecureHttp: transportState.allowInsecureHttp,
          publicOrigin: transportState.publicOrigin ?? '',
          revision: transportState.revision,
          envManaged: envAllowInsecureHttp,
        }
      },
      update: async (actor: AuthorizationContext, input: {
        allowInsecureHttp: boolean; publicOrigin: string; expectedRevision: number; confirmInsecureHttp?: boolean
      }) => {
        if (actor.source !== 'console' || actor.role !== 'owner') throw new Error('forbidden')
        if (input.allowInsecureHttp && !transportState.allowInsecureHttp && input.confirmInsecureHttp !== true) {
          throw new Error('forbidden')
        }
        const trimmed = input.publicOrigin.trim()
        const normalized = validateTransportOrigin(trimmed || undefined, input.allowInsecureHttp)
        const nextDoc: TransportDocument = {
          allowInsecureHttp: input.allowInsecureHttp,
          ...(normalized ? { publicOrigin: normalized } : {}),
        }
        const revision = await documents.save('preferences', 'transport', nextDoc, input.expectedRevision)
        transportState = { allowInsecureHttp: input.allowInsecureHttp, publicOrigin: normalized, revision }
        return {
          allowInsecureHttp: transportState.allowInsecureHttp,
          publicOrigin: transportState.publicOrigin ?? '',
          revision: transportState.revision,
          envManaged: envAllowInsecureHttp,
        }
      },
    }
    const memory = createSqlMemoryStorage(db,scope)
    const notice = async (kind:string, message:string, key:string=randomUUID()) => {
      const id=digest(kind+'|'+key)
      const suffix = db.dialect==='mysql' ? ' ON DUPLICATE KEY UPDATE notice_id=notice_id' :
        ' ON CONFLICT (tenant_id,owner_user_id,notice_id) DO NOTHING'
      await db.execute('INSERT INTO platform_notices (tenant_id,owner_user_id,actor_user_id,notice_id,notice_kind,payload_json,created_ms,delivered_ms) VALUES (?,?,?,?,?,?,?,0)'+suffix,
        [...keys,scope.actorUserId,id,kind,JSON.stringify({message}),Date.now()])
    }
    const cache = new HybridCache({namespace:digest(JSON.stringify(keys)),...env.REDIS_URL?{url:env.REDIS_URL}:{},
      notify:e=>notice(e,e==='redis_unavailable'?'缓存已切换为本机内存，主库继续服务。':'远程缓存已恢复。')})
    drain.push(()=>cache.close())
    await cache.start()
    const pool = new AccountPoolRepository(db), budgets = new AccountRepository(db)
    const accounts = new AsyncAccountControlPlane(pool,budgets,{cache:{
      get:k=>cache.get(digest(k)),set:(k,v,ms)=>cache.set(digest(k),v,ms),
    }})
    const models = await openPlatformModels({db,scope,accounts,env,host,dataDir,instance,signal})
    const conversation = createPlatformConversation({db, auth, memory, models, host, personas:options.personas, bindings:options.bindings})
    const allowsText = models.allowsText
    const {engine,executions,executionsIn} = await platformDispatch(db,auth,identity,lease,budgets,Number(env.SHILOH_WORKFLOW_UNIT_BUDGET ?? 1000))
    const complete=(claim:WorkflowClaim,result:WorkflowCompletion)=>engine.complete(scope,claim.runId,claim.stepId,result)
    const trustedProxyHost = () => {
      const origin = transportState.publicOrigin
      if (!origin || !origin.startsWith('https://')) return undefined
      try { return new URL(origin).host } catch { return undefined }
    }
    const devices = createPlatformDevices({db,scope,env,signal,allowsText,allowInsecureHttp:()=>transportState.allowInsecureHttp,trustedProxyHost,complete})
    drain.push(()=>devices.close())
    const enrollment = await platformEnrollment({ db,auth,devices,current,selfId:identity.deviceId,
      publicOrigin:envPublicOrigin,
      allowInsecureHttp:()=>transportState.allowInsecureHttp,
      getPublicOrigin:()=>transportState.publicOrigin })
    const preferences = createPlatformPreferences({documents,allowsText,resolveExperienceScope:conversation.experienceScope,async noticeItems(){
      const rows=await db.query<{notice_kind:string;created_ms:number}>(
        'SELECT notice_kind,created_ms FROM platform_notices WHERE '+partition+' AND delivered_ms>0 ORDER BY created_ms DESC LIMIT 50',keys)
      return rows.map(row=>({kind:row.notice_kind,at:Number(row.created_ms),count:1}))
    }})
    const policy=platformPolicy(db,auth)
    const draft=createDrafts(engine,models,policy,documents,schedule)
    const inbox=()=>platformInbox(db,scope,devices.online().length)
    const projects=createPlatformWorkspaceService({db,env,scope,allowsText,contextProvider:{
      async getWorkspaceContext({repositoryIds,consumer}) {
        const rules='Stay within the assigned checkout. Do not expose credentials, delete user files or publish changes.'
        if (consumer?.includeExperience===false) return {rules}
        const facts: Record<string,string> = {platform:process.platform,arch:process.arch,node:process.versions.node,
          ...(consumer ? {tool:consumer.tool,device:consumer.device} : {})}
        type Entry = {bucket:string;summary:string;criteria:{repositoryId?:string;environment?:Record<string,string>}}
        const library=await documents.read<{entries:Entry[]}>('experience','owner')
        const toolMemory=(library?.value.entries??[]).filter(entry=>{
          if (entry.bucket==='global_pref') return true
          if (entry.bucket==='repo_lesson') return repositoryIds.includes(entry.criteria.repositoryId??'')
          if (entry.bucket!=='env_stack') return false
          const criteria=Object.entries(entry.criteria.environment??{})
          return criteria.length>0 && criteria.every(([key,value])=>Object.hasOwn(facts,key) && facts[key]===value)
        }).map(entry=>entry.summary).filter(text=>Buffer.byteLength(text)<=1024 && allowsText(text)).slice(0,12)
        return {rules,toolMemory}
      }
    }})
    const nodes=createPlatformNodeOperations({db,scope,directory:dataDir,devices,enrollment,signal,env,allowsText})
    const transfers=createPlatformTransfers({db,scope,directory:dataDir,devices,signal,env,allowsText})
    drain.push(()=>transfers.close())
    const enabled=async (id:string,hash:string)=>{
      const rule=await platformRecords(db,scope,'automation_rules').get<{graphHash:string}>(id)
      return !rule || rule.state==='enabled' && rule.value.graphHash===hash
    }
    const cli = createPlatformCli({workspaceService:projects,deviceId:identity.deviceId,env,allowsText,experience:preferences.experience})
    drain.push(()=>cli.close())
    const live = new WorkflowLive(allowsText)
    const jobs = new Map<string,Promise<void>>()
    const inflight = new Map<string,AbortController>()
    const scheduler=await auth.authenticatedOwner('scheduler','scheduler',signal)
    const triggers=createPlatformTriggers({env,engine,scheduler,schedule,current,documents,enabled})
    function schedule(runId:string) {
      if (!current() || jobs.has(runId) || jobs.size>=8) return
      const pending = advance(runId).catch(async ()=>{
        if (current()) await notice('workflow_failure','工作流调度已暂停，请到任务中心核对。',runId).catch(()=>undefined)
      }).finally(()=>jobs.delete(runId))
      jobs.set(runId,pending)
    }
    async function decide(actor:AuthorizationContext,runId:string,decision:WorkflowDecision) {
      await auth.authorize(actor,'approve',{kind:'workflow',id:runId})
      if (decision.action==='mark_not_executed' && !decision.stepId) throw new Error('Select the unbilled execution')
      const result=await db.transaction(async tx=>{
        await auth.assertCurrent(tx,actor)
        const run=await engine.decideTx(tx,actor,runId,decision)
        if (decision.action==='mark_not_executed' && decision.stepId) {
          const step=run.steps.find(s=>s.id===decision.stepId)
          if (!step?.leaseId) throw new Error('Missing execution evidence')
          await executionsIn(tx).reconcile({...scope,executionId:step.leaseId,now:Date.now(),source:'manual',
            status:'failed',verifiedBy:actor.actorUserId,evidenceSha256:digest(JSON.stringify([actor.actorUserId,runId,decision]))},
          {budget:async (sql,execution,_event,amount)=>{
            if (amount) await budgets.settleTx(sql,scope,execution.executionId,{kind:'refunded',proof:'not_billed',nowMs:Date.now()})
          }})
        }
        return run
      })
      if (decision.action==='stop') inflight.get(runId)?.abort()
      else schedule(runId)
      return result
    }
    const pet=createPlatformPet({db,auth,signal,devices,engine,draft,inbox,schedule,decide,conversation,allowsText})
    drain.push(pet.close)
    const channels = await openPlatformChannels({db,scope,signal,env,handlers:{
      authorize:(principalId,request)=>auth.authenticatedOwner('channel',principalId,request),
      allowsText,
      async handleMessage(text,actor,origin) {
        await auth.authorize(actor,'execute',{kind:'agent',id:identity.agentId})
        if (text.startsWith('/draft ')) {
          const result=await draft(actor,{prompt:text.slice(7),requestId:digest(origin.messageId)})
          const url=new URL('/',env.SHILOH_CONSOLE_URL??'http://127.0.0.1:8787')
          url.hash='/tasks?view=workflows&draftId='+encodeURIComponent(result.graph.id)
          return result.graph.title+'\n'+url.href
        }
        if (/^\/role(?:\s|$)/u.test(text)) {
          const match = /^\/role ([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})\s+([\s\S]+)$/u.exec(text)
          const { personas } = await conversation.personas()
          if (text.trim() === '/role list') {
            return personas.map(role => role.id + ' · ' + role.name).join('\n').slice(0, 1500)
          }
          if (!match || !match[2]!.trim() || !personas.some(role => role.id === match[1])) {
            return '请用 /role list 查看角色，再发送 /role 角色编号 消息。'
          }
          return conversation.replyExternal(match[2]!,actor,origin,match[1])
        }
        return conversation.replyExternal(text,actor,origin)
      },
      async handleCommand(command,actor,origin) {
        const {name,target,args}=command
        if (name==='device' && target==='list') {
          await auth.authorize(actor,'read',{kind:'device',id:'all'})
          return devices.online().join(', ') || '当前没有在线电脑。'
        }
        if (name==='workflow' && target==='status') {
          await auth.authorize(actor,'read',{kind:'workflow',id:args})
          return (await engine.getRun(actor,args)).status
        }
        const workflowId=name==='device'?args:target
        await auth.authorize(actor,'execute',{kind:'workflow',id:workflowId})
        const definition=await engine.get(actor,workflowId)
        if (name==='device' && (!devices.online().includes(target) ||
          !boundTargets(definition.graph).some(n=>n.deviceId===target))) throw new Error('Device not bound')
        const requestId = digest(JSON.stringify(['channel', origin.nodeId, origin.address, origin.messageId]))
        const run=await engine.trigger(actor,workflowId,{requestId},definition.hash)
        schedule(run.id)
        return '工作流已启动 '+run.id
      },
      async applyApproval(input,actor,tx) {
        await auth.assertCurrent(tx,actor)
        await engine.decideTx(tx,actor,input.taskId,{action:input.decision==='reject'?'stop':input.decision,stepId:input.approvalId})
        return true
      },
      afterApproval(input) {
        if (input.decision!=='reject') schedule(input.taskId)
        else inflight.get(input.taskId)?.abort()
      },
      async webApprovalUrl(input) {
        const destination = new URL('/',env.SHILOH_CONSOLE_URL ?? 'http://127.0.0.1:8787')
        destination.hash='/tasks?view=workflows&runId='+encodeURIComponent(input.taskId)
        return destination.href
      },
    }})
    drain.push(()=>channels.close())
    function ensureWorker() {
      if (!current()) throw new Error('Platform lease expired')
    }
    const authorizedStorage = memory.forAuthorizedWrites(async tx => {
      ensureWorker()
      await auth.assertCurrent(tx, scheduler)
      ensureWorker()
    })
    let workerSettings = await preferences.settings()
    const maintenanceMemory = platformMemoryOperations({
      auth, actor: scheduler, models, storage: authorizedStorage, ensureCurrent: ensureWorker,
      settings: () => workerSettings.memoryConsolidation,
    })
    const reminders = createPlatformReminders({
      storage: authorizedStorage, agentId: identity.agentId, ownerUserId: scope.ownerUserId, channels, signal, current, allowsText,
      settings: preferences.settings, authorize: maintenanceMemory.authorize,
      async alert(message, key) { pet.alert(); await notice('reminder_failure', message, key) },
    })
    async function execute(claim:WorkflowClaim, abort:AbortSignal) {
      const publish=(text:string)=>live.publish(claim.runId,claim.childId??claim.node.id,text)
      const deadline=AbortSignal.timeout(Math.max(1,claim.leaseUntilMs-Date.now()))
      const taskSignal=AbortSignal.any([signal,abort,deadline])
      let result:WorkflowCompletion
      try {
        if (!current() || !await hosts.isCurrent({...lease,...scope,now:Date.now()})) throw new Error('Lost host lease')
        taskSignal.throwIfAborted()
        const bus=claim.node.coordinator ? coordinatorBus(claim,taskSignal,allowsText) : undefined
        const instruction=bus?.prompt??(claim.childId?
          'If blocked return JSON {"question":"...","category":"technical|product|permission"} in the taskBook. Do not expand your permissions.':'')
        if (claim.node.kind==='agent') {
          const inherited=claim.blackboard.input.at(-1)?.output.taskBook ?? claim.blackboard.trigger.taskBook
          if (inherited && 'path' in inherited) throw new Error('Host task book resolution required')
          const key=[claim.runId,claim.laneId,claim.childId??(claim.node.fresh?claim.stepId:'')].join('-')
          const goal=[claim.node.goal,...inherited?[inherited.content]:[],instruction].filter(Boolean).join('\n')
          const text=claim.binding?.kind==='system' ? goal :
            claim.binding?.kind==='role' ? await conversation.replyLane({...scheduler,signal:taskSignal},claim.binding.personaId,key,claim.stepId,goal) :
            await models.chat(goal,taskSignal,[],key,claim.binding?.kind==='model'?claim.binding.model:undefined)
          if (!text || Buffer.byteLength(text)>8192) throw new Error('Task book too large')
          result={leaseId:claim.leaseId,status:'success',output:{taskBook:{content:text,sha256:digest(text)},
            ...(/^PASS\b/u.test(text)?{verdict:'PASS' as const}:/^FAIL\b/u.test(text)?{verdict:'FAIL' as const}:{})}}
        } else {
          const host = cli.eligible(claim) ? cli : devices
          const offered=instruction && host===cli ? {...claim,node:{...claim.node,goal:[claim.node.goal,instruction].join('\n')}}:claim
          result=await host.execute(offered,taskSignal,publish)
        }
        if(bus && result.status==='success') {
          try {result.dispatch=bus.submit(result)}
          catch {result={leaseId:claim.leaseId,status:'failure',output:{errors:['invalid_dispatch']}}}
        } else if(claim.childId && result.status==='success' && (claim.node.kind==='agent'||cli.eligible(claim))) {
          const question=childQuestion(result,allowsText)
          if(question) {
            result.question={text:question.text}
            if(question.technical && claim.mode!=='review') {
              // Reserve a question against both limits before consulting a model. A failure escalates.
              const consult=await engine.reserveConsultation(scheduler,claim)
              if(consult) {
                const {binding,goal}=consult
                const prompt='Only clarify a technical detail within the original goal. For permission or product decisions reply ESCALATE.\n'+
                  JSON.stringify({goal,question:question.text})
                const answer=await (binding.kind==='role'?
                  conversation.replyLane({...scheduler,signal:taskSignal},binding.personaId,claim.runId+'-questions',claim.stepId,prompt):
                  models.chat(prompt,taskSignal,[],claim.runId,binding.kind==='model'?binding.model:undefined)).catch(()=>undefined)
                if(answer && !/ESCALATE/iu.test(answer) && Buffer.byteLength(answer)<=1024 && allowsText(answer))
                  result.question.answer=answer
              }
            }
          }
        }
      } catch { result={leaseId:claim.leaseId,status:'unknown'} }
      // Only retry the receipt. Execution is never repeated after an ambiguous result.
      for (let attempt=0; current(); attempt++) {
        try { await engine.complete(scheduler,claim.runId,claim.stepId,result); break }
        catch (error) {
          if (result.dispatch && error instanceof Error && 'code' in error && error.code==='invalid_request') {
            result={leaseId:claim.leaseId,status:'failure',output:{errors:['rejected_dispatch']}}
            continue
          }
          if (attempt>=2 || Date.now()>=claim.leaseUntilMs) throw error
          await new Promise(resolve=>setTimeout(resolve,50*(attempt+1)))
        }
      }
    }
    async function advance(runId:string) {
      const abort=new AbortController()
      inflight.set(runId,abort)
      try {
        while (current() && !abort.signal.aborted) {
          const merge=await engine.claimMerge(scheduler,runId)
          if(merge) {
            const checked=await hosts.isCurrent({...lease,...scope,now:Date.now()})
            if(!checked || abort.signal.aborted || !current() || Date.now()>=merge.deadline) break
            const review=await projects.reviewSubtask({...merge,merge:true,signal:AbortSignal.any([signal,abort.signal])}).catch(()=>undefined)
            await engine.finishMerge(scheduler,runId,merge.stepId,merge.attempt,
              review?.merged?{task:review.expectedTaskHead,child:review.expectedChildHead}:undefined)
            continue
          }
          const batch:Promise<void>[]=[]
          for(let i=0;i<4;i++) {
            const observed=env.SHILOH_HOST_CLI_CONFIG ? await engine.getRun(scheduler,runId) : undefined
            const needsSlot=observed?.steps.some(step=>{
              const node=effectiveNode(observed,step)
              return step.state==='READY' && node.target?.tool==='agy' && node.target.deviceId===identity.deviceId
            })
            // Inspect native processes outside SQL. A busy editor leaves the step
            // READY for the next scheduler tick without starting a lease or billing.
            let release=needsSlot ? await cli.reserveAgySlot() : undefined
            try {
              const claim=await engine.claim(scheduler,runId,c=>cli.eligible(c) ?
                (c.node.target?.tool!=='agy' || !!release) : (!c.node.coordinator && (!c.childId || c.node.target?.permission==='read-only') && devices.eligible(c)) ||
                  c.node.kind==='agent' && (!!c.binding || c.node.agentId===identity.agentId) && !!c.node.goal)
              if (!claim) break
              const task=execute(claim,abort.signal)
              if (claim.node.target?.tool==='agy' && cli.eligible(claim)) {
                batch.push(task.finally(release))
                release=undefined
              } else batch.push(task)
            } finally { release?.() }
          }
          if (!batch.length) break
          const results=await Promise.allSettled(batch)
          if(results.some(r=>r.status==='rejected')) throw new Error('Workflow receipt failed')
        }
        if (current()) await publishRun(await engine.getRun(scheduler,runId))
      } finally { inflight.delete(runId) }
    }
    async function publishRun(run:WorkflowRun) {
      if(run.status==='SUCCEEDED') pet.success()
      else void pet.refresh()
      if (run.status!=='PAUSED') return
      for (const step of run.steps.filter(step=>step.state==='WAITING_APPROVAL' && !step.mergeApproved && step.waitReason!=='question')) {
        const sent=await documents.read('approval_sent',step.id)
        if (sent || !env.SHILOH_CHANNEL_NODES) continue
        await channels.approval({taskId:run.id,approvalId:step.id,...(step.waitReason==='loop_limit'?{allowExtraRound:true}:{})},
          step.waitReason==='loop_limit'?'已达循环上限，请裁决':'工作流等待确认',run.graph.title)
        await documents.save('approval_sent',step.id,true,0)
      }
      await notice('workflow','工作流等待主人裁决。',run.id+'-'+run.steps.length)
    }
    async function flush() {
      await accounts.flushAlerts(scope,alert=>{pet.alert();return notice('account_disabled','模型密钥已停用，请检查号池。',alert.alertId)})
      if (log!==db) await budgets.flushUsage(scope,log)
      await flushPlatformNotices({
        db, scope, channels, current, policy: () => readPlatformNotificationPolicy(documents),
        enqueue: notice, online: () => devices.online().length, alert: () => pet.alert(),
      })
    }
    let ticking:Promise<void>|undefined, lastProbe=Date.now(),pollAfter=''
    let background:Promise<void>|undefined
    let reminderTick: Promise<unknown> | undefined
    let memoryTick: Promise<unknown> | undefined
    let nextConsolidation = 0
    async function consolidate() {
      workerSettings = await preferences.settings()
      if (workerSettings.memoryConsolidation.enabled && current()) {
        await maintenanceMemory.consolidator.consolidateIdleSessions({ signal })
      }
    }
    async function maintenance() {
      await flush()
      if (Date.now()-lastProbe>=60000) {
        lastProbe=Date.now()
        await accounts.probeDue(scope,models.probe)
      }
    }
    async function tick() {
      // A disconnected notification channel or log database cannot starve dispatch.
      if (!background) background=maintenance().catch(()=>pet.alert()).finally(()=>{background=undefined})
      if (!reminderTick) reminderTick = reminders.tick().catch(() => pet.alert()).finally(() => { reminderTick = undefined })
      if (!memoryTick && Date.now() >= nextConsolidation) {
        nextConsolidation = Date.now() + 60_000
        memoryTick = consolidate().catch(() => pet.alert()).finally(() => { memoryTick = undefined })
      }
      await triggers.idle().catch(()=>undefined)
      const clock=await readPlatformNotificationPolicy(documents)
      const now=new Date(clock.localDate+'T'+clock.localTime+':00Z')
      for(const {graph,hash} of await engine.list(scheduler)) {
        const trigger=graph.nodes.find(n=>n.kind==='trigger')!
        if(trigger.triggerMode==='schedule' && trigger.schedule && scheduleMatches(trigger.schedule,now) && await enabled(graph.id,hash)) {
          const requestId=digest(graph.id+now.toISOString().slice(0,16))
          schedule((await engine.trigger(scheduler,graph.id,{requestId},hash)).id)
        }
      }
      const pending=await db.query<{run_id:string}>("SELECT run_id FROM workflow_runs WHERE "+partition+
        " AND state_code IN ('RUNNING','PAUSED') AND run_id>? ORDER BY run_id LIMIT 8",[...keys,pollAfter])
      pollAfter=pending.length===8 ? pending[7]!.run_id : ''
      for(const row of pending) schedule(row.run_id)
    }
    const timer=setInterval(()=>{
      if(!ticking && current()) ticking=tick().catch(()=>undefined).finally(()=>{ticking=undefined})
    },10000)
    timer.unref()
    drain.push(async ()=>{
      clearInterval(timer)
      await Promise.allSettled([...jobs.values(),ticking,background,reminderTick,memoryTick])
      if(log!==db) while((await budgets.flushUsage(scope,log))===100) { /* empty durable outbox */ }
    })
    return { db,auth,engine,pet,policy,transport,inbox,projects,nodes,transfers,draft,pool,accounts,budgets,executions,devices,enrollment,channels,models,documents,memory,conversation,cache,live,
      jarvisSettings: preferences.settings, preferenceServices:preferences.services,github:triggers.github,observeQuota:triggers.observe,
      schedule,decide,current,close,dialect:db.dialect }
  } catch (error) { await close(); throw error }
}
export type PlatformHub = Awaited<ReturnType<typeof openPlatformHub>>
