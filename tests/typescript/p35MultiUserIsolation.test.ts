import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { initializeStandardHost, openStandardHost, readStandardConfig } from '../../apps/server/bootstrap/standaloneStandardHost.js'

test('real standard HTTP sessions isolate two members, root, SSE, personal data and workflow leases', {timeout:30000},async t=>{
  const dir=await mkdtemp(path.join(process.cwd(),'.build-user-http-'))
  const file=path.join(dir,'config','agent-config.sqlite')
  const signal=new AbortController().signal
  initializeStandardHost(file)
  const config=readStandardConfig(file,{})
  const host=await openStandardHost({...config,console:{...config.console,port:0}},{signal,onLost:()=>assert.fail('lost host')})
  t.after(async()=>{await host.close();await rm(dir,{recursive:true,force:true,maxRetries:5})})
  const origin='http://127.0.0.1:'+host.address!.port
  const request=(route:string,cookie='',body?:object,extra:Record<string,string>={})=>fetch(origin+'/api/'+route,{
    headers:{origin,cookie,'content-type':'application/json',...extra},signal:AbortSignal.timeout(12000),
    ...(body?{method:'POST',body:JSON.stringify(body)}:{})})
  const json=async(route:string,cookie:string,body?:object)=>{
    const response=await request(route,cookie,body)
    assert.equal(response.status,200,route+' returned '+response.status)
    return response.json()
  }
  const session=async(action:string,username:string,password:string,code?:string)=>{
    const res=await request('auth/'+action,'',{username,password,...(code?{code}:{})})
    assert.equal(res.status,200,action)
    return res.headers.get('set-cookie')!.split(';')[0]!
  }
  const owner=await session('setup','Owner',randomUUID())
  const password=randomUUID()
  const {code}=await json('platform/users',owner,{action:'invite'})
  const alice=await session('register','Alice',password,code)
  assert.equal((await request('auth/register','',{username:'Other',password,code})).status,403)
  await json('platform/users',owner,{action:'create',username:'Bob',password})
  const bob=await session('login','bob',password)
  const [a,b]=await Promise.all([json('auth/state',alice),json('auth/state',bob)])
  assert.equal(a.identity.role,'member')
  assert.equal(a.identity.tenantId,config.identity.tenantId)
  assert.notEqual(a.identity.userId,b.identity.userId)
  assert.equal((await request('workspace',bob,undefined,{'x-shiloh-session':a.identity.sessionEpoch})).status,401)
  assert.equal((await request('platform/users',alice)).status,403)
  assert.equal((await request('platform/transport',alice)).status,403)
  assert.equal((await request('device-nodes/action',bob,{action:'add'})).status,403)
  assert.equal((await json('enrollment',bob)).self,undefined)
  const accounts=await json('platform/accounts',bob)
  assert.deepEqual(accounts.keys,[])
  assert.deepEqual(accounts.endpointRefs,[])
  assert.equal(accounts.canManagePublic,false)
  await json('platform/policy',alice,{mode:'review',expectedRevision:0})
  await json('notifications',alice,{revision:0,morningBrief:true,morningTime:'09:09',accountSwitch:'ask',alerts:true})
  await json('jarvis/goals',alice,{title:'Only Alice',objective:'private goal'})
  await json('workspace-sessions',alice,{action:'session',personaId:'default',title:'Only Alice'})
  await json('platform/pin',alice,{id:'inspection',pinned:true})
  const experience=await json('experience',alice,{action:'save',proposal:{bucket:'global_pref',summary:'Only Alice',criteria:{}}})
  assert.equal(experience.drafts.length,1)
  const meta=await request('workspace',alice)
  assert.equal(meta.headers.get('x-shiloh-tenant'),a.identity.tenantId)
  assert.equal(meta.headers.get('x-shiloh-user'),a.identity.userId)
  await meta.arrayBuffer()
  const secret=randomUUID()
  const channel={action:'private-save',channelId:'solo',baseUrl:'https://model.example.com/v1',model:'alice-model',enabled:true,apiKey:secret}
  await json('platform/accounts',alice,{...channel,expectedRevision:0})
  const model=await json('platform/accounts',alice,{...channel,expectedRevision:1})
  assert.equal(model.privateChannels[0].revision,2)
  assert.ok(!JSON.stringify(model).includes(secret))
  assert.equal((await request('platform/plugins',alice,{id:'inspection',enabled:false})).status,403)
  assert.equal((await request('device-nodes/action',alice,{action:'stop',deviceId:config.identity.deviceId})).status,403)
  assert.equal((await json('device-nodes',alice)).controls.length,0)
  for(const viewer of [bob,owner]) {
    assert.equal((await json('notifications',viewer)).morningBrief,false)
    assert.equal((await json('experience',viewer)).drafts.length,0)
    assert.equal((await json('platform/accounts',viewer)).privateChannels.length,0)
    assert.equal((await json('platform/policy',viewer)).mode,'auto')
    assert.ok(!JSON.stringify(await json('jarvis/goals',viewer)).includes('Only Alice'))
    assert.equal((await json('workspace-sessions',viewer)).sessions.length,0)
    assert.ok((await json('plugins',viewer)).pages.every((p:{pinned:boolean})=>!p.pinned))
  }
  const runtime=host.runtime.platform!
  assert.ok('forUser' in runtime)
  const [va,vb]=await Promise.all([runtime.forUser(a.identity.userId),runtime.forUser(b.identity.userId)])
  // The directory owner and members can reuse identical identifiers in private data.
  const viewers = [
    { cookie: owner, view: await runtime.forUser(config.identity.ownerUserId), marker: 'owner-domain' },
    { cookie: alice, view: va, marker: 'alice-domain' },
    { cookie: bob, view: vb, marker: 'bob-domain' },
  ]
  for (const { view, marker } of viewers) {
    const { memory, auth } = view
    const { agentId, scope: { ownerUserId } } = auth
    const scope = { trustDomain: 'owner', ownerUserId, agentId, scopeKind: 'owner', scopeId: 'web:default' } as const
    const id = 'same-id', now = Date.now()
    await memory.longTerm.upsertEntry({ id, scope, content: marker, kind: 'episode', epistemic: 'reported',
      provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), occurredAt: now }, now })
    await memory.living.createOpenLoop({ id, scope, agentId, subjectId: 'subject', topic: marker,
      followUpAfter: now, expiresAt: now + 60_000, now })
    await memory.commitments.create({ id, target: scope, agentId, trustDomain: 'owner', createdBy: ownerUserId,
      kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED', title: marker, payloadJson: '{}', scheduleAt: now, now })
    await memory.living.updateInnerState(agentId, now, state => ({ ...state, currentThought: marker }))
    await memory.living.saveJournalEntry({ agentId, id, dayKey: '2026-12-29', entryText: marker, createdAt: now })
  }
  for (const { cookie, marker } of viewers) {
    for (const route of ['memories', 'open-loops', 'approvals', 'inner-life', 'journal?dayKey=2026-12-29']) {
      const response = JSON.stringify(await json('jarvis/' + route, cookie))
      for (const other of viewers) assert.equal(response.includes(other.marker), marker === other.marker, route)
    }
  }
  const reflection = await json('jarvis/reflections/run', alice, { kind: 'manual', deliver: true })
  assert.equal((await json('jarvis/reflections', alice)).reports[0].id, reflection.report.id)
  for (const cookie of [owner, bob]) assert.equal((await json('jarvis/reflections', cookie)).reports.length, 0)
  for (const kind of ['morning', 'evening']) {
    const { report } = await json('jarvis/briefing/run', alice, { kind, deliver: true })
    assert.equal(report.kind, kind)
    assert.equal(report.delivered, false)
  }
  const reports = await va.db.query<{ owner_user_id: string }>(
    "SELECT owner_user_id FROM butler_records WHERE tenant_id=? AND state_code='briefing'", [a.identity.tenantId])
  assert.deepEqual(reports.map(row => row.owner_user_id), [a.identity.userId, a.identity.userId])
  const template=(await json('workflows',alice)).templates[3]
  for (const [cookie,view,title] of [[alice,va,'Alice task'],[bob,vb,'Bob task']] as const) {
    await json('workflows/save',cookie,{graph:{...template,title},expectedRevision:0})
    const run=await json('workflows/trigger',cookie,{workflowId:template.id,requestId:'shared-id'})
    assert.equal(run.graph.title,title)
    const claim=await view.engine.claim(view.scheduler,run.id)
    assert.ok(claim)
    const runState=await view.executions.getExecution({...view.auth.scope,executionId:claim.leaseId})
    assert.equal(runState?.ownerUserId,view.auth.scope.ownerUserId)
    await view.engine.complete(view.scheduler,run.id,claim.stepId,{leaseId:claim.leaseId,status:'failure',notStarted:true})
  }
  assert.equal((await json('workflows/run?runId=shared-id',alice)).graph.title,'Alice task')
  assert.equal((await request('workflows/run?runId=shared-id',owner)).status,404)
  const abort=new AbortController()
  const live=va.live.stream('shared-id','step',abort.signal)
  const next=live.next()
  vb.live.publish('shared-id','step','private Bob output')
  va.live.publish('shared-id','step','private Alice output')
  assert.equal((await next).value?.data.text,'private Alice output')
  abort.abort()
  await live.return()
  const stream=await request('jarvis/sessions/default/messages/stream',alice)
  assert.equal(stream.status,200)
  const reader=stream.body!.getReader()
  assert.ok((await reader.read()).value?.length)
  const userId=a.identity.userId
  await json('platform/users',owner,{action:'update',userId,expectedRevision:1,role:'member',disabled:true,capabilities:[],deviceAcl:{}})
  assert.equal((await reader.read()).done,true)
  assert.equal((await request('workspace',alice)).status,401)
  assert.equal((await request('auth/login','',{username:'alice',password})).status,401)
  assert.equal((await request('workspace',bob)).status,200)
  await json('platform/users',owner,{action:'reset',userId:b.identity.userId,expectedRevision:1,password:randomUUID()})
  assert.equal((await request('workspace',bob)).status,401)
  const self=(await json('auth/state',owner)).identity
  await json('platform/users',owner,{action:'reset',userId:self.userId,expectedRevision:self.policyRevision,password:randomUUID()})
  assert.equal((await request('workspace',owner)).status,401)
})
