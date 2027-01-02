import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import WebSocket from 'ws'
import { createPlatformDevices, type PlatformDeviceView } from '../../apps/server/bootstrap/platformDevices.js'
import { platformEnrollment } from '../../apps/server/bootstrap/platformEnrollment.js'
import { createPlatformTransfers } from '../../apps/server/bootstrap/platformTransfers.js'
import type { AgentConsoleJson } from '../../packages/core/contracts/agentConsole.js'
import type { AuthorizationContext } from '../../packages/core/contracts/authorization.js'
import { parseDeviceProtocolV2Frame } from '../../packages/core/control-plane/devices/domain/deviceProtocolV2.js'
import type { DeviceProtocolV2Frame, Receipt } from '../../packages/core/contracts/deviceProtocolV2.js'
import type { DataScope } from '../../packages/core/contracts/persistence.js'
import type { WorkflowClaim } from '../../packages/core/contracts/workflows.js'
import { createSqlExecutionStore } from '../../packages/core/storage-sql/execution/infrastructure/execution.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const tenantId = 'tenant'
const ownerUserId = 'owner'
const sharedToken = 'synthetic-shared-device-token'
const secondToken = 'synthetic-second-device-token'
const nativeSession = '02480000-abcd-1111-aaaa-0123456789ab'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const token = () => randomBytes(32).toString('base64url')
const physical = (credential?: string) => ({
  headers: { host: 'hub.test', ...(credential ? { authorization: 'Bearer ' + credential } : {}) },
  socket: { encrypted: true },
} as unknown as IncomingMessage)

async function fixture(t: TestContext, persist = false) {
  const directory = await mkdtemp(path.join(tmpdir(), 'shiloh-user-devices-'))
  const filename = persist ? path.join(directory, 'platform.sqlite') : ':memory:'
  const db = await openDatabase(filename)
  const file = path.join(directory, 'devices.json')
  const signal = new AbortController().signal
  await writeFile(file, JSON.stringify({ devices: [['shared', sharedToken], ['second', secondToken]].map(([deviceId, secret]) => ({
    deviceId, tokenSha256: hash(secret!),
    workspaces: [{ workspaceId: 'workspace', profileId: 'review', adapter: 'codex', sessionId: nativeSession }],
  })) }), { mode: 0o600 })
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, { tenantId, ownerUserId, agentId: 'hub-agent' })
  await auth.bootstrap()
  for (const userId of ['alice', 'bob']) {
    await db.execute("INSERT INTO platform_users (tenant_id,owner_user_id,actor_user_id,user_id,user_role,policy_revision,grant_generation) VALUES (?,?,?,?,'member',1,1)",
      [tenantId, ownerUserId, ownerUserId, userId])
    await db.execute("INSERT INTO identity_bindings (tenant_id,owner_user_id,actor_user_id,binding_id,user_id,binding_kind,disabled_ms) VALUES (?,?,?,?,?,'console',0)",
      [tenantId, ownerUserId, ownerUserId, 'console:' + userId, userId])
  }
  const grant = (userId: string, deviceId: string, permissions: readonly string[]) =>
    db.execute("INSERT INTO resource_acl (tenant_id,owner_user_id,actor_user_id,resource_kind,resource_id,user_id,permissions_json,revision_no) VALUES (?,?,?,'device',?,?,?,1)",
      [tenantId, ownerUserId, ownerUserId, deviceId, userId, JSON.stringify(permissions)])
  async function actor(userId: string) {
    const context = await auth.forUser(userId).authenticatedOwner('console', 'session-' + userId, signal)
    assert(context)
    return context
  }
  const executions = createSqlExecutionStore(db)
  const bridges: ReturnType<typeof createPlatformDevices>[] = []
  const servers: ReturnType<typeof createServer>[] = []
  const sockets: WebSocket[] = []
  const completed: string[] = []
  t.after(async () => {
    for (const ws of sockets) ws.terminate()
    await Promise.all(bridges.map(bridge => bridge.close()))
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await db.close()
    await rm(directory, { force: true, recursive: true })
  })

  function bridge(database = db) {
    const devices = createPlatformDevices({
      db: database, scope: auth.scope, signal, allowsText: () => true, env: { SHILOH_WORKFLOW_DEVICES_CONFIG: file },
      async complete(claim, result, scope) {
        assert(scope)
        const deviceId = claim.node.target!.deviceId
        await executions.acceptReceipt({ ...scope, executionId: claim.leaseId, deviceId, leaseGeneration: 1,
          now: Date.now(), status: result.status === 'success' ? 'succeeded' : 'failed', evidenceSha256: hash(JSON.stringify(result)) })
        completed.push(scope.ownerUserId)
      },
    })
    bridges.push(devices)
    return devices
  }

  async function listen(devices: ReturnType<typeof bridge>) {
    const server = createServer(async (req, res) => {
      try {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const result = await devices.claimBriefing(req, JSON.parse(Buffer.concat(chunks).toString('utf8')))
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
      } catch {
        res.writeHead(403).end()
      }
    })
    servers.push(server)
    devices.attachToHttpServer(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address === 'object')
    const host = '127.0.0.1:' + address.port
    return {
      async connect(deviceId: string, secret: string, names: string[], riskTier: 'L0_READ' | 'L2_CONFIRM_REQUIRED') {
        const ws = new WebSocket('ws://' + host + '/ws/devices/v2')
        sockets.push(ws)
        await once(ws, 'open')
        const welcome = frame(ws, 'welcome')
        ws.send(JSON.stringify({ type: 'hello', versions: [2], deviceId, token: secret,
          capabilities: names.map(id => ({ id, riskTier })) }))
        return { ws, welcome: await welcome }
      },
      briefing(deviceId: string, secret: string, briefingId: string) {
        return fetch('http://' + host + '/device/v2/cli-briefing', {
          method: 'POST', headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId, briefingId }),
        })
      },
    }
  }

  return { db, filename, directory, auth, grant, actor, signal, executions, completed, bridge, listen }
}

function frame<Type extends DeviceProtocolV2Frame['type']>(ws: WebSocket, type: Type) {
  return new Promise<Extract<DeviceProtocolV2Frame, { type: Type }>>(resolve => {
    const listener = (raw: WebSocket.RawData) => {
      const event = parseDeviceProtocolV2Frame(String(raw))
      if (event.type !== type) return
      ws.off('message', listener)
      resolve(event as Extract<DeviceProtocolV2Frame, { type: Type }>)
    }
    ws.on('message', listener)
  })
}

type Enrollment = Awaited<ReturnType<typeof platformEnrollment>>
const enrollmentDecision = (decision: string, deviceId: string, verificationCode?: string) =>
  ({ deviceId, decision, ...(verificationCode ? { verificationCode } : {}) })

async function service(enrollment: Enrollment, actor: AuthorizationContext, name: string, body: AgentConsoleJson = null) {
  const endpoint = enrollment.forActor(actor).services(false).find(item => item.operation === 'enrollment.' + name)
  assert(endpoint?.handle)
  const result = await endpoint.handle({ method: endpoint.method, pathname: endpoint.path, query: {}, params: {}, body }, {
    principal: { id: actor.principalId, via: 'session', username: actor.actorUserId },
    signal: actor.signal, isCurrent: () => true, ensureCurrent() {},
  })
  assert(result.kind === 'json')
  return result.value
}

async function invitation(enrollment: Enrollment, actor: AuthorizationContext) {
  const value = await service(enrollment, actor, 'invite', { kind: 'Desktop', preauthorizeLinux: false })
  assert(value && typeof value === 'object' && 'bootstrap' in value)
  const { invitationId, secret } = value.bootstrap as { invitationId: string; secret: string }
  assert.deepEqual(Object.keys(value.bootstrap!).sort(), ['expiresAt','hub','invitationId','secret','version'])
  return { invitationId, secret }
}

async function enroll(enrollment: Enrollment, ticket: Awaited<ReturnType<typeof invitation>>, credential: string) {
  const result = await enrollment.receive('/device/v2/enroll', physical(),
    { ...ticket, name: 'Desktop', platform: 'linux', tokenSha256: hash(credential) })
  assert(result && typeof result === 'object' && 'deviceId' in result && typeof result.deviceId === 'string' &&
    'verificationCode' in result && typeof result.verificationCode === 'string')
  return { deviceId: result.deviceId, verificationCode: result.verificationCode }
}

function deviceIds(view: PlatformDeviceView) {
  return view.status().map(row => row.deviceId)
}

test('a member invitation survives reopening SQL with only the digest and issuer authority', async t => {
  const fx = await fixture(t, true)
  await fx.grant('alice', 'shared', ['read', 'execute'])
  const alice = await fx.actor('alice')
  const initialDevices = fx.bridge()
  const options = { selfId: 'hub-self', current: () => true, publicOrigin: 'https://hub.test' }
  const initial = await platformEnrollment({ ...options, db: fx.db, auth: fx.auth, devices: initialDevices })
  const ticket = await invitation(initial, alice)
  const saved = await fx.db.one<{ tenant_id: string; owner_user_id: string; actor_user_id: string; payload_json: string; updated_ms: number }>(
    "SELECT tenant_id,owner_user_id,actor_user_id,payload_json,updated_ms FROM platform_documents WHERE document_kind='enrollment_ticket' AND document_id=?",
    [ticket.invitationId])
  assert(saved)
  assert.deepEqual([saved.tenant_id, saved.owner_user_id, saved.actor_user_id], [tenantId, ownerUserId, 'alice'])
  assert.equal(saved.payload_json.includes(ticket.secret), false)
  assert.deepEqual(JSON.parse(saved.payload_json), {
    hash: hash(ticket.secret), expiresAt: saved.updated_ms + 180000, kind: 'Desktop', preauthorized: false,
    actor: { tenantId, ownerUserId: 'alice', actorUserId: 'alice', agentId: alice.agentId, role: alice.role,
      trustDomain: alice.trustDomain, policyRevision: alice.policyRevision, grantGeneration: alice.grantGeneration,
      capabilities: alice.capabilities, deviceAcl: { shared: ['read', 'execute'] } },
  })
  await initialDevices.close()
  await fx.db.close()

  const reopened = await openDatabase(fx.filename)
  try {
    const auth = new PlatformAuthority(reopened, { tenantId, ownerUserId, agentId: alice.agentId })
    const enrollment = await platformEnrollment({ ...options, db: reopened, auth, devices: fx.bridge(reopened) })
    await assert.rejects(enroll(enrollment, { ...ticket, secret: token() }, token()), { code: 'forbidden' })
    const claims = await Promise.allSettled([enroll(enrollment, ticket, token()), enroll(enrollment, ticket, token())])
    assert.equal(claims.filter(claim => claim.status === 'fulfilled').length, 1)
    const loser = claims.find(claim => claim.status === 'rejected')
    assert.equal(loser?.reason.code, 'forbidden')
    assert.deepEqual((await reopened.query('SELECT owner_user_id FROM platform_devices')).map(row => row.owner_user_id), ['alice'])
    assert.equal(await reopened.one("SELECT document_id FROM platform_documents WHERE document_kind='enrollment_ticket'"), undefined)
  } finally {
    await reopened.close()
  }
})

test('saved invitations require the issuer’s current policy, grants, role and enabled binding', async t => {
  const fx = await fixture(t)
  const options = { db: fx.db, auth: fx.auth, devices: fx.bridge(), selfId: 'hub-self', current: () => true, publicOrigin: 'https://hub.test' }
  const issued = await platformEnrollment(options)
  const policy = await invitation(issued, await fx.actor('alice'))
  const restarted = await platformEnrollment(options)
  const aliceKey = [tenantId, ownerUserId, 'alice']
  await fx.db.execute('UPDATE platform_users SET policy_revision=policy_revision+1 WHERE tenant_id=? AND owner_user_id=? AND user_id=?', aliceKey)
  await assert.rejects(enroll(restarted, policy, token()), { code: 'forbidden' })
  const grant = await invitation(issued, await fx.actor('alice'))
  await fx.db.execute('UPDATE platform_users SET grant_generation=grant_generation+1 WHERE tenant_id=? AND owner_user_id=? AND user_id=?', aliceKey)
  await assert.rejects(enroll(restarted, grant, token()), { code: 'forbidden' })
  const acl = await invitation(issued, await fx.actor('alice'))
  await fx.grant('alice', 'shared', ['read'])
  await assert.rejects(enroll(restarted, acl, token()), { code: 'forbidden' })
  const role = await invitation(issued, await fx.actor('alice'))
  await fx.db.execute("UPDATE platform_users SET user_role='owner' WHERE tenant_id=? AND owner_user_id=? AND user_id=?", aliceKey)
  await assert.rejects(enroll(restarted, role, token()), { code: 'forbidden' })
  const binding = await invitation(issued, await fx.actor('bob'))
  await fx.db.execute("UPDATE identity_bindings SET disabled_ms=? WHERE tenant_id=? AND owner_user_id=? AND user_id=? AND binding_kind='console'",
    [Date.now(), tenantId, ownerUserId, 'bob'])
  await assert.rejects(enroll(restarted, binding, token()), { code: 'forbidden' })
  assert.equal((await fx.db.query('SELECT device_id FROM platform_devices')).length, 0)
})

test('persisted tickets use the original lifetime and enforce per-user and directory issuance limits', async t => {
  const fx = await fixture(t)
  const options = { db: fx.db, auth: fx.auth, devices: fx.bridge(), selfId: 'hub-self', current: () => true, publicOrigin: 'https://hub.test' }
  const [alice, bob] = await Promise.all([fx.actor('alice'), fx.actor('bob')])
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const enrollment = await platformEnrollment(options)
  const first = await invitation(enrollment, alice)
  for (let i = 1; i < 20; i++) await invitation(enrollment, alice)
  await assert.rejects(invitation(enrollment, alice), { code: 'unavailable' })
  await invitation(enrollment, bob)

  now += 60000
  await invitation(enrollment, alice)
  await fx.db.execute(`WITH RECURSIVE slots(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM slots WHERE n<4074)
    INSERT INTO platform_documents (tenant_id,owner_user_id,document_kind,document_id,actor_user_id,revision_no,payload_json,updated_ms)
      SELECT ?,?,'enrollment_ticket','fixture-'||n,?,1,'{}',? FROM slots`, [tenantId, ownerUserId, 'alice', now])
  const restarted = await platformEnrollment(options)
  await assert.rejects(invitation(restarted, bob), { code: 'unavailable' })
  now += 120000
  await assert.rejects(enroll(restarted, first, token()), { code: 'forbidden' })
  await invitation(restarted, bob)
  assert.equal(await fx.db.one('SELECT document_id FROM platform_documents WHERE document_id=?', [first.invitationId]), undefined)
})

test('static controls require administration and share persisted state across user views', { timeout: 15_000 }, async t => {
  const fx = await fixture(t)
  await fx.grant('alice', 'shared', ['read', 'execute'])
  await fx.grant('bob', 'shared', ['administer'])
  await fx.db.execute('INSERT INTO collaborator_grants (tenant_id,owner_user_id,actor_user_id,grant_id,user_id,permissions_json,expires_ms,revoked_ms) VALUES (?,?,?,?,?,?,0,0)',
    [tenantId, ownerUserId, ownerUserId, 'caps:alice', 'alice', '["host.manage"]'])
  const [alice, bob, owner] = await Promise.all([fx.actor('alice'), fx.actor('bob'), fx.actor('owner')])
  const devices = fx.bridge()
  await devices.initializeControls('hub-self')
  const aliceView = devices.forActor(alice)
  const bobView = devices.forActor(bob)
  const ownerView = devices.forActor(owner)
  const authFor = (actor: AuthorizationContext) => (tx: Parameters<typeof fx.auth.assertCurrent>[0]) =>
    fx.auth.forUser(actor.actorUserId).assertCurrent(tx, actor)
  assert.deepEqual(bobView.controls(), [{ deviceId: 'shared', enabled: true }])
  assert.deepEqual(bobView.status(), [])
  assert.equal(bobView.allows('shared', 'execute'), false)
  assert.equal(aliceView.allows('second', 'execute'), false)
  assert.equal(aliceView.controls().length, 3)
  await assert.rejects(bobView.setStaticEnabled('hub-self', false, authFor(bob)), { code: 'forbidden' })
  await assert.rejects(bobView.setStaticEnabled('private', false, authFor(bob)), { code: 'forbidden' })
  const endpoint = await fx.listen(devices)
  const { ws } = await endpoint.connect('shared', sharedToken, ['device.status'], 'L0_READ')
  const closed = once(ws, 'close')
  assert.equal(aliceView.status().find(row => row.deviceId === 'shared')?.online, true)

  assert.deepEqual(await bobView.setStaticEnabled('shared', false, authFor(bob)), { deviceId: 'shared', enabled: false })
  await closed
  assert.equal(aliceView.status().find(row => row.deviceId === 'shared')?.online, false)
  assert.equal(devices.authenticate('shared', sharedToken), false)
  assert.deepEqual(bobView.controls(), [{ deviceId: 'shared', enabled: false }])
  await assert.rejects(bobView.setStaticEnabled('shared', true, async () => { throw new Error('stale_authority') }),
    { message: 'stale_authority' })
  assert.equal(devices.authenticate('shared', sharedToken), false)
  await ownerView.setStaticEnabled('hub-self', false, authFor(owner))
  assert.equal(devices.hostEnabled(), false)
  await devices.close()

  const restarted = fx.bridge()
  await restarted.initializeControls('hub-self')
  assert.equal(restarted.hostEnabled(), false)
  assert.equal(restarted.authenticate('shared', sharedToken), false)
  await restarted.forActor(bob).setStaticEnabled('shared', true, authFor(bob))
  await restarted.forActor(alice).setStaticEnabled('hub-self', true, authFor(alice))
  assert.equal(restarted.authenticate('shared', sharedToken), true)
  assert.equal(restarted.hostEnabled(), true)
})

test('paired enrollment, revocation, transfers and pet frames follow the private device owner', { timeout: 15_000 }, async t => {
  const fx = await fixture(t)
  await fx.grant('alice', 'shared', ['read'])
  await fx.grant('bob', 'shared', ['administer'])
  await fx.grant('bob', 'second', ['execute'])
  const [alice, bob, owner] = await Promise.all(['alice', 'bob', 'owner'].map(fx.actor))
  assert(alice && bob && owner)
  const revoked: string[][] = []
  const devices = fx.bridge()
  const enrollment = await platformEnrollment({ db: fx.db, auth: fx.auth, devices, current: () => true,
    selfId: 'hub-self', publicOrigin: 'https://hub.test',
    async onRevoke(userId, deviceId) { revoked.push([userId, deviceId]) } })
  const aliceView = devices.forActor(alice)
  const bobView = devices.forActor(bob)
  assert.deepEqual(deviceIds(aliceView), ['shared'])
  assert.deepEqual(deviceIds(bobView), [])
  assert.equal(bobView.allows('shared', 'administer'), true)
  assert.equal(bobView.allows('shared', 'execute'), false)
  assert.equal(bobView.allows('second', 'execute'), true)
  assert.equal(bobView.allows('second', 'administer'), false)
  assert.equal(devices.forActor(owner).transferAllowed('shared'), false)
  assert.deepEqual(devices.staticIds(), ['shared', 'second'])

  const aliceToken = token()
  const bobToken = token()
  const aliceDevice = await enroll(enrollment, await invitation(enrollment, alice), aliceToken)
  await assert.rejects(enroll(enrollment, await invitation(enrollment, bob), aliceToken), { code: 'conflict' })
  const bobDevice = await enroll(enrollment, await invitation(enrollment, bob), bobToken)
  const statusRequest = (deviceId: string, secret: string) =>
    enrollment.receive('/device/v2/enrollment-status', physical(secret), { deviceId })
  assert.deepEqual(await statusRequest(aliceDevice.deviceId, aliceToken), { status: 'pending' })
  await assert.rejects(statusRequest(aliceDevice.deviceId, bobToken), { code: 'forbidden' })
  await assert.rejects(service(enrollment, bob, 'decision',
    enrollmentDecision('approve', aliceDevice.deviceId, aliceDevice.verificationCode)), { code: 'conflict' })
  for (const [actor, device] of [[alice, aliceDevice], [bob, bobDevice]] as const) {
    await service(enrollment, actor, 'decision', enrollmentDecision('approve', device.deviceId, device.verificationCode))
  }
  assert.equal(devices.ownerOf(aliceDevice.deviceId), 'alice')
  assert.deepEqual(deviceIds(aliceView), [aliceDevice.deviceId, 'shared'])
  assert.deepEqual(deviceIds(bobView), [bobDevice.deviceId])
  assert.deepEqual(deviceIds(devices.forActor(owner)), ['second', 'shared'])
  assert.equal(aliceView.transferAllowed(aliceDevice.deviceId), true)
  assert.equal(aliceView.transferAllowed(bobDevice.deviceId), false)
  assert.equal(bobView.authenticate(aliceDevice.deviceId, aliceToken), false)
  assert(!JSON.stringify(await service(enrollment, owner, 'list')).includes(aliceDevice.deviceId))
  const memberList = await service(enrollment, alice, 'list')
  assert(memberList && typeof memberList === 'object' && !('self' in memberList))

  const aliceTransfers = createPlatformTransfers({ db: fx.db, scope: alice, directory: fx.directory, signal: fx.signal,
    env: {}, allowsText: () => true, devices: aliceView })
  t.after(() => aliceTransfers.close())
  async function direct(body: Record<string, AgentConsoleJson>, deviceId: string, secret: string) {
    const request = physical(secret)
    request.method = 'POST'
    request.headers['x-shiloh-device'] = deviceId
    Object.assign(request, { complete: true })
    const response: { status: number; value: AgentConsoleJson } = { status: 200, value: null }
    await aliceTransfers.handle({
      req: request, res: { destroyed: false, headersSent: false,
        writeHead(code: number) { response.status = code }, end() {},
      } as unknown as ServerResponse,
      path: '/direct', guard: { signal: fx.signal, isCurrent: () => true, ensureCurrent() {} },
      read: async () => body, reply(value) { response.value = value },
    })
    return response
  }
  const registration = { action: 'register', fingerprint: '1'.repeat(64), publicEnabled: false, endpoints: [] }
  assert.equal((await direct(registration, aliceDevice.deviceId, aliceToken)).status, 200)
  assert.equal((await direct(registration, bobDevice.deviceId, bobToken)).status, 403)
  assert.equal((await direct(registration, 'shared', sharedToken)).status, 403)
  const localPeers = await direct({ action: 'peers' }, aliceDevice.deviceId, aliceToken)
  assert.equal(localPeers.status, 200)
  assert.deepEqual((localPeers.value as { peers: unknown[] }).peers, [])

  const endpoint = await fx.listen(devices)
  for (const [view, name] of [[aliceView, 'Alice'], [bobView, 'Bob']] as const) {
    view.onPet(async (_deviceId, action) => ({ type: 'pet_reply', requestId: action.requestId, ok: true, message: name }))
  }
  for (const [device, secret, name] of [[aliceDevice, aliceToken, 'Alice'], [bobDevice, bobToken, 'Bob']] as const) {
    const { ws } = await endpoint.connect(device.deviceId, secret, ['desktop.pet.v1'], 'L0_READ')
    const reply = frame(ws, 'pet_reply')
    ws.send(JSON.stringify({ type: 'pet_action', requestId: 'pet-status', action: 'status' }))
    assert.equal((await reply).message, name)
  }
  const shared = await endpoint.connect('shared', sharedToken, ['device.status', 'desktop.pet.v1'], 'L0_READ')
  assert.deepEqual(shared.welcome.capabilities.map(item => item.id), ['device.status'])
  const pending = await invitation(enrollment, alice)
  await fx.db.execute('UPDATE platform_users SET grant_generation=grant_generation+1 WHERE tenant_id=? AND owner_user_id=? AND user_id=?',
    [tenantId, ownerUserId, 'alice'])
  await assert.rejects(enroll(enrollment, pending, token()), { code: 'forbidden' })
  const refreshed = await fx.actor('alice')
  await service(enrollment, refreshed, 'decision', enrollmentDecision('revoke', aliceDevice.deviceId))
  assert.equal(devices.ownerOf(aliceDevice.deviceId), undefined)
  assert.deepEqual(await statusRequest(aliceDevice.deviceId, aliceToken), { status: 'revoked' })
  assert.deepEqual(revoked, [['alice', aliceDevice.deviceId]])
  await fx.db.execute('INSERT INTO collaborator_grants (tenant_id,owner_user_id,actor_user_id,grant_id,user_id,permissions_json,expires_ms,revoked_ms) VALUES (?,?,?,?,?,?,0,0)',
    [tenantId, ownerUserId, ownerUserId, 'caps:alice', 'alice', '["host.ssh"]'])
  const sshOnly = await fx.actor('alice')
  const sshEnrollment = enrollment.forActor(sshOnly)
  assert.equal(sshEnrollment.upgradeReady(), true)
  const upgrade = await sshEnrollment.issueUpgrade()
  await assert.rejects(invitation(enrollment, sshOnly), { code: 'forbidden' })
  const sshList = await service(enrollment, sshOnly, 'list') as { devices: { deviceId: string; configurationManaged: boolean }[] }
  assert.deepEqual(sshList.devices.map(item => [item.deviceId, item.configurationManaged]), [['shared', true]])
  assert.equal(await enrollment.upgradeStatus(upgrade.invitationId), 'expired')
  assert.equal(await sshEnrollment.upgradeStatus(upgrade.invitationId), 'pending')
  await fx.db.execute('UPDATE platform_users SET grant_generation=grant_generation+1 WHERE tenant_id=? AND owner_user_id=? AND user_id=?',
    [tenantId, ownerUserId, 'alice'])
  const refreshedSshEnrollment = enrollment.forActor(await fx.actor('alice'))
  assert.equal(refreshedSshEnrollment.upgradeReady(), true)
  assert.equal(await refreshedSshEnrollment.upgradeStatus(upgrade.invitationId), 'expired')
  await refreshedSshEnrollment.revokeUpgrade(upgrade.invitationId)
  assert.equal(await refreshedSshEnrollment.upgradeStatus(upgrade.invitationId), 'revoked')
  devices.resumeUser('bob', false)
  assert.equal(devices.authenticate(bobDevice.deviceId, bobToken), false)
  assert.equal(bobView.allows('second', 'execute'), true)
  devices.resumeUser('bob')
  assert.equal(devices.authenticate(bobDevice.deviceId, bobToken), true)
  devices.suspendUser('bob')
  assert.equal(bobView.allows('second', 'execute'), false)
  await devices.close()

  const restarted = fx.bridge()
  await platformEnrollment({ db: fx.db, auth: fx.auth, devices: restarted, current: () => true,
    selfId: 'hub-self', publicOrigin: 'https://hub.test' })
  assert.equal(restarted.ownerOf(bobDevice.deviceId), 'bob')
  assert.equal(restarted.ownerOf(aliceDevice.deviceId), undefined)
})

test('shared devices serialize dispatch and replay receipts in the durable execution partition', { timeout: 15_000 }, async t => {
  const fx = await fixture(t)
  await fx.grant('alice', 'shared', ['read', 'execute'])
  await fx.grant('bob', 'shared', ['read', 'execute'])
  await fx.grant('bob', 'second', ['read', 'execute'])
  const alice = await fx.actor('alice')
  const bob = await fx.actor('bob')
  const devices = fx.bridge()
  const aliceView = devices.forActor(alice)
  const bobView = devices.forActor(bob)
  const endpoint = await fx.listen(devices)
  const capabilities = ['cli.workflow.v1', 'cli.turn.v1', 'cli.interrupt.v1', 'task.receipt']
  const shared = await endpoint.connect('shared', sharedToken, capabilities, 'L2_CONFIRM_REQUIRED')
  const second = await endpoint.connect('second', secondToken, capabilities, 'L2_CONFIRM_REQUIRED')

  function claim(deviceId: string): WorkflowClaim {
    return { runId: 'run', stepId: 'step', leaseId: 'same-local-execution', leaseUntilMs: Date.now() + 8_000,
      node: { id: 'cli', kind: 'cli', label: 'Review', goal: 'Review the changes.',
        target: { workspaceId: 'workspace', tool: 'codex', deviceId, permission: 'read-only' } },
      blackboard: { trigger: {}, input: [], shared: [] } }
  }
  async function stage(scope: DataScope, input: WorkflowClaim) {
    const now = Date.now()
    const deviceId = input.node.target!.deviceId
    const executionId = input.leaseId
    await fx.executions.createTask({ ...scope, deviceId, taskId: input.stepId, subject: 'approved', workspaceId: 'workspace',
      agentId: 'hub-agent', principalId: scope.actorUserId, correlationId: input.runId, policyVersion: 'codex',
      deadlineMs: input.leaseUntilMs, budgetUnits: 0, maxAttempts: 1, now })
    await fx.executions.requestApproval({ ...scope, taskId: input.stepId, approvalId: input.stepId, expectedAttempt: 1, now })
    await fx.executions.approveAndDispatch({ ...scope, approvalId: input.stepId, executionId,
      leaseExpiresAt: input.leaseUntilMs, dispatchPayload: { taskId: input.stepId }, now })
    await fx.executions.startExecution({ ...scope, deviceId, executionId, leaseGeneration: 1, now })
  }

  const aliceClaim = claim('shared')
  const bobClaim = claim('second')
  await stage(alice, aliceClaim)
  await stage(bob, bobClaim)
  const aliceOffer = frame(shared.ws, 'cli_turn_offer')
  const bobOffer = frame(second.ws, 'cli_turn_offer')
  const aliceCompletion = aliceView.execute(aliceClaim, fx.signal, () => {})
  const bobCompletion = bobView.execute(bobClaim, fx.signal, () => {})
  const [offer, otherOffer] = await Promise.all([aliceOffer, bobOffer])
  assert.equal(bobView.eligible(claim('shared')), false)
  assert.equal(bobView.nodesList().nodes.find(item => item.deviceId === 'shared')?.busy, true)
  assert.equal((await endpoint.briefing('second', secondToken, offer.briefingId)).status, 403)
  assert.deepEqual(await (await endpoint.briefing('shared', sharedToken, offer.briefingId)).json(), { prompt: 'Review the changes.' })
  assert.equal((await endpoint.briefing('second', secondToken, otherOffer.briefingId)).status, 200)

  const receipt: Receipt = { type: 'receipt', executionId: offer.executionId, leaseGeneration: offer.leaseGeneration,
    status: 'succeeded', evidenceSha256: hash('alice output'), workflowSessionId: nativeSession }
  const bobReceipt = { ...receipt, evidenceSha256: hash('bob output') }
  for (const [ws, input] of [[shared.ws, receipt], [second.ws, bobReceipt]] as const) {
    const acknowledgement = frame(ws, 'receipt_ack')
    ws.send(JSON.stringify(input))
    assert.equal((await acknowledgement).disposition, 'accepted')
  }
  const [aliceResult, bobResult] = await Promise.all([aliceCompletion, bobCompletion])
  assert.deepEqual(fx.completed, ['alice', 'bob'])
  const ref = aliceResult.output?.sessionRef
  assert(ref && ref !== bobResult.output?.sessionRef)
  const continued = claim('shared')
  continued.node.target!.continueSession = true
  continued.sessionRef = ref
  assert.equal(aliceView.eligible(continued), true)
  assert.equal(bobView.eligible(continued), false)

  await devices.close()
  const restarted = await fx.listen(fx.bridge())
  const reconnect = await restarted.connect('shared', sharedToken, capabilities, 'L2_CONFIRM_REQUIRED')
  const duplicate = frame(reconnect.ws, 'receipt_ack')
  reconnect.ws.send(JSON.stringify(receipt))
  assert.equal((await duplicate).disposition, 'duplicate')
  assert.deepEqual(fx.completed, ['alice', 'bob'])
  assert.equal((await fx.executions.listReceipts({ ...alice, executionId: offer.executionId })).length, 1)
  assert.equal((await fx.executions.listReceipts({ ...bob, executionId: offer.executionId })).length, 1)
})
