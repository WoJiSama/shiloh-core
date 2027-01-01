import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { createPlatformButler } from '../dist/backend/bootstrap/platformButler.js'
import { openPlatformHub } from '../dist/backend/bootstrap/platformHub.js'
import { initializeStandardHost, openStandardHost, readStandardConfig } from '../dist/backend/bootstrap/standaloneStandardHost.js'
import { channelSignature } from '../dist/backend/modules/channels/infrastructure/channelNodeRegistry.js'
import { workflowTemplates } from '../dist/backend/modules/workflows/infrastructure/workflowTemplates.js'
import { useStandardStartup } from '../scripts/start-standard.mjs'

function fixture(t) {
  const folder=mkdtempSync(path.join(process.env.SHILOH_TEST_PRIVATE_ROOT || process.cwd(),'.build-p3-hub-'))
  const hubs=[]
  t.after(async()=>{
    for(const hub of hubs) await hub.close()
    rmSync(folder,{recursive:true,force:true,maxRetries:4})
  })
  const file=path.resolve(folder,'config/agent-config.sqlite')
  initializeStandardHost(file)
  const {identity,dataDir,instance}=readStandardConfig(file,{})
  const options={identity,instance,dataDir,host:{},env:{SHILOH_WORKFLOW_UNIT_BUDGET:'1'},
    signal:new AbortController().signal,onLost(){assert.fail('unexpected lease loss')}}
  return {file,folder,options,open:async()=>{
    const hub=await openPlatformHub(options)
    hubs.push(hub)
    return hub
  }}
}

test('device enrollment survives restart and cannot reactivate after owner revocation', async t => {
  const {options,open} = fixture(t)
  const key = randomBytes(32).toString('base64url')
  const tokenSha256 = createHash('sha256').update(key).digest('hex')
  const guard = {principal:{id:'principal',via:'session'},signal:options.signal,ensureCurrent(){options.signal.throwIfAborted()}}
  const handle = (hub,op,body={}) => hub.enrollment.services(false).find(s=>s.operation==='enrollment.'+op).handle({body},guard)
  const first = await open()
  first.enrollment.bind('127.0.0.1',8080)
  const {bootstrap} = (await handle(first,'invite',{kind:'HostAgent',preauthorizeLinux:true})).value
  const claim = {invitationId:bootstrap.invitationId,secret:bootstrap.secret,platform:'linux',name:'test',tokenSha256}
  const req = {socket:{remoteAddress:'127.0.0.1',localAddress:'127.0.0.1'},headers:{host:'127.0.0.1:8080'}}
  await assert.rejects(first.enrollment.receive('/device/v2/enroll',req,{...claim,platform:'windows'}))
  const {deviceId} = await first.enrollment.receive('/device/v2/enroll',req,claim)
  assert.equal(first.devices.nodesList().nodes[0].deviceId,deviceId)
  await first.close()
  const second = await open()
  second.enrollment.bind('127.0.0.1',8080)
  await assert.rejects(second.enrollment.receive('/device/v2/enroll',req,claim))
  assert.equal(second.devices.nodesList().nodes[0].deviceId,deviceId)
  const snapshot = (await handle(second,'list')).value
  assert.equal(snapshot.devices[0].status,'approved')
  assert(!JSON.stringify(snapshot).includes(tokenSha256))
  await handle(second,'decision',{deviceId,decision:'revoke'})
  await second.close()
  const third = await open()
  assert.deepEqual(third.devices.nodesList().nodes,[])
  assert.equal((await handle(third,'list')).value.devices[0].status,'revoked')
  await assert.rejects(handle(third,'decision',{deviceId,decision:'approve',verificationCode:'123456'}))
})

test('fresh agent startup selects pure SQLite and does not hide a previous local store', async t => {
  const {file,options}=fixture(t)
  const args=['--config',file]
  assert.equal(await useStandardStartup(args,{}),true)
  assert.equal(await useStandardStartup(['--help'],{}),false)
  const hub=await openPlatformHub(options)
  await hub.close()
  assert.equal(await useStandardStartup(args,{}),true)
  new DatabaseSync(path.join(options.dataDir,'jarvis-unified.sqlite')).close()
  assert.equal(await useStandardStartup(args,{}),false)
  assert.equal(await useStandardStartup(args,{DATABASE_URL:'postgresql://127.0.0.1/sample'}),true)
  assert.throws(()=>readStandardConfig(file,{}),/offline migration/u)
})

test('a scheduled workflow requires a fresh confirmation after its graph changes', async t => {
  const { options, open } = fixture(t)
  const hub = await open()
  const actor = await hub.auth.authenticatedOwner('console', 'owner', options.signal)
  const services = createPlatformButler(hub, hub.db, options.env)
  const context = { principal: { id: 'owner', via: 'session' }, signal: options.signal, ensureCurrent() {}, isCurrent: hub.current }
  const rule = async version => {
    const operation = version ? 'automation.decision' : 'automation.list'
    const body = version ? { ruleId: graph.id, version, approve: true } : null
    const result = await services.find(item => item.operation === operation).handle({ body }, context)
    return result.value.rules[0]
  }
  const graph = workflowTemplates()[1]
  graph.nodes[0].schedule = '* * * * *'
  await hub.engine.save(actor, graph, 0)
  const bound = await rule((await rule()).version)
  assert.equal(bound.approved, true)
  await hub.engine.save(actor, { ...graph, title: 'Changed' }, 1)
  const stale = await rule()
  assert.equal(stale.needsReapproval, true)
  assert.equal(stale.approved, false)
  await hub.poll()
  assert.equal((await hub.engine.listRuns(actor, graph.id)).length, 0)
  const current = await rule(stale.version)
  assert.equal(current.needsReapproval, false)
  assert.equal(current.approved, true)
  await hub.poll()
  assert.equal((await hub.engine.listRuns(actor, graph.id))[0].graph.title, 'Changed')
})

for (const waiting of [4, 0]) test('poll dispatches a six-run page with '+waiting+' approval waits and retains overflow', async t => {
  const { options, open } = fixture(t)
  options.env.SHILOH_WORKFLOW_UNIT_BUDGET = '12'
  const hub = await open()
  const actor = await hub.auth.authenticatedOwner('console', 'owner', options.signal)
  const graph = workflowTemplates()[3]
  graph.nodes[0].triggerMode = 'manual'
  graph.nodes[1] = { id: 'checkup', kind: 'agent', label: 'Echo', goal: 'Echo', agentId: options.identity.agentId }
  await hub.engine.save(actor, graph, 0)
  const gated = { ...graph, id: 'gated', nodes: [graph.nodes[0], {id:'gate', kind:'approval', label:'Gate'}, ...graph.nodes.slice(1)],
    edges: [{id:'start-gate', from:'start', to:'gate'}, {id:'gate-check', from:'gate', to:'checkup'}, graph.edges[1]] }
  gated.limits = { ...graph.limits, maxSteps: 8 }
  await hub.engine.save(actor, gated, 0)
  const ids = Array.from({length:6}, (_,i) => 'work-'+i)
  for (const [i, requestId] of ids.entries()) {
    const run = await hub.engine.trigger(actor, i < waiting ? gated.id : graph.id, {requestId})
    assert.equal(run.status, i < waiting ? 'PAUSED' : 'RUNNING')
  }
  let started = 0
  hub.models.chat = async () => { started++; return 'ok' }
  const calls = new Set()
  const claim = hub.engine.claim.bind(hub.engine)
  hub.engine.claim = (scope, id, eligible) => { calls.add(id); return claim(scope, id, eligible) }
  const waitFor = async list => {
    for (let i=0; i<150; i++) {
      const runs = await Promise.all(list.map(id => hub.engine.getRun(actor,id)))
      if (runs.every(run => run.status === 'SUCCEEDED')) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.fail('workflows did not progress on a single poll: ' + [...calls].join(','))
  }
  await hub.poll()
  await waitFor(ids.slice(waiting))
  assert.equal(started, 6 - waiting)
  assert.deepEqual([...calls].sort(), ids.slice(waiting))
  if (waiting) {
    const gate = (await hub.engine.getRun(actor, ids[0])).steps.find(step => step.state === 'WAITING_APPROVAL')
    await hub.decide(actor, ids[0], { action:'approve', stepId:gate.id })
    await waitFor([ids[0]]) // No second poll should be necessary.
    assert.equal(started, 3)
  }
})

test('a failed parallel claim drains a late failed receipt before releasing the run slot', { timeout: 12_000 }, async t => {
  const { options, open } = fixture(t)
  const hub = await open()
  const actor = await hub.auth.authenticatedOwner('console', 'owner', options.signal)
  const base = workflowTemplates()[3]
  const agent = id => ({ id, kind: 'agent', label: id, goal: id, agentId: options.identity.agentId })
  const graph = { ...base, limits: { ...base.limits, maxBudget: 4, maxSteps: 8 },
    nodes: [base.nodes[0], agent('first'), agent('second'), base.nodes[2]],
    edges: [['start','first'],['start','second'],['first','done'],['second','done']]
      .map(([from,to]) => ({ from, to, id: from + '-' + to })) }
  await hub.engine.save(actor, graph, 0)
  const { id } = await hub.engine.trigger(actor, graph.id, { requestId: 'parallel-drain' })
  const released = Promise.withResolvers(), rejected = Promise.withResolvers(), done = Promise.withResolvers()
  const unhandled = []
  const onFailure = reason => unhandled.push(reason)
  process.on('unhandledRejection', onFailure)
  t.after(() => process.off('unhandledRejection', onFailure))
  const claim = hub.engine.claim.bind(hub.engine)
  const complete = hub.engine.complete.bind(hub.engine)
  let claims = 0, receipts = 0, executions = 0
  hub.models.chat = async () => { executions++; await released.promise; throw new Error('model timed out') }
  hub.engine.claim = async (...args) => {
    if (++claims > 2) { done.resolve(); return undefined }
    try { return await claim(...args) } catch (error) { rejected.resolve(error); throw error }
  }
  hub.engine.complete = async (...args) => {
    await complete(...args)
    receipts++
    throw new Error('response lost after durable receipt')
  }
  hub.schedule(id)
  try {
    assert.equal((await rejected.promise).code, 'budget_exhausted')
    hub.schedule(id)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(claims, 2, 'a second wake must not enter the same run while its first step is still active')
    assert.equal(executions, 1)
  } finally { released.resolve() }
  await done.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(receipts, 3)
  assert.deepEqual(unhandled, [])
  const notice = await hub.db.one("SELECT payload_json FROM platform_notices WHERE notice_kind='workflow_failure'")
  assert.deepEqual(JSON.parse(notice.payload_json).failures, [
    { stage: 'claim', code: 'budget_exhausted' }, { stage: 'receipt', code: 'unavailable' },
  ])
  assert.doesNotMatch(notice.payload_json, /response lost/)
  const run = await hub.engine.getRun(actor,id)
  assert.deepEqual(run.steps.slice(1).map(s=>s.state), ['UNKNOWN','READY'])
  assert.equal((await hub.executions.getExecution({...actor,executionId:run.steps[1].leaseId})).status,'unknown')
  assert.equal((await hub.executions.listTasks(actor)).length,1)
  assert.deepEqual(await hub.budgets.budget(actor,'workflow-units'),{limit:1,held:1,used:0})
})

test('a failed admission refunds the hold once and cannot be replayed as a paid turn',async t=>{
  const {options,open}=fixture(t)
  const hub=await open()
  const actor=await hub.auth.authenticatedOwner('console','owner',options.signal)
  const graph=workflowTemplates({deviceId:'device',workspaceId:'workspace'})[3]
  await hub.engine.save(actor,graph,0)
  const run=await hub.engine.trigger(actor,graph.id,{requestId:'early'})
  const claim=await hub.engine.claim(actor,run.id)
  const complete=result=>hub.engine.complete(actor,run.id,claim.stepId,{leaseId:claim.leaseId,...result})
  await assert.rejects(complete({status:'unknown',notStarted:true}))
  for(let i=0;i<2;i++) assert.equal((await complete({status:'failure',notStarted:true})).budgetUsed,0)
  await assert.rejects(complete({status:'failure'}))
  assert.deepEqual(await hub.budgets.budget(actor,'workflow-units'),{limit:1,held:0,used:0})
  assert.equal((await hub.budgets.reservations(actor,'REFUNDED')).length,1)
})

test('Hub dispatch commits all intent and budget state once and refunds only after scoped reconciliation',async t=>{
  const {options,open}=fixture(t)
  const hub=await open()
  const actor=await hub.auth.authenticatedOwner('console','device-owner',options.signal)
  const graph=workflowTemplates({deviceId:'device',workspaceId:'workspace'})[3]
  await hub.engine.save(actor,graph,0)
  const run=async requestId=>hub.engine.trigger(actor,graph.id,{requestId})
  await run('first')
  await run('second')
  const claim=await hub.engine.claim(actor,'first')
  assert.ok(claim)
  assert.equal((await hub.executions.listTasks(actor)).length,1)
  const check=()=>hub.budgets.budget(actor,'workflow-units')
  assert.deepEqual(await check(),{limit:1,held:1,used:0})
  await assert.rejects(hub.engine.claim(actor,'second'))
  assert.equal((await hub.executions.listTasks(actor)).length,1)
  assert.equal((await hub.engine.getRun(actor,'second')).budgetUsed,0)
  const unknown={leaseId:claim.leaseId,status:'unknown'}
  await hub.engine.complete(actor,'first',claim.stepId,unknown)
  assert.equal((await hub.budgets.reservations(actor,'UNKNOWN')).length,1)
  const [task]=await hub.executions.recentTaskCenter(actor)
  assert.equal(task.status,'unknown')
  assert.equal(task.runs[0].receipts[0].executionId,claim.leaseId)
  await assert.rejects(hub.decide({...actor,role:'collaborator'},'first',{action:'mark_not_executed',stepId:claim.stepId}))
  await hub.decide(actor,'first',{action:'mark_not_executed',stepId:claim.stepId})
  assert.equal((await hub.budgets.reservations(actor,'REFUNDED')).length,1)
  assert.deepEqual(await check(),{limit:1,held:0,used:0})
  const next=await hub.engine.claim(actor,'second')
  assert.ok(next)
  const success={leaseId:next.leaseId,status:'success',output:{exitCode:0}}
  for(let replay=0;replay<2;replay++) {
    const completed=await hub.engine.complete(actor,'second',next.stepId,success)
    assert.equal(completed.status,'SUCCEEDED')
  }
  assert.deepEqual(await check(),{limit:1,held:0,used:1})
  assert.equal((await hub.budgets.reservations(actor,'SETTLED')).length,1)
  await hub.close()
})

test('closed v35 hub survives core recovery while preauthorization and lease authority are frozen',async t=>{
  const {file,folder,options}=fixture(t)
  const hub=await openPlatformHub(options)
  try {
    const actor=await hub.auth.authenticatedOwner('console','operator',options.signal)
    const g=workflowTemplates()[1]
    const row=await hub.engine.save(actor,g,0)
    await hub.engine.grant(actor,g.id,{hash:row.hash,expectedGeneration:row.grantGeneration,expiresMs:Date.now()+60000})
  } finally {await hub.close()}
  const snapshot=path.join(folder,'snapshot')
  const recovered=path.join(folder,'recovered')
  const command=(mode,...args)=>{
    const result=spawnSync(process.execPath,['--no-warnings','scripts/core-recovery.mjs',mode,'--snapshot',snapshot,...args],{encoding:'utf8'})
    assert.equal(result.status,0,result.stderr)
  }
  command('backup','--config',file,'--redis','absent','--offline')
  command('verify')
  command('restore','--root',recovered)
  const db=new DatabaseSync(path.join(recovered,'data/shiloh-platform.sqlite'),{readOnly:true})
  try {
    assert.equal(db.prepare('SELECT MAX(schema_no) AS n FROM shiloh_schema_versions').get().n,35)
    assert.equal(db.prepare('SELECT grant_until_ms AS n FROM workflow_definitions').get().n,0)
    assert.equal(db.prepare('SELECT expires_at AS n FROM sql_platform_host').get().n,0)
  } finally { db.close() }
})

test('full and portable readers open the same standard runtime and report its mode', async t => {
  const { file, options } = fixture(t)
  const { readStandaloneAgentConfig } = await import('../dist/backend/bootstrap/standaloneAgentConfig.js')
  for (const reader of [readStandaloneAgentConfig, readStandardConfig]) {
    const config = reader(file, {})
    assert.equal(config.hostMode, 'standard')
    const fixtureConfig = Object.create(config, {console:{value:{...config.console,port:0}}})
    const host = await openStandardHost(fixtureConfig, options)
    try {
      assert.equal(host.hostMode, 'standard')
      const response = await fetch('http://127.0.0.1:' + host.address.port + '/api/internal/readiness')
      assert.deepEqual(await response.json(), {ready:true,pid:process.pid,hostMode:'standard'})
      assert.equal(existsSync(path.join(options.dataDir,'jarvis-unified.sqlite')), false)
    } finally { await host.close() }
  }
})

test('offline members are lazy, protected while in use, and woken only by actionable work', async t => {
  const { options, open } = fixture(t)
  let clock = 100
  options.viewClock = () => clock
  options.viewIdleMs = 100
  const first = await open()
  const { newConsoleCredential } = await import('../dist/backend/bootstrap/standaloneAgentConsoleAuth.js')
  await first.directory.initialize([await newConsoleCredential('owner','owner-password')])
  const actor = await first.rootAuth.authenticatedOwner('console','owner',options.signal)
  const create = username => first.directory.manage(actor, {action:'create', username, password:'member-password'}, () => {})
  const {userId} = await create('Alice')
  const bob = await create('Bob')
  assert.equal(first.activeViewCount(),1)
  await first.close()
  const hub = await open()
  assert.equal(hub.activeViewCount(),1)
  await hub.pollUsers()
  assert.equal(hub.activeViewCount(),1)
  const view = await hub.forUser(userId)
  const request = new AbortController()
  view.retain(request.signal)
  clock += 200
  await hub.pollUsers()
  assert.equal(hub.activeViewCount(),2)
  const admin = await hub.rootAuth.authenticatedOwner('console','owner',options.signal)
  await hub.directory.manage(admin,{action:'reset', userId,expectedRevision:1,password:'updated-password'},()=>{})
  assert.equal(await hub.forUser(userId),view)
  assert.equal(view.scheduler.policyRevision,2)
  assert.equal(view.scheduler.signal.aborted,false)
  await hub.directory.manage(admin,{action:'update',userId,expectedRevision:2,role:'owner',
    disabled:false,capabilities:[],deviceAcl:{}},()=>{})
  assert.equal(await hub.forUser(userId),view)
  assert.equal(view.scheduler.role,'owner')
  assert.equal(view.scheduler.signal.aborted,false)
  request.abort()
  clock += 200
  for (let attempt=0;attempt<20 && hub.activeViewCount()>1;attempt++) {
    await new Promise(resolve=>setTimeout(resolve,10))
    await hub.pollUsers()
  }
  assert.equal(hub.activeViewCount(),1)
  assert.equal(view.scheduler.signal.aborted,true)
  const next = await hub.forUser(bob.userId)
  const graph = workflowTemplates()[1]
  graph.nodes[0].schedule = '* * * * *'
  await next.engine.save(next.scheduler,graph,0)
  await hub.close()
  const after = await open()
  assert.equal(after.activeViewCount(),1)
  await after.pollUsers()
  assert.equal(after.activeViewCount(),2)
  const woke = await after.forUser(bob.userId)
  await woke.poll()
  assert.equal((await woke.engine.listRuns(woke.scheduler, graph.id)).length,1)
})

test('only due authorized reminders wake a cold member, without an undeliverable notice keeping it resident', async t => {
  const {options,open}=fixture(t)
  const first=await open()
  const { newConsoleCredential } = await import('../dist/backend/bootstrap/standaloneAgentConsoleAuth.js')
  await first.directory.initialize([await newConsoleCredential('owner','owner-password')])
  const actor=await first.rootAuth.authenticatedOwner('console','owner',options.signal)
  const {userId}=await first.directory.manage(actor,{action:'create',username:'Member',password:'member-password'},()=>{})
  const member=await first.forUser(userId)
  const {tenantId,agentId}=options.identity
  const input={agentId,createdBy:userId,trustDomain:'owner',kind:'reminder',riskTier:'L0_READ',
    title:'Reminder',payloadJson:'{}',scheduleAt:Date.now(),now:Date.now(),
    target:{agentId,trustDomain:'owner',scopeKind:'owner',scopeId:'web:member',ownerUserId:userId}}
  await member.memory.commitments.create({...input,id:'legacy'})
  await member.memory.commitments.create({...input,id:'future',platformDispatch:true,scheduleAt:Date.now()+3600000})
  await first.db.execute('INSERT INTO platform_notices (tenant_id,owner_user_id,actor_user_id,notice_id,notice_kind,payload_json,created_ms,delivered_ms) VALUES (?,?,?,?,?,?,?,0)',
    [tenantId,userId,userId,'unaddressed','info','{}',Date.now()])
  await first.close()
  const next=await open()
  await next.pollUsers()
  assert.equal(next.activeViewCount(),1)
  const {createSqlMemoryStorage}=await import('../dist/backend/modules/memory/infrastructure/memory.js')
  const memory=createSqlMemoryStorage(next.db,next.rootAuth.forUser(userId).scope)
  await memory.commitments.create({...input,id:'due',platformDispatch:true})
  await next.pollUsers()
  assert.equal(next.activeViewCount(),2)
})

test('channel drafts isolate equal IDs by node and address and remember billed parse errors across restarts', async t => {
  const { options, open } = fixture(t)
  const key = randomBytes(32)
  options.env.TEST_CHANNEL_SIGNING = key.toString('base64url')
  let calls = 0
  for (const [accountId, replay] of [['first', false], ['first', true], ['second', false]]) {
    const senderId = 'sender'
    options.env.SHILOH_CHANNEL_NODES = JSON.stringify(['a', 'b'].map(nodeId => ({
      nodeId, signingKeyEnv: 'TEST_CHANNEL_SIGNING', senderId, accountId, conversationId: senderId, endpoint: 'http://127.0.0.1/send',
    })))
    const hub = await open()
    hub.models.privateChannels = async () => [{ enabled: true }]
    hub.models.chat = async prompt => {
      calls++
      if (prompt === 'timeout') throw new DOMException('No response', 'TimeoutError')
      return 'bad JSON'
    }
    const receive = (nodeId, messageId = 'same') => {
      const address = { kind: 'direct', accountId, conversationId: senderId }
      const raw = Buffer.from(JSON.stringify({ kind: 'message', address, senderId, messageId, text: '/draft ' + messageId }))
      const timestamp = String(Date.now())
      return hub.channels.receive(nodeId, {
        'x-shiloh-channel-timestamp': timestamp,
        'x-shiloh-channel-signature': channelSignature(key, 'inbound', nodeId, timestamp, raw),
      }, raw, options.signal)
    }
    for (const node of ['a', 'b']) {
      const before = calls
      for (let i = 0; i < 2; i++) await assert.rejects(receive(node), { code: 'unavailable' })
      assert.equal(calls, before + (replay ? 0 : 1))
    }
    const before = calls
    for (let i = 0; i < 2; i++) await assert.rejects(receive('a', 'timeout'), { code: 'commit_outcome_unknown' })
    assert.equal(calls, before + (replay ? 0 : 1))
    // Simulate administrative reprovisioning of just the node bindings in this fixture.
    // Drafts, delivery checkpoints and the account partition survive the change.
    if (replay) await hub.db.execute('DELETE FROM channel_nodes WHERE node_id IN (?,?)', ['a', 'b'])
    await hub.close()
  }
  assert.equal(calls, 6)
})
