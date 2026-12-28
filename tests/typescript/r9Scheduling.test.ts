import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as next } from 'node:timers/promises'
import { createStandaloneWorkDispatcher } from '../../apps/server/bootstrap/standaloneWorkDispatcher.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import { createExecutionStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import { WorkScheduler, priorities, scheduledModel } from '../../packages/core/control-plane/jobs/workScheduler.js'
import type { StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'

const identity={tenantId:'t',ownerUserId:'owner',agentId:'home',deviceId:'self',principalId:'operator'}
const agent={agentId:'indexer',profileId:'project',specialization:'Local inventory',operations:['session.index'],
  affinity:{workspaceIds:['code'],deviceIds:['desk']}}
const key={profileId:'project',deviceId:'desk',workspaceId:'code',provider:'codex' as const,sessionId:'local'}

test('resident task selection requires a unique, authorized agent, device, profile and workspace across approval',async t=>{
  const storage=createSqliteUnifiedStorage()
  const db=storage.database,executions=createExecutionStore(db)
  const lifetime=new AbortController()
  const options={db,executions,identity,now:Date.now,signal:lifetime.signal,allowsText:()=>true,send:()=>false,online:()=>true,allowed:()=>true}
  const make=(agents:unknown[])=>createStandaloneWorkDispatcher({...options,env:{SHILOH_JOB_AGENTS:JSON.stringify(agents)}})
  const original=make([agent])
  const ambiguous=make([agent,{...agent,agentId:'other'}])
  const changed=make([{...agent,operations:['session.index','session.collect']}])
  t.after(async()=>{lifetime.abort();await Promise.all([original.close(),ambiguous.close(),changed.close()]);await storage.close()})
  assert.throws(()=>make([{...agent,ownerUserId:'someone'}]))
  assert.throws(()=>make([{...agent,operations:['execute.shell']}]))
  assert.throws(()=>ambiguous.submit({key,capability:'session.index'}))
  for(const changedKey of [{...key,deviceId:'laptop'},{...key,workspaceId:'finance'}]){
    assert.throws(()=>original.submit({key:changedKey,capability:'session.index'}))
  }
  original.changeConsent(key,{model:false,content:true,expiresAt:Date.now()+60000})
  assert.throws(()=>original.submit({key,capability:'session.collect'}))
  const {taskId,approvalId}=original.submit({key,capability:'session.index'})
  const task=executions.getTask({...identity,taskId})
  assert.equal(task?.agentId,'indexer')
  assert.equal(task?.deviceId,'desk')
  assert.throws(()=>changed.approve(taskId,approvalId))
  assert.throws(()=>ambiguous.approve(taskId,approvalId))
  await storage.redactSubject!({agentId:'home',subjectId:'owner',now:Date.now()})
  assert.equal(executions.getApproval({...identity,approvalId})?.status,'cancelled')
  assert.equal(db.prepare('SELECT count(*) AS n FROM job_intents').get()?.n,0)
  assert.throws(()=>original.approve(taskId,approvalId))
})

test('stream admission preserves bound routes, honors all five priorities and releases the slot on early return',async()=>{
  const scheduler=new WorkScheduler({global:1,deviceId:1,agentId:1,profileId:1,pending:10})
  const lifetime=new AbortController()
  const signal=lifetime.signal
  const order:number[]=[]
  const run=async(priority:number)=>{
    const p:StreamingModelProvider={
      async *streamCompletion(){throw Error('unbound')},
      forTurn(context){
        assert.equal(context?.agentId,'specialist')
        return {async *streamCompletion(_request,options){
          options?.signal?.throwIfAborted()
          order.push(priority)
          yield {type:'text_delta' as const,delta:'hello'}
          throw Error('iterator should have been closed')
        }}
      }
    }
    const wrapper=scheduledModel(scheduler,p,{...identity,signal,priority})
    const bound=wrapper.forTurn!({agentId:'specialist',sessionId:'local'})
    for await(const chunk of bound.streamCompletion({model:'shared',stream:true,messages:[]})){
      assert.equal(chunk.type,'text_delta')
      break
    }
  }
  await Promise.all(Object.values(priorities).reverse().map(run))
  assert.deepEqual(order,[0,1,2,3,4])
  const slot={...identity,signal,profileId:'reserved',priority:0}
  const release=await scheduler.acquire(slot)
  const cancelled=new AbortController()
  const blocked=scheduler.acquire({...slot,signal:cancelled.signal})
  await next()
  cancelled.abort()
  await assert.rejects(blocked,{name:'AbortError'})
  const pending=scheduler.acquire(slot)
  release()
  const released=await pending
  released()
  await scheduler.close()
  await assert.rejects(scheduler.acquire(slot))
})
