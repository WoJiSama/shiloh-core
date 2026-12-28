import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, get } from 'node:http'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisEventStreamService } from '../../apps/server/bootstrap/standaloneAgentConsoleEvents.js'
import type { AgentConsoleAuthPort, AgentConsolePrincipal } from '../../packages/core/contracts/agentConsole.js'
import type { DeviceNodeGateway } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEventBus } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { JarvisLiveStreamEvent } from '../../packages/plugin-sdk/contracts/jarvisSettings.js'
import { buildDeviceKernelToolName } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createPcDesktopNode } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'
import { createServerOpsNode } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { createWsDeviceServer, type WsDeviceServerOptions } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceServer.js'
import { createWsDeviceClientTransport } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'jarvis-test'
const ownerUserId = 'owner-01'
const now = () => 1_700_000_000_000
const devicePath = '/ws/devices'
const streamPath = '/api/jarvis/events/stream'
const principal: AgentConsolePrincipal = { id: ownerUserId, username: 'Owner', via: 'token' }
const deadline = () => AbortSignal.timeout(5_000)

async function startDeviceServer(t: TestContext, options: Omit<WsDeviceServerOptions, 'gateway'> = {}) {
  const clock = options.now ?? now
  const gateway = createDeviceNodeGateway({ now: clock })
  const deviceServer = createWsDeviceServer({ ...options, gateway, now: clock })
  const httpServer = createServer((_req, res) => res.end())
  deviceServer.attachToHttpServer(httpServer)
  t.after(async () => {
    try { await deviceServer.close() } finally {
      if (httpServer.listening) {
        await new Promise<void>((resolve, reject) => httpServer.close(error => { if (error) reject(error); else resolve() }))
      }
    }
  })

  const listening = once(httpServer, 'listening')
  httpServer.listen(0, '127.0.0.1')
  await listening
  const address = httpServer.address()
  assert.ok(address && typeof address !== 'string')
  return { gateway, deviceServer, httpServer, httpUrl: `http://127.0.0.1:${address.port}`, wsUrl: `ws://127.0.0.1:${address.port}` }
}

async function runReadTool(t: TestContext, gateway: DeviceNodeGateway, deviceId: string, toolName: string) {
  const name = buildDeviceKernelToolName(deviceId, toolName)
  const projectedTools = () => gateway.projectKernelTools({ ownerUserId })
  assert.equal(projectedTools().find(tool => tool.name === name)?.riskTier, 'L0_READ')

  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: now() })
  t.after(() => storage.close())
  const kernel = createAgentKernel({
    storage, defaultModel: 'test', baseSystemPrompt: 'Read device status.', now, toolResolver: projectedTools,
    modelProvider: {
      async *streamCompletion(request) {
        const last = request.messages.at(-1)
        if (last?.role === 'tool') {
          assert.ok(last.content)
          yield { type: 'text_delta', delta: last.content }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        assert.ok(request.tools?.some(tool => tool.function.name === name))
        yield { type: 'tool_call_delta', index: 0, id: 'read-device', name, argumentsDelta: '{}' }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    },
  })
  const turn = await kernel.runTurn({
    turnId: 'read-device', platform: 'web', senderId: ownerUserId, senderName: 'Owner', directlyAddressed: true,
    scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: ownerUserId },
    text: 'Read the device status.', occurredAt: now(), signal: deadline(),
  })
  assert.equal(turn.status, 'completed', turn.errorMessage)
  assert.equal(turn.toolCallsExecuted, 1)
  assert.deepEqual(turn.pendingApprovals, [])
  return JSON.parse(turn.replyText) as unknown
}

async function waitFor(condition: () => boolean): Promise<void> {
  const signal = deadline()
  while (!condition()) await delay(10, undefined, { signal })
}

async function openSocket(url: string): Promise<WebSocket> {
  const socket = new WebSocket(url)
  await once(socket, 'open', { signal: deadline() })
  return socket
}

function upgradeStatus(url: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const request = get(url, {
      signal: deadline(),
      headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    }, response => {
      response.once('error', reject)
      response.once('end', () => resolve(response.statusCode))
      response.resume()
    })
    request.once('error', reject)
    request.once('upgrade', (response, socket) => {
      socket.destroy()
      resolve(response.statusCode)
    })
  })
}

test('Server Ops pairs over WebSocket and the kernel returns parsed disk usage', { timeout: 10_000 }, async t => {
  const { gateway, deviceServer, wsUrl } = await startDeviceServer(t)
  const device = { deviceId: 'nas-01', name: 'NAS', platform: 'nas', ownerUserId } as const
  const { token } = gateway.issuePairingTicket(device)
  const calls: Array<{ command: string; args: readonly string[] }> = []
  const node = createServerOpsNode({
    ...device, token, agentId, now,
    connectTransport: handlers => createWsDeviceClientTransport({ ...handlers, url: wsUrl + devicePath }),
    async runCommand(command, args) {
      calls.push({ command, args })
      return { stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100000 42000 58000 42% /data\n', stderr: '' }
    },
  })
  t.after(() => node.disconnect())

  assert.equal(await node.connect(), true)
  assert.equal(node.getStatus().connected, true)
  assert.equal(deviceServer.getConnectedCount(), 1)
  assert.deepEqual(gateway.listConnectedDevices().map(device => device.deviceId), ['nas-01'])
  assert.deepEqual(await runReadTool(t, gateway, device.deviceId, 'disk_usage'), [
    { filesystem: '/dev/sda1', mount: '/data', sizeKb: 100000, usedKb: 42000, availableKb: 58000, usePercent: 42 },
  ])
  assert.deepEqual(calls, [{ command: 'df', args: ['-P', '-k'] }])
})

test('PC Desktop pairs over WebSocket, serves system info, and disconnects on revocation', { timeout: 10_000 }, async t => {
  const { gateway, deviceServer, wsUrl } = await startDeviceServer(t)
  const device = { deviceId: 'pc-01', name: 'Desktop', platform: 'windows_pc', ownerUserId } as const
  const { token } = gateway.issuePairingTicket(device)
  const systemInfo = { hostname: 'Owner desktop', platform: 'win32', totalMemoryBytes: 4_294_967_296 }
  const node = createPcDesktopNode({
    ...device, token, now, readSystemInfo: () => systemInfo,
    connectTransport: handlers => createWsDeviceClientTransport({ ...handlers, url: wsUrl + devicePath }),
  })
  t.after(() => node.disconnect())

  assert.equal(await node.connect(), true)
  assert.equal(deviceServer.getConnectedCount(), 1)
  assert.deepEqual(await runReadTool(t, gateway, device.deviceId, 'pc_system_info'), systemInfo)
  assert.equal(gateway.revokeDevice(device.deviceId, 'owner_revoked'), true)
  await waitFor(() => deviceServer.getConnectedCount() === 0 && !node.getStatus().connected)
  assert.deepEqual(gateway.listConnectedDevices(), [])
  assert.equal(await node.connect(), false)
  assert.equal(deviceServer.getConnectedCount(), 0)
})

test('the device endpoint rejects binary frames with code 4002', { timeout: 10_000 }, async t => {
  const { deviceServer, wsUrl } = await startDeviceServer(t)
  const socket = await openSocket(wsUrl + devicePath)
  const closed = once(socket, 'close', { signal: deadline() })
  socket.send(new Uint8Array([123, 125]))
  const [event] = await closed as [CloseEvent]
  assert.equal(event.code, 4002)
  assert.equal(event.reason, 'binary_frames_unsupported')
  await waitFor(() => deviceServer.getConnectedCount() === 0)
})

test('the device endpoint enforces the configured payload limit', { timeout: 10_000 }, async t => {
  const { deviceServer, wsUrl } = await startDeviceServer(t, { maxPayloadBytes: 32 })
  const socket = await openSocket(wsUrl + devicePath)
  const closed = once(socket, 'close', { signal: deadline() })
  socket.send('x'.repeat(33))
  const [event] = await closed as [CloseEvent]
  assert.equal(event.code, 1009)
  await waitFor(() => deviceServer.getConnectedCount() === 0)
})

test('unmatched upgrades return 404 and can be handled by another listener', { timeout: 10_000 }, async t => {
  const { httpServer, httpUrl } = await startDeviceServer(t)
  assert.equal(await upgradeStatus(httpUrl + '/ws/other'), 404)

  httpServer.once('upgrade', (request, socket) => {
    assert.equal(request.url, '/ws/other')
    socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n')
  })
  assert.equal(await upgradeStatus(httpUrl + '/ws/other'), 204)
})

test('the device endpoint caps connections and shuts down all attachments', { timeout: 10_000 }, async t => {
  const path = '/ws/custom-devices'
  const { gateway, deviceServer, httpServer, httpUrl, wsUrl } = await startDeviceServer(t, { path, maxConnections: 1 })
  const anotherServer = createServer()
  const detach = deviceServer.attachToHttpServer(anotherServer)
  assert.equal(deviceServer.attachToHttpServer(anotherServer), detach)
  detach()
  assert.equal(anotherServer.listenerCount('upgrade'), 0)
  deviceServer.attachToHttpServer(anotherServer)
  assert.equal(await upgradeStatus(httpUrl + devicePath), 404)

  const socket = await openSocket(wsUrl + path + '?client=test')
  assert.equal(deviceServer.getConnectedCount(), 1)
  assert.equal(gateway.listConnectedDevices().length, 0)
  assert.equal(await upgradeStatus(httpUrl + path), 503)
  const closed = once(socket, 'close', { signal: deadline() })
  const closing = deviceServer.close()
  assert.equal(deviceServer.close(), closing)
  const [event] = await closed as [CloseEvent]
  assert.equal(event.code, 1001)
  assert.equal(event.reason, 'server_shutdown')
  await closing
  assert.equal(deviceServer.getConnectedCount(), 0)
  assert.equal(httpServer.listenerCount('upgrade'), 0)
  assert.equal(anotherServer.listenerCount('upgrade'), 0)
})

function eventFixture() {
  const bus = createJarvisEventBus({ now })
  let activeSubscriptions = 0
  const eventBus: JarvisEventBus = {
    ...bus,
    subscribe(listener) {
      const unsubscribe = bus.subscribe(listener)
      activeSubscriptions++
      return () => { unsubscribe(); activeSubscriptions-- }
    },
  }
  const publish = (id: string, targetAgent = agentId) => eventBus.publish({
    id, agentId: targetAgent, category: 'custom', source: 'test', severity: 'info', title: id, summary: 'Test event', trustDomain: 'owner',
  })
  return { eventBus, publish, listenerCount: () => activeSubscriptions }
}

async function* readSse(response: Response): AsyncGenerator<JarvisLiveStreamEvent, void> {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  assert.ok(response.body)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      pending += decoder.decode(value, { stream: true })
      for (let end = pending.indexOf('\n\n'); end !== -1; end = pending.indexOf('\n\n')) {
        const match = /^event: (.+)\ndata: (.+)$/u.exec(pending.slice(0, end))
        assert.ok(match?.[2])
        const event = JSON.parse(match[2]) as JarvisLiveStreamEvent
        assert.equal(event.type, match[1])
        pending = pending.slice(end + 2)
        yield event
      }
    }
  } finally {
    reader.releaseLock()
  }
}

test('Jarvis streams a snapshot, live events and heartbeats over HTTP and unsubscribes on abort', { timeout: 10_000 }, async t => {
  const { eventBus, publish, listenerCount } = eventFixture()
  await publish('older')
  const { event: recent } = await publish('recent')
  await publish('other-agent-history', 'other-agent')

  const deviceGateway = createDeviceNodeGateway({ now })
  for (const [deviceId, userId] of [['nas-owner', ownerUserId], ['nas-other', 'other-owner']] as const) {
    const { token } = deviceGateway.issuePairingTicket({ deviceId, name: deviceId, platform: 'nas', ownerUserId: userId })
    const result = await deviceGateway.authenticateConnection(
      { type: 'auth_hello', deviceId, token, version: '1.0.0', capabilities: [] }, { send() {}, close() {} },
    )
    assert.equal(result.ok, true)
  }
  const consoleToken = 'fixture-jarvis-events-token'
  const auth: AgentConsoleAuthPort = {
    async state() { return { hasUser: true, username: null, tokenWorks: true, via: 'token' } },
    async run() { return {} },
    async authenticate(credentials) { return credentials.token === consoleToken ? principal : undefined },
    async authorize(_principal, operation) { return operation === 'jarvis.events.stream' ? 'allowed' : 'denied' },
    isCurrent: () => true,
  }
  const authority = new AbortController()
  const client = new AbortController()
  const app = createStandaloneAgentConsole({
    frontendDir: tmpdir(), port: 0, auth,
    services: [createStandaloneJarvisEventStreamService({ agentId, eventBus, deviceGateway, ownerUserId, heartbeatMs: 50, initialLimit: 1, now })],
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: () => true,
  })
  t.after(async () => { client.abort(); await app.close() })
  const { port } = await app.listen()
  const response = await fetch(`http://127.0.0.1:${port}${streamPath}`, {
    headers: { 'x-console-token': consoleToken }, signal: AbortSignal.any([client.signal, deadline()]),
  })
  const frames = readSse(response)
  try {
    assert.deepEqual(await frames.next(), { done: false, value: { type: 'snapshot', at: now(),
      data: { events: [recent], stats: eventBus.getStats(), connectedDeviceCount: 1 } } })
    assert.equal(listenerCount(), 1)

    await publish('other-agent-live', 'other-agent')
    const { event } = await publish('live')
    let live = await frames.next()
    while (!live.done && live.value.type === 'heartbeat') live = await frames.next()
    assert.deepEqual(live, { done: false, value: { type: 'jarvis_event', at: now(), data: { event } } })

    assert.equal(deviceGateway.revokeDevice('nas-owner'), true)
    let heartbeat = await frames.next()
    while (!heartbeat.done && heartbeat.value.type === 'heartbeat' && heartbeat.value.data.connectedDeviceCount === 1) {
      heartbeat = await frames.next()
    }
    assert.deepEqual(heartbeat, { done: false, value: { type: 'heartbeat', at: now(), data: { connectedDeviceCount: 0 } } })

    client.abort()
    await waitFor(() => listenerCount() === 0)
    await app.close()
    assert.equal(app.server.listening, false)
  } finally {
    client.abort()
    await frames.return(undefined)
  }
})

test('a slow Jarvis stream drops its oldest frames and return cancels an idle read immediately', { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { eventBus, publish, listenerCount } = eventFixture()
  let clockReads = 0
  const service = createStandaloneJarvisEventStreamService({
    agentId, eventBus, maxBufferedEvents: 2, now: () => { clockReads++; return now() },
  })
  const controller = new AbortController()
  t.after(() => controller.abort())
  assert.ok(service.handle)
  const result = await service.handle({ method: 'GET', pathname: streamPath, params: {}, query: {}, body: {} }, {
    principal, signal: controller.signal, isCurrent: () => !controller.signal.aborted,
    ensureCurrent: () => controller.signal.throwIfAborted(),
  })
  assert.equal(result.kind, 'sse')
  const iterator = result.stream[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value?.event, 'snapshot')
  await publish('dropped')
  const { event: second } = await publish('second')
  const { event: third } = await publish('third')
  for (const event of [second, third]) {
    assert.deepEqual(await iterator.next(), {
      done: false, value: { event: 'jarvis_event', data: { type: 'jarvis_event', at: now(), data: { event } } },
    })
  }

  assert.equal(listenerCount(), 1)
  const idleRead = iterator.next()
  assert.ok(iterator.return)
  const returned = iterator.return()
  assert.equal(listenerCount(), 0)
  assert.deepEqual(await idleRead, { done: true, value: undefined })
  assert.deepEqual(await returned, { done: true, value: undefined })
  const readsAtReturn = clockReads
  t.mock.timers.tick(40_000)
  assert.equal(clockReads, readsAtReturn)
  assert.equal(listenerCount(), 0)
})
