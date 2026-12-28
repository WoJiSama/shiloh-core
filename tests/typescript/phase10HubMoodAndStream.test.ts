import { enableOwnerAlerts } from './helpers/ownerNotifications.js'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type { AgentConsoleAuthPort, AgentConsolePrincipal } from '../../packages/core/contracts/agentConsole.js'
import type { KernelTurnResult } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEvent } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { JarvisSettingsData, JarvisSettingsSnapshot } from '../../packages/plugin-sdk/contracts/jarvisSettings.js'
import type { JarvisChatMessageDto } from '../../packages/plugin-sdk/contracts/jarvisWeb.js'
import { buildDeviceKernelToolName, parseDeviceGatewayFrame } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createPcDesktopNode, type PcDesktopNodeOptions } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'
import { createShilohMoodService, type ShilohMoodSnapshot } from '../../apps/server/modules/devices/infrastructure/shilohMoodService.js'
import { createWsDeviceClientTransport, parseGatewayFrame } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'

type Frame<T extends DeviceGatewayFrame['type']> = Extract<DeviceGatewayFrame, { type: T }>

const request = { requestId: 'request', sessionId: 'default' }
const persona = { personaId: 'default', personaName: '希洛' }
const ts = Date.UTC(2026, 11, 7, 4)
const longId = 'a'.repeat(128)
const parseDownlink = (frame: unknown) => parseGatewayFrame(JSON.stringify(frame))

test('Phase 10 uplink checks history limits, session fields and direction', () => {
  const history = { type: 'companion_request_history', ...request, limit: 50 }
  const change = { type: 'companion_set_session', ...request, personaId: null, checkInBubblesEnabled: false }
  for (const frame of [history, change, { ...history, sessionId: longId, requestId: longId, limit: 1 },
    { ...change, personaId: longId, checkInBubblesEnabled: true },
    { type: history.type, requestId: 'history' }, { type: change.type, requestId: 'change' }]) {
    assert.deepEqual(parseDeviceGatewayFrame(frame), frame)
    assert.deepEqual(parseDeviceGatewayFrame(JSON.stringify(frame)), frame)
    assert.throws(() => parseDownlink(frame), TypeError)
  }
  for (const frame of [
    { ...history, limit: 0 }, { ...history, limit: 51 }, { ...history, limit: '40' }, { ...history, limit: 1.2 },
    { ...history, limit: null }, { ...history, sessionId: '../default' }, { ...history, ownerUserId: 'owner' },
    { ...change, sessionId: longId + 'x' }, { ...change, requestId: '' }, { ...change, requestId: longId + 'x' },
    { ...change, personaId: longId + 'x' }, { ...change, personaId: 'bad\u0000id' }, { ...change, personaId: false },
    { ...change, checkInBubblesEnabled: 'true' }, { ...change, checkInBubblesEnabled: null },
    { type: 'companion_set_session', sessionId: 'default' },
  ]) assert.throws(() => parseDeviceGatewayFrame(frame), TypeError, JSON.stringify(frame))
})

test('Phase 10 downlink accepts bounded frames and rejects malformed and wrong-direction payloads', () => {
  const delta = { type: 'client_stream_delta', ...request, delta: 'x'.repeat(8_000), personaName: '名'.repeat(80), ts }
  const tool = { type: 'client_tool_event', ...request, toolCallId: longId, toolName: longId, phase: 'start', summary: 'x'.repeat(400), ts }
  const mood = { type: 'companion_mood', ...persona, mood: 'sleepy', activity: 'idle', detail: 'x'.repeat(240), ts }
  const bubble = { type: 'companion_bubble', bubbleId: longId, category: 'approval', title: 'x'.repeat(160), message: 'x'.repeat(1_000),
    mood: 'alert', severity: 'warn', sessionId: longId, commitmentId: longId, ttlMs: 60_000, ts }
  const message = { id: longId, role: 'assistant', author: '名'.repeat(80), text: 'x'.repeat(16_000), ts }
  const history = { type: 'companion_history', ...request, ...persona, messages: Array(50).fill(message), ts }
  for (const frame of [delta, tool, mood, bubble, history, { ...bubble, ttlMs: 1_000 },
    { type: 'client_stream_delta', ...request, delta: '', ts: Number.MAX_SAFE_INTEGER },
    { type: 'companion_history', sessionId: longId, ...persona, messages: [], ts: 0 }]) {
    assert.deepEqual(parseDownlink(frame), frame)
    assert.throws(() => parseDeviceGatewayFrame(frame), TypeError)
  }
  for (const frame of [
    { ...delta, delta: delta.delta + 'x' }, { ...delta, delta: null }, { ...delta, ts: -1 }, { ...delta, ts: 1.1 },
    { ...delta, ts: Number.MAX_SAFE_INTEGER + 1 }, { ...delta, ts: '1' }, { ...delta, requestId: ' ' },
    { ...delta, sessionId: longId + 'x' }, { ...delta, personaName: delta.personaName + 'x' },
    { ...tool, toolCallId: longId + 'x' }, { ...tool, toolName: longId + 'x' }, { ...tool, phase: 'ended' },
    { ...tool, summary: tool.summary + 'x' }, { ...tool, argumentsJson: '{}' },
    { ...mood, mood: 'busy' }, { ...mood, activity: 'sleepy' }, { ...mood, personaId: '' },
    { ...mood, personaId: longId + 'x' }, { ...mood, personaName: delta.personaName + 'x' }, { ...mood, detail: mood.detail + 'x' },
    { ...bubble, ttlMs: 999 }, { ...bubble, ttlMs: 60_001 }, { ...bubble, ttlMs: 2.5 }, { ...bubble, category: 'other' },
    { ...bubble, bubbleId: longId + 'x' }, { ...bubble, severity: 'warning' }, { ...bubble, commitmentId: longId + 'x' },
    { ...bubble, title: bubble.title + 'x' }, { ...bubble, message: bubble.message + 'x' },
    { ...history, messages: Array(51).fill(message) }, { ...history, messages: {} },
    ...[{ role: 'tool' }, { id: longId + 'x' }, { text: message.text + 'x' }, { author: message.author + 'x' },
      { ts: -1 }, { attachments: [] }].map(fields => ({ ...history, messages: [{ ...message, ...fields }] })),
    { type: 'companion_mood', ...persona, activity: 'idle', ts },
  ]) assert.throws(() => parseDownlink(frame), TypeError, String(frame.type))

  const legacyState = { type: 'companion_state', personaName: '希洛', devices: [], pendingApprovals: [], recentTasks: [], ts }
  const state = { ...legacyState, activeSessionId: 'default', personaId: 'default', mood: 'idle', checkInBubblesEnabled: true,
    availablePersonas: [{ id: 'default', name: '希洛' }], availableSessions: [{ id: 'default', title: '默认会话', updatedAt: ts }] }
  assert.deepEqual(parseDownlink(legacyState), legacyState)
  assert.deepEqual(parseDownlink(state), state)
  for (const frame of [{ ...state, checkInBubblesEnabled: 0 }, { ...state, activeSessionId: '' }, { ...state, mood: 'busy' },
    { ...state, availablePersonas: [{ id: 'default', name: 'x'.repeat(81) }] },
    { ...state, availableSessions: [{ id: 'default', title: '默认会话', updatedAt: -1 }] },
    { ...state, availableSessions: Array(51).fill(state.availableSessions[0]) }]) {
    assert.throws(() => parseDownlink(frame), TypeError)
  }
})

function turnResult(status: KernelTurnResult['status'], replyText = ''): KernelTurnResult {
  return {
    turnId: 'fixture-turn', status, replyText, rounds: 1, toolCallsExecuted: 0, pendingApprovals: [],
    activePersonaExtensions: [], suppressedPersonaExtensions: [],
    classification: { mode: 'owner_direct', intent: 'question', taskFirst: false, requiresParticipationPreCheck: false, reason: 'fixture' },
  }
}

test('Hub mood advances through a turn and decays after 45 seconds, with quiet-hours and timer cleanup', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: ts })
  let quiet = false
  const service = createShilohMoodService({ isQuietHoursNow: () => quiet })
  t.after(() => service.close())
  const updates: ShilohMoodSnapshot[] = []
  service.subscribe(snapshot => { updates.push(snapshot) })
  assert.deepEqual(service.getSnapshot(), { mood: 'idle', activity: 'idle', updatedAt: ts })
  const turn = service.startTurn()
  turn.onEvent({ type: 'tool_call_start', callId: 'read', name: 'pc_system_info', riskTier: 'L0_READ' })
  assert.deepEqual(service.getSnapshot(), { mood: 'working', activity: 'working', detail: '查看内存与进程', updatedAt: ts })
  turn.onEvent({ type: 'tool_call_result', callId: 'read', name: 'pc_system_info', status: 'succeeded', content: 'tool output' })
  turn.onEvent({ type: 'turn_complete', result: turnResult('completed', '太好了，成功了！🎉') })
  assert.equal(service.getSnapshot().mood, 'happy')
  t.mock.timers.tick(44_999)
  assert.equal(service.getSnapshot().mood, 'happy')
  t.mock.timers.tick(1)
  assert.deepEqual(updates.map(({ mood }) => mood), ['thinking', 'working', 'thinking', 'happy', 'idle'])
  assert.equal(updates.at(-1)?.updatedAt, ts + 45_000)

  quiet = true
  t.mock.timers.tick(15_000)
  assert.equal(updates.at(-1)?.detail, '安静时段')
  assert.equal(service.getSnapshot().mood, 'sleepy')
  service.startTurn().onEvent({ type: 'turn_complete', result: turnResult('completed', 'Congratulations!') })
  t.mock.timers.tick(45_000)
  assert.equal(service.getSnapshot().mood, 'sleepy')

  service.startTurn().onEvent({ type: 'turn_complete', result: turnResult('completed', 'Congratulations!') })
  const clearDecay = t.mock.method(globalThis, 'clearTimeout')
  const clearBaseline = t.mock.method(globalThis, 'clearInterval')
  const recorded = updates.length
  service.close()
  assert.ok(clearDecay.mock.calls[0]?.arguments[0])
  assert.ok(clearBaseline.mock.calls[0]?.arguments[0])
  t.mock.timers.tick(60_000)
  assert.equal(updates.length, recorded)
})

test('Hub mood handles approvals, tool failures, and overlapping turns using safe detail', t => {
  const service = createShilohMoodService({ isQuietHoursNow: () => false, allowsText: text => !text.includes('fixture-secret') })
  t.after(() => service.close())
  const first = service.startTurn()
  first.onEvent({ type: 'tool_call_start', callId: 'screen', name: 'pc_capture_screen', riskTier: 'L0_READ' })
  const second = service.startTurn()
  second.onEvent({ type: 'turn_complete', result: turnResult('completed', '收到。') })
  assert.equal(service.getSnapshot().detail, '截屏分析')
  first.onEvent({ type: 'tool_call_result', callId: 'screen', name: 'pc_capture_screen', status: 'failed', content: 'fixture-secret' })
  assert.equal(service.getSnapshot().mood, 'alert')
  first.close()

  const approval = service.startTurn()
  approval.onEvent({ type: 'approval_required', callId: 'launch', toolName: 'pc_launch_app', riskTier: 'L2_CONFIRM_REQUIRED',
    summary: 'fixture-secret', commitmentId: 'approval' })
  approval.onEvent({ type: 'turn_complete', result: turnResult('awaiting_approval') })
  assert.equal(service.getSnapshot().detail, '等待审批：打开应用')
  const failure = service.startTurn()
  failure.onEvent({ type: 'error', code: 'fixture-failure', message: 'fixture-secret' })
  failure.onEvent({ type: 'turn_complete', result: turnResult('failed') })
  assert.equal(service.getSnapshot().detail, '回合执行失败')
  service.startTurn().onEvent({ type: 'turn_complete', result: turnResult('completed', '警告：操作失败。') })
  assert.equal(service.getSnapshot().mood, 'alert')
  service.alert('fixture-secret')
  assert.equal(service.getSnapshot().detail, undefined)
})

const agentId = 'shiloh-phase10'
const ownerUserId = 'owner-10'
const desktopId = 'phase10-pc'
const hostSecret = 'phase10-fixture-provider-credential'
const consoleToken = 'phase10-console-token'
const personas = [{ id: 'default', name: '希洛' }, { id: 'star', name: '星彩' }, { id: 'river', name: '阮溪' }]
const readTool = buildDeviceKernelToolName(desktopId, 'pc_system_info')
const approvalTool = buildDeviceKernelToolName(desktopId, 'pc_launch_app')
const ownerScope = (sessionId: string) => ({ agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: `web:${sessionId}` } as const)

async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  const signal = AbortSignal.timeout(5_000)
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    try { await delay(10, undefined, { signal }) }
    catch { throw new Error(`Timed out waiting for ${label}`) }
  }
}

function modelReply(deltas: readonly Record<string, unknown>[], finishReason = 'stop'): Response {
  const body = deltas.map(delta => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`).join('') +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function modelTool(name: string, id: string, args: Readonly<Record<string, unknown>> = {}) {
  return modelReply([{ tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }], 'tool_calls')
}

type ModelMessage = { readonly role: string; readonly content: unknown }

async function openHub(t: TestContext, respond: (messages: readonly ModelMessage[]) => Response = () => modelReply([{ content: '收到。' }])) {
  const dataDir = await mkdtemp(join(tmpdir(), 'shiloh-phase10-'))
  let currentTime = ts
  const requests: ModelMessage[][] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir, agentId, ownerUserId, env: {}, now: () => currentTime,
    resolveChatBackend: () => ({ apiUrl: 'https://model.example.invalid/v1', apiKey: hostSecret, model: 'fixture' }),
    async fetch(_input, init) {
      const { messages } = JSON.parse(String(init?.body)) as { messages: ModelMessage[] }
      requests.push(messages)
      return respond(messages)
    },
    personaCatalog: {
      listPersonas: () => personas,
      resolvePersonaById(id) {
        const entry = personas.find(candidate => candidate.id === id)
        return entry && { id, persona: { name: entry.name } }
      },
    },
  })
  const principal: AgentConsolePrincipal = { id: ownerUserId, username: 'Web Owner', via: 'token' }
  const auth: AgentConsoleAuthPort = {
    async state() { return { hasUser: true, username: 'Web Owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials) { return credentials.token === consoleToken ? principal : undefined },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent: () => true,
  }
  const authority = new AbortController()
  const host = createStandaloneAgentConsole({ frontendDir: dataDir, host: '127.0.0.1', port: 0, auth,
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted }, services: runtime.services,
    bindings: { list: () => [], resolve: () => undefined }, allowsResponse: text => !String(text).includes(hostSecret),
  })
  const nodes: ReturnType<typeof createPcDesktopNode>[] = []
  t.after(async () => {
    authority.abort()
    for (const node of nodes) node.disconnect()
    try { await runtime.close() }
    finally {
      try { await host.close() } finally { await rm(dataDir, { recursive: true, force: true }) }
    }
  })
  runtime.wsDeviceServer.attachToHttpServer(host.server)
  const { port } = await host.listen()

  async function web(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/api/jarvis${path}`, { method, signal: AbortSignal.timeout(5_000),
      headers: { 'x-console-token': consoleToken, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  async function chat(text: string, sessionId = 'default'): Promise<string> {
    const response = await web('POST', '/chat/stream', { sessionId, text })
    const stream = await response.text()
    assert.equal(response.status, 200, stream)
    assert.match(stream, /event: turn_complete/u)
    return stream
  }

  async function updateSettings(update: (settings: JarvisSettingsData) => JarvisSettingsData) {
    const { schema, version, updatedAt, ...settings } = await runtime.settingsStore.load()
    const response = await web('PUT', '/settings', { expectedVersion: version, settings: update(settings) })
    const body = await response.text()
    assert.equal(response.status, 200, body)
    return (JSON.parse(body) as { settings: JarvisSettingsSnapshot }).settings
  }

  async function connectDesktop(deviceId = desktopId, options: {
    owner?: string
    token?: string
    readSystemInfo?: PcDesktopNodeOptions['readSystemInfo']
  } = {}) {
    const identity = { deviceId, name: deviceId, platform: 'windows_pc', ownerUserId: options.owner ?? ownerUserId } as const
    let rotatedToken = options.token ?? runtime.deviceGateway.issuePairingTicket(identity).token
    const frames: DeviceGatewayFrame[] = []
    const record = (frame: DeviceGatewayFrame) => { frames.push(frame) }
    const node = createPcDesktopNode({
      ...identity, token: rotatedToken, allowlist: { allowedApps: ['fixture-app'] },
      ...(options.readSystemInfo === undefined ? {} : { readSystemInfo: options.readSystemInfo }),
      onSessionTokenRotated: token => { rotatedToken = token },
      onClientReply: record, onCompanionState: record, onUiNotify: record,
      onClientStreamDelta: record, onClientToolEvent: record, onCompanionMood: record, onCompanionBubble: record, onCompanionHistory: record,
      connectTransport: handlers => createWsDeviceClientTransport({
        ...handlers, url: `ws://127.0.0.1:${port}/ws/devices`,
        onFrame(frame) {
          if (frame.type === 'heartbeat_pong') record(frame)
          handlers.onFrame(frame)
        },
      }),
    })
    nodes.push(node)
    assert.equal(await node.connect(), true)
    const received = <T extends DeviceGatewayFrame['type']>(type: T) => frames.filter((frame): frame is Frame<T> => frame.type === type)
    const receive = <T extends DeviceGatewayFrame['type']>(type: T, match: (frame: Frame<T>) => boolean) =>
      waitFor(() => received(type).find(match), `${deviceId} ${type}`)
    return {
      node, frames, received, receive, getToken: () => rotatedToken,
      reply: (id: string) => receive('client_reply', frame => frame.requestId === id),
      history: (id: string) => receive('companion_history', frame => frame.requestId === id),
      state: (id: string) => receive('companion_state', frame => frame.requestId === id),
      async flush() {
        const before = received('heartbeat_pong').length
        assert.equal(await node.sendFrame({ type: 'heartbeat_ping', ts: currentTime }), true)
        await waitFor(() => received('heartbeat_pong')[before], 'heartbeat response')
      },
    }
  }

  return { runtime, requests, connectDesktop, chat, web, updateSettings, advanceTime: (now: number) => { currentTime = now } }
}

test('PC and authenticated Web chat share default history and persona, with live tool, mood, and reply frames', { timeout: 20_000 }, async t => {
  let releaseTool!: () => void
  const toolGate = new Promise<void>(resolve => { releaseTool = resolve })
  const hub = await openHub(t, messages => messages.at(-1)?.role === 'tool'
    ? modelReply([{ content: '太好了，' }, { content: '检查完成🎉' }]) : modelTool(readTool, 'read-system'))
  await hub.updateSettings(settings => ({ ...settings, personaBindings: {
    defaultPersonaId: 'river', devicePersonas: { [desktopId]: 'star' }, groupPersonas: {},
  } }))
  const desktop = await hub.connectDesktop(desktopId, { async readSystemInfo() { await toolGate; return { memory: '8 GiB' } } })
  const observer = await hub.connectDesktop('observer-pc')
  assert.equal(await desktop.node.requestCompanionHistory({ requestId: 'initial' }), true)
  assert.equal((await desktop.state('initial')).personaName, '阮溪')
  assert.deepEqual((await desktop.history('initial')).messages, [])

  try {
    assert.equal(await desktop.node.sendClientPrompt({ requestId: 'first', prompt: 'Desktop memory marker' }), true)
    const started = await desktop.receive('client_tool_event', frame => frame.requestId === 'first' && frame.phase === 'start')
    assert.equal(started.sessionId, 'default')
    assert.equal(started.toolName, readTool)
    assert.equal(started.summary, '查看内存与进程')
    assert.equal(desktop.received('client_reply').length, 0)
    assert.equal((await observer.receive('companion_mood', frame => frame.activity === 'working')).personaName, '阮溪')
    assert.equal(hub.runtime.getMoodSnapshot().mood, 'working')
  } finally { releaseTool() }

  const reply = await desktop.reply('first')
  assert.equal(reply.reply, '太好了，检查完成🎉')
  assert.equal(reply.personaName, '阮溪')
  assert.deepEqual(desktop.received('client_tool_event').map(frame => [frame.toolCallId, frame.phase]),
    [['read-system', 'start'], ['read-system', 'completed']])
  const deltas = desktop.received('client_stream_delta')
  assert.equal(deltas.length, 2)
  assert.equal(deltas.map(({ delta }) => delta).join(''), reply.reply)
  assert.ok(deltas.every(frame => frame.requestId === 'first' && frame.sessionId === 'default' && frame.personaName === '阮溪'))
  assert.ok(desktop.frames.indexOf(deltas[1]!) < desktop.frames.indexOf(reply))
  const bubble = await desktop.receive('companion_bubble', frame => frame.category === 'reply')
  assert.deepEqual([bubble.title, bubble.message, bubble.sessionId, bubble.mood], ['阮溪', reply.reply, 'default', 'happy'])
  assert.equal(desktop.received('ui_notify').at(-1)?.message, reply.reply)
  assert.equal(hub.runtime.getMoodSnapshot().mood, 'happy')
  const desktopHistory = await observer.receive('companion_history', frame => frame.messages.some(message => message.text === reply.reply))
  assert.deepEqual(desktopHistory.messages.map(({ role, author }) => [role, author]), [['user', 'Owner'], ['assistant', '阮溪']])
  assert.equal(await hub.runtime.storage.working.getSession({ ...ownerScope('default'), scopeId: `device:${desktopId}` }), null)
  const webHistory = await hub.web('GET', '/sessions/default/messages')
  assert.equal(webHistory.status, 200)
  const { messages } = await webHistory.json() as { messages: JarvisChatMessageDto[] }
  assert.deepEqual(messages.map(({ id }) => id), desktopHistory.messages.map(({ id }) => id))

  desktop.frames.length = 0
  await hub.chat('Web memory marker')
  const browserUpdate = await desktop.receive('companion_history', frame => frame.messages.some(message => message.text === 'Web memory marker'))
  assert.deepEqual(browserUpdate.messages.map(({ author }) => author), ['Owner', '阮溪', 'Web Owner', '阮溪'])
  const webMoods = desktop.received('companion_mood').map(({ mood }) => mood)
  assert.deepEqual(webMoods, ['thinking', 'working', 'thinking', 'happy'])
  assert.ok(hub.requests.every(messages => JSON.stringify(messages[0]).includes('阮溪')))
  assert.ok(hub.requests.some(messages => JSON.stringify(messages.at(-1)).includes('Web memory marker') &&
    JSON.stringify(messages).includes('Desktop memory marker')))

  const token = desktop.getToken()
  desktop.node.disconnect()
  const restarted = await hub.connectDesktop(desktopId, { token })
  assert.equal(await restarted.node.requestCompanionHistory({ requestId: 'after-restart', limit: 2 }), true)
  const recovered = await restarted.history('after-restart')
  assert.deepEqual(recovered.messages, browserUpdate.messages.slice(-2))
  assert.equal(recovered.personaName, '阮溪')
  assert.equal((await restarted.state('after-restart')).activeSessionId, 'default')
})

test('Companion session and persona changes use Web settings, support 128-character sessions, and clear overrides', { timeout: 15_000 }, async t => {
  const hub = await openHub(t)
  const desktop = await hub.connectDesktop()
  const observer = await hub.connectDesktop('session-observer')
  const sessionId = 'session-' + 'x'.repeat(120)
  assert.equal(await desktop.node.setCompanionSession({ requestId: 'switch', sessionId, personaId: 'star', checkInBubblesEnabled: true }), true)
  // The prompt arrives while the session/persona settings are still being written.
  assert.equal(await desktop.node.sendClientPrompt({ requestId: 'switched-prompt', prompt: 'New session marker' }), true)
  const state = await desktop.state('switch')
  assert.equal(state.activeSessionId, sessionId)
  assert.equal(state.personaId, 'star')
  assert.equal(state.personaName, '星彩')
  assert.equal(state.checkInBubblesEnabled, true)
  assert.deepEqual(state.availablePersonas, personas)
  assert.ok(state.availableSessions?.some(item => item.id === sessionId))
  assert.equal((await desktop.history('switch')).sessionId, sessionId)
  assert.equal((await desktop.reply('switched-prompt')).personaName, '星彩')
  assert.equal((await hub.runtime.settingsStore.load()).personaBindings?.sessionPersonas?.[sessionId], 'star')
  assert.ok(await hub.runtime.storage.working.getSession(ownerScope(sessionId)))
  assert.equal(await hub.runtime.storage.working.getSession(ownerScope('default')), null)

  await hub.chat('Web switched session marker', sessionId)
  const switchedHistory = await desktop.receive('companion_history', frame => frame.messages.some(message => message.text === 'Web switched session marker'))
  assert.equal(switchedHistory.personaName, '星彩')
  assert.ok(hub.requests.every(messages => JSON.stringify(messages[0]).includes('星彩')))
  await observer.flush()
  assert.ok(observer.received('companion_history').every(frame => frame.sessionId !== sessionId))

  assert.equal(await desktop.node.requestCompanionHistory({ requestId: 'peek', sessionId: 'default' }), true)
  assert.equal((await desktop.history('peek')).sessionId, 'default')
  assert.equal((await desktop.state('peek')).activeSessionId, sessionId)
  assert.equal(await desktop.node.setCompanionSession({ requestId: 'invalid-persona', sessionId: 'default', personaId: 'unknown' }), true)
  assert.equal((await desktop.reply('invalid-persona')).status, 'failed')
  assert.equal(await desktop.node.setCompanionSession({ requestId: 'clear', personaId: null }), true)
  assert.equal((await desktop.state('clear')).activeSessionId, sessionId)
  assert.equal((await desktop.history('clear')).personaName, '希洛')
  assert.equal((await hub.runtime.settingsStore.load()).personaBindings?.sessionPersonas?.[sessionId], undefined)

  await hub.updateSettings(settings => ({ ...settings, personaBindings: {
    defaultPersonaId: 'default', groupPersonas: {}, devicePersonas: {}, sessionPersonas: { [sessionId]: 'river' },
  } }))
  await desktop.receive('companion_state', frame => frame.requestId === undefined && frame.activeSessionId === sessionId && frame.personaId === 'river')
  await desktop.receive('companion_mood', frame => frame.personaId === 'river')
})

test('Proactive bubbles reach owner devices and respect quiet hours except for critical events and approvals', { timeout: 15_000 }, async t => {
  const hub = await openHub(t, messages => messages.at(-1)?.role === 'tool'
    ? modelReply([{ content: '请确认此操作。' }]) : modelTool(approvalTool, 'launch', { appName: 'fixture-app' }))
  const desktop = await hub.connectDesktop()
  const observer = await hub.connectDesktop('event-observer')
  assert.equal(await desktop.node.setCompanionSession({ requestId: 'checkins', checkInBubblesEnabled: true }), true)
  await desktop.state('checkins')
  const deliver = (input: Partial<JarvisEvent>, requested = input.id?.startsWith('quiet-')!==true) => hub.runtime.ownerBridge.deliverOwnerEvent({
    id: 'briefing', agentId, trustDomain: 'owner', category: 'schedule', source: 'butler_briefing', severity: 'info',
    title: '今日简报', summary: '两项待办。', payload: {}, occurredAt: ts, ...input,
  }, undefined, requested)
  await deliver({id:'silent-briefing'},false)
  await hub.runtime.eventBus.publish({ id:'silent-device-alert',category:'device_alert', source:'fixture', severity:'critical',
    title:'Silent by default',summary:'Unsolicited',trustDomain:'owner',agentId })
  await desktop.flush()
  assert.deepEqual(desktop.received('companion_bubble'),[])
  await enableOwnerAlerts(hub.runtime)
  await deliver({})
  await deliver({ id: 'goal', category: 'feed_update', source: 'butler_goal_tracker', title: '目标进展' })
  await deliver({ id: 'checkin', category: 'custom', source: 'checkin', title: '你还好吗？' })
  await desktop.receive('companion_bubble', frame => frame.category === 'checkin')
  const scheduled = await hub.runtime.storage.commitments.create({
    agentId, trustDomain: 'owner', target: ownerScope('default'), createdBy: ownerUserId,
    kind: 'reminder', riskTier: 'L1_SAFE_WRITE', title: '取包裹', payloadJson: '{"note":"下午取包裹"}', scheduleAt: ts, now: ts,
  })
  assert.equal((await hub.runtime.scheduler.tick(ts)).completedCount, 1)
  const reminder = await desktop.receive('companion_bubble', frame => frame.category === 'reminder')
  assert.equal(reminder.title, scheduled.record.title)
  assert.equal(reminder.message, '下午取包裹')
  await observer.receive('companion_bubble', frame => frame.category === 'reminder')
  assert.deepEqual(observer.received('companion_bubble').map(frame => frame.category), ['briefing', 'goal', 'reminder'])

  const quietTime = Date.UTC(2026, 11, 7, 16)
  hub.advanceTime(quietTime)
  assert.equal(hub.runtime.getMoodSnapshot().mood, 'sleepy')
  await deliver({ id: 'quiet-briefing', source: 'butler_reflection' })
  await deliver({ id: 'quiet-reminder', source: 'scheduler' })
  const event = { category: 'ops_metric', source: 'ops-fixture', title: '容量告警', summary: '需要检查。', trustDomain: 'owner', agentId } as const
  assert.equal((await hub.runtime.eventBus.publish({ ...event, id: 'quiet-alert', severity: 'warn' })).deferredForQuietHours, true)
  await hub.runtime.eventBus.publish({ ...event, id: 'critical-alert', severity: 'critical' })
  await observer.receive('companion_bubble', frame => frame.bubbleId === 'critical-alert' && frame.category === 'alert')
  assert.equal(hub.runtime.getMoodSnapshot().mood, 'alert')

  assert.equal(await desktop.node.sendClientPrompt({ requestId: 'approval', prompt: 'Please launch the fixture app' }), true)
  const pending = await desktop.reply('approval')
  assert.equal(pending.status, 'awaiting_approval')
  const commitmentId = pending.pendingApprovals?.[0]?.id
  assert.ok(commitmentId)
  const approval = await observer.receive('companion_bubble', frame => frame.category === 'approval' && frame.commitmentId === commitmentId)
  assert.equal(approval.mood, 'alert')
  const tool = await desktop.receive('client_tool_event', frame => frame.phase === 'awaiting_approval')
  assert.equal(tool.summary, '等待审批：打开应用')
  await desktop.flush()
  assert.ok(desktop.received('companion_bubble').every(frame => !frame.bubbleId.startsWith('quiet-')))
})

test('Split credentials, unsanitized tool text, and out-of-scope history stay off companion display frames', { timeout: 15_000 }, async t => {
  const hub = await openHub(t, () => modelReply([{ content: `前缀 ${hostSecret.slice(0, 14)}` }, { content: hostSecret.slice(14) }]))
  const desktop = await hub.connectDesktop()
  await enableOwnerAlerts(hub.runtime)
  await hub.runtime.storage.working.appendMessage({ scope: ownerScope('default'), role: 'assistant', senderId: agentId,
    senderName: hostSecret, text: `<tool_call>{"arguments":"hidden-tool-payload"}</tool_call>\n说明文字`, createdAt: ts })
  await hub.runtime.storage.working.appendMessage({ scope: ownerScope('default'), role: 'tool', senderId: agentId,
    senderName: 'tool', text: 'internal-tool-result', createdAt: ts })
  await hub.runtime.storage.working.appendMessage({ scope: { ...ownerScope('default'), trustDomain: 'public', scopeKind: 'channel' },
    role: 'user', senderId: 'outsider', senderName: 'Outsider', text: 'unrelated-public-chat', createdAt: ts })
  assert.equal(await desktop.node.sendClientPrompt({ requestId: 'split', prompt: `请核对 ${hostSecret}` }), true)
  const reply = await desktop.reply('split')
  assert.equal(reply.status, 'completed')
  assert.match(reply.reply, /已拦截/u)
  assert.equal(desktop.received('client_stream_delta').map(frame => frame.delta).join(''), reply.reply)

  await hub.runtime.ownerBridge.deliverOwnerEvent({
    id: hostSecret, category: 'device_alert', source: 'fixture', severity: 'warn', title: hostSecret,
    summary: `<think>hidden-reasoning</think>${hostSecret}`, payload: {}, agentId, trustDomain: 'owner', occurredAt: ts,
  })
  await desktop.receive('companion_bubble', frame => frame.category === 'alert')
  assert.equal(await desktop.node.requestCompanionSync('safe-history'), true)
  const history = await desktop.history('safe-history')
  assert.ok(history.messages.some(message => message.text === '说明文字'))
  assert.ok(history.messages.some(message => message.role === 'user' && message.text === '[内容已隐藏]'))
  const wire = JSON.stringify(desktop.frames)
  for (const text of [hostSecret, hostSecret.slice(0, 14), hostSecret.slice(14), 'hidden-tool-payload', 'hidden-reasoning',
    'internal-tool-result', 'unrelated-public-chat']) assert.ok(!wire.includes(text), text)
})

test('Foreign devices cannot read or mutate owner sessions and receive no owner mood, history, bubbles, or streams', { timeout: 15_000 }, async t => {
  const hub = await openHub(t, () => modelReply([{ content: 'Owner-only result' }]))
  const foreign = await hub.connectDesktop('foreign-pc', { owner: 'foreign-owner' })
  const desktop = await hub.connectDesktop()
  await enableOwnerAlerts(hub.runtime)
  const reads = t.mock.method(hub.runtime.storage.working, 'listRecentMessages')
  const writes = t.mock.method(hub.runtime.settingsStore, 'save')
  assert.equal(await foreign.node.requestCompanionSync('foreign-sync'), true)
  assert.equal(await foreign.node.requestCompanionHistory({ requestId: 'foreign-history', sessionId: 'default' }), true)
  assert.equal(await foreign.node.setCompanionSession({ requestId: 'foreign-switch', sessionId: 'outside', personaId: 'star' }), true)
  assert.equal(await foreign.node.sendClientPrompt({ requestId: 'foreign-prompt', prompt: 'Read owner data' }), true)
  await foreign.flush()
  assert.equal(reads.mock.callCount(), 0)
  assert.equal(writes.mock.callCount(), 0)
  assert.equal(hub.requests.length, 0)

  assert.equal(await desktop.node.sendClientPrompt({ requestId: 'owner-prompt', prompt: 'Owner data' }), true)
  assert.equal((await desktop.reply('owner-prompt')).reply, 'Owner-only result')
  await desktop.receive('companion_history', frame => frame.messages.some(message => message.text === 'Owner-only result'))
  await hub.runtime.eventBus.publish({ category: 'device_alert', source: 'fixture', severity: 'critical', title: 'Owner warning',
    summary: 'Owner-only alert', trustDomain: 'owner', agentId })
  await desktop.receive('companion_bubble', frame => frame.category === 'alert')
  await foreign.flush()
  assert.ok(foreign.frames.every(frame => frame.type === 'heartbeat_pong'))
  assert.equal((await hub.runtime.settingsStore.load()).personaBindings?.sessionPersonas?.outside, undefined)
  assert.equal(await hub.runtime.storage.working.getSession(ownerScope('outside')), null)
})
