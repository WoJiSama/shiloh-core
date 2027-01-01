import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync,realpathSync,rmSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test,type TestContext } from 'node:test'
import { setImmediate as immediate } from 'node:timers/promises'
import { createStandaloneQuota } from '../../apps/server/bootstrap/standaloneQuota.js'
import { createStandaloneWorkDispatcher } from '../../apps/server/bootstrap/standaloneWorkDispatcher.js'
import { WorkScheduler } from '../../packages/core/control-plane/jobs/workScheduler.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { createExecutionStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import type { KernelToolContext } from '../../packages/plugin-sdk/contracts/agentKernel.js'

const identity = {tenantId:'tenant',ownerUserId:'owner',principalId:'owner',agentId:'agent',deviceId:'self'}
async function setup(t: TestContext, deny=false, remote?:string[]) {
  const db = openUnifiedSqliteDatabase({filename:':memory:'})
  applyUnifiedSqliteMigrations(db)
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),'job-export-')))
  const key = { workspaceId:'workspace',profileId:'profile',deviceId:identity.deviceId,provider:'codex' as const,sessionId:randomUUID() }
  writeFileSync(join(root,key.sessionId+'.jsonl'),'{"role":"user","content":"private message"}\n')
  const executions = createExecutionStore(db)
  const controller = new AbortController()
  const calls:string[] = []
  let proof = false
  let stop: (() => void) | undefined
  const quota=createStandaloneQuota(db,identity,Date.now,{SHILOH_QUOTA_POLICIES:JSON.stringify([{
    track:'cli',provider:'codex',deviceId:'self',profileId:'profile',quotaSubjectId:'shared',modelGroup:'general',
    windows:[{kind:'5h',limit:2,anchorMs:0},{kind:'weekly',limit:10,anchorMs:0}]
  }])})
  const jobs = createStandaloneWorkDispatcher({quota,
    db,identity,executions,signal:controller.signal,now:Date.now,allowsText:s=>!s.includes('test_secret'),
    allowed:()=>!!remote,online:()=>!!remote,send:(deviceId,job)=>{
      if (!remote) return false
      remote.push(job.executionId)
      return executions.startExecution({...identity,deviceId,executionId:job.executionId,leaseGeneration:job.leaseGeneration,now:Date.now()})==='started'
    },
    ...deny?{policies:{receivingAgent:{operations:[],risks:[],data:{}}}}:{},
    env:{SHILOH_SESSION_WORKSPACES:JSON.stringify([{workspaceId:'workspace',profileId:'profile',provider:'codex',exports:root,
       cli:{root,executable:join(root,'codex'),version:'codex-cli fixture',sha256:'a'.repeat(64)}}])},
    executor:{
      recover(){},async probe(){return {supported:true,reason:'verified'}},
      async run({executionId,signal}){
        calls.push(executionId)
        await new Promise<void>(resolve=>{stop=resolve;signal.addEventListener('abort',()=>resolve(),{once:true})})
        return {status:'unknown',evidenceSha256:'a'.repeat(64),reason:'unverified'}
      },
      inspect(id){return calls.includes(id)&&proof?{status:'succeeded',evidenceSha256:'b'.repeat(64),reason:'verified'}:null},
    },
  })
  t.after(async()=>{controller.abort();await jobs.close();db.close();rmSync(root,{recursive:true,force:true})})
  if (!deny) {await jobs.discover();await immediate()}
  const grant=()=>jobs.changeConsent(key,{model:true,content:true,expiresAt:Date.now()+600_000})
  const resume=()=>jobs.submit({capability:'cli.resume',key,prompt:'continue'})
  return {jobs,key,db,calls,executions,quota,grant,resume,proof:()=>{proof=true},finish:()=>stop?.()}
}

test('session single writer, independent archive and unknown reconciliation require durable native evidence',async t=>{
  const {jobs,key,calls,executions,grant,resume,proof,finish,quota}=await setup(t)
  assert.throws(resume)
  grant()
  const a=resume(),b=resume()
  const runId=jobs.approve(a.taskId,a.approvalId)
  assert.throws(()=>jobs.approve(b.taskId,b.approvalId))
  assert.equal(executions.getApproval({...identity,approvalId:b.approvalId})?.status,'pending')
  await immediate()
  assert.deepEqual(calls,[runId])
  jobs.sessions.setDisplay(key,{archived:true,briefing:false})
  assert.match(jobs.brief().join(' '),/仍在执行/)
  assert.match(jobs.brief().join(' '),/等待审批/)
  assert.doesNotMatch(jobs.brief().join(' '),/private message|疑似待续接/)
  finish()
  await immediate()
  assert.match(jobs.brief().join(' '),/待核实/)
  assert.throws(()=>jobs.retry(a.taskId))
  assert.throws(()=>jobs.reconcile(a.taskId,runId))
  assert.deepEqual(quota.ledger.list().map(w=>w.inFlight),[1,1])
  proof()
  jobs.reconcile(a.taskId,runId)
  assert.deepEqual(calls,[runId])
  assert.deepEqual(executions.listReceipts({...identity,executionId:runId}).map(r=>r.source),['device','read_only'])
  assert.equal(executions.getTaskStatus({...identity,taskId:a.taskId}),'succeeded')
  const next=jobs.approve(b.taskId,b.approvalId)
  await immediate()
  jobs.cancel(b.taskId)
  await immediate()
  assert.equal(executions.getExecution({...identity,executionId:next})?.status,'unknown')
  assert.throws(()=>jobs.retry(b.taskId))
  assert.equal(calls.length,2)
  assert.deepEqual(quota.ledger.list().map(w=>[w.inFlight,w.estimatedUsed]),[[1,1],[1,1]])
  assert.equal(jobs.snapshot().nativeSessions,true)
  assert.equal(jobs.snapshot().quota?.suggestion,undefined)
})

test('kernel tool only submits a new owner request and cannot mint an approval or nest',async t=>{
  const {jobs,calls,key,grant}=await setup(t)
  grant()
  const input = {key,capability:'cli.resume',prompt:'continue'}
  const context = {senderId:'owner',scope:{agentId:'agent',trustDomain:'owner'},trustDomain:'owner',
    isCurrent:()=>true,async ensureCurrent(){}} as unknown as KernelToolContext
  for(const override of [{senderId:'stranger'},{trustDomain:'public' as const},{delegationDepth:1},{taskId:'parent'}]){
    assert.equal((await jobs.tool.execute(input,{...context,...override})).status,'failed')
  }
  assert.equal((await jobs.tool.execute({...input,approvalId:'forge'},context)).status,'failed')
  assert.equal((await jobs.tool.execute({...input,prompt:'test_secret'},context)).status,'failed')
  const result=await jobs.tool.execute(input,context)
  assert.equal(JSON.parse(result.content).status,'awaiting_approval')
  assert.deepEqual(calls,[])
  assert.throws(()=>jobs.approve(JSON.parse(result.content).taskId,'forge'))
  assert.equal(calls.length,0)
})

test('one party denying the operation defeats all other grants',async t=>{
  const {jobs,key}=await setup(t,true)
  assert.throws(()=>jobs.submit({key,capability:'session.index'}))
  assert.deepEqual(jobs.snapshot().tasks,[])
})

test('priority order, per-profile capacity and cancellation are enforced before execution',async()=>{
  const scheduler = new WorkScheduler({global:1,agentId:1,deviceId:1,profileId:1,pending:5})
  const signal = new AbortController()
  const order:number[]=[]
  for(const priority of [4,2,1,3,0]){
    assert.ok(scheduler.submit({...identity,profileId:'local',signal:signal.signal,priority,
      async run(){order.push(priority);if(priority===3)signal.abort()},dropped(){order.push(-1)}}))
  }
  await immediate()
  await scheduler.close()
  assert.deepEqual(order,[0,1,2,3,-1])
})

test('a remote delivery holds its profile slot through receipt or cancellation', async t => {
  const sent:string[] = []
  const {jobs,key,executions}=await setup(t,false,sent)
  const remote={...key,deviceId:'remote'}
  const request=()=>jobs.submit({key:remote,capability:'session.index'})
  const a=request(),b=request()
  const first=jobs.approve(a.taskId,a.approvalId)
  const second=jobs.approve(b.taskId,b.approvalId)
  await immediate()
  assert.deepEqual(sent,[first])
  assert.equal(executions.getExecution({...identity,executionId:second})?.status,'queued')
  jobs.cancel(a.taskId)
  await immediate()
  assert.equal(executions.getExecution({...identity,executionId:first})?.status,'unknown')
  assert.deepEqual(sent,[first,second])
  jobs.cancel(b.taskId)
})
