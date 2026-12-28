import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {importBilibiliHost as load} from './helpers/bilibiliQualitySource.mjs'

const {initializeStandardHost,openStandardHost}=await load('bootstrap/standaloneStandardHost.js')
const {readStandaloneAgentConfig}=await load('bootstrap/standaloneAgentConfig.js')
const hash=b=>createHash('sha256').update(b).digest('hex')

async function fixture(t) {
  const root=fs.mkdtempSync(path.join(fs.realpathSync(process.env.SHILOH_TEST_PRIVATE_ROOT||'.'),'.build-r7b-'))
  let opened
  t.after(async()=>{await opened?.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5})})
  const file=path.join(root,'agent-config.sqlite')
  initializeStandardHost(file)
  const config=readStandaloneAgentConfig(file,{})
  config.console={...config.console,port:0}
  const stopped=new AbortController()
  const host=await openStandardHost(config,{signal:stopped.signal,onLost:()=>stopped.abort()})
  opened=host
  const endpoint='http://127.0.0.1:'+host.address.port
  const call=(url,data,headers={},method=data===undefined?'GET':'POST')=>fetch(endpoint+url,{
    method,signal:AbortSignal.timeout(10_000),headers:{'content-type':'application/json',...headers},
    ...data!==undefined?{body:Buffer.isBuffer(data)?data:JSON.stringify(data)}:{}})
  const good=async promise=>{const r=await promise; const body=await r.text();assert.equal(r.status,200,body);return JSON.parse(body)}
  const setup=await call('/api/auth/setup',{username:'operator',password:'test-only-transfer-password'})
  const cookie=setup.headers.get('set-cookie').split(';')[0]
  const owner=(url,data)=>good(call('/api/enrollment'+url,data,{cookie}))
  async function device(headless=false) {
    const {bootstrap}=await owner('/invite',{kind:headless?'HostAgent':'Desktop',preauthorizeLinux:headless})
    const token=randomBytes(32).toString('base64url')
    const {deviceId,verificationCode}=await good(call('/device/v2/enroll',{
      invitationId:bootstrap.invitationId,secret:bootstrap.secret,tokenSha256:hash(token),platform:'linux',name:'transfer device'}))
    if(!headless)await owner('/decision',{decision:'approve',deviceId,verificationCode})
    const headers={authorization:'Bearer '+token,'x-shiloh-device':deviceId}
    const send=(url,data,extra,method)=>call('/device/v2/'+url,data,{...headers,...extra},method)
    return {send,id:deviceId,headers,revoke:()=>owner('/decision',{decision:'revoke',deviceId})}
  }
  const web=(url,data,extra,method)=>call('/api/transfers/'+url,data,{cookie,'x-shiloh-transfer':'1',...extra},method)
  return {device,web,good,call,cookie,host,config}
}
test('HTTP upload, cross-device attachment download, tickets and revocation bind the real enrolled actor',async t=>{
  const {good,device,call,cookie,web}=await fixture(t)
  const a=await device(),b=await device(),linux=await device(true)
  assert.equal((await linux.send('files')).status,403)
  assert.equal((await call('/api/transfers/files')).status,401)
  assert.equal((await call('/api/transfers/files',undefined,{cookie})).status,403)
  assert.equal((await a.send('files?ticket=leak')).status,404)
  assert.equal((await a.send('files',undefined,{origin:'https://host.invalid'})).status,403)
  const data=Buffer.from('<script>throw new Error("html")</script>')
  const metadata={operation:'upload',name:'../测试" file.html',size:data.length,sha256:hash(data)}
  assert.equal((await a.send('files/ticket',{...metadata,size:50*1024*1024+1})).status,413)
  assert.equal((await a.send('files/ticket',{...metadata,objectId:'chosen'})).status,400)
  const grant=await good(a.send('files/ticket',metadata))
  const target='files/'+grant.objectId
  const binary={'content-type':'application/octet-stream','x-shiloh-ticket':grant.ticket}
  assert.equal((await b.send(target,data,binary,'PUT')).status,403)
  const uploaded=await good(a.send(target,data,binary,'PUT'))
  assert.equal(uploaded.name,metadata.name)
  assert.equal((await a.send(target,data,binary,'PUT')).status,403)
  assert.deepEqual((await good(web('files'))).objects,[uploaded])
  const request={operation:'download',objectId:grant.objectId}
  const ticket=async send=>({'x-shiloh-ticket':(await good(send('files/ticket',request))).ticket})
  const download=await ticket(b.send)
  assert.equal((await a.send(target,undefined,download)).status,403)
  assert.equal((await b.send(target,undefined,download,'DELETE')).status,403)
  const r=await b.send(target,undefined,download)
  assert.equal(r.status,200)
  assert.equal(r.headers.get('content-type'),'application/octet-stream')
  assert.equal(r.headers.get('x-content-type-options'),'nosniff')
  assert.match(r.headers.get('content-disposition'),/^attachment; filename="[^"]+"; filename\*=UTF-8''.*%E6%B5%8B/u)
  assert.ok(!r.headers.get('content-disposition').includes('../'))
  assert.deepEqual(Buffer.from(await r.arrayBuffer()),data)
  assert.equal((await b.send(target,undefined,download)).status,403)
  const stale=await ticket(b.send)
  await b.revoke()
  assert.equal((await b.send(target,undefined,stale)).status,403)
  assert.deepEqual(Buffer.from(await (await web(target,undefined,await ticket(web))).arrayBuffer()),data)
  const removal=await good(web('files/ticket',{...request,operation:'delete'}))
  await good(web(target,undefined,{'x-shiloh-ticket':removal.ticket},'DELETE'))
  assert.deepEqual(await good(a.send('files')),{objects:[]})
})

test('HTTP clipboard manual default, independent approval, replay tombstones, owner erasure and isolation',async t=>{
  const {good,device,web,host,config}=await fixture(t)
  const a=await device(), b=await device()
  const entry={action:'publish',entryId:randomUUID(),text:'meeting item',sourceApp:'notes',mode:'auto'}
  const pull={action:'pull',cursor:0}
  assert.equal((await a.send('clipboard',entry)).status,403)
  await good(a.send('clipboard',{action:'setAuto',enabled:true}))
  assert.equal((await b.send('clipboard',entry)).status,403)
  await good(a.send('clipboard',entry))
  assert.equal((await good(b.send('clipboard',pull))).entries[0].deviceId,a.id)
  const snapshot=await good(web('clipboard',pull))
  assert.equal(snapshot.entries[0].text,entry.text)
  await good(web('clipboard',{action:'delete',entryId:entry.entryId}))
  await good(a.send('clipboard',entry))
  const deleted=await good(b.send('clipboard',{...pull,cursor:snapshot.cursor}))
  assert.deepEqual(deleted.entries,[])
  assert.deepEqual(deleted.tombstones,[entry.entryId])
  for(const sourceApp of ['1Password','KeePass','Unknown'])
    assert.equal((await a.send('clipboard',{...entry,entryId:randomUUID(),sourceApp})).status,403)
  await good(a.send('clipboard',{...entry,entryId:randomUUID()}))
  const pending=await good(web('files/ticket',{operation:'upload',name:'garden.dat',size:0,sha256:hash('')}))
  const db=host.runtime.storage.database
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'clipboard%'").get().n,0)
  const {agentId,ownerUserId:subjectId}=config.identity
  await host.runtime.storage.redactSubject({agentId,subjectId,now:Date.now()})
  assert.equal((await b.send('clipboard',pull)).status,403)
  await host.runtime.storage.redactSubject({agentId,subjectId,now:Date.now(),disabled:false})
  const clean=await good(a.send('clipboard',pull))
  assert.deepEqual(clean.entries,[])
  assert.equal(clean.auto,false)
  assert.equal((await web('files/'+pending.objectId,Buffer.alloc(0),{'content-type':'application/octet-stream','x-shiloh-ticket':pending.ticket},'PUT')).status,403)
})
