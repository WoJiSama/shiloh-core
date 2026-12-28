import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash,randomBytes,randomUUID,X509Certificate} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {fixture} from './helpers/transferFixture.mjs'
import {importBilibiliHost as load} from './helpers/bilibiliQualitySource.mjs'
const {createDirectSignals,directEndpoint}=await load('bootstrap/directSignals.js')
const {createDirectTransferEngine,deviceTransferPort,transportStrategy}=await load('bootstrap/directTransferEngine.js')
const {listenDirect,sendDirect,DirectPeerPinError}=await load('bootstrap/directTls.js')

const sha=value=>createHash('sha256').update(value).digest('hex')
const zero='0'.repeat(64),lan={kind:'lan',host:'192.168.10.12',port:31000}
const mesh={kind:'mesh',host:'100.94.0.1',port:30000}
const pub={kind:'public',host:'node.ddns.org',port:30008}
const register=(fingerprint,endpoints=[lan],publicEnabled=false)=>({action:'register',fingerprint,endpoints,publicEnabled})
const issue=(target,bytes)=>({action:'issue',transferId:randomUUID(),purpose:'file',toDeviceId:target.id,sha256:sha(bytes),size:bytes.length})
const ack=(action,{transferId,sha256,size})=>({action,transferId,sha256,size})
const fallback=({transferId,sha256,size,toDeviceId})=>({action:'fallback',transferId,sha256,size,toDeviceId})
const source=bytes=>({size:bytes.length,sha256:sha(bytes),async *open(){yield bytes}})
const devicePort=(f,device)=>deviceTransferPort(f.endpoint,device.id,device.headers.authorization.slice(7))
const db=f=>f.host.runtime.storage.database
function keys(directory,name) {
  const git='C:/Program Files/Git/usr/bin/openssl.exe',cert=path.join(directory,name+'.crt'),key=path.join(directory,name+'.key')
  execFileSync(process.platform==='win32'&&fs.existsSync(git)?git:'openssl',[
    'req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-days','1',
    '-subj','/CN='+name,'-out',cert,'-keyout',key],{stdio:'pipe'})
  return {cert:fs.readFileSync(cert,'utf8'),key:fs.readFileSync(key,'utf8')}
}
test('strict endpoint classes include public v4, v6 and DDNS, and rank before RTT',()=>{
  for(const host of ['8.8.8.8','2606:4700:4700::1111','device.ddns.org']){
    assert.throws(()=>directEndpoint({...pub,host},false))
    assert.equal(directEndpoint({...pub,host},true).host,host)
  }
  for(const host of ['169.254.169.254','127.0.0.1','::1','fe80::1','::ffff:127.0.0.1','100.100.100.200','0.0.0.0','x.local','insecure','user@host.org','a.org/path']){
    for(const endpoint of [pub,lan,mesh])assert.throws(()=>directEndpoint({...endpoint,host},true))
  }
  assert.throws(()=>directEndpoint({...lan,port:22},false))
  const routes=[pub,mesh,lan,lan].map((endpoint,i)=>({endpoint,rttMs:[1,2,50,30][i]}))
  assert.equal(transportStrategy.select({},routes),routes[3])
  assert.equal(transportStrategy.select({},routes.slice(0,2)),routes[1])
})

test('Hub rejects forged, replayed, cross-owner, cross-device, stale and revoked grants; pins are immutable',async t=>{
  const f=await fixture(t),a=await f.device(),b=await f.device(),c=await f.device(),limited=await f.device(true)
  const pin=sha('alice'),other=sha('bob'),data=Buffer.from('ok')
  const request=issue(b,data)
  assert.equal((await f.web('direct',{action:'peers'})).status,403)
  assert.equal((await limited.send('direct',{action:'peers'})).status,403)
  assert.equal((await a.send('direct',register(pin,[pub]))).status,403)
  assert.equal((await a.send('direct',register(pin,[{...lan,host:'127.0.0.1'}]))).status,403)
  await f.good(a.send('direct',register(pin,[])))
  await f.good(b.send('direct',register(other,[pub,mesh,lan],true)))
  assert.equal((await b.send('direct',register(pin))).status,403)
  assert.equal((await c.send('direct',register(other))).status,403)
  const {peers}=await f.good(a.send('direct',{action:'peers'}))
  assert.deepEqual(peers.find(p=>p.deviceId===b.id).endpoints,[lan,mesh,pub])
  assert.equal(peers.some(p=>p.deviceId===limited.id),false)
  assert.equal(peers.find(p=>p.deviceId===c.id).online,false)
  assert.equal((await a.send('direct',{...request,size:2**31+1})).status,413)
  const {header}=await f.good(a.send('direct',request))
  const redeem={action:'redeem',header,peerFingerprint:pin}
  assert.ok(!JSON.stringify(db(f).prepare('SELECT * FROM direct_transfers').all()).includes(header.ticket))
  assert.equal((await c.send('direct',redeem)).status,403)
  assert.equal((await b.send('direct',{...redeem,peerFingerprint:other})).status,403)
  for(const forged of [{ticket:'A'.repeat(43)},{fromDeviceId:c.id},{toDeviceId:c.id},{size:3},{sha256:other},{purpose:'probe'}]){
    assert.equal((await b.send('direct',{...redeem,header:{...header,...forged}})).status,403)
  }
  const results=await Promise.all([b.send('direct',redeem),b.send('direct',redeem)])
  assert.deepEqual(results.map(r=>r.status).sort(),[200,403])
  assert.equal((await b.send('direct',ack('receipt',header))).status,409)
  assert.equal((await c.send('direct',ack('seal',header))).status,403)
  await f.good(b.send('direct',ack('seal',header)))
  assert.deepEqual(await f.good(a.send('direct',fallback(request))),{status:'sealed'})
  await f.good(b.send('direct',ack('receipt',header)))
  await f.good(b.send('direct',ack('receipt',header)))
  assert.deepEqual(await f.good(a.send('direct',fallback(request))),{status:'delivered'})
  const database=db(f),{tenantId,ownerUserId}=f.config.identity
  let now=Date.now()
  const signals=createDirectSignals({db:database,tenantId,ownerUserId,now:()=>now,allowsText:()=>true,objects:()=>assert.fail()})
  const expiring=signals.handle(a.id,issue(b,data))
  now=expiring.expiresAt
  assert.throws(()=>signals.handle(b.id,{...redeem,header:expiring.header}))
  assert.throws(()=>createDirectSignals({db:database,tenantId,ownerUserId:'other',now:()=>now,allowsText:()=>true,
    objects:()=>assert.fail()}).handle(a.id,{action:'peers'}))
  const last=signals.handle(a.id,issue(b,data))
  await b.revoke()
  assert.throws(()=>signals.handle(b.id,{...redeem,header:last.header}))
  assert.throws(()=>signals.handle(a.id,fallback(last.header)))
  now+=151000
  signals.sweep()
  assert.equal(database.prepare("SELECT count(*) n FROM direct_devices WHERE endpoints!='[]'").get().n,0)
  const {agentId}=f.config.identity
  await f.host.runtime.storage.redactSubject({agentId,subjectId:ownerUserId,now})
  for(const table of ['direct_devices','direct_transfers'])assert.equal(database.prepare('SELECT count(*) n FROM '+table).get().n,0)
})

test('directed Hub fallback survives offline recipient; no third device access or late direct publication',async t=>{
  const f=await fixture(t),a=await f.device(),b=await f.device(),c=await f.device()
  const bytes=randomBytes(257*1024)
  const senderIdentity=keys(f.root,'sender')
  const sender=createDirectTransferEngine({identity:senderIdentity,deviceId:a.id,hub:devicePort(f,a),announce:()=>[]})
  await sender.refresh()
  const result=await sender.transfer(b.id,source(bytes))
  assert.deepEqual([result.route,result.status],['hub','relayed'])
  const {objects}=await f.good(b.send('files'))
  const [obj]=objects
  assert.equal(obj.transferId,result.transferId)
  assert.deepEqual(await f.good(c.send('files')),{objects:[]})
  assert.deepEqual(await f.good(f.web('files')),{objects:[]})
  const req={operation:'download',objectId:obj.objectId}
  assert.equal((await c.send('files/ticket',req)).status,404)
  const grant=await f.good(b.send('files/ticket',req))
  const read=await b.send('files/'+obj.objectId,undefined,{'x-shiloh-ticket':grant.ticket})
  assert.deepEqual(Buffer.from(await read.arrayBuffer()),bytes)
  await f.good(b.send('direct',ack('seal',obj)))
  await f.good(b.send('direct',ack('receipt',obj)))
  assert.deepEqual(await f.good(b.send('files')),{objects:[]})
  const tooBig={size:50*1024**2+1,sha256:zero,open:()=>assert.fail()}
  await assert.rejects(sender.transfer(b.id,tooBig),/50 MiB/)
  assert.equal((await a.send('direct',{...fallback(issue(b,bytes)),size:tooBig.size})).status,413)
  assert.equal(db(f).prepare('SELECT count(*) n FROM direct_transfers').get().n,1)
  await f.good(b.send('direct',register(sha('bob'))))
  const observed=sha(new X509Certificate(senderIdentity.cert).raw)
  const abandoned=issue(b,bytes)
  const abandonedGrant=await f.good(a.send('direct',abandoned))
  await f.good(b.send('direct',register(sha('bob'),[])))
  assert.equal((await b.send('direct',{action:'redeem',header:abandonedGrant.header,peerFingerprint:observed})).status,403)
  assert.equal((await f.good(a.send('direct',fallback(abandoned)))).status,'relay')
  await f.good(b.send('direct',register(sha('bob'))))
  const op=issue(b,bytes)
  const {header}=await f.good(a.send('direct',op))
  await f.good(b.send('direct',{action:'redeem',header,peerFingerprint:observed}))
  const pending=await f.good(a.send('direct',fallback(op)))
  assert.equal((await b.send('direct',ack('seal',op))).status,409)
  await b.revoke()
  assert.equal((await a.send('files/'+pending.objectId,bytes,{'x-shiloh-ticket':pending.ticket,'content-type':'application/octet-stream'},'PUT')).status,403)
  await sender.close()
})

test('small text broadcasts reach offline peers without AI history; exact cap counts UTF-8 even with JSON expansion',async t=>{
  const f=await fixture(t),a=await f.device(),b=await f.device()
  const engine=createDirectTransferEngine({identity:keys(f.root,'alice'),deviceId:a.id,hub:devicePort(f,a),announce:()=>[]})
  const text='\u0001'.repeat(256*1024)
  await engine.text(text,'Editor')
  const c=await f.device()
  for(const peer of [b,c]){
    const page=await f.good(peer.send('clipboard',{action:'pull',cursor:0}))
    assert.equal(page.entries[0].text,text)
    assert.equal(page.more,false)
  }
  await assert.rejects(engine.text(text+'a','Editor'),/destination/)
  await assert.rejects(engine.text('approved text','Bitwarden',[b.id]),/blocked/)
  assert.equal((await a.send('clipboard',{action:'publish',entryId:randomUUID(),text:text+'x',sourceApp:'Editor',mode:'manual'})).status,400)
  assert.equal(db(f).prepare('SELECT count(*) n FROM direct_transfers').get().n,0)
  assert.equal(db(f).prepare('SELECT count(*) n FROM working_messages').get().n,0)
})

test('real Hub and mutual TLS transfer above 50 MiB without staging, reuse probes, reject wrong pins and fall back on disconnect',async t=>{
  const f=await fixture(t),a=await f.device(),b=await f.device()
  const identity=keys(f.root,'tls-b'),directory=path.join(f.root,'received')
  const receiver=createDirectTransferEngine({identity,deviceId:b.id,hub:devicePort(f,b),announce:()=>[lan]})
  const listener=await listenDirect({host:'127.0.0.1',port:0,identity,deviceId:b.id,directory,...receiver.receiver})
  const counts={probe:0,file:0},clock={now:0}
  let badPin=false,disconnected=false,lostAck=false
  const sender=createDirectTransferEngine({identity:keys(f.root,'tls-a'),deviceId:a.id,hub:devicePort(f,a),announce:()=>[],
    now:()=>clock.now,network:()=>'test',
    async send(input){
      // Only the route address is remapped. Real Hub grants, pins, content and framing cross the loopback sockets.
      ++counts[input.header.purpose]
      await sendDirect({...input,endpoint:{kind:'lan',host:'127.0.0.1',port:listener.port},
        ...(badPin?{peerFingerprint:zero}:{}),
        ...(disconnected && input.header.purpose==='file'?{stream:(async function*(){yield Buffer.alloc(10);throw Error('lost connection')})()}:{}),
      })
      if(lostAck && input.header.purpose==='file')throw Error('lost final acknowledgement')
    }})
  try{
    await receiver.start()
    await sender.start()
    assert.equal(sender.routes()[0].endpoint.kind,'lan')
    const chunk=randomBytes(64*1024),hash=createHash('sha256')
    const blocks=801
    for(let i=0;i<blocks;i++)hash.update(chunk)
    const file={sha256:hash.digest('hex'),size:chunk.length*blocks,async *open(){for(let i=0;i<blocks;i++)yield chunk}}
    const large=await sender.transfer(b.id,file)
    assert.deepEqual([large.route,large.status],['lan','delivered'])
    const received=path.join(directory,large.transferId+'.bin')
    assert.equal(fs.statSync(received).size,file.size)
    const actual=createHash('sha256')
    for await(const data of fs.createReadStream(received))actual.update(data)
    assert.equal(actual.digest('hex'),file.sha256)
    lostAck=true
    const confirmed=await sender.transfer(b.id,file)
    assert.deepEqual([confirmed.status,confirmed.route],['delivered','direct'])
    assert.equal(fs.statSync(path.join(directory,confirmed.transferId+'.bin')).size,file.size)
    lostAck=false
    await sender.refresh()
    const [sent]=await sender.text('x'.repeat(256*1024+1),'Editor',[b.id])
    assert.equal(fs.statSync(path.join(directory,sent.transferId+'.bin')).size,256*1024+1)
    assert.deepEqual(counts,{probe:2,file:3})
    assert.equal(db(f).prepare("SELECT count(*) n FROM direct_transfers WHERE purpose='file' AND received_at IS NOT NULL AND object_id IS NULL").get().n,3)
    const files=fs.readdirSync(f.root,{recursive:true}).map(String)
    assert.ok(!files.some(p=>p.includes('ephemeral-v2')), 'direct data must not initialize the Hub staging store')
    const message=source(randomBytes(4096))
    clock.now+=90001
    await sender.transfer(b.id,message)
    assert.equal(counts.probe,3)
    await sender.networkChanged()
    assert.equal(counts.probe,4)
    badPin=true
    await assert.rejects(sender.transfer(b.id,message),DirectPeerPinError)
    assert.equal(db(f).prepare("SELECT count(*) n FROM direct_transfers WHERE object_id IS NOT NULL").get().n,0)
    badPin=false
    disconnected=true
    const fallback=await sender.transfer(b.id,message)
    assert.equal(fallback.status,'relayed')
    assert.equal((await f.good(b.send('files'))).objects[0].transferId,fallback.transferId)
    assert.equal(fs.existsSync(path.join(directory,fallback.transferId+'.bin')),false)
  }finally{await listener.close();await Promise.allSettled([receiver.close(),sender.close()])}
})

test('priority race prefers LAN, fresh cache avoids a probe, failed cached dial re-races and a stalled route has one bounded wait',async t=>{
  const f=await fixture(t),a=await f.device(),b=await f.device()
  await f.good(b.send('direct',register(sha('bob'),[pub,mesh,lan],true)))
  let state='fresh',probes=0,attempts=0
  const sender=createDirectTransferEngine({identity:keys(f.root,'probe-a'),deviceId:a.id,hub:devicePort(f,a),announce:()=>[],
    publicEnabled:true,network:()=>'a',async send(input){
      if(input.header.purpose==='file'){
        attempts++
        if(attempts===1)throw Error('offline')
        throw Error('disconnected')
      }
      ++probes
      if(state==='stalled')await delay(5000,undefined,{signal:input.signal})
      if(state==='lan-down' && input.endpoint.kind==='lan')throw Error('unreachable')
      if(input.endpoint.kind==='lan')await delay(40)
    }})
  try{
    await sender.start()
    assert.equal(sender.routes()[0].endpoint.kind,'lan')
    const initialProbes=probes
    assert.ok(initialProbes>=1 && initialProbes<=3)
    state='lan-down'
    const bytes=randomBytes(4096)
    const result=await sender.transfer(b.id,source(bytes))
    assert.equal(result.status,'relayed')
    assert.equal(attempts,2)
    assert.equal(probes,initialProbes+3)
    state='stalled'
    const start=performance.now()
    const next=await sender.transfer(b.id,source(bytes))
    const elapsed=performance.now()-start
    assert.equal(next.status,'relayed')
    assert.ok(elapsed>=1500 && elapsed<3500,'elapsed '+elapsed)
    assert.equal(probes,initialProbes+6)
    assert.equal(attempts,2)
  }finally{await sender.close()}
})
