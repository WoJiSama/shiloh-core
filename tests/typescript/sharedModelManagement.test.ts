import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import path from 'node:path'
import test from 'node:test'
import { initializeStandardHost, openStandardHost, readStandardConfig } from '../../apps/server/bootstrap/standaloneStandardHost.js'
import { ScopedDocuments } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'

test('standard owner manages public endpoints atomically across live views, probes, restart and removal', {timeout: 45_000}, async t => {
  const dir = await mkdtemp(path.join(process.env.SHILOH_TEST_PRIVATE_ROOT ?? process.cwd(), '.build-shared-pool-'))
  const file = path.join(dir, 'config', 'agent-config.sqlite')
  const keys = [randomUUID(), randomUUID()]
  const calls: string[] = []
  let inspection: (() => void) | undefined
  let release: (() => void) | undefined
  const provider = createServer(async (req, res) => {
    req.resume()
    calls.push(req.headers.authorization ?? '')
    res.setHeader('content-type', 'application/json')
    if (req.url === '/v1/models') {
      if (inspection) {
        inspection()
        await new Promise<void>(resolve => { release = resolve })
      }
      res.end(JSON.stringify({data: [{id:'demo'}]}))
    } else if (req.url === '/v1/chat/completions') {
      res.end(JSON.stringify({choices:[{message:{content:'accepted'}}]}))
    } else res.writeHead(404).end()
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const address = provider.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1'
  initializeStandardHost(file)
  const { identity } = readStandardConfig(file, {})
  const start = () => {
    const config = readStandardConfig(file, { SHILOH_SHARED_MODEL_LOOPBACK_PORTS: String(address.port) })
    return openStandardHost({...config, console:{...config.console,port:0}},
      {signal:new AbortController().signal,onLost:()=>assert.fail('lost host')})
  }
  let host = await start()
  t.after(async () => {
    release?.()
    provider.closeAllConnections()
    provider.close()
    await host.close()
    await rm(dir, {recursive:true,force:true,maxRetries:5})
  })
  const password = randomUUID()
  const send = async (route: string, cookie: string, input?: object) => {
    const origin = 'http://127.0.0.1:' + host.address!.port
    return fetch(origin + '/api/' + route, {
      headers: {origin, cookie, 'content-type':'application/json'}, signal: AbortSignal.timeout(10_000),
      ...(input ? {method:'POST', body:JSON.stringify(input)} : {}),
    })
  }
  const session = async (action: string, username: string, code?: string) => {
    const res = await send('auth/' + action, '', {username,password,code})
    assert.equal(res.status, 200)
    return res.headers.get('set-cookie')!.split(';')[0]!
  }
  let owner = await session('setup', 'SharedOwner')
  const invitation = await (await send('platform/users', owner, {action:'invite'})).json()
  const member = await session('register', 'PoolMember', invitation.code)
  const account = async (body?: object, status = 200, viewer = owner) => {
    const res = await send('platform/accounts', viewer, body)
    const raw = await res.text()
    assert.equal(res.status, status, (body && 'action' in body ? String(body.action) : 'GET') + ' ' + raw.slice(0, 100))
    for (const secret of keys) assert.ok(!raw.includes(secret))
    assert.doesNotMatch(raw, /"sealed"|"credentialRef"|"apiKey"|platform-owner-chat/u)
    return JSON.parse(raw)
  }
  const runtime = host.runtime.platform!
  assert.ok('forUser' in runtime)
  const memberId = (await (await send('auth/state', member)).json()).identity.userId
  const liveMember = await runtime.forUser(memberId)
  const root = await runtime.forUser(identity.ownerUserId)
  const before = await account()
  assert.equal(before.slotCapabilities.length, 12)
  assert.equal(before.management.cliChannels, true)
  assert.deepEqual(before.cliInventory, [])
  assert.equal(before.chatReady, false)
  const create = { action:'slot-save',slot:'model',model:'demo',apiKey:keys[0]!,expectedRevision:0,
    baseUrl,enabled:true,priority:0,weight:1,aliases:['demo-alias'],requestId:randomUUID() }
  const origin = 'http://127.0.0.1:' + host.address!.port
  const forwarded = await fetch(origin + '/api/platform/accounts', {
    method:'POST', headers:{ cookie:owner, 'content-type':'application/json','x-forwarded-proto':'https' },
    body:JSON.stringify(create),
  })
  assert.equal(forwarded.status, 403)
  await forwarded.text()
  await account(create, 403, member)
  await account({action:'add-cli-channel',bindingId:'untrusted',enabled:true,priority:0,weight:1,expectedRevision:0},403,member)
  for (const bad of [{apiKey:'short'}, {apiKey:'bad key bad'}, {slot:'unknown'}, {aliases:['platform-owner-chat']},
    {aliases:['vision']}, {model:keys[0]}, {aliases:[keys[0]]}, {weight:101}, {baseUrl:'https://localhost/v1'},
    {baseUrl:'https://example.com/v1?'}, {baseUrl:'https://user:pass@example.com/'},
    {apiKey:'channels'}, {apiKey:'accountId'}, {baseUrl:'https:///example.com/'}, {baseUrl:'https://example.com:0/v1'},
    {baseUrl:'http://127.0.0.1:1/v1'}, {provider:'custom'}, {credentialRef:'custom'}]) {
    await account({...create,...bad}, 400)
  }
  assert.equal(calls.length, 0)
  const { channelId, revision } = await account(create)
  assert.match(channelId, /^shared-v1:/u)
  assert.equal(revision, 1)
  await account(create, 409)
  const details = await account()
  assert.equal(details.chatReady, true)
  assert.equal(details.channels[0].source, 'web')
  assert.equal(details.channels[0].slot, 'model')
  assert.equal(details.channels[0].canDelete, true)
  assert.equal(details.channels[0].credentialConfigured, true)
  assert.deepEqual(details.endpointRefs, [])
  assert.equal(details.keys.length, 1)
  for (const view of [root.models, liveMember.models, runtime.publicModels]) {
    assert.equal(view.allowsText(keys[0]!), false)
    assert.equal(view.allowsPublicText(keys[0]!), false)
  }
  const projection = await account(undefined, 200, member)
  assert.deepEqual(projection.keys, [])
  assert.deepEqual(projection.endpointRefs, [])
  assert.equal(projection.cliInventory, undefined)
  assert.equal(projection.channels[0].baseUrl, undefined)
  assert.equal(projection.channels[0].canRoute, false)
  assert.equal(projection.chatReady, true)
  assert.equal((await (await send('account-pool',member)).json()).chatReady,true)
  const control = {channelId,expectedRevision:1}
  await account({...control,action:'toggle-channel',enabled:false},403,member)
  await account({...control,action:'slot-delete'},403,member)
  await account({action:'route',channelId,aliases:{model:'overridden'},priority:1,weight:1},403)
  await account({action:'disable',channelId,keyId:details.keys[0].keyId},403)
  await account({action:'probe',channelId,keyId:details.keys[0].keyId},403)
  await account({action:'slot-delete',channelId:'v8-' + 'a'.repeat(32),expectedRevision:1},400)
  const probe = await account({...control,action:'slot-test'})
  assert.equal(probe.reachable, true)
  assert.equal(probe.modelListed, true)
  assert.equal(probe.revision,1)
  const { apiKey: _, requestId: _id, ...common } = create
  const edit = {...common,...control}
  await account({...edit,baseUrl:baseUrl+'/changed'},400)
  await account({...edit,slot:'vision'},400)
  const stateBefore = await runtime.pool.snapshot(runtime.rootAuth.rootScope)
  const docs = new ScopedDocuments(runtime.db, runtime.rootAuth.rootScope)
  const stored = () => docs.read('shared-model-pool','channels')
  const first = await stored()
  assert.ok(first)
  assert.ok(!JSON.stringify(first).includes(keys[0]!))
  // Abort after the channel and key writes, before the document CAS.
  await runtime.db.execute("CREATE TRIGGER reject_shared_change BEFORE UPDATE ON platform_documents " +
    "WHEN NEW.document_kind='shared-model-pool' BEGIN SELECT RAISE(ABORT,'test rollback'); END")
  await account({...edit,apiKey:keys[1],priority:9},500)
  await runtime.db.execute('DROP TRIGGER reject_shared_change')
  assert.deepEqual(await stored(), first)
  assert.deepEqual(await runtime.pool.snapshot(runtime.rootAuth.rootScope),stateBefore)
  assert.equal(await liveMember.models.chat('check',new AbortController().signal),'accepted')
  assert.equal(calls.at(-1), 'Bearer ' + keys[0])
  const attempts = await Promise.all([1,2].map(priority => send('platform/accounts',owner,{...edit,priority})))
  assert.deepEqual(attempts.map(r => r.status).sort(),[200,409])
  await Promise.all(attempts.map(r => r.text()))
  assert.equal((await account()).channels[0].revision,2)
  assert.equal((await stored())!.revision,2)
  const entered = new Promise<void>(resolve => { inspection = resolve })
  const oldProbe = account({...control,action:'slot-test',expectedRevision:2},409)
  await entered
  assert.equal((await account({...edit,apiKey:keys[1],expectedRevision:2})).revision,3)
  release?.()
  inspection = undefined
  await oldProbe
  assert.equal((await account()).keys[0].latencyMs,0)
  assert.equal(await liveMember.models.chat('new key',new AbortController().signal),'accepted')
  assert.equal(calls.at(-1), 'Bearer ' + keys[1])
  assert.equal(runtime.publicModels.allowsText(keys[1]!),false)
  const toggle = {action:'toggle-channel',channelId}
  await account({...toggle,enabled:false,expectedRevision:3})
  assert.equal((await account(undefined,200,member)).chatReady,false)
  assert.equal((await account({action:'slot-test',channelId,expectedRevision:4})).reachable,true)
  assert.equal((await account()).chatReady,false)
  await account({...toggle,enabled:true,expectedRevision:4})
  const rerank = await account({...create,slot:'semanticMemory.rerank',requestId:randomUUID()})
  await account({...create,slot:'semanticMemory.rerank',requestId:randomUUID()},409)
  assert.equal((await account()).slotCapabilities.find((s:{slot:string}) => s.slot === 'semanticMemory.rerank').runtimeSupported,false)
  await account({action:'slot-delete',channelId:rerank.channelId,expectedRevision:1})
  await host.close()
  host = await start()
  owner = await session('login','SharedOwner')
  const restored = await account()
  assert.equal(restored.chatReady,true)
  assert.equal(restored.channels[0].revision,5)
  await account({action:'slot-delete',channelId,expectedRevision:4},409)
  await account({action:'slot-delete',channelId,expectedRevision:5})
  const after = await account()
  assert.deepEqual(after.channels,[])
  assert.deepEqual(after.keys,[])
  assert.equal(after.chatReady,false)
  assert.ok(after.dailyBudgets.public.used >= 2)
  await account({action:'slot-delete',channelId,expectedRevision:5},404)
})
