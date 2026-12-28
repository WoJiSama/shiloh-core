import { createHash,randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { AGENT_CONSOLE_SERVICES,AgentConsoleError,type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { PlatformIdentity } from '../../../packages/core/contracts/platformIdentity.js'
import type { ExecutionRecord } from '../../../packages/core/contracts/execution.js'
import type { ExecutionStore } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import { createSqliteArtifactService } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteArtifactService.js'
import { serializeUnifiedScopeKey } from '../../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { allowedRepairPath,allowedRepairRef,failureFingerprint,repairDecision,proposeRepair,verifyPatch,type RepairTool } from '../../../packages/core/control-plane/automation/repairPolicy.js'
import type { GateRunEvidence } from '../../../packages/core/control-plane/automation/verificationGate.js'
import type { createStandaloneEvaluation } from './standaloneEvaluation.js'
import type { createStandaloneDevelopment } from './standaloneDevelopment.js'
import { safeRepositoryText } from './repositoryGit.js'

interface Options {
  db:DatabaseSync;identity:PlatformIdentity;executions:ExecutionStore;signal:AbortSignal
  now():number;allowsText(text:string):boolean;config:string|undefined
  gates:Pick<ReturnType<typeof createStandaloneEvaluation>,'inspect'|'get'|'failureSummary'>
  development:Pick<ReturnType<typeof createStandaloneDevelopment>,'repairWorkspace'|'repairAuthority'>
  captureLesson?():((input:{path:string;repositoryId:string;tool:RepairTool})=>void)|undefined
  poll?:(signal:AbortSignal)=>Promise<void>
}
interface Plan {
  id:string;gateId:string;workspaceId:string;remoteId:string;deviceId:string;path:string;tool:RepairTool
  requiredJob:string;failureStep:string;maxRetries:number;budgetUnits:number;timeoutMs:number
}
type Verdict=Awaited<ReturnType<Options['gates']['inspect']>>
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const invalid=():never=>{throw new AgentConsoleError('invalid_request')}
const deny=():never=>{throw new AgentConsoleError('forbidden')}
const conflict=():never=>{throw new AgentConsoleError('conflict')}
const policy='verify-repair-v1'
const safeName=(v:unknown)=>typeof v==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/u.test(v)
const fields=['id','gateId','workspaceId','remoteId','deviceId','path','tool','requiredJob','failureStep','maxRetries','budgetUnits','timeoutMs']
const infrastructureStep=/(?:^|[^a-z])(?:checkout|deploy|network|bootstrap|runner|infrastructure|install|provision|dependencies|download|upload|artifact|timeout|setup|cache)(?:$|[^a-z])/iu
const isStep=(s:unknown)=>typeof s==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_. /()-]{0,100}$/u.test(s)

export function createStandaloneRepair(options:Options) {
  const {db,identity,executions,signal,now,gates,allowsText,development}=options
  const {tenantId,ownerUserId,principalId,agentId,deviceId}=identity
  const scope={tenantId,ownerUserId},ids=[tenantId,ownerUserId] as const
  const scopeKey=serializeUnifiedScopeKey({trustDomain:'owner',agentId,ownerUserId,scopeKind:'owner',scopeId:'repair'})
  const settings:unknown=JSON.parse(options.config||'[]')
  if(!Array.isArray(settings) || settings.length>16)return invalid()
  const plans=new Map<string,Plan>()
  const running=new Map<string,{controller:AbortController;done:Promise<void>}>()
  const cooldown=new Map<string,number>()
  const poll=options.poll??(async s=>{await wait(15_000,undefined,{signal:s,ref:false})})
  for (const data of settings as Plan[]) {
    if (!data || typeof data!=='object' || Object.keys(data).some(k=>!fields.includes(k)))return invalid()
    const p={...data,maxRetries:data.maxRetries??3}
    if (![p.id,p.gateId,p.workspaceId,p.remoteId,p.deviceId].every(safeName) || p.deviceId!==deviceId ||
      ![p.failureStep,p.requiredJob].every(isStep) || infrastructureStep.test(p.failureStep) || typeof p.path!=='string' || !allowedRepairPath(p.path) ||
      !['strip-trailing-space','final-newline','normalize-eol'].includes(p.tool) || !Number.isSafeInteger(p.maxRetries) ||
      p.maxRetries<1 || p.maxRetries>3 || !Number.isSafeInteger(p.budgetUnits) || p.budgetUnits<1 || p.budgetUnits>3 ||
      !Number.isSafeInteger(p.timeoutMs) || p.timeoutMs<30000 || p.timeoutMs>1800000 || !allowsText(JSON.stringify(p)) ||
      plans.has(p.id))return invalid()
    const entry=gates.get(p.gateId)
    if (!entry.target.requiredChecks.includes(p.requiredJob) || !allowedRepairRef(entry.target.targetRef))return invalid()
    plans.set(p.id,Object.freeze(p))
  }
  const live=()=>!signal.aborted && !db.prepare("SELECT 1 FROM memory_redactions WHERE agent_id=? AND subject_id IN (?,?) AND disabled=1 AND scope_key=''")
    .get(agentId,principalId,ownerUserId)
  function bind(p:Plan) {
    const entry=gates.get(p.gateId)
    const {target}=entry
    const version=digest([policy,identity,p,entry,development.repairAuthority(p.workspaceId)])
    return {version,target,workspace:()=>development.repairWorkspace(p.workspaceId,target.repositoryId,p.remoteId,target.targetRef,entry.fullName,p.path)}
  }
  const records=(taskId:string)=>executions.listExecutions(scope).filter(run=>run.taskId===taskId).sort((a,b)=>a.attempt-b.attempt)
  const lookup=(taskId:string)=>db.prepare(`SELECT g.plan_id,g.authority_hash,g.closed,g.approved_by FROM repair_grants g
    JOIN execution_tasks t USING(tenant_id,owner_user_id,task_id)
    WHERE t.tenant_id=? AND t.owner_user_id=? AND t.task_id=? AND t.agent_id=? AND t.principal_id=? AND t.device_id=?`)
    .get(...ids,taskId,agentId,principalId,deviceId)
  function close(taskId:string,outcome:string) {
    db.prepare('UPDATE repair_grants SET closed=? WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND closed IS NULL').run(outcome,...ids,taskId)
  }
  const artifacts=createSqliteArtifactService(db,{now,allowsText,authorize:({artifact,execution,dimension})=>{
    if (!live() || artifact.scopeKey!==scopeKey || artifact.tenantId!==tenantId || artifact.ownerUserId!==ownerUserId ||
        artifact.principalId!==principalId || artifact.agentId!==agentId || execution.policyVersion!==policy ||
        execution.deviceId!==deviceId || !lookup(execution.taskId)?.approved_by)return false
    return dimension==='read' || dimension==='write' && execution.status==='running'
  }})
  function evidence(taskId:string,executionId:string,artifactId:string) {
    return {tenantId,ownerUserId,principalId,agentId,scopeKey,taskId,executionId,artifactId}
  }
  function startAttempt(p:Plan,taskId:string,attempt:number,approvedBy:string,firstApproval?:string) {
    const task=executions.getTask({...scope,taskId})
    if (!task || task.cancelledAt!==null || task.deadlineMs<=now())return deny()
    const approvalId=firstApproval??randomUUID()
    if (!firstApproval)executions.requestApproval({...scope,taskId,approvalId,expectedAttempt:attempt,now:now()})
    const run=executions.approveAndDispatch({...scope,approvalId,executionId:randomUUID(),now:now(),leaseExpiresAt:task.deadlineMs},record=>{
      const grant=lookup(taskId)
      if (!live() || !grant || grant.plan_id!==p.id || grant.authority_hash!==bind(p).version || grant.closed!==null ||
          (attempt===1?grant.approved_by!==null:grant.approved_by!==approvedBy) || record.attempt!==attempt ||
          record.taskId!==taskId || record.subject!==grant.authority_hash || record.deviceId!==deviceId || record.policyVersion!==policy) return deny()
      if (attempt===1) db.prepare('UPDATE repair_grants SET approved_by=? WHERE tenant_id=? AND owner_user_id=? AND task_id=?')
        .run(approvedBy,...ids,taskId)
      else if(!db.prepare('UPDATE execution_tasks SET remaining_budget=remaining_budget-1 WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND remaining_budget>0')
        .run(...ids,taskId).changes)return deny()
      db.prepare('INSERT INTO repair_attempts (tenant_id,owner_user_id,execution_id,revision) VALUES(?,?,?,?)')
        .run(...ids,record.executionId,attempt===1?bind(p).target.expectedCommitSha:null)
    })
    executions.startExecution({...run,now:now()})
    return run
  }
  function settle(run:ExecutionRecord,status:'unknown'|'failed'|'succeeded',reason:string,details:unknown,artifactId?:string) {
    const binding={...scope,executionId:run.executionId,deviceId,leaseGeneration:run.leaseGeneration}
    if (executions.getExecution(binding)?.status!=='running')return
    if (now()>=run.deadlineMs) {executions.expireLeases({...scope,now:now()});return}
    executions.acceptReceipt({...binding,now:now(),status,evidenceSha256:digest([reason,details]),...artifactId?{artifactId}:{}},()=>{
      db.prepare('INSERT OR REPLACE INTO execution_reasons(tenant_id,owner_user_id,execution_id,reason) VALUES(?,?,?,?)')
        .run(...ids,run.executionId,reason)
    })
  }
  function failedRun(result:Verdict,p:Plan):GateRunEvidence|undefined {
    const {evidence,target}=result
    if (result.verdict.status!=='failed' || evidence.status!=='available' || evidence.headSha!==target.expectedCommitSha)return
    const run=evidence.runs.find(r=>r.headSha===target.expectedCommitSha && r.repositoryId===target.repositoryId &&
      r.targetRef===target.targetRef && r.workflowIdentity===target.trustedWorkflowIdentity)
    if (!run || evidence.runs.length!==1 || run.status!=='completed' || run.conclusion!=='failure')return
    for (const name of target.requiredChecks) {
      const matches=evidence.checks.filter(c=>c.name===name && c.runId===run.runId && c.attempt===run.attempt &&
        c.workflowIdentity===run.workflowIdentity && c.headSha===run.headSha && c.repositoryId===run.repositoryId &&
        c.targetRef===run.targetRef && c.status==='completed')
      if (matches.length!==1 || matches[0]?.conclusion!==(name===p.requiredJob?'failure':'success'))return
    }
    return run
  }
  async function loop(p:Plan,initial:ExecutionRecord,by:string,stop:AbortSignal) {
    const {taskId}=initial
    const {version,target,workspace}=bind(p)
    let run=initial,sha=target.expectedCommitSha,previous:string|undefined
    let artifactId:string|undefined,writing=false
    const patches:string[]=[]
    const recordLesson=options.captureLesson?.()
    const check=()=>{
      const grant=lookup(taskId)
      if (stop.aborted || !live() || !grant || grant.closed!==null || grant.approved_by!==by || grant.authority_hash!==version ||
          now()>=initial.deadlineMs || executions.getTask(initial)?.cancelledAt!==null ||
          executions.getExecution(run)?.status!=='running' || executions.getLease(run)?.revokedAt!==null)return deny()
    }
    function finish(reason:string,result?:unknown) {
      settle(run,reason==='accepted'?'succeeded':'failed',reason,[sha,result],artifactId)
      close(taskId,reason)
      if (reason==='accepted' && patches.length && previous && executions.getExecution(run)?.status==='succeeded') {
        try { recordLesson?.({path:p.path,repositoryId:String(target.repositoryId),tool:p.tool}) }
        catch { /* Draft creation never influences the execution receipt. */ }
      }
    }
    try {
      for (;;) {
        check()
        const result=await gates.inspect(p.gateId,sha,stop,check)
        check()
        if (result.verdict.status==='waiting') {
          if (result.verdict.reason==='head_mismatch')return finish('target_changed',result.verdict)
          await poll(stop)
          continue
        }
        if (result.verdict.status==='passed')return finish('accepted',result)
        const failed=failedRun(result,p)
        if (!failed)return finish('verification_unavailable',result.verdict)
        const summary=await gates.failureSummary(p.gateId,sha,failed,stop)
        check()
        if (!summary || summary.runId!==failed.runId || summary.attempt!==failed.attempt || summary.jobs.length!==1) {
          return finish('insufficient_evidence',result.verdict)
        }
        const job=summary.jobs[0]!
        const code=job.name===p.requiredJob && job.conclusion==='failure' && job.steps.length===1 &&
          job.steps[0]!.name===p.failureStep && job.steps[0]!.conclusion==='failure'
        // No text is parsed as an instruction or used to choose filesystem targets, tools, budgets, or Git refs.
        const text=JSON.stringify({name:job.name,conclusion:job.conclusion,steps:job.steps})
        const screen=(value:string)=>value.length<=8192 && safeRepositoryText(value) && allowsText(value) ? value:'[REDACTED]'
        const clean=screen(text)
        const log=job.logExcerpt?'\nUntrusted check output\n'+screen(job.logExcerpt):''
        artifactId=randomUUID()
        const artifact=artifacts.put({...evidence(taskId,run.executionId,artifactId),source:'read_only',expiresAt:now()+86400000,
          text:'GitHub Actions · untrusted job and step summary\n'+clean+log})
        const fingerprint=failureFingerprint(clean)
        db.prepare('UPDATE repair_attempts SET artifact_id=?,failure_digest=? WHERE tenant_id=? AND owner_user_id=? AND execution_id=?')
          .run(artifactId,fingerprint,...ids,run.executionId)
        const decision=repairDecision({attempt:run.attempt-1,maxRetries:p.maxRetries,...previous?{previousFingerprint:previous}:{},
          fingerprint,failure:code && clean===text?'code':'infrastructure',cancelled:stop.aborted,authorized:live(),
          remainingBudget:executions.getTask(run)?.remainingBudget??0})
        if (decision!=='repair')return finish(decision,[artifact.contentSha256,result.verdict])
        const repo=workspace(), current=repo.read()
        if (current.version.head!==sha)return finish('target_changed')
        const after=proposeRepair(p.tool,p.path,current.source)
        const patch=verifyPatch({path:p.path,before:current.source,after,previousDigests:patches})
        if (!patch.allowed || !allowsText(after))return finish('no_effective_change')
        check()
        const confirmation=await gates.inspect(p.gateId,sha,stop,check)
        check()
        if (digest(confirmation.evidence)!==digest(result.evidence))return finish('evidence_changed')
        previous=fingerprint
        patches.push(patch.digest)
        settle(run,'failed','verification_failed',[sha,result,artifact.contentSha256],artifactId)
        artifactId=undefined
        run=startAttempt(p,taskId,run.attempt+1,by)
        check()
        writing=true
        const committed=repo.commit(current.version,after,check)
        check()
        db.prepare('UPDATE repair_attempts SET revision=?,patch_digest=? WHERE tenant_id=? AND owner_user_id=? AND execution_id=?')
          .run(committed.head,patch.digest,...ids,run.executionId)
        // Associate the exact revision before the controlled publisher can cause a new CI event.
        db.prepare('INSERT INTO automation_expected_events VALUES (?,?,?,?,?,?)')
          .run(...ids,target.repositoryId,target.targetRef,committed.head,taskId)
        const pushed=await repo.push(committed,sha,check)
        if (pushed.remoteHead!==committed.head || pushed.head!==committed.head)return deny()
        sha=committed.head
        writing=false
        check()
      }
    } catch {
      const uncertain=writing || signal.aborted || run.attempt>1 || now()>=run.deadlineMs
      settle(run,uncertain?'unknown':'failed',uncertain?'repair_unconfirmed':'review_required',[run.executionId],artifactId)
      close(taskId,uncertain?'reconcile':'review_required')
    }
  }
  function expire() {
    for (const [id,until] of cooldown) if(until<=now())cooldown.delete(id)
    for(const row of db.prepare(`SELECT g.task_id,g.plan_id,g.authority_hash FROM repair_grants g
      JOIN execution_tasks t USING(tenant_id,owner_user_id,task_id)
      WHERE t.tenant_id=? AND t.owner_user_id=? AND t.agent_id=? AND t.principal_id=? AND t.device_id=? AND g.closed IS NULL`)
      .all(...ids,agentId,principalId,deviceId)){
      const taskId=String(row.task_id)
      if (running.has(taskId))continue
      const task=executions.getTask({...scope,taskId})
      const approved=lookup(taskId)?.approved_by
      if (!task || approved || task.deadlineMs<=now() || !plans.has(String(row.plan_id)) ||
        row.authority_hash!==bind(plans.get(String(row.plan_id))!).version || !live() ||
        !db.prepare("SELECT 1 FROM execution_approvals WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND status='pending'").get(...ids,taskId)){
        close(taskId,approved?'reconcile':'expired')
        if (task && !approved)executions.cancelTask({...scope,taskId,now:now()})
      }
    }
  }
  expire()
  function request(id:string,version:string) {
    const p=plans.get(id)
    if(!p || bind(p).version!==version || !live())return deny()
    expire()
    if (db.prepare("SELECT 1 FROM repair_grants g JOIN execution_tasks t USING(tenant_id,owner_user_id,task_id) WHERE t.tenant_id=? AND t.owner_user_id=? AND t.workspace_id=? AND g.closed IS NULL").get(...ids,p.workspaceId) ||
        db.prepare("SELECT 1 FROM executions e JOIN execution_tasks t USING(tenant_id,owner_user_id,task_id) WHERE t.tenant_id=? AND t.owner_user_id=? AND t.workspace_id=? AND e.status='unknown'").get(...ids,p.workspaceId))return conflict()
    const {target,workspace}=bind(p)
    if(workspace().version().head!==target.expectedCommitSha)return conflict()
    const taskId=randomUUID(),approvalId=randomUUID(),at=now(),deadlineMs=at+p.timeoutMs
    executions.createTask({...identity,taskId,correlationId:randomUUID(),workspaceId:p.workspaceId,subject:version,
      policyVersion:policy,now:at,deadlineMs,maxAttempts:1+p.maxRetries,budgetUnits:p.budgetUnits},()=>{
      db.prepare('INSERT INTO repair_grants VALUES (?,?,?,?,?,NULL,NULL)').run(...ids,taskId,id,version)
    })
    executions.requestApproval({...scope,taskId,approvalId,expectedAttempt:1,now:at})
    return {taskId,approvalId,deadlineMs}
  }
  function approve(taskId:string,approvalId:string,version:string,principal:string,ensure:()=>void){
    const auth=lookup(taskId)
    const plan=auth && plans.get(String(auth.plan_id))
    const task=executions.getTask({...scope,taskId})
    if (!plan || !task || !live() || auth?.authority_hash!==version || bind(plan).version!==version ||
        auth.closed!==null || auth.approved_by!==null || !principal || running.has(taskId) || task.deadlineMs<=now() ||
        executions.getApproval({...scope,approvalId})?.taskId!==taskId)return deny()
    const {target,workspace}=bind(plan)
    if(workspace().version().head!==target.expectedCommitSha || db.prepare(`SELECT 1 FROM executions e
      JOIN execution_tasks t USING(tenant_id,owner_user_id,task_id)
      WHERE t.tenant_id=? AND t.owner_user_id=? AND t.workspace_id=? AND e.status='unknown'`)
      .get(...ids,plan.workspaceId))return conflict()
    ensure()
    const by=digest(principal)
    const run=startAttempt(plan,taskId,1,by,approvalId)
    const controller=new AbortController()
    const stop=AbortSignal.any([signal,controller.signal,AbortSignal.timeout(Math.max(1,task.deadlineMs-now()))])
    const done=loop(plan,run,by,stop).catch(()=>{
      executions.cancelTask({...scope,taskId,now:now()})
      close(taskId,'reconcile')
    }).finally(()=>running.delete(taskId))
    running.set(taskId,{controller,done})
    return {taskId,executionId:run.executionId}
  }
  function cancel(taskId:string) {
    if(lookup(taskId)?.closed!==null)return deny()
    running.get(taskId)?.controller.abort()
    close(taskId,'cancelled')
    executions.cancelTask({...scope,taskId,now:now()})
    return {ok:true}
  }
  async function reconcile(taskId:string,executionId:string,caller:AbortSignal,ensure:()=>void) {
    const grant=lookup(taskId),run=executions.getExecution({...scope,executionId})
    const p=grant && plans.get(String(grant.plan_id))
    const revision=db.prepare('SELECT revision FROM repair_attempts WHERE tenant_id=? AND owner_user_id=? AND execution_id=?')
      .get(...ids,executionId)?.revision
    if (!grant || !run || run.status!=='unknown' || run.taskId!==taskId || !p || !live() || running.has(taskId) ||
        !grant.approved_by || grant.authority_hash!==bind(p).version || typeof revision!=='string') return deny()
    const result=await gates.inspect(p.gateId,revision,caller,ensure)
    ensure()
    if (result.verdict.status!=='passed' || !live() || caller.aborted || lookup(taskId)?.closed==='revoked') return {status:'unknown'}
    executions.reconcile({...scope,executionId,source:'read_only',verifiedBy:'independent-gate',
      status:'succeeded',evidenceSha256:digest(result),now:now()})
    db.prepare("UPDATE repair_grants SET closed='reconciled' WHERE tenant_id=? AND owner_user_id=? AND task_id=?")
      .run(...ids,taskId)
    return {status:'succeeded'}
  }
  function summary() {
    expire()
    const projects=[...plans.values()].map(plan=>{
      const {target,version}=bind(plan)
      return {...plan,fullName:gates.get(plan.gateId).fullName,target,version}
    })
    const history = db.prepare(`SELECT g.task_id AS taskId,g.plan_id AS planId,g.closed,g.authority_hash AS version,
      t.deadline_ms AS deadlineMs, (SELECT a.approval_id FROM execution_approvals a WHERE a.tenant_id=g.tenant_id AND
      a.owner_user_id=g.owner_user_id AND a.task_id=g.task_id AND a.status='pending' AND g.approved_by IS NULL AND g.closed IS NULL) AS approvalId
      FROM repair_grants g JOIN execution_tasks t USING(tenant_id,owner_user_id,task_id)
      WHERE t.tenant_id=? AND t.owner_user_id=? AND t.agent_id=? AND t.principal_id=? AND t.device_id=?
      ORDER BY g.closed IS NULL DESC,g.rowid DESC LIMIT 50`).all(...ids,agentId,principalId,deviceId) as unknown as Array<{
        taskId:string;planId:string;closed:string|null;version:string;deadlineMs:number;approvalId:string|null
      }>
    return {plans:projects,tasks:history.map(row=>{
      const taskId=String(row.taskId)
      const attempts=records(taskId).map(run=>{
        const info=db.prepare('SELECT revision,artifact_id AS artifactId FROM repair_attempts WHERE tenant_id=? AND owner_user_id=? AND execution_id=?')
          .get(...ids,run.executionId)
        return {executionId:run.executionId,attempt:run.attempt,status:run.status,
          revision:info?.revision??null,artifactId:info?.artifactId??null}
      })
      return {...row,attempts}
    })}
  }
  const services:AgentConsoleService[]=AGENT_CONSOLE_SERVICES.filter(s=>s.operation.startsWith('repairs.')).map(s=>({
    ...s,async handle(req,ctx) {
      const ensure=()=>{ctx.ensureCurrent();if(!live())return deny()}
      ensure()
      let value:unknown
      try {
        if(s.operation==='repairs.list') value=summary()
        else {
          const body=req.body as Record<string,string> & {action:string}
          const valid=(keys:string[])=>Object.keys(body).length===keys.length+1 && keys.every(k=>typeof body[k]==='string' && !!body[k] && body[k]!.length<=128)
          if(!body || typeof body!=='object' || !allowsText(JSON.stringify(body)))return invalid()
          if(body.action==='request' && valid(['id','version']))value=request(body.id!,body.version!)
          else if(body.action==='approve' && valid(['taskId','approvalId','version']))value=approve(body.taskId!,body.approvalId!,body.version!,ctx.principal.id,ensure)
          else if(body.action==='cancel' && valid(['taskId']))value=cancel(body.taskId!)
          else if(body.action==='reconcile' && valid(['taskId','executionId'])){
            if (!lookup(body.taskId!) || executions.getExecution({...scope,executionId:body.executionId!})?.taskId!==body.taskId)return deny()
            if ((cooldown.get(body.executionId!)??0)>now())return conflict()
            if (executions.getExecution({...scope,executionId:body.executionId!})?.status!=='unknown')return invalid()
            cooldown.set(body.executionId!,now()+15000)
            value=await reconcile(body.taskId!,body.executionId!,ctx.signal,ensure)
          } else if(body.action==='read' && valid(['taskId','executionId','artifactId','offset'])) {
            const page=artifacts.read({...evidence(body.taskId!,body.executionId!,body.artifactId!),purpose:'read',offset:Number(body.offset),limit:2048})
            if(!page)return deny()
            value={text:page.text,nextOffset:page.nextOffset,trust:page.trust}
          }else return invalid()
        }
        ensure()
        const json=JSON.stringify(value)
        if(!allowsText(json))return deny()
        return {kind:'json',value:JSON.parse(json)}
      } catch(error) {
        if(error instanceof AgentConsoleError)throw error
        return conflict()
      }
    },
  }))
  return {services,request,approve,cancel,summary,reconcile,expire,
    async idle(){await Promise.allSettled([...running.values()].map(r=>r.done))}}
}
