import {test} from 'node:test'
import assert from 'node:assert/strict'
import { modelBudgetWindow, openPlatformModels } from '../../apps/server/bootstrap/platformModels.js'
import { messageFile,chatFiles } from '../../apps/server/bootstrap/platformAttachments.js'
import { AccountPoolRepository,AccountRepository } from '../../packages/core/storage-sql/accounts/infrastructure/accounts.js'
import { AsyncAccountControlPlane } from '../../packages/core/storage-sql/accounts/infrastructure/accountControlPlane.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { PlatformAuthority, ScopedDocuments } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { WorkflowEngine } from '../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'
import { createDrafts } from '../../apps/server/bootstrap/platformDrafts.js'
import { platformPolicy } from '../../apps/server/bootstrap/platformPolicy.js'

const scope={tenantId:'tenant',ownerUserId:'owner',actorUserId:'owner'}
const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
test('attachments bind content to type, are limited before storage, and reject URL and path inputs',()=>{
  const allow=(text:string)=>!text.includes('sensitive')
  const encoded=(value:string)=>Buffer.from(value).toString('base64')
  assert.equal(messageFile('sample.png',image,allow).metadata.kind,'image')
  for(const [name,payload] of [['test.svg',image],['test.jpg',image],['a.png',encoded('invalid')],['../example.txt',encoded('test')],
    ['bad.txt',encoded('sensitive')],['too-big.txt',encoded('x'.repeat(17000))]]) assert.throws(()=>messageFile(name,payload,allow))
  assert.throws(()=>chatFiles([{url:'https://example.invalid/path'}],allow))
  assert.throws(()=>messageFile('task.md',encoded('a'.repeat(8193)),allow,'draft'))
  assert.equal(messageFile('note.md',encoded('Review'),allow,'draft').text,'Review')
})
test('search, image generation, editing and chat select separate routes and settle measured calls',async t=>{
  const db=await openDatabase(':memory:')
  t.after(()=>db.close())
  await migratePlatform(db,'apply')
  const budgets=new AccountRepository(db)
  const accounts=new AsyncAccountControlPlane(new AccountPoolRepository(db),budgets)
  const signal=new AbortController().signal
  const calls:string[]=[]
  const config={baseUrl:'https://fixture.invalid/v1',apiKeyEnv:'SHILOH_MODEL_SYNTHETIC',name:'fixture'}
  const models=await openPlatformModels({db,scope,accounts,signal,dataDir:process.cwd(),instance:'offline',
    env:{SHILOH_MODEL_SYNTHETIC:'synthetic-key-credential',SHILOH_MODEL_CALL_BUDGET:'6'},
    host:{model:config,tools:{search:config,images:{generation:config,edit:config}}},
    fetch:async(input,init)=>{
      const url=new URL(String(input))
      calls.push(url.pathname)
      assert.equal(init?.redirect,'error')
      if(url.pathname.endsWith('edits')) assert.ok(init?.body instanceof FormData)
      if(url.pathname.includes('images/')) return Response.json({data:[{b64_json:image}]})
      return Response.json({choices:[{message:{content:'A controlled result'}}]})
    }})
  assert.equal((await models.tool('tools.search','Find a release',undefined,signal)).text,'A controlled result')
  assert.ok((await models.tool('tools.images.generation','Create',undefined,signal)).image?.endsWith(image))
  assert.ok((await models.tool('tools.images.edit','Edit',{name:'image.png',base64:image},signal)).image?.endsWith(image))
  assert.equal(await models.chat('Question',signal),'A controlled result')
  for(const key of ['model','tools.unknown','tools.images.edit'])
    await assert.rejects(models.tool(key,'anything',undefined,signal))
  await assert.rejects(models.tool('tools.search','synthetic-key-credential',undefined,signal))
  assert.deepEqual(calls,['/v1/chat/completions','/v1/images/generations','/v1/images/edits','/v1/chat/completions'])
  assert.equal((await budgets.budget(scope,modelBudgetWindow(Date.now()).publicId))?.used,4)
  assert.equal((await budgets.hourly(scope,0,Date.now()+1)).reduce((n,v)=>n+Number(v.calls),0),4)
})
test('only explicit fast authority auto-saves and triggers a validated model draft once',async t=>{
  const db=await openDatabase(':memory:')
  t.after(()=>db.close())
  await migratePlatform(db,'apply')
  const auth=new PlatformAuthority(db,{...scope,agentId:'agent'})
  await auth.bootstrap()
  const policy=platformPolicy(db,auth),engine=new WorkflowEngine(db,{authorizer:auth,policy:policy.read})
  const signal=new AbortController().signal
  const actor=await auth.authenticatedOwner('console','owner',signal)
  let calls=0
  const models=await openPlatformModels({db,scope,signal,env:{SHILOH_MODEL_TEST:'synthetic-provider-key'},dataDir:process.cwd(),
    instance:'fixture',accounts:new AsyncAccountControlPlane(new AccountPoolRepository(db),new AccountRepository(db)),
    host:{model:{name:'fixture',baseUrl:'https://fixture.invalid/v1',apiKeyEnv:'SHILOH_MODEL_TEST'}},
    fetch:async()=>{calls++;return Response.json({choices:[{message:{content:JSON.stringify({steps:['Plan','Check']})}}]})}})
  const ids:string[]=[]
  const draft=createDrafts(engine,models,policy,new ScopedDocuments(db,scope),id=>ids.push(id))
  const result=await draft(actor,{prompt:'Review',requestId:'preview'})
  assert.equal(result.graph.nodes.length,6)
  assert.equal((await engine.list(actor)).length,0)
  await policy.change(actor,{mode:'fast',confirmFast:true,expectedRevision:0})
  const channel=await auth.authenticatedOwner('channel','channel',signal)
  await draft(channel,{prompt:'Review',requestId:'preview'})
  assert.equal(ids.length,0)
  const run=await draft(actor,{prompt:'Start',requestId:'task'})
  assert.ok(run.run?.plan)
  assert.equal(run.definition?.revision,1)
  const replay=await draft(actor,{prompt:'Start',requestId:'task'})
  assert.equal(run.run.id,replay.run?.id)
  assert.equal((await engine.listRuns(actor,run.graph.id)).length,1)
  assert.equal(calls,3)
  await assert.rejects(draft(actor,{prompt:'Different',requestId:'task'}))
})
