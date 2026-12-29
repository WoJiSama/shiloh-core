import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { existsSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import path from 'node:path'
import { initializeStandardHost, openStandardHost, readStandardConfig } from './bootstrap/standaloneStandardHost.js'

assert.equal(existsSync('plugins/channel-qq'),false)
const file = path.resolve('config/agent-config.sqlite')
initializeStandardHost(file)
const token = randomUUID()
const config = readStandardConfig(file,{ SHILOH_MCP_SMOKE: token })
config.console = { ...config.console, tokenEnv: 'SHILOH_MCP_SMOKE', port: 0 }
const stop = new AbortController()
const host = await openStandardHost(config,{signal:stop.signal,onLost:()=>stop.abort()})
try {
  const origin = 'http://127.0.0.1:' + host.address.port
  const request = (route,body,cookie) => fetch(origin+'/api/'+route,{
    signal:AbortSignal.timeout(4000),method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
    headers:{origin,'content-type':'application/json',...(cookie?{cookie}:{})},
  })
  assert.equal((await request('workflows')).status,401)
  const setup=await request('auth/setup',{username:'smoke-owner',password:randomUUID()})
  assert.equal(setup.status,200)
  const cookie=setup.headers.get('set-cookie').split(';')[0]
  const call=async(route,body)=>{
    const response=await request(route,body,cookie)
    assert.equal(response.status,200,route)
    return response.json()
  }
  assert.equal((await call('host/readiness')).ready,true)
  const {capabilities} = await call('workspace')
  const installed = capabilities.filter(item=>item.status==='available').map(item=>item.operation).sort()
  assert.equal(new Set(installed).size,installed.length)
  for (const name of ['workflows.list','workflows.trigger','workflows.run','platform.accounts.read',
    'platform.accounts.update','jarvis.sessions.read','persona.read','persona.write','tasks.list','nodes.list']) {
    assert.ok(installed.includes(name),name)
  }
  for (const route of ['workspace','task-center','account-pool','device-nodes','enrollment','jarvis/memories','bindings','persona/library']) {
    assert.equal((await fetch(origin + '/api/' + route, { headers: { 'x-console-token': token } })).status, 403, route)
  }
  for (const headers of [{origin: 'https://other.invalid'}, {authorization:'Bearer unsupported'}, {'x-console-token':token}]) {
    assert.equal((await fetch(origin + '/api/device-nodes',{headers:{cookie, ...headers}})).status,403)
  }
  const enroll = (body, headers={}) => fetch(origin+'/device/v2/enroll',{method:'POST',signal:AbortSignal.timeout(4000),
    headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)})
  assert.equal((await enroll({})).status,400)
  const {bootstrap} = await call('enrollment/invite',{kind:'Desktop',preauthorizeLinux:false})
  assert.equal(bootstrap.hub,origin)
  const deviceKey = randomBytes(32).toString('base64url')
  const claim = {invitationId:bootstrap.invitationId, secret:bootstrap.secret, platform:'windows', name:'Test PC',
    tokenSha256:createHash('sha256').update(deviceKey).digest('hex')}
  for (const headers of [{origin},{cookie},{'x-forwarded-for':'127.0.0.1'}]) assert.equal((await enroll(claim,headers)).status,403)
  const attempts = await Promise.all([enroll(claim),enroll(claim)])
  assert.deepEqual(attempts.map(x=>x.status).sort(),[200,403])
  const {deviceId,status:deviceStatus,verificationCode} = await attempts.find(r=>r.ok).json()
  assert.equal(deviceStatus,'pending')
  const statusOf = async () => {
    const response = await fetch(origin+'/device/v2/enrollment-status',{method:'POST',signal:AbortSignal.timeout(4000),
      headers:{authorization:'Bearer '+deviceKey,'content-type':'application/json'},body:JSON.stringify({deviceId})})
    assert.equal(response.status,200)
    return (await response.json()).status
  }
  assert.equal(await statusOf(),'pending')
  const snapshot = await call('enrollment')
  assert.equal(snapshot.devices[0].verificationCode,verificationCode)
  for (const value of [claim.tokenSha256,deviceKey,claim.secret]) assert(!JSON.stringify(snapshot).includes(value))
  const decision = {deviceId,decision:'approve',verificationCode}
  assert.equal((await request('enrollment/decision',{...decision,verificationCode:'xxxxxx'},cookie)).status,409)
  await call('enrollment/decision',decision)
  assert.equal((await request('enrollment/decision',decision,cookie)).status,409)
  assert.equal(await statusOf(),'approved')
  const socket = new WebSocket(origin.replace('http:','ws:')+'/ws/devices/v2')
  try {
    const event = name => once(socket,name,{signal:AbortSignal.timeout(4500)})
    await event('open')
    const greeting = event('message')
    socket.send(JSON.stringify({type:'hello',deviceId,token:deviceKey,versions:[2],
      capabilities:['device.status','cli.turn.v1','cli.workflow.v1'].map(id=>({id,riskTier:'L0_READ'}))}))
    assert.deepEqual(JSON.parse((await greeting)[0]).capabilities.map(cap=>cap.id),['device.status'])
    assert.equal((await call('enrollment')).devices[0].online,true)
    const closed = event('close')
    await call('enrollment/decision',{deviceId,decision:'revoke'})
    await closed
    assert.equal(await statusOf(),'revoked')
    assert.equal((await call('enrollment')).devices[0].online,false)
  } finally { socket.terminate() }
  for (const endpoint of ['workspace','jarvis/sessions','jarvis/devices','platform/accounts','jarvis/memories',
    'jarvis/open-loops','jarvis/journal','jarvis/inner-life','jarvis/approvals','task-center','workspace-sessions',
    'account-pool','device-nodes','enrollment']) await call(endpoint)
  const {templates}=await call('workflows')
  const library = await call('persona/library')
  const saveRole = () => fetch(origin + '/api/persona/library', {
    method:'PUT', headers:{ origin, cookie, 'content-type':'application/json' },
    body:JSON.stringify({revision:library.revision, personas:[{id:'reviewer',name:'Reviewer',tone:'Concise'}]}),
  })
  assert.equal((await saveRole()).status,200)
  assert.equal((await saveRole()).status,409)
  assert.equal((await call('jarvis/personas')).personas.find(role => role.id==='reviewer').name,'Reviewer')
  assert.equal(templates.length,4)
  const graph=templates[3]
  await call('workflows/save',{graph,expectedRevision:0})
  const trigger={workflowId:graph.id,requestId:randomUUID()}
  const run=await call('workflows/trigger',trigger)
  const status = await fetch(origin+'/api/workflows/run?runId='+run.id,{headers:{'x-console-token':token}})
  assert.equal(status.status,200)
  assert.deepEqual(Object.keys(await status.json()).sort(), ['id','status','steps','workflowId'])
  assert.equal((await call('workflows/trigger',trigger)).id,run.id)
  assert.equal((await call('workflows/run?runId='+run.id)).workflowId,graph.id)
  // Drive both public tools against the same isolated process and real SQL ledger.
  const book = '合成任务书\r\nDo not change this punctuation.\n'
  writeFileSync('prd.md',book,{flag:'wx',mode:0o600})
  const env = { SHILOH_CONSOLE_URL:origin,SHILOH_CONSOLE_TOKEN:token,SHILOH_APPROVED_WORKSPACE:process.cwd() }
  const client = new Client({name:'isolated-platform',version:'1.0.0'})
  const entry = path.resolve('shiloh-workflow.mjs')
  const transport = new StdioClientTransport({command:process.execPath,args:[entry,'workflow','mcp'],env,stderr:'pipe'})
  const requestId = randomUUID()
  try {
    await client.connect(transport)
    const triggered = await client.callTool({ name:'trigger_workflow', arguments:{workflowId:graph.id,requestId,taskBook:'prd.md'} })
    assert.equal(triggered.structuredContent?.runId,requestId)
    assert(!JSON.stringify(triggered).includes('punctuation'))
    const {stdout} = await promisify(execFile)(process.execPath,
      [entry,'workflow','run',graph.id,'--request-id',requestId,'--task-book','prd.md'],
      {env,encoding:'utf8',windowsHide:true,timeout:4000})
    assert.equal(JSON.parse(stdout).runId,requestId)
    const result = await client.callTool({name:'get_workflow_run',arguments:{runId:requestId}})
    assert.equal(result.structuredContent?.runId,requestId)
    assert(!JSON.stringify(result).includes('punctuation'))
    const ownerView = await call('workflows/run?runId='+requestId)
    assert.equal(ownerView.taskBook.content,book)
    assert.equal(ownerView.taskBook.sha256,createHash('sha256').update(book).digest('hex'))
    const history = await call('workflows/runs?workflowId='+graph.id)
    assert.equal(history.runs.filter(item=>item.id===requestId).length,1)
    writeFileSync('prd.md','A different task.\n')
    const collision = await client.callTool({name:'trigger_workflow',arguments:{workflowId:graph.id,requestId,taskBook:'prd.md'}})
    assert.equal(collision.isError,true)
  } finally { await client.close() }
  assert.ok(!stop.signal.aborted)
  // This lists registered operations only. A matching name does not assert
  // feature parity, or that the handler was exercised by this smoke test.
  console.log(JSON.stringify({standardOperations:installed}))
} finally { await host.close() }
