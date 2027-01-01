import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { WebSocket } from 'ws'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { initializeStandardHost, openStandardHost } = await load('bootstrap/standaloneStandardHost.js')
const { readStandaloneAgentConfig } = await load('bootstrap/standaloneAgentConfig.js')
const { enrollmentOrigin, selectEnrollmentOrigin } = await load('bootstrap/deviceEnrollment.js')

test('only a verified origin can be advertised and canonical beats proxy and discovery', () => {
  const server = 'https://hub.invalid'
  for (const x of ['https://user@host.invalid','http://host.invalid','http://127.0.0.1.example','https://example/path','https://a#b','file:///']) {
    assert.throws(() => enrollmentOrigin(x))
  }
  assert.equal(selectEnrollmentOrigin(server, 'https://proxy.invalid','http://localhost'), server)
  assert.equal(selectEnrollmentOrigin('', server, 'http://localhost'), server)
  assert.equal(selectEnrollmentOrigin('', '', 'http://localhost',[server]), 'http://localhost')
  assert.equal(selectEnrollmentOrigin('', '', 'http://insecure.invalid',[server]), server)
  assert.equal(selectEnrollmentOrigin('', '', 'http://insecure.invalid'), undefined)
})

test('Hub owner confirms a fresh desktop, denies replays, revokes live sessions, and scopes Linux pre-authorization', { timeout: 40_000 }, async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.SHILOH_TEST_PRIVATE_ROOT || '.'), '.build-r5-hub-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const file = path.join(root, 'agent-config.sqlite')
  initializeStandardHost(file)
  const config = readStandaloneAgentConfig(file, {})
  config.console = { ...config.console, port: 0 }
  const stopped = new AbortController()
  const host = await openStandardHost(config, { hostMode: 'compat', signal: stopped.signal, onLost: () => stopped.abort() })
  const sockets = []
  try {
    const endpoint = 'http://127.0.0.1:' + host.address.port
    const call = (url, data, headers = {}) => fetch(endpoint + url, {
      signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json', ...headers },
      ...(data !== undefined ? { method: 'POST', body: JSON.stringify(data) } : {}),
    })
    async function good(response) {
      const r = await response
      const body = await r.text()
      assert.equal(r.status, 200, body)
      return JSON.parse(body)
    }
    const setup = await call('/api/auth/setup', { username: 'operator', password: 'test-only-operator-password' })
    const cookie = setup.headers.get('set-cookie').split(';')[0]
    const owner = (url, body) => call('/api/enrollment' + url, body, { cookie })
    const invite = (preauthorizeLinux = false) => good(owner('/invite', { kind: preauthorizeLinux ? 'HostAgent' : 'Desktop', preauthorizeLinux }))
    const tokenFor = () => randomBytes(32).toString('base64url')
    const claim = ({ invitationId, secret }, token, platform = 'windows') => ({
      invitationId, secret, tokenSha256: createHash('sha256').update(token).digest('hex'), platform, name: 'New device',
    })
    async function connect(deviceId, token) {
      const ws = new WebSocket('ws://127.0.0.1:' + host.address.port + '/ws/devices/v2')
      sockets.push(ws)
      await once(ws, 'open')
      ws.send(JSON.stringify({ type: 'hello', versions: [2], deviceId, token,
        capabilities: ['device.status','task.receipt','cli.resume'].map(id => ({ id, riskTier: 'L0_READ' })) }))
      return ws
    }
    assert.equal((await call('/api/enrollment')).status,401)
    const initial = await good(owner(''))
    assert.equal(initial.self.kind,'HubSelfNode')
    assert.equal(initial.endpoint,endpoint)
    assert.deepEqual(initial.devices,[])
    const { bootstrap, deepLink } = await invite()
    assert.deepEqual(JSON.parse(Buffer.from(new URL(deepLink).searchParams.get('bundle'),'base64url')),bootstrap)
    assert.equal(bootstrap.hub,endpoint)
    const token = tokenFor()
    const request = claim(bootstrap, token)
    const enroll = '/device/v2/enroll'
    for (const headers of [{cookie},{origin:endpoint},{'x-forwarded-proto':'https'}]) {
      assert.equal((await call(enroll, request, headers)).status,403)
    }
    assert.equal((await call(enroll, { ...request, secret: tokenFor() })).status,403)
    const responses = await Promise.all([call(enroll,request),call(enroll,request)])
    assert.deepEqual(responses.map(r => r.status).sort(),[200,403])
    const { status, deviceId, verificationCode } = await good(responses.find(r => r.ok))
    assert.equal(status,'pending')
    assert.match(verificationCode,/^\d{6}$/u)
    const check = secret => call('/device/v2/enrollment-status',{deviceId},{authorization:'Bearer ' + secret})
    assert.equal((await check(tokenFor())).status,403)
    const report = (id,secret,extra={})=>call('/device/v2/profiles/report',{
      deviceId:id,provider:'agy',version:'1.2.3',processState:'idle',configState:'managed',...extra,
    },{authorization:'Bearer '+secret})
    assert.equal((await report(deviceId,token)).status,403)
    assert.equal((await good(check(token))).status,'pending')
    assert.equal((await once(await connect(deviceId,token),'close'))[0],4003)
    const pending = await good(owner(''))
    assert.equal(pending.devices[0].verificationCode,verificationCode)
    for(const secret of [token,request.tokenSha256,request.secret]) assert.ok(!JSON.stringify(pending).includes(secret))
    assert.equal((await owner('/decision',{deviceId,decision:'approve',verificationCode:'abcdef'})).status,409)
    await good(owner('/decision',{deviceId,decision:'approve',verificationCode}))
    assert.equal((await good(check(token))).status,'approved')
    assert.deepEqual(await good(report(deviceId,token)),{ok:true,intent:null})
    assert.equal((await report(deviceId,token,{file:'not-permitted'})).status,400)
    assert.equal((await report(deviceId,tokenFor())).status,403)
    const center=await good(call('/api/task-center',undefined,{cookie}))
    assert.equal(center.quota.devices[0].deviceId,deviceId)
    assert.equal(center.quota.devices[0].configState,'managed')
    assert.equal((await once(await connect(deviceId,tokenFor()),'close'))[0],4003)
    const client = await connect(deviceId,token)
    const welcome = JSON.parse((await once(client,'message'))[0])
    assert.equal(welcome.capabilities.find(x => x.id === 'cli.resume').riskTier,'L2_CONFIRM_REQUIRED')
    assert.equal((await good(owner(''))).devices[0].online,true)
    const closed = once(client,'close')
    await good(owner('/decision',{deviceId,decision:'revoke'}))
    await closed
    assert.equal((await good(check(token))).status,'revoked')
    assert.equal((await report(deviceId,token)).status,403)
    assert.deepEqual((await good(call('/api/task-center',undefined,{cookie}))).quota.devices,[])
    assert.equal((await once(await connect(deviceId,token),'close'))[0],4003)
    const second = await good(call(enroll,claim((await invite()).bootstrap,tokenFor())))
    await good(owner('/decision',{deviceId:second.deviceId,decision:'deny'}))
    assert.equal((await owner('/decision',{deviceId:second.deviceId,decision:'approve',verificationCode:second.verificationCode})).status,409)
    assert.equal((await owner('/invite',{kind:'Desktop',preauthorizeLinux:true})).status,400)
    const pre = await invite(true)
    assert.match(pre.command,/--enroll-stdin <<'HESPERA'\n[\s\S]+\nHESPERA$/)
    const key = tokenFor()
    assert.equal((await call(enroll,claim(pre.bootstrap,key))).status,403)
    const linux = await good(call(enroll,claim(pre.bootstrap,key,'linux')))
    assert.equal(linux.status,'approved')
    assert.equal((await report(linux.deviceId,key)).status,403)
    const agent = await connect(linux.deviceId,key)
    const approved = JSON.parse((await once(agent,'message'))[0])
    assert.deepEqual(approved.capabilities.map(c => c.id).sort(),['device.status','task.receipt'])
    assert.equal((await call(enroll,claim(pre.bootstrap,tokenFor(),'linux'))).status,403)
  } finally {
    for (const ws of sockets) ws.terminate()
    await host.close()
  }
})

test('expired invitations, Host spoofing and stale proxy assertions do not authorize a connection', async t => {
  const { createDeviceEnrollment } = await load('bootstrap/deviceEnrollment.js')
  const { openUnifiedSqliteDatabase } = await load('modules/storage/infrastructure/sqliteDatabase.js')
  const { applyUnifiedSqliteMigrations } = await load('modules/storage/infrastructure/sqliteMigrations.js')
  const database = openUnifiedSqliteDatabase({ filename: ':memory:' })
  t.after(() => database.close())
  let time = 5_000
  applyUnifiedSqliteMigrations(database, time)
  const options = { database, deviceId:'self', tenantId:'home',ownerUserId:'owner', now:() => time, online:() => [],disconnect(){} }
  const env = { SHILOH_TRUSTED_PROXY_ORIGIN:'https://hub.invalid' }
  assert.throws(() => createDeviceEnrollment({ ...options,env }))
  const hub = createDeviceEnrollment({ ...options,env:{...env,SHILOH_TRUSTED_PROXY_IP:'192.0.2.1'} })
  const headers = { host:'hub.invalid','x-forwarded-host':'hub.invalid','x-forwarded-proto':'https' }
  const socket = { remoteAddress:'192.0.2.1',localAddress:'192.0.2.2' }
  assert.ok(hub.secure({headers,socket}))
  assert.equal(hub.secure({headers,socket:{...socket,remoteAddress:'192.0.2.3'}}),false)
  assert.equal(hub.secure({headers:{...headers,host:'another.invalid'},socket}),false)
  assert.equal(hub.secure({headers:{...headers,'x-forwarded-proto':'http'},socket}),false)
  const owner = async (operation, body) => (await hub.services.find(s => s.operation === 'enrollment.' + operation)
    .handle({body},{ensureCurrent(){}})).value
  const invite = async () => (await owner('invite',{kind:'Desktop',preauthorizeLinux:false})).bootstrap
  const claim = ({invitationId,secret}) => hub.receive('/device/v2/enroll',{headers,socket},{
    invitationId,secret,platform:'macos',name:'Device',tokenSha256:'e'.repeat(64),
  })
  const stale = await invite()
  const pending = claim(await invite())
  time = stale.expiresAt
  assert.throws(() => claim(stale))
  await assert.rejects(owner('decision',{deviceId:pending.deviceId,decision:'approve',verificationCode:pending.verificationCode}))
  assert.equal((await owner('list')).devices[0].status,'expired')
  assert.equal(database.prepare('SELECT count(*) as n FROM device_invitations WHERE secret_hash IS NOT NULL').get().n,0)
})
