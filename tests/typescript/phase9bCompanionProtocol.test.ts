import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { NodeReleaseManifest } from '../../packages/core/contracts/deviceOta.js'
import { buildDeviceKernelToolName, parseDeviceGatewayFrame } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createPcDesktopNode, type PcDesktopNodeOptions } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'
import { createServerOpsNode, createServerOpsWsConnector } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { createWsDeviceClientTransport } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'

type Frame<T extends DeviceGatewayFrame['type']> = Extract<DeviceGatewayFrame, { type: T }>

const agentId = 'shiloh-companion'
const ownerUserId = 'owner-01'
const desktopId = 'companion-pc'
const serverId = 'companion-nas'
const hostSecret = 'fixture-model-api-secret'
const appName = 'companion-fixture'
const approvalTool = buildDeviceKernelToolName(desktopId, 'pc_launch_app')
const screenshot = {
  kind: 'image', name: 'desktop.png', mime: 'image/png',
  base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQioAAAAASUVORK5CYII=',
} as const
const prompt = { type: 'client_prompt', requestId: 'with-attachments', prompt: 'Review the screenshot' } as const
const deadline = () => AbortSignal.timeout(5_000)

async function waitFor<T>(read: () => T | undefined, label = 'test condition'): Promise<T> {
  const signal = deadline()
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    try { await delay(10, undefined, { signal }) }
    catch (error) { throw new Error('Timed out waiting for ' + label, { cause: error }) }
  }
}

test('client prompts sanitize attachment metadata and enforce count, Base64 and inbound frame limits', () => {
  const file = { kind: 'file', name: 'notes.txt', mime: 'text/plain', base64: 'bm90ZXM=' }
  assert.deepEqual(parseDeviceGatewayFrame(JSON.stringify({
    ...prompt, attachments: [{ ...screenshot, name: ' desktop.png ', mime: 'IMAGE/PNG' }, file],
  })), { ...prompt, attachments: [screenshot, file] })
  const part = { kind: 'file', base64: 'A'.repeat(3_000_000) }
  const atLimit = [part, part, { kind: 'image' }, { kind: 'file', base64: '' }]
  assert.deepEqual(parseDeviceGatewayFrame({ ...prompt, attachments: atLimit }), { ...prompt, attachments: atLimit })
  const sync = { type: 'companion_sync', requestId: 'sync' }
  const decision = { type: 'approval_decision', requestId: 'decide', commitmentId: 'commit-1', action: 'reject', reason: 'Skip this action' }
  assert.deepEqual(parseDeviceGatewayFrame(sync), sync)
  assert.deepEqual(parseDeviceGatewayFrame(decision), decision)
  for (const attachments of [
    Array(5).fill(screenshot), [part, part, { kind: 'file', base64: 'AAAA' }], null, {},
    [{ ...screenshot, kind: 'audio' }], [{ ...screenshot, url: 'https://example.invalid/desktop.png' }],
    [{ ...screenshot, name: '../desktop.png' }], [{ ...screenshot, name: 'desktop.png\r\n' }],
    [{ ...screenshot, name: 'x'.repeat(257) }], [{ ...screenshot, mime: 'image/png;charset=utf-8' }],
    [{ ...screenshot, mime: 'image/' + 'x'.repeat(123) }], [{ ...screenshot, mime: 123 }],
    [{ ...screenshot, base64: 'AAAA\n' }], [{ ...screenshot, base64: 'A===' }], [{ ...screenshot, base64: 'AAAK' }],
  ]) {
    assert.throws(() => parseDeviceGatewayFrame({ ...prompt, attachments }), TypeError)
  }
  assert.throws(() => parseDeviceGatewayFrame({ ...sync, ownerUserId }), TypeError)
  assert.throws(() => parseDeviceGatewayFrame({ ...decision, action: 'allow' }), TypeError)
  assert.throws(() => parseDeviceGatewayFrame({ ...decision, reason: 123 }), TypeError)
})

async function startRuntime(t: TestContext, modelFetch: typeof fetch = async () => assert.fail('Unexpected model call')) {
  const dataDir = await mkdtemp(join(tmpdir(), 'shiloh-phase9b-'))
  const personas = [
    { id: 'default', name: '希洛' }, { id: 'xingcai', name: '星彩' }, { id: 'ruanxi', name: '阮溪' },
  ]
  const runtime = createStandaloneJarvisRuntime({
    dataDir, agentId, ownerUserId, env: {}, fetch: modelFetch,
    resolveChatBackend: () => ({ apiUrl: 'https://model.example.invalid/v1', apiKey: hostSecret, model: 'fixture' }),
    personaCatalog: {
      listPersonas: () => personas,
      resolvePersonaById(id) {
        const persona = personas.find(candidate => candidate.id === id)
        return persona && { id, persona: { name: persona.name } }
      },
    },
  })
  const http = createServer()
  t.after(async () => {
    try { await runtime.close() }
    finally {
      try {
        if (http.listening) {
          await new Promise<void>((resolve, reject) => http.close(error => { if (error) reject(error); else resolve() }))
        }
      } finally { await rm(dataDir, { recursive: true, force: true }) }
    }
  })
  runtime.wsDeviceServer.attachToHttpServer(http)
  const listening = once(http, 'listening', { signal: deadline() })
  http.listen(0, '127.0.0.1')
  await listening
  const address = http.address()
  assert.ok(address && typeof address !== 'string')
  const url = 'ws://127.0.0.1:' + address.port + '/ws/devices'

  async function connectDesktop(deviceId: string, userId = ownerUserId, launchApp?: PcDesktopNodeOptions['launchApp']) {
    const identity = { deviceId, name: deviceId, platform: 'windows_pc', ownerUserId: userId } as const
    const { token } = runtime.deviceGateway.issuePairingTicket(identity)
    const replies: Frame<'client_reply'>[] = []
    const states: Frame<'companion_state'>[] = []
    const notifications: Frame<'ui_notify'>[] = []
    const pongs: number[] = []
    const node = createPcDesktopNode({
      ...identity, token, allowlist: { allowedApps: [appName] }, ...(launchApp ? { launchApp } : {}),
      onClientReply: frame => { replies.push(frame) },
      onCompanionState: frame => { states.push(frame) },
      onUiNotify: frame => { notifications.push(frame) },
      connectTransport: handlers => createWsDeviceClientTransport({
        ...handlers, url,
        onFrame(frame) {
          if (frame.type === 'heartbeat_pong') pongs.push(frame.ts)
          handlers.onFrame(frame)
        },
      }),
    })
    t.after(() => node.disconnect())
    assert.equal(await node.connect(), true)
    return {
      node, replies, states, notifications,
      reply: (id: string) => waitFor(() => replies.find(frame => frame.requestId === id), 'reply to ' + id),
      state: (id: string) => waitFor(() => states.find(frame => frame.requestId === id), 'state for ' + id),
      async flush() {
        const received = pongs.length
        assert.equal(await node.sendFrame({ type: 'heartbeat_ping', ts: Date.now() }), true)
        await waitFor(() => pongs[received], 'heartbeat from ' + deviceId)
      },
    }
  }

  return { runtime, url, connectDesktop }
}

test('the WebSocket endpoint rejects over-limit attachments and frames larger than 8 MiB', { timeout: 15_000 }, async t => {
  const { runtime, url } = await startRuntime(t)
  const base64Part = { kind: 'image', base64: 'A'.repeat(3_000_000) }
  const invalidMessages = [
    { data: JSON.stringify({ ...prompt, attachments: Array(5).fill(screenshot) }), code: 4002 },
    { data: JSON.stringify({ ...prompt, attachments: [base64Part, base64Part, screenshot] }), code: 4002 },
    { data: 'x'.repeat(8 * 1024 * 1024 + 1), code: 1009 },
  ]
  for (const [index, { data, code }] of invalidMessages.entries()) {
    const deviceId = 'invalid-pc-' + index
    const { token } = runtime.deviceGateway.issuePairingTicket({ deviceId, name: deviceId, platform: 'windows_pc', ownerUserId })
    const socket = new WebSocket(url)
    t.after(() => socket.close())
    await once(socket, 'open', { signal: deadline() })
    const hello = once(socket, 'message', { signal: deadline() })
    socket.send(JSON.stringify({ type: 'auth_hello', deviceId, token, version: '1.0.0', capabilities: [] }))
    const [event] = await hello as [MessageEvent<string>]
    assert.equal(JSON.parse(event.data).type, 'auth_ok')
    const closed = once(socket, 'close', { signal: deadline() })
    socket.send(data)
    const [result] = await closed as [CloseEvent]
    assert.equal(result.code, code)
  }
})

test('the client transport rejects malformed replies and nested companion state', { timeout: 15_000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    for (const client of server.clients) client.terminate()
    await new Promise<void>((resolve, reject) => server.close(error => { if (error) reject(error); else resolve() }))
  })
  await once(server, 'listening', { signal: deadline() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = 'ws://127.0.0.1:' + address.port
  const reply = { type: 'client_reply', requestId: 'reply', status: 'completed', reply: 'Done', ts: 0 }
  const state = { type: 'companion_state', personaName: '希洛', devices: [], pendingApprovals: [], recentTasks: [], ts: 0 }
  for (const frame of [
    { ...reply, status: 'running' }, { ...reply, pendingApprovals: [{ id: 'one', title: 'Test', argumentsJson: '{}' }] },
    { ...state, devices: [{ deviceId: desktopId, name: 'PC', platform: 'windows_pc', online: 'yes', version: '1', capabilitiesCount: 0 }] },
    { ...state, pendingApprovals: [{ id: 'one', title: 'Test', riskTier: 'critical', createdAt: 0 }] },
    { ...state, recentTasks: [{ taskId: 'one', title: 'Test', targetDeviceId: desktopId, status: 'completed', updatedAt: -1 }] },
  ]) {
    const incoming = once(server, 'connection', { signal: deadline() })
    let closeReason: string | undefined
    const transport = await createWsDeviceClientTransport({
      url, onFrame: () => assert.fail('Invalid frame reached the handler'),
      onClose: reason => { closeReason = reason },
    })
    t.after(() => transport.close())
    const [peer] = await incoming as [ServerSocket]
    peer.send(JSON.stringify(frame))
    assert.equal(await waitFor(() => closeReason), 'invalid_gateway_frame')
  }
})

function completion(delta: Record<string, unknown>, finishReason = 'stop'): Response {
  return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] }) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('Desktop and Server Ops share the loopback gateway with persona replies, sync, and L2 decisions', { timeout: 20_000 }, async t => {
  const modelRequests: string[] = []
  const { runtime, url, connectDesktop } = await startRuntime(t, async (_url, init) => {
    const body = String(init?.body)
    modelRequests.push(body)
    const { messages } = JSON.parse(body) as { messages: { role: string; content: unknown }[] }
    if (messages.at(-1)?.role === 'tool') return completion({ content: 'Please confirm the app launch.' })
    const userText = JSON.stringify(messages.filter(message => message.role === 'user').at(-1)?.content)
    if (userText.includes('Launch the fixture app')) {
      return completion({ tool_calls: [{
        index: 0, id: 'call-launch', function: { name: approvalTool, arguments: JSON.stringify({ appName }) },
      }] }, 'tool_calls')
    }
    return completion({ content: userText.includes('Echo the fixture credential') ? hostSecret : 'Review complete.' })
  })
  const { schema: _schema, version, updatedAt: _updatedAt, ...settings } = await runtime.settingsStore.load()
  const saved = await runtime.settingsStore.save({
    ...settings, personaBindings: { defaultPersonaId: 'ruanxi', devicePersonas: { [desktopId]: 'xingcai' }, groupPersonas: {} },
  }, { expectedVersion: version })
  assert.ok(saved.ok)
  runtime.start()
  await waitFor(() => runtime.getSettings().version === saved.snapshot.version ? true : undefined)

  const launched: string[] = []
  const owner = await connectDesktop(desktopId, ownerUserId, name => { launched.push(name) })
  const observer = await connectDesktop('observer-pc')
  const offline = await connectDesktop('offline-pc')
  offline.node.disconnect()
  await waitFor(() => runtime.deviceGateway.listKnownDevices?.(ownerUserId)
    .find(device => device.deviceId === 'offline-pc' && !device.online))
  const server = { deviceId: serverId, name: 'NAS', platform: 'nas', ownerUserId } as const
  const { token } = runtime.deviceGateway.issuePairingTicket(server)
  const serverNotifications: Frame<'ui_notify'>[] = []
  const serverNode = createServerOpsNode({
    ...server, agentId, token, connectTransport: createServerOpsWsConnector(url),
    onUiNotify: frame => { serverNotifications.push(frame) },
  })
  t.after(() => serverNode.disconnect())
  assert.equal(await serverNode.connect(), true)

  const file = { kind: 'file', name: 'notes.txt', mime: 'text/plain',
    base64: Buffer.from('fixture attachment preview\n'.repeat(40_000)).toString('base64') } as const
  assert.ok(file.base64.length > 1024 * 1024)
  assert.equal(await owner.node.sendClientPrompt({ ...prompt, targetDeviceId: serverId, attachments: [screenshot, file] }), true)
  const task = await owner.reply(prompt.requestId)
  assert.equal(task.status, 'failed')
  assert.equal(task.personaName, '星彩')
  assert.equal(task.reply, '会话已结束，外部执行结果待核实，请勿重复派发。')
  assert.equal(runtime.crossDeviceOrchestrator.listTasks()[0]?.status, 'unknown')
  assert.ok(task.taskId)
  const attachmentRequest = await waitFor(() => modelRequests.find(request => request.includes(screenshot.base64)))
  assert.match(attachmentRequest, /星彩/u)
  assert.match(attachmentRequest, /fixture attachment preview/u)
  assert.match((await waitFor(() => owner.notifications.find(frame => frame.message === task.reply))).title, /^星彩/u)

  assert.equal(await owner.node.sendClientPrompt({ requestId: 'credential', prompt: 'Echo the fixture credential' }), true)
  assert.equal((await owner.reply('credential')).status, 'completed')
  assert.equal(JSON.stringify([owner.replies, owner.notifications]).includes(hostSecret), false)
  assert.equal(await owner.node.sendClientPrompt({ requestId: 'unknown-target', prompt: 'Check status', targetDeviceId: 'unknown-pc' }), true)
  assert.equal((await owner.reply('unknown-target')).status, 'failed')

  assert.equal(await owner.node.sendClientPrompt({ requestId: 'app-launch', prompt: 'Launch the fixture app' }), true)
  const awaiting = await owner.reply('app-launch')
  assert.equal(awaiting.status, 'awaiting_approval')
  assert.equal(awaiting.personaName, '星彩')
  assert.equal(awaiting.pendingApprovals?.length, 1)
  const toApprove = awaiting.pendingApprovals?.[0]
  assert.ok(toApprove)
  assert.deepEqual(Object.keys(toApprove).sort(), ['id', 'summary', 'title'])
  assert.deepEqual(launched, [])

  const webTurn = await runtime.kernel.runTurn({
    turnId: 'web-approval', platform: 'web', scope: { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:default' },
    senderId: ownerUserId, senderName: 'Owner', text: 'Launch the fixture app', directlyAddressed: true, occurredAt: Date.now(),
  })
  assert.equal(webTurn.status, 'awaiting_approval')
  const toReject = webTurn.pendingApprovals[0]?.commitmentId
  assert.ok(toReject)
  const pushed = await waitFor(() => observer.states.find(frame => frame.requestId === undefined &&
    frame.pendingApprovals.some(approval => approval.id === toReject)))
  assert.equal(pushed.personaName, '阮溪')

  assert.equal(await owner.node.requestCompanionSync('sync'), true)
  const state = await owner.state('sync')
  assert.equal(state.personaName, '星彩')
  assert.deepEqual(state.devices.find(device => device.deviceId === desktopId), {
    deviceId: desktopId, name: desktopId, platform: 'windows_pc', online: true,
    version: '1.0.0', capabilitiesCount: owner.node.getStatus().capabilities.length,
  })
  assert.equal(state.devices.find(device => device.deviceId === 'offline-pc')?.online, false)
  assert.deepEqual(state.pendingApprovals.map(approval => approval.id).sort(), [toApprove.id, toReject].sort())
  assert.ok(state.pendingApprovals.every(approval => approval.riskTier === 'L2_CONFIRM_REQUIRED'))
  assert.deepEqual(state.recentTasks.find(record => record.taskId === task.taskId), {
    taskId: task.taskId, title: prompt.prompt, targetDeviceId: serverId, status: 'running', summary: '执行结果待核实，请勿重试。',
    updatedAt: runtime.crossDeviceOrchestrator.listTasks()[0]?.updatedAt,
  })

  assert.equal(await owner.node.sendApprovalDecision({ requestId: 'approve', commitmentId: toApprove.id, action: 'approve' }), true)
  assert.equal((await owner.reply('approve')).status, 'completed')
  assert.deepEqual((await owner.state('approve')).pendingApprovals.map(approval => approval.id), [toReject])
  assert.equal((await runtime.storage.commitments.get(toApprove.id))?.status, 'completed')
  assert.deepEqual(launched, [appName])
  assert.equal(await owner.node.sendApprovalDecision({ requestId: 'approve-again', commitmentId: toApprove.id, action: 'approve' }), true)
  assert.equal((await owner.reply('approve-again')).status, 'failed')

  assert.equal(await owner.node.sendApprovalDecision({ requestId: 'reject', commitmentId: toReject, action: 'reject', reason: 'Skip for now' }), true)
  assert.equal((await owner.reply('reject')).status, 'completed')
  assert.deepEqual((await owner.state('reject')).pendingApprovals, [])
  const rejected = await runtime.storage.commitments.get(toReject)
  assert.equal(rejected?.status, 'cancelled')
  assert.equal(rejected.failureReason, 'Skip for now')
  assert.deepEqual(launched, [appName])
  await waitFor(() => observer.states.find(frame => frame.requestId === undefined && frame.pendingApprovals.length === 0))
  const updates = runtime.eventBus.listRecent({ category: 'approval_update' })
  assert.ok(updates.some(event => event.payload.id === toApprove.id && event.payload.status === 'executed'))
  assert.ok(updates.some(event => event.payload.id === toReject && event.payload.status === 'cancelled'))

  assert.equal(await serverNode.sendClientPrompt({ requestId: 'server-after-refresh', prompt: 'Check status' }), true)
  assert.equal((await waitFor(() => serverNotifications.find(frame => frame.message === 'Review complete.'))).title, '阮溪')
  assert.equal(serverNode.getStatus().connected, true)
})

test('foreign devices cannot read Owner state, submit Owner prompts, or decide approvals', { timeout: 15_000 }, async t => {
  const { runtime, connectDesktop } = await startRuntime(t)
  const createApproval = (id: string, approvalAgentId: string) => runtime.storage.commitments.create({
    id, agentId: approvalAgentId, trustDomain: 'owner',
    target: { agentId: approvalAgentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'owner' },
    createdBy: ownerUserId, kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED',
    title: 'Pending action', payloadJson: '{}', scheduleAt: 0, now: 0,
  })
  const { record: ownerApproval } = await createApproval('owner-approval', agentId)
  const { record: foreignApproval } = await createApproval('other-approval', 'other-agent')
  const foreign = await connectDesktop('foreign-pc', 'other-owner')
  const owner = await connectDesktop(desktopId)
  assert.ok(runtime.deviceGateway.listKnownDevices)
  const listKnownDevices = t.mock.fn(runtime.deviceGateway.listKnownDevices)
  runtime.deviceGateway.listKnownDevices = listKnownDevices
  const protectedApis = [
    t.mock.method(runtime.storage.commitments, 'get'), t.mock.method(runtime.storage.commitments, 'list'),
    t.mock.method(runtime.crossDeviceOrchestrator, 'listTasks'), listKnownDevices,
    t.mock.method(runtime.kernel, 'approvePendingAction'), t.mock.method(runtime.storage.commitments, 'reject'),
    t.mock.method(runtime.crossDeviceOrchestrator, 'handleClientPrompt'),
  ]
  assert.equal(await foreign.node.requestCompanionSync('foreign-sync'), true)
  assert.equal(await foreign.node.sendClientPrompt({ requestId: 'foreign-prompt', prompt: 'Read owner tasks' }), true)
  for (const action of ['approve', 'reject'] as const) {
    assert.equal(await foreign.node.sendApprovalDecision({ requestId: 'foreign-' + action, commitmentId: ownerApproval.id, action }), true)
  }
  await foreign.flush()
  assert.deepEqual(protectedApis.map(method => method.mock.callCount()), Array(protectedApis.length).fill(0))
  assert.deepEqual(foreign.states, [])
  assert.deepEqual(foreign.replies, [])
  assert.equal((await runtime.storage.commitments.get(ownerApproval.id))?.status, 'awaiting_approval')

  assert.equal(await owner.node.requestCompanionSync('owner-sync'), true)
  const ownerState = await owner.state('owner-sync')
  assert.deepEqual(ownerState.devices.map(device => device.deviceId), [desktopId])
  assert.deepEqual(ownerState.pendingApprovals.map(approval => approval.id), [ownerApproval.id])
  for (const action of ['approve', 'reject'] as const) {
    const requestId = 'wrong-agent-' + action
    assert.equal(await owner.node.sendApprovalDecision({ requestId, commitmentId: foreignApproval.id, action }), true)
    assert.equal((await owner.reply(requestId)).status, 'failed')
    await owner.state(requestId)
  }
  assert.equal((await runtime.storage.commitments.get(foreignApproval.id))?.status, 'awaiting_approval')
  assert.deepEqual(runtime.eventBus.listRecent({ category: 'approval_update' }), [])

  await runtime.eventBus.publish({
    category: 'approval_update', source: 'fixture', severity: 'info', title: 'Approval updated', summary: 'Owner approval created',
    trustDomain: 'owner', agentId, payload: { id: ownerApproval.id, status: 'awaiting_approval' },
  })
  await waitFor(() => owner.states.find(frame => frame.requestId === undefined), 'Owner approval push')
  await foreign.flush()
  assert.deepEqual(foreign.states, [])
})

test('SHILOH_NODE_RELEASE_DIR can host the latest OTA release and explicit options take precedence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shiloh-phase9b-ota-'))
  const runtimes: ReturnType<typeof createStandaloneJarvisRuntime>[] = []
  t.after(async () => {
    try { await Promise.all(runtimes.map(runtime => runtime.close())) }
    finally { await rm(dir, { recursive: true, force: true }) }
  })
  const releaseDir = join(dir, 'releases')
  await mkdir(releaseDir)
  const archive = Buffer.from('fixture release')
  const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
  const manifest: NodeReleaseManifest = {
    schema: 1, releaseId: 'fixture', version: '9.2.0', commit: 'a'.repeat(40), createdAt: 1,
    tarballFile: 'shiloh-node-fixture.tar.gz', sha256: sha256(archive), sizeBytes: archive.length,
    files: { 'package.json': sha256(Buffer.from('{}')) },
  }
  await writeFile(join(releaseDir, manifest.tarballFile), archive)
  await writeFile(join(releaseDir, 'node-release-manifest.json'), JSON.stringify(manifest))
  const options = { agentId, ownerUserId, env: { SHILOH_NODE_RELEASE_DIR: '  ' + releaseDir + '  ' }, resolveChatBackend: () => ({}), fetch }
  const envRuntime = createStandaloneJarvisRuntime({ ...options, dataDir: join(dir, 'db-env') })
  runtimes.push(envRuntime)
  assert.deepEqual(envRuntime.deviceOtaService.getLatestRelease(), manifest)
  const explicitRuntime = createStandaloneJarvisRuntime({ ...options, dataDir: join(dir, 'db-explicit'), nodeReleaseDir: join(dir, 'missing') })
  runtimes.push(explicitRuntime)
  assert.equal(explicitRuntime.deviceOtaService.getLatestRelease(), null)
})
