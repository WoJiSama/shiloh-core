import assert from 'node:assert/strict'
import test from 'node:test'
import { WorkflowEngine, workflowTemplates, workflowNeedsDispatch } from '../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'
import { convertWorkflowGraph, validateGraph, hashWorkflowValue } from '../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { platformRecords } from '../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'
import type { WorkflowGraph, WorkflowBinding, ExecutionMode } from '../../packages/core/contracts/workflows.js'
import { coordinatorBus } from '../../apps/server/bootstrap/coordinatorBus.js'
import { platformPolicy, platformInbox, persistRun, childViews } from '../../apps/server/bootstrap/platformPolicy.js'

const scope={tenantId:'tenant',ownerUserId:'owner',actorUserId:'owner'}
const worker=(permission:'read-only'|'worktree'|'approve-write'='read-only',deviceId='local'):WorkflowBinding=>({
  kind:'cli',repositoryId:'api',target:{workspaceId:'api',deviceId,permission,tool:'codex'},
})
function graph(coordinator=false,permission:'read-only'|'worktree'|'approve-write'='read-only'):WorkflowGraph {
  return {version:2,id:'test',title:'Test',projectId:'fixture',
    lanes:[{id:'control',label:'Control',binding:{kind:'system'}},{id:'worker',label:'Engineering',binding:worker(permission)}],
    nodes:[{id:'start',kind:'trigger',label:'Start',laneId:'control'},
      coordinator?{id:'job',kind:'coordinator',laneId:'control',label:'Split',goal:'A\nB',
        coordinator:{maxBudget:6,maxChildren:2,maxParallel:1,maxQuestions:1,tools:['codex'],deviceIds:['local'],laneIds:['worker']}}:
        {id:'job',kind:'action',laneId:'worker',label:'Implement',goal:'Implement'},
      {id:'check',kind:'action',laneId:'worker',label:'Verify',goal:'Verify'},
      {id:'end',kind:'finish',label:'End',laneId:'control'}],
    edges:[{id:'a',from:'start',to:'job'},{id:'b',from:'job',to:'check'},{id:'c',from:'check',to:'end'}],
    limits:{maxSteps:20,maxTimeMs:100000,maxBudget:10}}
}
async function fixture(t:{after(fn:()=>Promise<void>):void},definition:WorkflowGraph,mode:ExecutionMode='auto') {
  const db=await openDatabase(':memory:')
  t.after(()=>db.close())
  await migratePlatform(db,'apply')
  const auth=new PlatformAuthority(db,{...scope,agentId:'hub'})
  await auth.bootstrap()
  const actor=await auth.authenticatedOwner('console','owner',new AbortController().signal)
  const policy=platformPolicy(db,auth)
  if(mode!=='auto') await policy.change(actor,{mode,expectedRevision:0,confirmFast:true})
  const engine=new WorkflowEngine(db,{policy:policy.read,persistRun,authorizer:auth})
  const {hash,revision}=await engine.save(actor,definition,0)
  const input={hash,revision,requestId:'run'}
  return {db,auth,engine,actor,input,policy,begin:()=>engine.trigger(actor,'test',input)}
}
test('legacy templates convert to pure lane-owned nodes, rejecting hidden actor overrides',()=>{
  for(const source of workflowTemplates()) {
    const upgraded=convertWorkflowGraph(source)
    assert.equal(upgraded.version,2)
    assert.ok(upgraded.nodes.every(n=>n.laneId&&!n.agentId&&!n.target))
    assert.deepEqual(upgraded.edges,source.edges)
    assert.deepEqual(convertWorkflowGraph(upgraded),upgraded)
  }
  const valid=graph()
  for(const field of ['target','agentId','model','binding','profileId'])
    assert.throws(()=>validateGraph({...valid,nodes:valid.nodes.map(n=>n.kind==='action'?{...n,[field]:'override'}:n)}))
})
test('a run requires a pinned revision and seals per-run replacements without mutating the graph',async t=>{
  const {engine,actor,input,db}=await fixture(t,graph())
  await assert.rejects(engine.trigger(actor,'test',{requestId:'run'}))
  await engine.save(actor,{...graph(),title:'Updated'},1)
  await assert.rejects(engine.trigger(actor,'test',{...input,hash:'a'.repeat(64)}))
  const run=await engine.trigger(actor,'test',{...input,bindings:{worker:worker('read-only','other')}})
  assert.equal(run.graph.title,'Test')
  assert.deepEqual(run.graph.lanes![1]!.binding,worker())
  const sealed=await platformRecords(db,scope,'workflow_plans').get('run')
  assert.deepEqual(sealed?.value,run.plan)
  await assert.rejects(engine.trigger(actor,'test',input))
  const first=(await engine.claim(actor,'run'))!
  assert.equal(first.node.target?.deviceId,'other')
  await engine.complete(actor,'run',first.stepId,{status:'success',leaseId:first.leaseId,output:{sessionRef:'private-session'}})
  const next=(await engine.claim(actor,'run'))!
  assert.equal(next.sessionRef,'private-session')
  assert.doesNotMatch(JSON.stringify(next.blackboard),/private-session/u)
})
test('fast mode requires explicit owner confirmation and can be tightened but never raised by a lane',async t=>{
  const def=graph(false,'worktree')
  const {engine,policy,actor,begin,auth}=await fixture(t,def)
  await assert.rejects(policy.change(actor,{mode:'fast',expectedRevision:0}))
  await assert.rejects(policy.change(await auth.authenticatedOwner('mcp','bot',actor.signal),{mode:'fast',confirmFast:true,expectedRevision:0}))
  await policy.change(actor,{mode:'fast',expectedRevision:0,confirmFast:true})
  await assert.rejects(policy.change(actor,{mode:'review',expectedRevision:0}))
  assert.equal((await begin()).status,'RUNNING')
  await policy.change(actor,{mode:'review',expectedRevision:1})
  assert.equal(await engine.claim(actor,'run'),undefined)
  const step=(await engine.getRun(actor,'run')).steps.at(-1)!
  assert.equal(step.state,'WAITING_APPROVAL')
  const results=await Promise.allSettled([1,2].map(()=>engine.decide(actor,'run',{action:'approve',stepId:step.id})))
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.equal((await engine.claim(actor,'run'))?.mode,'review')
})
test('coordinator refuses out-of-fence rebinding, excess parallelism, tool replay and nested dispatch',async t=>{
  const {engine,actor,input,begin,db}=await fixture(t,graph(true),'review')
  await assert.rejects(engine.trigger(actor,'test',{...input,bindings:{worker:worker('read-only','unlisted')}}))
  const pending=await begin()
  assert.equal(pending.status,'PAUSED')
  await engine.decide(actor,'run',{action:'approve',stepId:pending.steps.at(-1)!.id})
  const claim=(await engine.claim(actor,'run'))!
  const bus=coordinatorBus(claim,actor.signal,()=>true)
  const receipt={leaseId:claim.leaseId,status:'success' as const}
  const dispatch=bus.submit(receipt)
  assert.throws(()=>bus.submit(receipt))
  await assert.rejects(engine.complete(actor,'run',claim.stepId,{...receipt,dispatch:[{laneId:'control',goal:'bypass'}]}))
  const run=await engine.complete(actor,'run',claim.stepId,{...receipt,dispatch})
  assert.equal(childViews(run).length,2)
  const child=(await engine.claim(actor,'run'))!
  assert.throws(()=>coordinatorBus(child,actor.signal,()=>true))
  assert.equal(await engine.claim(actor,'run'),undefined)
  await engine.complete(actor,'run',child.stepId,{leaseId:child.leaseId,status:'failure'})
  const independent=(await engine.claim(actor,'run'))!
  await engine.complete(actor,'run',independent.stepId,{leaseId:independent.leaseId,status:'success',output:{summary:'kept'}})
  assert.equal((await platformRecords(db,scope,'coordinator_children').list('SUCCEEDED')).length,1)
  assert.equal((await engine.getRun(actor,'run')).status,'PAUSED')
  await engine.decide(actor,'run',{action:'retry',stepId:child.stepId})
  const retry=(await engine.claim(actor,'run'))!
  assert.equal(retry.childId,child.childId)
  await engine.complete(actor,'run',retry.stepId,{leaseId:retry.leaseId,status:'success'})
  assert.equal((await engine.claim(actor,'run'))?.node.id,'check')
})
test('one coordinator consultation then escalation, owner answer and durable merge authority',async t=>{
  const {engine,actor,begin}=await fixture(t,graph(true,'worktree'),'fast')
  await begin()
  const parent=(await engine.claim(actor,'run'))!
  await engine.complete(actor,'run',parent.stepId,{status:'success',leaseId:parent.leaseId,dispatch:[{laneId:'worker',goal:'test'}]})
  const child=(await engine.claim(actor,'run'))!
  assert.ok(await engine.reserveConsultation(actor,child))
  assert.equal(await engine.reserveConsultation(actor,child),undefined)
  await engine.complete(actor,'run',child.stepId,{status:'success',leaseId:child.leaseId,question:{text:'Which tests?',answer:'Unit tests'}})
  const again=(await engine.claim(actor,'run'))!
  assert.equal(await engine.reserveConsultation(actor,again),undefined)
  await engine.complete(actor,'run',again.stepId,{status:'success',leaseId:again.leaseId,question:{text:'Release?'}})
  await assert.rejects(engine.decide(actor,'run',{action:'approve',stepId:again.stepId}))
  await engine.decide(actor,'run',{action:'answer',stepId:again.stepId,answer:'Local only'})
  const final=(await engine.claim(actor,'run'))!
  await engine.complete(actor,'run',final.stepId,{status:'success',leaseId:final.leaseId})
  const merge=(await engine.claimMerge(actor,'run'))!
  assert.equal(await engine.claimMerge(actor,'run'),undefined)
  await engine.finishMerge(actor,'run',merge.stepId,merge.attempt)
  assert.equal(await engine.claimMerge(actor,'run'),undefined)
  await engine.decide(actor,'run',{action:'approve',stepId:merge.stepId})
  const retry=(await engine.claimMerge(actor,'run'))!
  await engine.finishMerge(actor,'run',retry.stepId,retry.attempt,{task:hashWorkflowValue(1),child:hashWorkflowValue(2)})
  assert.equal((await engine.claim(actor,'run'))?.node.id,'check')
})

test('model and role actions share bounded FAIL loops and PASS exits', async t => {
  for (const binding of [{ kind: 'model', model: 'default' }, { kind: 'role', personaId: 'engineer' }] as const) {
    for (const pass of [true, false]) await t.test(binding.kind + (pass ? ' PASS' : ' loop limit'), async tc => {
      const spec = graph()
      spec.lanes![1]!.binding = binding
      spec.nodes[1]!.loopLimit = 1
      spec.limits.maxBudget = 6
      spec.edges = [...spec.edges, { id: 'again', from: 'job', to: 'job' }]
      const { engine, actor, begin } = await fixture(tc, spec)
      await begin()
      async function complete(verdict: 'PASS' | 'FAIL') {
        const job = (await engine.claim(actor, 'run'))!
        assert.equal(job.node.id, 'job')
        return engine.complete(actor, 'run', job.stepId, { leaseId: job.leaseId, status: 'success', output: { verdict } })
      }
      if (!pass) {
        assert.equal((await complete('FAIL')).loopCounts.again, 1)
        const run = await complete('FAIL')
        assert.equal(run.loopCounts.again, 1)
        assert.equal(run.budgetUsed, 2)
        assert.equal(run.steps.some(s => s.nodeId === 'check'), false)
        const waiting = run.steps.find(s => s.waitReason === 'loop_limit')!
        assert.equal(waiting.state, 'WAITING_APPROVAL')
        assert.equal(await engine.claim(actor, 'run'), undefined)
        await engine.decide(actor, 'run', { action: 'add_round', stepId: waiting.id })
      }
      const done = await complete('PASS')
      assert.equal(done.steps.filter(s => s.nodeId === 'job').length, pass ? 1 : 3)
      assert.equal((await engine.claim(actor, 'run'))?.node.id, 'check')
      assert.equal(await engine.claim(actor, 'run'), undefined)
    })
  }
})

test('a restarted engine reopens expired merge review for confirmation and fences the old attempt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const spec = graph(true, 'worktree')
  spec.limits.maxTimeMs = 600_000
  const { engine, actor, begin, db, auth, policy } = await fixture(t, spec, 'fast')
  await begin()
  const parent = (await engine.claim(actor, 'run'))!
  await engine.complete(actor, 'run', parent.stepId, {
    status: 'success', leaseId: parent.leaseId, dispatch: [{ laneId: 'worker', goal: 'test' }],
  })
  const child = (await engine.claim(actor, 'run'))!
  await engine.complete(actor, 'run', child.stepId, { status: 'success', leaseId: child.leaseId })
  const first = (await engine.claimMerge(actor, 'run'))!
  const restarted = new WorkflowEngine(db, { policy: policy.read, persistRun, authorizer: auth })
  const reviewing = await restarted.getRun(actor, 'run')
  t.mock.timers.tick(119_999)
  assert.equal(workflowNeedsDispatch(reviewing, Date.now()), false)
  assert.equal((await platformInbox(db, actor, 0)).pending.length, 0)
  assert.equal(await restarted.claimMerge(actor, 'run'), undefined)
  t.mock.timers.tick(1)
  assert.equal(workflowNeedsDispatch(reviewing, Date.now()), true)
  assert.equal((await platformInbox(db, actor, 0)).pending[0]?.stepId, first.stepId)
  assert.equal(await restarted.claimMerge(actor, 'run'), undefined)
  const reopened = await restarted.getRun(actor, 'run')
  assert.equal(reopened.steps.find(s => s.id === first.stepId)?.mergeState, 'expired')
  await restarted.decide(actor, 'run', { action: 'approve', stepId: first.stepId })
  const second = (await restarted.claimMerge(actor, 'run'))!
  assert.ok(second.attempt > first.attempt)
  const heads = { task: hashWorkflowValue(1), child: hashWorkflowValue(2) }
  await assert.rejects(engine.finishMerge(actor, 'run', first.stepId, first.attempt, heads), { code: 'conflict' })
  await restarted.finishMerge(actor, 'run', second.stepId, second.attempt, heads)
  assert.equal((await restarted.claim(actor, 'run'))?.node.id, 'check')
})
