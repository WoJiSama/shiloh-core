import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {fixture} from './helpers/transferFixture.mjs'
const hash=b=>createHash('sha256').update(b).digest('hex')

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
