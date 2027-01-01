import assert from 'node:assert/strict'
import { scryptSync } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PasswordQueue, reserveAttempt, openStandaloneAgentConsoleAuth } from '../../apps/server/bootstrap/standaloneAgentConsoleAuth.js'
import type { StandaloneAgentConsoleAuth } from '../../apps/server/bootstrap/standaloneAgentConsoleAuth.js'
import type { KernelToolContext } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { ActionRiskEvaluationInput, DeviceGatewayFrame, DeviceNodeGateway, DevicePairingRequest, DeviceToolDescriptor } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import { createDefaultActionRiskPolicy } from '../../packages/core/contracts/modules/devices/domain/actionRiskPolicy.js'
import {
  buildDeviceKernelToolName, parseDeviceGatewayFrame, sanitizeDeviceCapabilities, validateDeviceId, validateDeviceToolDescriptor,
} from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'

const request = { deviceId: 'pc-01', name: 'Desktop', platform: 'windows_pc', ownerUserId: 'owner-01' } as const
const readTool: DeviceToolDescriptor = {
  name: 'query', description: 'Read device status', parameters: { type: 'object' }, declaredRiskTier: 'L0_READ', readOnly: true,
}
const ownerContext: KernelToolContext = {
  turnId: 'turn-01',
  scope: { trustDomain: 'owner', agentId: 'agent-01', scopeKind: 'owner', scopeId: request.ownerUserId },
  platform: 'console',
  senderId: request.ownerUserId,
  senderName: 'Owner',
  trustDomain: 'owner',
  taskFirst: true,
  isCurrent: () => true,
  ensureCurrent: async () => {},
}
const publicScope = { ...ownerContext.scope, trustDomain: 'public', scopeKind: 'group', scopeId: 'group-01' } as const

function hello(token: string, capabilities: readonly DeviceToolDescriptor[] = [readTool]) {
  return { type: 'auth_hello', deviceId: request.deviceId, token, version: '1.0.0', capabilities } as const
}

function recordingTransport() {
  type InvokeFrame = Extract<DeviceGatewayFrame, { type: 'invoke_tool' }>
  const frames: DeviceGatewayFrame[] = []
  const closed: (string | undefined)[] = []
  let notifyInvocation!: (frame: InvokeFrame) => void
  const invoked = new Promise<InvokeFrame>(resolve => { notifyInvocation = resolve })
  return {
    frames, closed, invoked,
    send(frame: DeviceGatewayFrame) {
      frames.push(frame)
      if (frame.type === 'invoke_tool') notifyInvocation(frame)
    },
    close(reason?: string) { closed.push(reason) },
  }
}

async function pair(gateway: DeviceNodeGateway, capabilities?: readonly DeviceToolDescriptor[]) {
  const transport = recordingTransport()
  const ticket = gateway.issuePairingTicket(request)
  const result = await gateway.authenticateConnection(hello(ticket.token, capabilities), transport)
  assert.ok(result.ok)
  return { transport, ticket, sessionToken: result.sessionToken, device: result.device }
}

test('action risk policy quarantines all public device tools and elevates unverified owner actions', () => {
  const policy = createDefaultActionRiskPolicy({ ownerAllowedL1Tools: ['query'], alwaysRequireApprovalTools: ['override'] })
  const base = {
    toolName: 'query', deviceTool: true, scope: ownerContext.scope, trustDomain: 'owner',
  } as const
  const deviceHints: readonly Partial<ActionRiskEvaluationInput>[] = [
    { declaredRiskTier: 'L0_READ', readOnly: true },
    { declaredRiskTier: 'L1_SAFE_WRITE', reversible: true },
    {},
    { declaredRiskTier: 'L0_READ' },
    { declaredRiskTier: 'L1_SAFE_WRITE' },
    { declaredRiskTier: 'L2_CONFIRM_REQUIRED', readOnly: true, reversible: true },
    { toolName: 'override', declaredRiskTier: 'L0_READ', readOnly: true },
  ]
  for (const hints of deviceHints) {
    assert.deepEqual(policy.evaluate({ ...base, ...hints, trustDomain: 'public', scope: publicScope }), {
      allowed: false, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: true, reason: 'device_tools_require_owner_trust_domain',
    })
  }
  assert.deepEqual(policy.evaluate({ ...base, declaredRiskTier: 'L0_READ', readOnly: true }), {
    allowed: true, riskTier: 'L0_READ', requiresApproval: false, reason: 'verified_readonly_device_query',
  })
  assert.deepEqual(policy.evaluate({ ...base, declaredRiskTier: 'L1_SAFE_WRITE', reversible: true }), {
    allowed: true, riskTier: 'L1_SAFE_WRITE', requiresApproval: false, reason: 'reversible_l1_device_write',
  })
  for (const hints of deviceHints.slice(2, 5)) {
    assert.deepEqual(policy.evaluate({ ...base, ...hints }), {
      allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: true, reason: 'unclassified_or_irreversible_device_action',
    })
  }
  for (const hints of deviceHints.slice(5)) {
    assert.deepEqual(policy.evaluate({ ...base, ...hints }), {
      allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: true, reason: 'explicit_l2_confirmation_required',
    })
  }
  const nonDevice = { ...base, deviceTool: false, trustDomain: 'public', scope: publicScope } as const
  assert.equal(policy.evaluate(nonDevice).riskTier, 'L1_SAFE_WRITE')
  assert.equal(policy.evaluate({ ...nonDevice, declaredRiskTier: 'L0_READ' }).riskTier, 'L0_READ')
  assert.equal(policy.evaluate({ ...nonDevice, declaredRiskTier: 'L2_CONFIRM_REQUIRED' }).requiresApproval, true)
  assert.equal(policy.evaluate({ ...nonDevice, toolName: 'override' }).requiresApproval, true)
})

test('device protocol validates incoming shapes and produces collision-free kernel tool names', () => {
  assert.equal(validateDeviceId('NAS:01.node-a'), 'NAS:01.node-a')
  for (const id of ['a', '-pc', 'pc/01', 'pc\n', 'a'.repeat(65)]) assert.throws(() => validateDeviceId(id), TypeError)
  assert.equal(buildDeviceKernelToolName('pc-01', 'query'), 'device__pc-01__query')
  const names = ['pc.a', 'pc:a', 'pc_a', 'pc_2ea'].map(id => buildDeviceKernelToolName(id, 'read.status'))
  assert.equal(new Set(names).size, names.length)
  assert.notEqual(buildDeviceKernelToolName('pc__left', 'query'), buildDeviceKernelToolName('pc', 'left__query'))
  assert.notEqual(buildDeviceKernelToolName('pc-01', 'read.status'), buildDeviceKernelToolName('pc-01', 'read_2estatus'))

  assert.deepEqual(parseDeviceGatewayFrame(JSON.stringify(hello('ticket'))), hello('ticket'))
  assert.deepEqual(parseDeviceGatewayFrame({ type: 'heartbeat_pong', ts: 100 }), { type: 'heartbeat_pong', ts: 100 })
  assert.deepEqual(parseDeviceGatewayFrame({ type: 'tool_result', requestId: 'req', status: 'unknown', content: '' }),
    { type: 'tool_result', requestId: 'req', status: 'unknown', content: '' })
  for (const bad of [
    null, [], '{', { ...hello(''), peer: 'unexpected' }, { ...hello('ticket'), version: 1 },
    { ...hello('ticket'), capabilities: {} }, { type: 'register_capabilities', capabilities: [null] },
    { type: 'heartbeat_ping', ts: '100' }, { type: 'heartbeat_pong', ts: Infinity },
    { type: 'tool_result', requestId: '', status: 'succeeded', content: '' },
    { type: 'tool_result', requestId: 'req', status: 'ok', content: '' },
    { type: 'tool_result', requestId: 'req', status: 'failed', content: 123 },
    { type: 'revoke', reason: 'client cannot revoke' },
    Object.create({ type: 'heartbeat_ping', ts: 100 }),
  ]) assert.throws(() => parseDeviceGatewayFrame(bad), TypeError)
  for (const bad of [
    { ...readTool, name: './query' }, { ...readTool, description: '  ' }, { ...readTool, description: 'a'.repeat(513) },
    { ...readTool, parameters: [] }, { ...readTool, parameters: new Date() }, { ...readTool, readOnly: 'true' },
    { ...readTool, declaredRiskTier: 'L3' }, { ...readTool, timeoutMs: 999 }, { ...readTool, timeoutMs: 120_001 },
  ]) assert.throws(() => parseDeviceGatewayFrame({ type: 'register_capabilities', capabilities: [bad] }), TypeError)
  assert.throws(() => sanitizeDeviceCapabilities([readTool, readTool]), TypeError)
  assert.throws(() => sanitizeDeviceCapabilities([readTool], 0), TypeError)
  assert.throws(() => sanitizeDeviceCapabilities(Array.from({ length: 65 }, (_, index) => ({ ...readTool, name: `query${index}` }))), TypeError)
  assert.equal(validateDeviceToolDescriptor({ ...readTool, timeoutMs: 120_000 }).timeoutMs, 120_000)

  const parameters = { properties: { level: { type: 'number' } } }
  const validated = validateDeviceToolDescriptor({ ...readTool, parameters })
  parameters.properties.level.type = 'string'
  assert.deepEqual(validated.parameters, { properties: { level: { type: 'number' } } })
})

test('pairing validates metadata, expires at its deadline, and rotates reconnect credentials', async () => {
  const gateway = createDeviceNodeGateway({ heartbeatIntervalMs: 20_000, now: () => 100 })
  for (const bad of [
    { deviceId: '../pc' }, { name: '  ' }, { platform: 'unknown' }, { ownerUserId: 'owner\n' }, { ttlMs: 0 },
  ]) assert.throws(() => gateway.issuePairingTicket({ ...request, ...bad } as DevicePairingRequest), TypeError)
  const expired = gateway.issuePairingTicket({ ...request, ttlMs: 10 })
  const expiredTransport = recordingTransport()
  assert.equal((await gateway.authenticateConnection(hello(expired.token), expiredTransport, 110)).ok, false)
  assert.equal(expiredTransport.frames[0]?.type, 'auth_error')

  const ticket = gateway.issuePairingTicket(request)
  assert.match(ticket.token, /^[a-f0-9]{64}$/u)
  assert.equal(ticket.expiresAt, 300_100)
  const firstTransport = recordingTransport()
  const replayTransport = recordingTransport()
  const [first, replay] = await Promise.all([
    gateway.authenticateConnection(hello(ticket.token), firstTransport),
    gateway.authenticateConnection(hello(ticket.token), replayTransport),
  ])
  assert.ok(first.ok)
  assert.equal(first.device.ownerUserId, request.ownerUserId)
  assert.equal(first.device.connectedAt, 100)
  assert.equal(replay.ok, false)
  assert.equal(replayTransport.frames[0]?.type, 'auth_error')
  assert.deepEqual(firstTransport.frames[0], {
    type: 'auth_ok', deviceId: request.deviceId, sessionToken: first.sessionToken, heartbeatIntervalMs: 20_000,
  })

  const next = recordingTransport()
  const reconnect = await gateway.authenticateConnection(hello(first.sessionToken), next, 200)
  assert.ok(reconnect.ok)
  assert.notEqual(reconnect.sessionToken, first.sessionToken)
  assert.equal(reconnect.device.connectedAt, 200)
  assert.deepEqual(firstTransport.closed, ['device_connection_superseded'])
  assert.deepEqual(gateway.listConnectedDevices(), [reconnect.device])
  assert.equal((await gateway.authenticateConnection(hello(first.sessionToken), recordingTransport())).ok, false)
  gateway.disconnectDevice(request.deviceId)
  assert.ok((await gateway.authenticateConnection(hello(reconnect.sessionToken), recordingTransport(), 300)).ok)
})

test('registered capabilities project to owner tools and only a matching request ID completes the round-trip', async () => {
  const gateway = createDeviceNodeGateway({
    riskPolicy: createDefaultActionRiskPolicy({ alwaysRequireApprovalTools: [buildDeviceKernelToolName(request.deviceId, 'change')] }),
  })
  const { transport } = await pair(gateway, [])
  const reversible: DeviceToolDescriptor = {
    ...readTool, name: 'change', readOnly: false, declaredRiskTier: 'L1_SAFE_WRITE', reversible: true,
  }
  gateway.handleDeviceFrame(request.deviceId, { type: 'register_capabilities', capabilities: [{ ...readTool, timeoutMs: 2000 }, reversible] })
  assert.throws(() => gateway.handleDeviceFrame(request.deviceId, { type: 'register_capabilities', capabilities: [readTool, readTool] }), TypeError)
  assert.deepEqual(gateway.projectKernelTools({ ownerUserId: 'other-owner' }), [])
  const [tool, change] = gateway.projectKernelTools({ ownerUserId: request.ownerUserId })
  assert.ok(tool)
  assert.equal(tool.name, buildDeviceKernelToolName(request.deviceId, readTool.name))
  assert.equal(tool.riskTier, 'L0_READ')
  assert.equal(tool.deviceTool, true)
  assert.equal(tool.deviceId, request.deviceId)
  assert.equal(change?.riskTier, 'L2_CONFIRM_REQUIRED')
  const pending = tool.execute({ detail: true }, ownerContext)
  const frame = await transport.invoked
  assert.deepEqual(frame, { type: 'invoke_tool', requestId: frame.requestId, toolName: 'query', argumentsJson: '{"detail":true}', timeoutMs: 2000 })
  gateway.handleDeviceFrame(request.deviceId, { type: 'tool_result', requestId: 'unrelated', status: 'failed', content: 'ignore' })
  gateway.handleDeviceFrame(request.deviceId, { type: 'tool_result', requestId: frame.requestId, status: 'succeeded', content: 'ready' })
  assert.deepEqual(await pending, { status: 'succeeded', content: 'ready' })
  gateway.handleDeviceFrame(request.deviceId, { type: 'tool_result', requestId: frame.requestId, status: 'failed', content: 'late' })
})

test('device execution rechecks authority and rejects projections after capability replacement', async () => {
  const gateway = createDeviceNodeGateway()
  const { transport } = await pair(gateway)
  const [tool] = gateway.projectKernelTools({ ownerUserId: request.ownerUserId })
  assert.ok(tool)
  assert.equal((await tool.execute({}, { ...ownerContext, trustDomain: 'public', scope: publicScope })).status, 'failed')
  assert.equal((await tool.execute({}, { ...ownerContext, isCurrent: () => false })).status, 'failed')
  assert.equal((await tool.execute({}, {
    ...ownerContext, ensureCurrent: async () => { throw new Error('lease lost') },
  })).status, 'failed')
  let current = true
  assert.equal((await tool.execute({}, {
    ...ownerContext, isCurrent: () => current, ensureCurrent: async () => { current = false },
  })).status, 'failed')
  gateway.handleDeviceFrame(request.deviceId, { type: 'register_capabilities', capabilities: [{ ...readTool, readOnly: false }] })
  assert.equal((await tool.execute({}, ownerContext)).status, 'unknown')
  assert.equal(gateway.projectKernelTools({ ownerUserId: request.ownerUserId })[0]?.riskTier, 'L2_CONFIRM_REQUIRED')
  assert.deepEqual(transport.frames.map(frame => frame.type), ['auth_ok'])
})

for (const interruption of ['disconnect', 'timeout', 'abort', 'revoke'] as const) {
  test(`device invocation becomes unknown on ${interruption}`, async () => {
    const gateway = createDeviceNodeGateway({ defaultInvokeTimeoutMs: interruption === 'timeout' ? 20 : 2000 })
    const { transport, sessionToken } = await pair(gateway)
    const [tool] = gateway.projectKernelTools({ ownerUserId: request.ownerUserId })
    assert.ok(tool)
    const controller = new AbortController()
    const pending = tool.execute({}, { ...ownerContext, signal: controller.signal })
    const frame = await transport.invoked
    switch (interruption) {
      case 'disconnect':
        gateway.disconnectDevice(request.deviceId, 'socket_closed')
        assert.deepEqual(transport.closed, ['socket_closed'])
        break
      case 'abort':
        controller.abort()
        break
      case 'revoke': {
        const nextTicket = gateway.issuePairingTicket(request)
        assert.equal(gateway.revokeDevice(request.deviceId, 'owner_revoked'), true)
        assert.deepEqual(transport.frames.at(-1), { type: 'revoke', reason: 'owner_revoked' })
        assert.deepEqual(transport.closed, ['owner_revoked'])
        assert.deepEqual(gateway.listConnectedDevices(), [])
        for (const token of [sessionToken, nextTicket.token]) {
          const rejected = recordingTransport()
          assert.equal((await gateway.authenticateConnection(hello(token), rejected)).ok, false)
          assert.equal(rejected.frames[0]?.type, 'auth_error')
        }
        await pair(gateway)
        break
      }
    }
    const result = await pending
    assert.equal(result.status, 'unknown')
    assert.ok(result.content)
    gateway.handleDeviceFrame(request.deviceId, { type: 'tool_result', requestId: frame.requestId, status: 'succeeded', content: 'late' })
  })
}

test('heartbeat timestamps are server-owned and stale reaping settles pending calls as unknown', async () => {
  const gateway = createDeviceNodeGateway({ now: () => 100 })
  const { transport } = await pair(gateway)
  gateway.handleDeviceFrame(request.deviceId, { type: 'heartbeat_ping', ts: 999 }, 200)
  assert.deepEqual(transport.frames.at(-1), { type: 'heartbeat_pong', ts: 200 })
  gateway.handleDeviceFrame(request.deviceId, { type: 'heartbeat_pong', ts: 1000 }, 300)
  assert.equal(gateway.listConnectedDevices()[0]?.lastHeartbeatAt, 300)
  const [tool] = gateway.projectKernelTools({ ownerUserId: request.ownerUserId })
  assert.ok(tool)
  const pending = tool.execute({}, ownerContext)
  await transport.invoked
  assert.deepEqual(gateway.reapStaleDevices(90_300), [])
  assert.deepEqual(gateway.reapStaleDevices(90_301), [request.deviceId])
  assert.deepEqual(transport.closed, ['heartbeat_timeout'])
  assert.deepEqual(gateway.listConnectedDevices(), [])
  assert.equal((await pending).status, 'unknown')
})

const empty = { token: '', cookie: '' }
const account = { username: 'owner', password: 'console-auth-test-password' }
const cookieCredentials = (header: string | undefined) => {
  assert.ok(header)
  const [cookie] = header.split(';')
  assert.ok(cookie)
  return { ...empty, cookie }
}

test('console auth on the current OS persists scrypt users and supports cookie login, rate limits and password replacement', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'phase2-console-auth-')))
  const auths: StandaloneAgentConsoleAuth[] = []
  t.after(async () => {
    for (const auth of auths) await auth.close()
    await rm(root, { recursive: true, force: true })
  })
  const controller = new AbortController()
  const guard = {
    signal: controller.signal,
    isCurrent: () => !controller.signal.aborted,
    ensureCurrent() { controller.signal.throwIfAborted() },
  }
  let at = 100_000
  const userFile = path.join(root, 'auth', 'users.json')
  const open = async () => {
    const auth = await openStandaloneAgentConsoleAuth({ userFile, authority: guard, allowSetup: true, sessionTtlMs: 1000, now: () => at })
    auths.push(auth)
    return auth
  }
  const auth = await open()
  const setup = await auth.run('setup', account, empty, guard)
  assert.equal(setup.username, account.username)
  const login = await auth.run('login', account, empty, guard)
  assert.match(login.cookie ?? '', /^shiloh_console_sid=[a-f0-9]{64}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=1$/u)
  const credentials = cookieCredentials(login.cookie)
  const principal = await auth.authenticate(credentials, guard)
  assert.ok(principal)
  assert.equal(principal.username, account.username)
  assert.equal(principal.via, 'session')
  at += 1000
  assert.equal(await auth.authenticate(credentials, guard), undefined)

  for (let attempt = 0; attempt < 5; attempt++) {
    await assert.rejects(auth.run('login', { ...account, password: 'wrong-password' }, empty, guard), { code: 'unauthorized' })
  }
  await assert.rejects(auth.run('login', account, empty, guard), { code: 'unauthorized' })
  at += 15 * 60_000 + 1
  assert.equal((await auth.run('login', account, empty, guard)).username, account.username)
  const raw = await readFile(userFile, 'utf8')
  const [saved] = JSON.parse(raw).users
  assert.match(saved.salt, /^[a-f0-9]{32}$/u)
  assert.equal(saved.hash, scryptSync(account.password, saved.salt, 64).toString('hex'))
  assert.equal(raw.includes(account.password), false)
  await auth.close()

  const reopened = await open()
  const reopenedCredentials = cookieCredentials((await reopened.run('login', account, empty, guard)).cookie)
  const reopenedPrincipal = await reopened.authenticate(reopenedCredentials, guard)
  assert.ok(reopenedPrincipal)
  const newPassword = 'replaced-console-auth-test-password'
  await reopened.run('password', { oldPassword: account.password, newPassword }, reopenedCredentials, { ...guard, principal: reopenedPrincipal })
  assert.equal(await reopened.authenticate(reopenedCredentials, guard), undefined)
  assert.deepEqual(await readdir(path.dirname(userFile)), ['users.json'])
  await reopened.close()

  const replaced = await open()
  await assert.rejects(replaced.run('login', account, empty, guard), { code: 'unauthorized' })
  const changed = await replaced.run('login', { ...account, password: newPassword }, empty, guard)
  assert.equal((await replaced.authenticate(cookieCredentials(changed.cookie), guard))?.username, account.username)
  controller.abort()
  await assert.rejects(replaced.authenticate(cookieCredentials(changed.cookie), guard), { code: 'conflict' })
})

test('console auth rejects noncanonical paths, junctions, hard links and competing lockfiles', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'phase2-console-paths-')))
  const authority = {
    signal: new AbortController().signal,
    isCurrent: () => true,
    ensureCurrent() {},
  }
  let auth: StandaloneAgentConsoleAuth | undefined
  t.after(async () => {
    await auth?.close()
    await rm(root, { recursive: true, force: true })
  })
  const directory = path.join(root, 'auth')
  const userFile = path.join(directory, 'users.json')
  const alias = path.join(root, 'alias')
  await mkdir(directory, { mode: 0o700 })
  await symlink(directory, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const open = (file: string) => openStandaloneAgentConsoleAuth({ userFile: file, authority, allowSetup: true })
  await assert.rejects(open(path.join(alias, 'users.json')), { code: 'unavailable' })
  await assert.rejects(open(root + path.sep + '..' + path.sep + 'users.json'), { code: 'invalid_request' })
  const source = path.join(root, 'source.json')
  await writeFile(source, '{"users":[]}', { mode: 0o600 })
  await link(source, userFile)
  await assert.rejects(open(userFile), { code: 'unavailable' })
  await rm(userFile)

  const lock = userFile + '.lock'
  await writeFile(lock, 'competing writer', { flag: 'wx', mode: 0o600 })
  auth = await open(userFile)
  await assert.rejects(auth.run('setup', account, empty, authority), { code: 'conflict' })
  assert.equal(await readFile(lock, 'utf8'), 'competing writer')
  await assert.rejects(readFile(userFile), { code: 'ENOENT' })
})

test('login slot eviction prefers expired entries and never replaces a locked record', () => {
  const at = 2_000_000
  const entries = new Map(Array.from({length:1024}, (_,i) => [String(i), {count:1,firstAt:at,lockedUntil:at+5000}]))
  entries.get('1')!.lockedUntil = 0
  entries.set('900',{count:1,firstAt:0,lockedUntil:0})
  reserveAttempt(entries, 'new', at)
  assert.equal(entries.has('900'),false)
  assert.ok(entries.has('0') && entries.has('1'))
  entries.set('900',entries.get('0')!)
  entries.get('1')!.lockedUntil = at + 1000
  assert.throws(() => reserveAttempt(entries,'new',at))
  assert.equal(entries.size,1024)
  reserveAttempt(entries,'new',at+1001)
  assert.equal(entries.has('1'),false)
})

test('password admission queues briefly, skips cancelled requests and drains on shutdown', async () => {
  const queue = new PasswordQueue(), stop = new AbortController(), signal = new AbortController().signal
  const releases = await Promise.all(Array.from({length:5}, () => queue.enter(signal)))
  const cancelled = queue.enter(stop.signal), next = queue.enter(signal), waiting = queue.enter(signal)
  stop.abort()
  await assert.rejects(cancelled)
  releases[0]!()
  const release = await next
  queue.close()
  await assert.rejects(waiting)
  release()
  for (const end of releases.slice(1)) end()
  await assert.rejects(queue.enter(signal))
})
