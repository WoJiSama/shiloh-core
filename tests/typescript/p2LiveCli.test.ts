import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneDeviceV2 } from '../../apps/server/bootstrap/standaloneDeviceV2.js'
import { createStandaloneWorkDispatcher } from '../../apps/server/bootstrap/standaloneWorkDispatcher.js'
import type { CliTurnOffer, DeviceProtocolV2Frame } from '../../packages/core/contracts/deviceProtocolV2.js'
import { parseDeviceProtocolV2Frame } from '../../packages/core/control-plane/devices/domain/deviceProtocolV2.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { createExecutionStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const firstPrompt = 'fixture-query-a4df8941'
const followUp = 'fixture-follow-up-d2aa350f'
const sentinel = 'fixture-stdout-29b782d1'
const blocked = 'redacted-fragment-97acd011'
const deviceToken = 'fixture-device-token-670951c6'
const consoleToken = 'fixture-console-token-69ba8c23'

test('offline remote CLI leases, one-use briefings, watch replay and interruption settle in SQLite', {timeout: 20_000}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(),'shiloh-live-fixture-'))
  const db = openUnifiedSqliteDatabase({filename:path.join(directory,'hub.sqlite')})
  applyUnifiedSqliteMigrations(db)
  const scope = {tenantId:'tenant',ownerUserId:'owner'}
  const identity = {...scope,agentId:'agent',principalId:'principal',deviceId:'hub'}
  const key = {deviceId:'desktop',profileId:'profile',workspaceId:'work',sessionId:randomUUID(),provider:'codex'} as const
  const executions = createExecutionStore(db)
  const lifetime = new AbortController()
  const now = Date.now
  const errors: string[] = []
  const clients = new Set<WebSocket>()
  const children = new Set<ReturnType<typeof spawn>>()
  const allowsText = (value: string) => ![consoleToken,deviceToken].some(token=>value.includes(token))
  const enrollment = {
    secure: (req: import('node:http').IncomingMessage) => req.socket.remoteAddress === '127.0.0.1' &&
      /^127\.0\.0\.1:\d+$/u.test(req.headers.host ?? '') && !req.headers['x-forwarded-proto'],
    allows: (id: string) => id === key.deviceId,
    authenticate: (id: string, token: string) => id === key.deviceId && token === deviceToken,
    bind() {},
    receive() { return {} },
  }
  const hub = createStandaloneDeviceV2({...scope,database:db,v1Path:'/ws/devices/v1',now,enrollment,allowsText,
    registry:{listActive:()=>[],get:()=>null,upsert(){},updateLastSeen(){},markRevoked:()=>false}})
  const jobs = createStandaloneWorkDispatcher({db,identity,executions,now,signal:lifetime.signal,allowsText,env:{},
    liveDevice:hub,send:hub.sendJob,allowed:enrollment.allows,online:id=>hub.getConnectedDeviceIds().includes(id)})
  let watchAccess = true
  const consoleApp = createStandaloneAgentConsole({
    host:'127.0.0.1',port:0,frontendDir:directory,services:jobs.services,enrollment,cliBriefing:hub.claimBriefing,
    authority:{signal:lifetime.signal,isCurrent:()=>true},
    bindings:{list:()=>[],resolve:()=>undefined},
    auth:{
      async authenticate({token}) { return token===consoleToken ? {id:identity.principalId,username:'Fixture',via:'token'} : undefined },
      async state() { return {hasUser:true,username:null,tokenWorks:false,via:null} },
      async authorize(_principal,operation) { return operation==='tasks.watch' && !watchAccess ? 'denied' : 'allowed' },
      async run() { return {} },
      isCurrent:()=>true,
    },
    allowsResponse: value=>allowsText(Buffer.from(value).toString()),
    onRequestFailure: (_status,code)=>errors.push(code),
  })
  t.after(async () => {
    lifetime.abort()
    for (const socket of clients) socket.terminate()
    for (const child of children) child.kill()
    await Promise.all([hub.close(),jobs.close(),consoleApp.close()])
    db.close()
    await rm(directory,{recursive:true,force:true})
  })
  hub.attachToHttpServer(consoleApp.server)
  const address = await consoleApp.listen()
  const base = 'http://127.0.0.1:'+address.port
  const post = (route: string, body: unknown, headers: Record<string,string>) =>
    fetch(base+route,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body),
      signal:AbortSignal.timeout(5000)})
  async function action(body: unknown) {
    const response = await post('/api/task-center/action',body,{'x-console-token':consoleToken})
    assert.equal(response.status,200,await response.clone().text())
    return await response.json()
  }
  async function connect() {
    const socket = new WebSocket(base.replace('http:','ws:')+'/ws/devices/v2')
    clients.add(socket)
    await once(socket,'open')
    const incoming = on(socket,'message',{signal:AbortSignal.timeout(10_000)})
    const send = (frame: DeviceProtocolV2Frame) => socket.send(JSON.stringify(frame))
    async function next<T extends DeviceProtocolV2Frame['type']>(type: T): Promise<Extract<DeviceProtocolV2Frame,{type:T}>> {
      while (true) {
        const message = await incoming.next()
        assert.ok(!message.done)
        const frame = parseDeviceProtocolV2Frame(String(message.value[0]))
        if (frame.type===type) return frame as Extract<DeviceProtocolV2Frame,{type:T}>
      }
    }
    send({type:'hello',versions:[2],deviceId:key.deviceId,token:deviceToken,capabilities:[
      {id:'task.receipt',riskTier:'L0_READ'},
      ...['cli.turn.v1','cli.interrupt.v1','session.watch.v1','session.live.v1'].map(id=>({id,riskTier:'L2_CONFIRM_REQUIRED' as const})),
    ]})
    assert.equal((await next('welcome')).capabilities.length,5)
    return {socket,next,send}
  }
  async function watch(id: string, cursor?: {watchId:string;epoch:number;seq:number}) {
    const query = new URLSearchParams({executionId:id})
    if (cursor) for (const name of ['watchId','epoch','seq'] as const) query.set(name,String(cursor[name]))
    const stop = new AbortController()
    const response = await fetch(base+'/api/task-center/watch?'+query,{headers:{'x-console-token':consoleToken},
      signal:AbortSignal.any([stop.signal,AbortSignal.timeout(8000)])})
    assert.equal(response.status,200)
    assert.match(response.headers.get('cache-control')!,/no-store/u)
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    async function next() {
      while (!buffer.includes('\n\n')) {
        const data = await reader.read()
        if (data.done) return null
        buffer += data.value
      }
      const end = buffer.indexOf('\n\n')
      const [name,data] = buffer.slice(0,end).split('\n')
      buffer = buffer.slice(end+2)
      return {name:name!.slice(7),data:JSON.parse(data!.slice(6))}
    }
    return {next,close:()=>stop.abort()}
  }
  const claim = (offer: CliTurnOffer, token = deviceToken) =>
    post('/device/v2/cli-briefing',{deviceId:key.deviceId,briefingId:offer.briefingId},{authorization:'Bearer '+token})
  async function submit(device: Awaited<ReturnType<typeof connect>>, prompt: string) {
    const {taskId,approvalId} = await action({action:'submit',key,capability:'cli.turn',prompt})
    const {executionId} = await action({action:'approve',taskId,approvalId})
    const offer = await device.next('cli_turn_offer')
    assert.equal(typeof taskId,'string')
    assert.equal(offer.executionId,executionId)
    assert.equal(offer.briefingSha256,hash(prompt))
    assert.ok(!JSON.stringify(offer).includes(prompt))
    assert.equal((await claim(offer,'wrong-device-token')).status,401)
    const response = await claim(offer)
    assert.equal(response.status,200)
    assert.deepEqual(await response.json(),{prompt})
    assert.equal((await claim(offer)).status,403)
    return {taskId,offer}
  }
  function localCli(prompt: string) {
    const worker = spawn(process.execPath,['-e',`
      const rl = require('node:readline').createInterface({input:process.stdin});
      rl.once('line',prompt=>{
        if (prompt === ${JSON.stringify(firstPrompt)}) {
          console.log(JSON.stringify({kind:'output',text:${JSON.stringify(sentinel)}}));
          console.log(JSON.stringify({kind:'output',text:'api_'}));
          console.log(JSON.stringify({kind:'output',text:'key='+${JSON.stringify(blocked)}}));
          for (let i=0;i<42;i++) console.log(JSON.stringify({kind:'output',text:'fixture-line-'+i}));
          console.log(JSON.stringify({kind:'question',text:'Proceed with the next choice?'}));
        } else if (prompt === ${JSON.stringify(followUp)}) {
          console.log(JSON.stringify({kind:'output',text:'follow-up started'}));
        } else process.exit(1);
        setInterval(()=>{},1000);
      });
    `],{stdio:['pipe','pipe','pipe'],windowsHide:true})
    children.add(worker)
    worker.once('exit',()=>children.delete(worker))
    worker.stderr.on('data',chunk=>errors.push(String(chunk)))
    worker.stdin.end(prompt+'\n')
    return worker
  }
  async function settle(device: Awaited<ReturnType<typeof connect>>, offer: CliTurnOffer, status: 'succeeded'|'failed') {
    device.send({type:'receipt',executionId:offer.executionId,leaseGeneration:offer.leaseGeneration,
      status,evidenceSha256:hash(status)})
    assert.equal((await device.next('receipt_ack')).disposition,'accepted')
  }

  await action({action:'grant',key,content:true,model:true,expiresAt:now()+600_000})
  const initial = await connect()
  const first = await submit(initial,firstPrompt)
  const watchA = await watch(first.offer.executionId)
  const initialCursor = (await watchA.next())!.data
  const started = await initial.next('watch_start')
  assert.equal(started.watchId,initialCursor.watchId)
  let remaining = (await initial.next('live_credit')).credits
  const worker = localCli(firstPrompt)
  let wire = ''
  for await (const chunk of worker.stdout!) {
    wire += String(chunk)
    if (wire.includes('Proceed with the next choice?')) break
  }
  const records = wire.trimEnd().split('\n').map(line=>JSON.parse(line))
  assert.equal(records.length,46)
  for (let seq=0;seq<records.length;seq++) {
    if (remaining===0) remaining += (await initial.next('live_credit')).credits
    remaining--
    initial.send({type:'cli_live',executionId:first.offer.executionId,leaseGeneration:first.offer.leaseGeneration,seq,...records[seq]})
  }
  const firstExit = once(worker,'exit')
  worker.kill()
  await firstExit
  await settle(initial,first.offer,'succeeded')
  const restored = await watch(first.offer.executionId,initialCursor)
  await restored.next()
  const gap = await restored.next()
  assert.equal(gap?.name,'live_gap')
  assert.ok(gap.data.to >= 3)
  let gotQuestion = false
  for (let event = await restored.next(); event && event.name !== 'live_end'; event = await restored.next()) {
    assert.ok(!JSON.stringify(event).includes(blocked))
    if (event.data.kind==='question') gotQuestion = true
  }
  assert.equal(gotQuestion,true)
  watchA.close()
  initial.socket.close()
  const reconnected = await connect()
  const second = await submit(reconnected,followUp)
  const watchB = await watch(second.offer.executionId)
  await watchB.next()
  await reconnected.next('watch_start')
  await reconnected.next('live_credit')
  const followUpCli = localCli(followUp)
  const [output] = await once(followUpCli.stdout!,'data')
  reconnected.send({type:'cli_live',executionId:second.offer.executionId,leaseGeneration:second.offer.leaseGeneration,
    seq:0,...JSON.parse(String(output))})
  watchAccess = false
  assert.equal(await watchB.next(),null)
  await action({action:'interrupt',taskId:second.taskId})
  const interrupt = await reconnected.next('cli_interrupt')
  const secondExit = once(followUpCli,'exit')
  assert.ok(followUpCli.kill())
  await secondExit
  reconnected.send({...interrupt,type:'cli_interrupt_ack'})
  await settle(reconnected,second.offer,'failed')
  assert.equal(hub.turnState(second.offer.executionId)?.acknowledged,true)
  assert.deepEqual(executions.listReceipts({ ...scope,executionId:second.offer.executionId }).map(r=>r.status),['failed'])
  assert.deepEqual(errors,[])
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM working_messages').get()?.count,0)
  for (const file of await readdir(directory)) {
    const bytes = await readFile(path.join(directory,file))
    for (const value of [firstPrompt,followUp,sentinel,blocked,'follow-up started','fixture-line-40']) {
      assert.equal(bytes.includes(Buffer.from(value)),false,file)
    }
  }
})
