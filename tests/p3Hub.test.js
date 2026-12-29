import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { openPlatformHub } from '../dist/backend/bootstrap/platformHub.js'
import { initializeStandardHost, readStandardConfig } from '../dist/backend/bootstrap/standaloneStandardHost.js'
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

test('closed v34 hub survives core recovery while preauthorization and lease authority are frozen',async t=>{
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
    assert.equal(db.prepare('SELECT MAX(schema_no) AS n FROM shiloh_schema_versions').get().n,34)
    assert.equal(db.prepare('SELECT grant_until_ms AS n FROM workflow_definitions').get().n,0)
    assert.equal(db.prepare('SELECT expires_at AS n FROM sql_platform_host').get().n,0)
  } finally { db.close() }
})
