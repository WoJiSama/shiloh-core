import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'
import { writeHeadlessRelease } from '../scripts/headless-release.mjs'

const { createStandaloneDeviceNodes }=await load('bootstrap/standaloneDeviceNodes.js')
const { createDeviceEnrollment }=await load('bootstrap/deviceEnrollment.js')
const { createStandaloneDeviceV2 }=await load('bootstrap/standaloneDeviceV2.js')
const { createSqliteUnifiedStorage }=await load('modules/storage/infrastructure/sqliteUnifiedStorage.js')
const { createExecutionStore }=await load('modules/storage/infrastructure/sqliteExecutionStore.js')
const { initializeStandardHost,openStandardHost }=await load('bootstrap/standaloneStandardHost.js')
const { readStandaloneAgentConfig }=await load('bootstrap/standaloneAgentConfig.js')
const sha=data=>createHash('sha256').update(data)
const scope={tenantId:'tenant',ownerUserId:'owner'}
const identity={...scope,agentId:'main',principalId:'operator',deviceId:'hub'}
function temporary() {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.SHILOH_TEST_PRIVATE_ROOT||'.','.build-r5-ext-')))
  return root
}
function setup(t) {
  const root=temporary(),directory=path.join(root,'data')
  fs.mkdirSync(directory)
  const env={SHILOH_SSH_VAULT_KEY_FILE:path.join(root,'key')}
  fs.writeFileSync(env.SHILOH_SSH_VAULT_KEY_FILE,randomBytes(32),{mode:0o600})
  const storage=createSqliteUnifiedStorage({filename:path.join(directory,'state.sqlite'),afterGlobalErasure(){service.purgePending()}})
  const db=storage.database,executions=createExecutionStore(db)
  const controller=new AbortController()
  let reply=async()=>({status:'succeeded'}), time=Date.now()
  const now=()=>time
  const calls=[]
  const enrollment=createDeviceEnrollment({...scope,deviceId:'hub',env,now,database:db,
    online:()=>v2.getConnectedDeviceIds(),disconnect:id=>v2.revokeDevice(id)})
  const v2=createStandaloneDeviceV2({...scope,database:db,registry:{get(){return undefined}},enrollment,now,v1Path:'/ws/devices'})
  const service=createStandaloneDeviceNodes({db,identity,directory,env,signal:controller.signal,now,enrollment,executions,
    allowsText:text=>!text.includes('FORBIDDEN'),negotiated:v2.negotiatedCapabilities,
    async transport(target,key,op,signal){calls.push({key,kind:op.kind});return reply(target,key,op,signal)}})
  t.after(async()=>{controller.abort();await service.idle();await v2.close();await storage.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:6})})
  const keypair=generateKeyPairSync('ed25519')
  const privateKey=keypair.privateKey.export({type:'pkcs8',format:'pem'})
  function endpoint(host) {
    const blob=Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020','hex'),randomBytes(32)])
    return {user:'sshuser',host,port:22,hostKey:'ssh-ed25519 '+blob.toString('base64'),fingerprint:'SHA256:'+sha(blob).digest('base64').slice(0,-1)}
  }
  const target={...endpoint('managed.example'),jump:endpoint('gateway.example')}
  const registration={action:'add',privateKey,name:'dev',confirmed:true,target}
  async function send(body) {
    const s=service.services.find(x=>x.operation===(body?'nodes.action':'nodes.list'))
    return (await s.handle({body:body??{}},{principal:{id:'owner'},signal:controller.signal,ensureCurrent(){controller.signal.throwIfAborted()}})).value
  }
  const node=async()=>(await send()).nodes[0]
  async function request(operation,args={}) {
    const {deviceId}=await node()
    await send({action:'request',deviceId,operation,...args})
    const {approvalId,taskId}=(await node()).pending
    return {action:'approve',deviceId,approvalId,taskId}
  }
  return {service,directory,storage,db,root,env,executions,v2,enrollment,calls,node,send,request,registration,
    respond:fn=>{reply=fn},advance:n=>{time+=n}}
}

test('owner-only SSH inventory never returns a login or grants desktop capabilities; vault tamper and stale approvals fail closed',async t=>{
  const f=setup(t)
  const {registration:r,send,node,request,calls}=f
  await assert.rejects(send({...r,confirmed:false}))
  await assert.rejects(send({...r,target:{...r.target,fingerprint:r.target.jump.fingerprint}}))
  await assert.rejects(send({...r,target:{...r.target,jump:{...r.target.jump,hostKey:''}}}))
  const {deviceId}=await send(r)
  const record=await node()
  assert.equal(record.transport,'ssh')
  assert.deepEqual(record.capabilities.map(c=>c.id).sort(),['exec','repo_diff','sftp_file_read','sftp_file_write'])
  assert.ok(record.capabilities.every(c=>c.riskTier==='L2_CONFIRM_REQUIRED'))
  const file=path.join(f.directory,'ssh-private-v1',deviceId+'.sealed')
  const sealed=fs.readFileSync(file)
  for(const secret of [r.privateKey,r.target.host,r.target.jump.host,r.target.user]){
    assert.ok(!sealed.includes(secret))
    assert.ok(!JSON.stringify(record).includes(secret))
    assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM ssh_nodes').all()).includes(secret))
  }
  await assert.rejects(send({action:'exec',deviceId}))
  await assert.rejects(request('exec',{command:'uname'}))
  await assert.rejects(request('sftp_file_read',{path:'../outside'}))
  await assert.rejects(request('sftp_file_write',{path:'credentials.json',content:'no'}))
  const approval=await request('exec')
  await assert.rejects(send({...approval,taskId:'other'}))
  assert.equal(calls.length,0)
  f.advance(310000)
  await assert.rejects(send(approval))
  const fresh=await request('exec')
  f.respond(async (target,key)=>{
    assert.equal(target.jump.host,r.target.jump.host)
    assert.equal(key.toString(),r.privateKey)
    return {status:'succeeded',output:r.privateKey}
  })
  assert.deepEqual(await send(fresh),{status:'succeeded'})
  assert.equal(calls.length,1)
  assert.ok(calls[0].key.every(byte=>byte===0))
  await assert.rejects(send(fresh))
  sealed[sealed.length-1]^=1
  fs.writeFileSync(file,sealed)
  await assert.rejects(send({action:'status',deviceId}))
  assert.equal(calls.length,1)
  await send({action:'erase',deviceId})
  assert.equal(fs.existsSync(file),false)
  assert.equal((await send()).nodes.length,0)
  assert.equal(f.db.prepare("SELECT count(*) n FROM ssh_audit WHERE action='key_erased'").get().n,1)
})

test('SSH disconnect freezes an approved write; only matching readback appends a reconciliation receipt',async t=>{
  const f=setup(t)
  const {deviceId}=await f.send(f.registration)
  const approval=await f.request('sftp_file_write',{path:'notes.txt',content:'bound'})
  f.respond(async()=>{throw Error('private diagnostic')})
  assert.equal((await f.send(approval)).status,'unknown')
  const {unknown}=await f.node()
  await assert.rejects(f.request('exec'))
  const check={action:'reconcile',deviceId,executionId:unknown.executionId,taskId:approval.taskId}
  f.respond(async()=>({status:'succeeded',output:'wrong'}))
  assert.equal((await f.send(check)).status,'unknown')
  f.respond(async()=>({status:'succeeded',output:'bound'}))
  assert.equal((await f.send(check)).status,'succeeded')
  assert.deepEqual(f.calls.map(c=>c.kind),['sftp_file_write','sftp_file_read','sftp_file_read'])
  assert.deepEqual(f.executions.listReceipts({...scope,executionId:unknown.executionId}).map(row=>row.source),['device','read_only'])
  await f.storage.redactSubject({agentId:'main',subjectId:'owner',now:Date.now()})
  assert.deepEqual(fs.readdirSync(path.join(f.directory,'ssh-private-v1')),[])
  await assert.rejects(f.send({action:'status',deviceId}))
})

test('emergency retirement deletes credentials without changing an uncertain execution',async t=>{
  const f=setup(t)
  const {deviceId}=await f.send(f.registration)
  f.respond(async()=>({status:'unknown'}))
  await f.send(await f.request('exec'))
  const {executionId}=(await f.node()).unknown
  await assert.rejects(f.send({action:'retire-unknown',deviceId,executionId:'other'}))
  await f.send({action:'retire-unknown',deviceId,executionId})
  assert.equal(f.executions.getExecution({...scope,executionId}).status,'unknown')
  assert.deepEqual(fs.readdirSync(path.join(f.directory,'ssh-private-v1')),[])
  assert.equal((await f.send()).nodes.length,0)
})

test('verified immutable upgrade binds the existing logical ID; key handover requires the exact live WS v2 identity',async t=>{
  const f=setup(t)
  const {deviceId}=await f.send(f.registration)
  const server=createServer()
  f.v2.attachToHttpServer(server)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  f.enrollment.bind('127.0.0.1',server.address().port)
  await assert.rejects(f.request('upgrade'))
  const key=generateKeyPairSync('ed25519')
  const directory=path.join(f.root,'release')
  const publicKey=key.publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('base64')
  const commit='d'.repeat(40),version='1.0.0',source='local/shiloh'
  const manifest=writeHeadlessRelease({directory,publicKey,commit,version,source,privateKey:key.privateKey.export({type:'pkcs8',format:'pem'})})
  Object.assign(f.env,{SHILOH_HEADLESS_RELEASE_DIR:directory,SHILOH_HEADLESS_RELEASE_COMMIT:commit,SHILOH_HEADLESS_RELEASE_SOURCE:source,
    SHILOH_HEADLESS_RELEASE_VERSION:version,SHILOH_HEADLESS_RELEASE_PUBLIC_KEY:publicKey})
  const approval=await f.request('upgrade')
  f.env.SHILOH_HEADLESS_RELEASE_VERSION='2.0.0'
  await assert.rejects(f.send(approval))
  f.env.SHILOH_HEADLESS_RELEASE_VERSION=version
  assert.equal(f.calls.length,0)
  let invite
  f.respond(async(_target,_key,op)=>{
    assert.equal(op.kind,'install')
    assert.equal(sha(op.artifact).digest('hex'),manifest.sha256)
    invite=JSON.parse(Buffer.from(op.bundle,'base64url'))
    return {status:'succeeded'}
  })
  assert.equal((await f.send(approval)).status,'unknown')
  const erase={action:'erase',deviceId}
  await assert.rejects(f.send(erase))
  const token=randomBytes(32).toString('base64url')
  const body={invitationId:invite.invitationId,secret:invite.secret,platform:'linux',name:'dev-node',tokenSha256:sha(token).digest('hex')}
  const req={socket:{remoteAddress:'127.0.0.1',localAddress:'127.0.0.1'},headers:{host:'localhost'}}
  const claim=()=>f.enrollment.receive('/device/v2/enroll',req,body)
  assert.equal(claim().deviceId,deviceId)
  assert.throws(claim)
  assert.equal(f.enrollment.allows(deviceId,'clipboard.sync'),false)
  assert.equal(f.enrollment.allows(deviceId,'transfer'),false)
  const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/ws/devices/v2')
  t.after(()=>ws.terminate())
  await once(ws,'open')
  const hello=once(ws,'message')
  ws.send(JSON.stringify({type:'hello',versions:[2],deviceId,token,capabilities:['task.receipt','device.status','cli.resume'].map(id=>({id,riskTier:'L0_READ'}))}))
  assert.equal(JSON.parse(String((await hello)[0])).capabilities.length,2)
  const {unknown,upgrade}=await f.node()
  assert.equal(upgrade,'online')
  await f.send({action:'reconcile',deviceId,taskId:approval.taskId,executionId:unknown.executionId})
  assert.equal((await f.send(erase)).status,'headless-daemon')
  const node=await f.node()
  assert.equal(node.transport,'headless-daemon')
  assert.equal(node.online,true)
  assert.equal(node.deviceId,deviceId)
  assert.deepEqual(fs.readdirSync(path.join(f.directory,'ssh-private-v1')),[])
  await assert.rejects(f.send({deviceId,action:'status'}))
  assert.deepEqual(f.calls.map(c=>c.kind),['install'])
})

test('real standard Hub requires authenticated owner and secure origin for device list and key import',async t=>{
  const root=temporary(),file=path.join(root,'agent-config.sqlite')
  initializeStandardHost(file)
  const config=readStandaloneAgentConfig(file,{})
  config.console={...config.console,port:0}
  const host=await openStandardHost(config, { hostMode: 'compat', signal:new AbortController().signal,onLost(){}})
  t.after(async()=>{await host.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:6})})
  const url='http://127.0.0.1:'+host.address.port
  const get=options=>fetch(url+'/api/device-nodes',options)
  assert.equal((await get()).status,401)
  const auth=await fetch(url+'/api/auth/setup',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({username:'operator',password:'test-fixture-only-pass'})})
  const cookie=auth.headers.get('set-cookie').split(';')[0]
  const result=await get({headers:{cookie}})
  assert.equal(result.status,200)
  assert.deepEqual((await result.json()).nodes,[])
  assert.equal((await get({headers:{cookie,'x-forwarded-proto':'https'}})).status,403)
  const response=await fetch(url+'/api/device-nodes/action',{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify({action:'exec'})})
  assert.equal(response.status,409)
})
