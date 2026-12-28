import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import { createStandaloneQuota } from '../../apps/server/bootstrap/standaloneQuota.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'

const start=Date.UTC(2026,10,1)
const scope={tenantId:'tenant',ownerUserId:'owner'}
const backend={apiUrl:'https://model.invalid/v1',model:'test',apiKeyEnv:'MODEL'}
const api={track:'api',provider:'api',quotaSubjectId:'shared',modelGroup:'base',
  baseUrl:backend.apiUrl,model:backend.model,keyEnv:'MODEL',
  windows:[{kind:'minute',anchorMs:start,limit:10,cumulativeHeaders:true},{kind:'weekly',anchorMs:start,limit:100}]}
const client={provider:'codex',deviceId:'node1',profileId:'local'}
const cli={...client,track:'cli',quotaSubjectId:'common',modelGroup:'chat',
  windows:[{kind:'5h',anchorMs:start,limit:1},{kind:'weekly',anchorMs:start,limit:3}]}
function setup(t:TestContext,bindings:unknown[],env:Record<string,string>={}) {
  const db=openUnifiedSqliteDatabase({filename:':memory:'})
  t.after(()=>db.close())
  applyUnifiedSqliteMigrations(db)
  let at=start+1000
  const quota=createStandaloneQuota(db,scope,()=>at,{SHILOH_QUOTA_POLICIES:JSON.stringify(bindings),...env})
  return {...quota,db,tick:(ms:number)=>{at+=ms}}
}

test('API counts physical attempts once, recognizes bound cumulative headers and charges interrupted attempts conservatively',async t=>{
  const q=setup(t,[api])
  assert.equal(q.eligible(backend),true)
  assert.equal(q.eligible({...backend,apiKeyEnv:'other'}),false)
  let calls=0
  const send=q.transport(backend,async(_,init)=>{
    assert.equal(init?.redirect,'error')
    calls++
    if (calls===3) throw new Error('offline')
    return new Response('',{headers:{date:new Date(start+1000).toUTCString(),
      'x-ratelimit-limit-requests':'10','x-ratelimit-remaining-requests':calls===1?'6':'8',
      'x-ratelimit-reset-requests':String(start/1000+60)}})
  })
  await assert.rejects(send('https://other.invalid'))
  await send(backend.apiUrl)
  await send(backend.apiUrl)
  await assert.rejects(send(backend.apiUrl),/offline/u)
  assert.equal(calls,3)
  const [short,long]=q.ledger.list()
  assert.deepEqual([short?.officialUsed,short?.observedUsed,short?.estimatedUsed,short?.inFlight,short?.remaining],[4,1,1,0,4])
  assert.deepEqual([long?.officialUsed,long?.observedUsed,long?.estimatedUsed],[null,2,1])
  assert.doesNotMatch(JSON.stringify(q.summary()),/MODEL|invalid/u)
})

test('a 429 cooldown survives window rollover and does not shorten explicit upstream delays',async t=>{
  const q=setup(t,[api])
  await q.transport(backend,async()=>new Response('',{status:429,headers:{'retry-after':'300'}}))(backend.apiUrl)
  q.tick(200_000)
  assert.equal(q.eligible(backend),false)
  q.tick(101_000)
  assert.equal(q.eligible(backend),true)
})

test('shared profiles retain uncertain usage and prefer independent verified capacity, never the paid API',t=>{
  const other={...cli,deviceId:'node2',profileId:'other'}
  const free={...other,deviceId:'node3',profileId:'free',quotaSubjectId:'independent'}
  const q=setup(t,[cli,other,free,api])
  q.reserveCli(client,'run1')
  q.ledger.markUnknown('run1')
  assert.throws(()=>q.reserveCli(other,'run2'))
  assert.equal(q.selectCli([other,free])?.profileId,'free')
  assert.throws(()=>q.reserveCli({...client,deviceId:'unknown'},'run3'))
  q.tick(20_000_000)
  assert.throws(()=>q.reserveCli(other,'run2'))
  q.ledger.settle('run1',1,'estimated')
  q.reserveCli(other,'run2')
  assert.equal(q.ledger.list().some(w=>w.provider==='api'),false)
})

test('local attestation, process vacancy, device and version all bind an agy intent',t=>{
  const deviceId='device-a',provider='agy',version='1.5.2'
  const intent={provider,version,profileId:'primary',revision:2}
  const q=setup(t,[],{SHILOH_AGY_INTENTS:JSON.stringify([{deviceId,...intent}]),
    SHILOH_CLI_CAPABILITIES:JSON.stringify([{provider,deviceId,version,capability:'agy_single_slot',support:'supported',evidence:'b'.repeat(64)}])})
  const data={provider,version,processState:'idle',configState:'managed'}
  assert.deepEqual(q.report(deviceId,data),{ok:true,intent})
  for (const override of [{version:'unknown'},{version:'1.5.3'},{processState:'unknown'},{processState:'running'},{configState:'drifted'}])
    assert.deepEqual(q.report(deviceId,{...data,...override}),{ok:true,intent:null})
  assert.deepEqual(q.report('other',data),{ok:true,intent:null})
  assert.throws(()=>setup(t,[{...cli,token:'forbidden'}]))
  assert.throws(()=>setup(t,[cli,{...cli,profileId:'another',windows:api.windows}]))
})
