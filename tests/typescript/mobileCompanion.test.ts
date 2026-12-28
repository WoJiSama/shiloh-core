import assert from 'node:assert/strict'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { WebSocketServer } from 'ws'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandalonePhase4ConsoleServices, type Phase4ConsoleServicePorts } from '../../apps/server/bootstrap/standaloneAgentConsolePhase4.js'
import type { AgentConsoleAuthPort } from '../../packages/core/contracts/agentConsole.js'
import type { KernelStreamEvent } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { JarvisEventInput } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { GeofenceZone, MobileCompanionToolName, MobileLocationSample, MobilePushPayload } from '../../packages/plugin-sdk/contracts/mobileCompanion.js'
import type { VoiceSessionController, VoiceSessionEvent, VoiceTurnInput } from '../../packages/plugin-sdk/contracts/voiceSession.js'
import { buildDeviceKernelToolName } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createLoopbackDeviceConnector } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { attachWsSocketToGateway, createWsDeviceClientTransport } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import {
  buildGeofenceEventInput, evaluateGeofenceTransitions, haversineDistanceMeters, validateGeofenceZone,
  validateLocationSample, validateMobilePushPayload,
} from '../../packages/core/control-plane/mobile/domain/mobilePolicy.js'
import { createMobileCompanionNode } from '../../apps/server/modules/mobile/infrastructure/mobileCompanionNode.js'
import { createMobilePushRouter, createWebhookPushProvider } from '../../packages/core/control-plane/mobile/infrastructure/mobilePushRouter.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const device = { deviceId: 'phone-01', name: 'Phone', platform: 'ios', ownerUserId: 'owner-01' } as const
const agentId = 'shiloh'
const timestamp = Date.UTC(2026, 11, 3, 23, 30)
const now = () => timestamp
const home: GeofenceZone = { id: 'home', name: 'Home', kind: 'home', latitude: 23.125678, longitude: 121.876543, radiusMeters: 100 }
const location: MobileLocationSample = {
  deviceId: device.deviceId, latitude: home.latitude, longitude: home.longitude, accuracyMeters: 8, recordedAt: timestamp,
}
const push: MobilePushPayload = { title: 'Server health', body: 'Check the server.', severity: 'info' }

test('haversine measures zero distance, a degree of latitude, and the antipodal distance', () => {
  assert.equal(haversineDistanceMeters(home.latitude, home.longitude, home.latitude, home.longitude), 0)
  assert.ok(Math.abs(haversineDistanceMeters(0, 0, 1, 0) - 111_195) < 1)
  assert.equal(haversineDistanceMeters(0, 0, 0, 180), Math.PI * 6_371_000)
})

test('mobile policy clamps geofence bounds and rejects malformed zones and location samples', () => {
  assert.deepEqual(validateGeofenceZone({ ...home, radiusMeters: 1 }), { ...home, radiusMeters: 20, exitHysteresisMeters: 25 })
  assert.deepEqual(validateGeofenceZone({ ...home, radiusMeters: 60_000, exitHysteresisMeters: 1_001 }),
    { ...home, radiusMeters: 50_000, exitHysteresisMeters: 1_000 })
  assert.equal(validateGeofenceZone({ ...home, exitHysteresisMeters: -10 }).exitHysteresisMeters, 0)
  for (const fields of [{ id: '.home' }, { name: '' }, { name: 'a'.repeat(81) }, { latitude: NaN }, { longitude: 181 }, { radiusMeters: NaN }]) {
    assert.throws(() => validateGeofenceZone({ ...home, ...fields }), TypeError)
  }
  assert.deepEqual(validateLocationSample(location), location)
  for (const fields of [{ deviceId: 'bad id' }, { latitude: -91 }, { longitude: Infinity }, { accuracyMeters: -1 }, { recordedAt: 1.5 }]) {
    assert.throws(() => validateLocationSample({ ...location, ...fields }), TypeError)
  }
})

test('geofences enter at the radius and exit past the hysteresis buffer with a coordinate-free Owner event', () => {
  const evaluate = (latitude: number, inside: readonly string[] = []) => evaluateGeofenceTransitions({
    sample: { ...location, latitude }, zones: [home], currentlyInsideZoneIds: new Set(inside),
  })
  const approaching = location.latitude + 0.00105
  assert.deepEqual(evaluate(approaching), { nextInsideZoneIds: [], transitions: [] })

  const entry = evaluate(location.latitude + 0.0008)
  const entered = entry.transitions[0]
  assert.ok(entered)
  assert.deepEqual(entry.nextInsideZoneIds, ['home'])
  assert.equal(entered.transition, 'enter')
  const jitter = evaluate(approaching, entry.nextInsideZoneIds)
  assert.deepEqual(jitter, { nextInsideZoneIds: ['home'], transitions: [] })
  const exit = evaluate(location.latitude + 0.0013, jitter.nextInsideZoneIds)
  assert.deepEqual(exit.nextInsideZoneIds, [])
  assert.deepEqual(exit.transitions.map(transition => transition.transition), ['exit'])

  const transition = { ...entered, latitude: location.latitude, longitude: location.longitude }
  const event = buildGeofenceEventInput({ agentId, transition })
  assert.equal(event.trustDomain, 'owner')
  assert.equal(event.category, 'device_alert')
  assert.equal(event.source, 'mobile_geofence')
  assert.equal(event.severity, 'info')
  assert.equal(event.occurredAt, location.recordedAt)
  assert.deepEqual(event.payload, {
    deviceId: location.deviceId, zoneId: home.id, zoneName: home.name, zoneKind: home.kind,
    transition: 'enter', distanceMeters: entered.distanceMeters,
  })
  assert.doesNotMatch(JSON.stringify(event), /latitude|longitude/u)
  for (const coordinate of [location.latitude, location.longitude]) assert.ok(!JSON.stringify(event).includes(String(coordinate)))
})

test('mobile push payload validation bounds text and accepts only supported deep links', () => {
  for (const deepLink of ['/mobile/zones', 'https://jarvis.example.test/zones', 'jarvis://mobile/zones']) {
    assert.equal(validateMobilePushPayload({ ...push, deepLink }).deepLink, deepLink)
  }
  for (const deepLink of ['javascript:alert(1)', 'data:text/html,hello', 'http://example.test', '//example.test', '/\\example.test', '/zones\n']) {
    assert.throws(() => validateMobilePushPayload({ ...push, deepLink }), TypeError)
  }
  for (const fields of [{ title: '' }, { title: 'a'.repeat(161) }, { body: '' }, { body: 'a'.repeat(2001) }, { dedupeKey: '' }]) {
    assert.throws(() => validateMobilePushPayload({ ...push, ...fields }), TypeError)
  }
})

test('mobile tools round-trip through the gateway and kernel with Owner approval for SMS', { timeout: 10_000 }, async t => {
  const gateway = createDeviceNodeGateway({ now })
  const { token } = gateway.issuePairingTicket(device)
  const published: JarvisEventInput[] = []
  const shortcuts: string[] = []
  const sms: { to: string; body: string }[] = []
  const calendar = [{ id: 'meeting', title: 'Planning', startAt: timestamp, endAt: timestamp + 1000 }]
  const node = createMobileCompanionNode({
    ...device, agentId, token, now, zones: [home], allowedShortcuts: ['Lights'],
    connectTransport: createLoopbackDeviceConnector(gateway, device.deviceId),
    onEvent: event => { published.push(event) },
    adapters: {
      readDeviceStatus: () => ({ batteryPercent: 65, charging: false, networkType: 'wifi' }),
      async readCalendar(range) {
        assert.deepEqual(range, { startAt: timestamp })
        return calendar
      },
      sendNotification: input => ({ shown: input.title }),
      createReminder: input => ({ created: input }),
      runShortcut(name) { shortcuts.push(name); return { ran: name } },
      async sendSms(message) { sms.push(message); return { sent: true } },
    },
  })
  t.after(() => node.disconnect())
  assert.equal(node.getStatus().connected, false)
  const connecting = node.connect()
  assert.equal(node.connect(), connecting)
  assert.equal(await connecting, true)
  assert.equal(gateway.listConnectedDevices()[0]?.platform, 'ios')
  assert.deepEqual(gateway.projectKernelTools({ ownerUserId: 'other-owner' }), [])
  assert.deepEqual(node.getStatus().capabilities.map(tool => [tool.name, tool.declaredRiskTier, tool.readOnly, tool.reversible]), [
    ['mobile_device_status', 'L0_READ', true, undefined],
    ['mobile_read_calendar', 'L0_READ', true, undefined],
    ['mobile_send_notification', 'L1_SAFE_WRITE', false, true],
    ['mobile_create_reminder', 'L1_SAFE_WRITE', false, true],
    ['mobile_run_shortcut', 'L1_SAFE_WRITE', false, true],
    ['mobile_send_sms', 'L2_CONFIRM_REQUIRED', false, false],
  ])

  const transitions = await node.ingestLocation(location)
  assert.equal(transitions[0]?.transition, 'enter')
  assert.deepEqual(await node.ingestLocation({ ...location, latitude: location.latitude + 0.00105 }), [])
  assert.deepEqual(await node.ingestLocation({ ...location, deviceId: 'other-phone', latitude: 0 }), [])
  assert.deepEqual(node.getStatus().activeZoneIds, ['home'])
  assert.deepEqual(published.map(event => [event.trustDomain, event.payload?.transition]), [['owner', 'enter']])
  assert.doesNotMatch(JSON.stringify(published), /latitude|longitude/u)

  const storage = createSqliteUnifiedStorage({ now: timestamp })
  t.after(() => storage.close())
  let invocation: { name: string; argumentsDelta: string } | undefined
  const kernel = createAgentKernel({
    storage, now, defaultModel: 'test', baseSystemPrompt: 'Test mobile tools.',
    toolResolver: () => gateway.projectKernelTools({ ownerUserId: device.ownerUserId }),
    modelProvider: {
      async *streamCompletion() {
        if (invocation) {
          const call = invocation
          invocation = undefined
          yield { type: 'tool_call_delta', index: 0, id: 'mobile-call', ...call }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text_delta', delta: 'Done.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
    },
  })
  let turnNumber = 0
  async function invoke(tool: MobileCompanionToolName, args: Record<string, unknown> = {}) {
    invocation = { name: buildDeviceKernelToolName(device.deviceId, tool), argumentsDelta: JSON.stringify(args) }
    const events: KernelStreamEvent[] = []
    const result = await kernel.runTurn({
      turnId: `mobile-${++turnNumber}`, platform: 'console', senderId: device.ownerUserId, senderName: 'Owner',
      scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: device.ownerUserId },
      text: 'Run the selected mobile tool.', directlyAddressed: true, occurredAt: timestamp,
    }, event => events.push(event))
    return { result, output: events.find(event => event.type === 'tool_call_result') }
  }
  async function successfulTool(tool: MobileCompanionToolName, args?: Record<string, unknown>) {
    const { result, output } = await invoke(tool, args)
    assert.equal(result.status, 'completed')
    assert.ok(output)
    assert.equal(output.status, 'succeeded')
    return JSON.parse(output.content) as unknown
  }

  assert.deepEqual(await successfulTool('mobile_device_status'), {
    deviceId: device.deviceId, platform: device.platform, batteryPercent: 65, charging: false, networkType: 'wifi',
    activeZoneIds: ['home'], updatedAt: timestamp,
  })
  assert.deepEqual(await successfulTool('mobile_read_calendar', { startAt: timestamp }), calendar)
  assert.deepEqual(await successfulTool('mobile_send_notification', { title: 'Notice', body: 'Hello' }), { shown: 'Notice' })
  assert.deepEqual(await successfulTool('mobile_create_reminder', { title: 'Call', dueAt: timestamp + 1000 }),
    { created: { title: 'Call', dueAt: timestamp + 1000 } })
  assert.deepEqual(await successfulTool('mobile_run_shortcut', { name: 'Lights' }), { ran: 'Lights' })
  const denied = await invoke('mobile_run_shortcut', { name: 'Unlisted' })
  assert.equal(denied.output?.status, 'failed')
  assert.match(denied.output?.content ?? '', /allowlisted/u)
  assert.deepEqual(shortcuts, ['Lights'])

  const message = { to: '+15550100001', body: 'On my way.' }
  const pending = await invoke('mobile_send_sms', message)
  assert.equal(pending.result.status, 'awaiting_approval')
  assert.equal(pending.result.toolCallsExecuted, 0)
  assert.equal(pending.result.pendingApprovals.length, 1)
  assert.deepEqual(sms, [])
  const approval = pending.result.pendingApprovals[0]
  assert.ok(approval)
  const approve = () => kernel.approvePendingAction(approval.commitmentId, { approvedBy: device.ownerUserId })
  const statuses = (await Promise.all([approve(), approve()])).map(receipt => receipt.status).sort()
  assert.deepEqual(statuses, ['executed', 'not_awaiting_approval'])
  assert.deepEqual(sms, [message])

  node.disconnect()
  assert.deepEqual(gateway.listConnectedDevices(), [])
  assert.equal(await node.connect(), true)
  assert.equal(gateway.revokeDevice(device.deviceId), true)
  assert.equal(await node.connect(), false)
})

test('an Android companion authenticates and serves a gateway tool over WebSocket', { timeout: 10_000 }, async t => {
  const android = { ...device, deviceId: 'android-01', platform: 'android' } as const
  const gateway = createDeviceNodeGateway({ now })
  const { token } = gateway.issuePairingTicket(android)
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  server.on('connection', socket => attachWsSocketToGateway({ gateway, socket, now }))
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const node = createMobileCompanionNode({
    ...android, agentId, token, now,
    connectTransport: handlers => createWsDeviceClientTransport({ url: `ws://127.0.0.1:${address.port}`, ...handlers }),
  })
  t.after(() => node.disconnect())
  assert.equal(await node.connect(), true)
  assert.equal(gateway.listConnectedDevices()[0]?.platform, 'android')
  const statusTool = gateway.projectKernelTools({ ownerUserId: android.ownerUserId })
    .find(tool => tool.name === buildDeviceKernelToolName(android.deviceId, 'mobile_device_status'))
  assert.ok(statusTool)
  const result = await statusTool.execute({}, {
    turnId: 'android-status', platform: 'console', senderId: android.ownerUserId, senderName: 'Owner',
    trustDomain: 'owner', scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: android.ownerUserId },
    taskFirst: true, isCurrent: () => true, ensureCurrent: async () => {},
  })
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(JSON.parse(result.content), {
    deviceId: android.deviceId, platform: 'android', activeZoneIds: [], updatedAt: timestamp,
  })
})

test('mobile pushes defer for quiet hours, deduplicate, and escalate immediately to critical on every working channel', async () => {
  let currentTime = timestamp
  const deferred: { payload: MobilePushPayload; wakeAt: number }[] = []
  const delivered: MobilePushPayload[] = []
  const router = createMobilePushRouter({
    now: () => currentTime,
    quietHours: { sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 0 },
    onDeferred: (payload, wakeAt) => { deferred.push({ payload, wakeAt }) },
    providers: [
      { channel: 'apns', targetId: 'offline', async send() { throw new Error('provider-private-error') } },
      { channel: 'fcm', targetId: 'denied', async send() { return { ok: false, error: 'Denied' } } },
      { channel: 'ntfy', targetId: 'phone', async send(payload) { delivered.push(payload); return { ok: true } } },
    ],
  })
  const info = { ...push, dedupeKey: 'health' }
  const warn = { ...push, severity: 'warn', dedupeKey: 'warning' } as const
  for (const payload of [info, warn]) {
    const receipts = await router.send(payload)
    assert.equal(receipts.length, 3)
    assert.ok(receipts.every(receipt => !receipt.delivered && receipt.deferredForQuietHours))
  }
  const wakeAt = Date.UTC(2026, 11, 4, 7)
  assert.deepEqual(deferred, [{ payload: info, wakeAt }, { payload: warn, wakeAt }])
  assert.deepEqual(delivered, [])
  assert.ok((await router.send({ ...info, severity: 'warn' })).every(receipt => receipt.deduplicated && !receipt.delivered))

  const critical = { ...info, severity: 'critical' } as const
  const [receipts, concurrent] = await Promise.all([router.send(critical), router.send(critical)])
  assert.deepEqual(receipts, [
    { channel: 'apns', targetId: 'offline', delivered: false, error: 'Push provider failed' },
    { channel: 'fcm', targetId: 'denied', delivered: false, error: 'Denied' },
    { channel: 'ntfy', targetId: 'phone', delivered: true },
  ])
  assert.ok(concurrent.every(receipt => receipt.deduplicated && !receipt.delivered))
  assert.deepEqual(delivered, [critical])
  currentTime += 60_000
  assert.equal((await router.send(critical))[2]?.delivered, true)
  currentTime = wakeAt
  assert.equal((await router.send(info))[2]?.delivered, true)
  assert.equal((await router.send({ ...info, severity: 'warn' }))[2]?.deduplicated, true)
  assert.equal((await router.send(critical))[2]?.delivered, true)
})

test('webhook push sends JSON with redirect protection and keeps request credentials out of errors', async () => {
  const token = 'fixture-webhook-secret'
  const requests: Request[] = []
  let fail = false
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    requests.push(request)
    if (fail) throw new Error(`Upstream rejected ${request.headers.get('authorization')}`)
    return new Response(null, { status: 204 })
  }
  for (const url of ['ftp://example.test', 'https://user:secret@example.test', 'not a URL']) {
    assert.throws(() => createWebhookPushProvider({ targetId: 'phone', url, fetch: fetcher }), /Invalid push webhook URL/u)
  }
  const provider = createWebhookPushProvider({
    targetId: 'phone', url: 'http://example.test/push', headers: { authorization: `Bearer ${token}` }, fetch: fetcher,
  })
  const controller = new AbortController()
  assert.deepEqual(await provider.send(push, { signal: controller.signal }), { ok: true })
  const request = requests[0]
  assert.ok(request)
  assert.equal(request.method, 'POST')
  assert.equal(request.redirect, 'error')
  assert.equal(request.headers.get('content-type'), 'application/json')
  assert.equal(request.headers.get('authorization'), `Bearer ${token}`)
  assert.deepEqual(await request.json(), push)
  controller.abort()
  assert.equal(request.signal.aborted, true)
  fail = true
  const rejected = await provider.send(push)
  assert.equal(rejected.ok, false)
  assert.ok(!rejected.error?.includes(token))
  assert.equal(requests.length, 2)
})

async function consoleFixture(t: TestContext, ports: Omit<Phase4ConsoleServicePorts, 'agentId' | 'ownerUserId' | 'now'>) {
  const token = 'fixture-console-token'
  const auth: AgentConsoleAuthPort = {
    async state() { return { hasUser: true, username: 'Web Owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials, guard) {
      guard.ensureCurrent()
      return credentials.token === token ? { id: 'web-owner', username: 'Web Owner', via: 'token' } : undefined
    },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent: () => true,
  }
  const authority = new AbortController()
  const app = createStandaloneAgentConsole({
    frontendDir: tmpdir(), host: '127.0.0.1', port: 0, auth,
    services: createStandalonePhase4ConsoleServices({ agentId, ownerUserId: device.ownerUserId, now, ...ports }),
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: () => true,
  })
  t.after(() => app.close())
  const address = await app.listen()
  return (pathname: string, body?: unknown, signal?: AbortSignal) => {
    const deadline = AbortSignal.timeout(5000)
    return fetch(`http://127.0.0.1:${address.port}/api/jarvis${pathname}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-console-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
  }
}

function voiceController(runVoiceTurn: VoiceSessionController['runVoiceTurn']): VoiceSessionController {
  return { getState: () => 'idle', interrupt: () => false, runVoiceTurn, close() {} }
}

async function expectJson(response: Response, status: number, body: unknown): Promise<void> {
  assert.equal(response.status, status)
  assert.deepEqual(await response.json(), body)
}

test('Phase 4 HTTP serves voice SSE, Owner geofence events, and push test receipts', { timeout: 10_000 }, async t => {
  const turns: VoiceTurnInput[] = []
  const events: VoiceSessionEvent[] = [
    { type: 'state_changed', from: 'idle', to: 'listening', at: timestamp },
    { type: 'asr_final', text: 'Read my calendar.', at: timestamp },
    { type: 'tts_done', totalChunks: 1, at: timestamp },
  ]
  const eventBus = createJarvisEventBus({ now })
  const sent: MobilePushPayload[] = []
  const request = await consoleFixture(t, {
    zones: [home], eventBus,
    voiceController: voiceController(async function* (input) { turns.push(input); yield* events }),
    pushRouter: createMobilePushRouter({
      now, providers: [{ channel: 'web_push', targetId: 'browser', async send(payload) { sent.push(payload); return { ok: true } } }],
    }),
  })
  const config = { wakeWords: ['Jarvis'], language: 'en', requireWakeWord: false, bargeInEnabled: true,
    silenceTimeoutMs: 500, maxUtteranceMs: 30_000, ttsVoice: 'test', ttsFormat: 'opus', minChunkChars: 20, maxChunkChars: 200 }
  const audio = Uint8Array.of(1, 2, 3, 4)
  const voice = await request('/voice/turn', { sessionId: 'mobile', audioBase64: Buffer.from(audio).toString('base64'), audioFormat: 'wav', config })
  assert.equal(voice.status, 200)
  assert.match(voice.headers.get('content-type') ?? '', /^text\/event-stream/u)
  assert.equal(await voice.text(), events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  const turn = turns[0]
  assert.ok(turn)
  assert.deepEqual(turn.scope, { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:mobile' })
  assert.equal(turn.senderId, device.ownerUserId)
  assert.equal(turn.senderName, 'Web Owner')
  assert.deepEqual(turn.config, config)
  assert.equal(turn.audio?.format, 'wav')
  assert.deepEqual(Array.from(turn.audio?.bytes ?? []), Array.from(audio))

  const zones = [{ ...home, exitHysteresisMeters: 25 }]
  await expectJson(await request('/mobile/zones'), 200, { available: true, zones, activeZonesByDevice: {} })
  const { recordedAt: _recordedAt, ...sample } = location
  const entered = { deviceId: device.deviceId, zoneId: 'home', zoneName: 'Home', zoneKind: 'home',
    transition: 'enter', distanceMeters: 0, occurredAt: timestamp }
  await expectJson(await request('/mobile/location', sample), 200, { ok: true, transitions: [entered], activeZoneIds: ['home'] })
  await expectJson(await request('/mobile/zones'), 200, { available: true, zones, activeZonesByDevice: { [device.deviceId]: ['home'] } })
  await expectJson(await request('/mobile/location', { ...sample, latitude: sample.latitude + 0.00105 }), 200,
    { ok: true, transitions: [], activeZoneIds: ['home'] })
  const outside = { ...sample, latitude: sample.latitude + 0.0013, recordedAt: timestamp + 1000 }
  await expectJson(await request('/mobile/location', outside), 200, { ok: true, activeZoneIds: [], transitions: [{
    ...entered, transition: 'exit', occurredAt: outside.recordedAt,
    distanceMeters: haversineDistanceMeters(home.latitude, home.longitude, outside.latitude, outside.longitude),
  }] })
  await expectJson(await request('/mobile/zones'), 200, { available: true, zones, activeZonesByDevice: { [device.deviceId]: [] } })
  const geofenceEvents = eventBus.listRecent({ agentId, category: 'device_alert' })
  assert.deepEqual(geofenceEvents.map(event => [event.trustDomain, event.source, event.payload.transition]), [
    ['owner', 'mobile_geofence', 'exit'], ['owner', 'mobile_geofence', 'enter'],
  ])
  assert.doesNotMatch(JSON.stringify(geofenceEvents), /latitude|longitude/u)

  const notification = { title: 'Push test', body: 'Hello', deepLink: '/mobile/zones', dedupeKey: 'test' }
  await expectJson(await request('/mobile/push/test', notification), 200, {
    ok: true, receipts: [{ channel: 'web_push', targetId: 'browser', delivered: true }],
  })
  assert.deepEqual(sent, [{ ...notification, severity: 'info' }])

  const malformed: readonly [string, unknown][] = [
    ['/voice/turn', {}],
    ['/voice/turn', { transcript: 'Hello', sessionId: 'other/session' }],
    ['/voice/turn', { audioBase64: 'invalid!' }],
    ['/voice/turn', { audioBase64: 'AQ==', audioFormat: 'aac' }],
    ['/voice/turn', { transcript: 'Hello', config: { bargeInEnabled: 'yes' } }],
    ['/voice/turn', { transcript: 'Hello', config: { minChunkChars: 20, maxChunkChars: 10 } }],
    ['/mobile/location', { ...sample, latitude: 91 }],
    ['/mobile/location', { ...sample, accuracyMeters: -1 }],
    ['/mobile/location', { ...sample, recordedAt: 0.1 }],
    ['/mobile/push/test', { ...notification, title: '' }],
    ['/mobile/push/test', { ...notification, severity: 'emergency' }],
    ['/mobile/push/test', { ...notification, deepLink: 'data:text/plain,hello' }],
  ]
  for (const [pathname, body] of malformed) {
    await expectJson(await request(pathname, body), 400, { error: 'invalid_request' })
  }
  assert.equal(turns.length, 1)
  assert.equal(eventBus.listRecent().length, 2)
  assert.equal(sent.length, 1)
})

test('disconnecting a real HTTP voice stream aborts the controller while the turn is running', { timeout: 10_000 }, async t => {
  const client = new AbortController()
  const waiting = new AbortController()
  const stopped = new AbortController()
  const deadline = AbortSignal.timeout(5000)
  t.after(() => client.abort())
  const request = await consoleFixture(t, {
    voiceController: voiceController(async function* ({ signal, transcript, scope }) {
      assert.ok(signal)
      assert.equal(transcript, 'Hello')
      assert.equal(scope.scopeId, 'web:default')
      yield { type: 'asr_final', text: transcript, at: timestamp }
      waiting.abort()
      try {
        if (!signal.aborted) await once(signal, 'abort', { signal: deadline })
      } finally {
        if (signal.aborted) stopped.abort()
      }
    }),
  })
  const response = await request('/voice/turn', { transcript: 'Hello' }, client.signal)
  assert.equal(response.status, 200)
  assert.ok(response.body)
  const reader = response.body.getReader()
  try {
    const decoder = new TextDecoder()
    let frame = ''
    while (!frame.includes('\n\n')) {
      const { done, value } = await reader.read()
      assert.equal(done, false)
      frame += decoder.decode(value, { stream: true })
    }
    assert.match(frame, /^event: asr_final\n/u)
    if (!waiting.signal.aborted) await once(waiting.signal, 'abort', { signal: deadline })
    assert.equal(stopped.signal.aborted, false)
    client.abort()
    if (!stopped.signal.aborted) await once(stopped.signal, 'abort', { signal: deadline })
  } finally {
    reader.releaseLock()
  }
})

test('Phase 4 HTTP reports unavailable integrations when ports are omitted', { timeout: 10_000 }, async t => {
  const request = await consoleFixture(t, {})
  await expectJson(await request('/mobile/zones'), 200, { available: false, zones: [], activeZonesByDevice: {} })
  for (const pathname of ['/voice/turn', '/mobile/location', '/mobile/push/test']) {
    await expectJson(await request(pathname, {}), 503, { error: 'unavailable' })
  }
})
