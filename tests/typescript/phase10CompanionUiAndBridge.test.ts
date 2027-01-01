import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { WebSocketServer } from 'ws'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { PcDesktopWindowInfo } from '../../packages/core/contracts/pcDesktopNode.js'
import { createPcCompanionServer, pcCompanionContentSecurityPolicy } from '../../packages/core/control-plane/devices/infrastructure/pcCompanionServer.js'
import type { PcCompanionServerOptions } from '../../packages/core/control-plane/devices/infrastructure/pcCompanionServer.js'
import { pcCompanionHtml } from '../../packages/core/control-plane/devices/infrastructure/pcCompanionUi.js'
import type { PcDesktopNodeHandle } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'

type Frame<T extends DeviceGatewayFrame['type']> = Extract<DeviceGatewayFrame, { type: T }>
const deviceId = 'windows-owner'
const deviceName = 'Windows PC'
const hubConsoleUrl = 'https://hub.example.test/#/shiloh'
const root = fileURLToPath(new URL('../../../', import.meta.url))
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+m7X8AAAAASUVORK5CYII=', 'base64')
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64')
const persona = { personaId: 'iris', personaName: '鸢尾' }
const moodFrame = { type: 'companion_mood', ...persona, mood: 'working', activity: 'working', detail: '查询本机资源', ts: 102 } as const
const bubbleFrame = {
  type: 'companion_bubble', bubbleId: 'bubble-1', category: 'approval', title: '待批准', message: '请确认操作',
  mood: 'alert', severity: 'warn', sessionId: 'default', commitmentId: 'approval-1', ttlMs: 8_000, ts: 103,
} as const

async function tempDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'shiloh-bridge-v2-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function client(port: number, token: string) {
  const origin = 'http://127.0.0.1:' + port
  const headers = { 'X-Companion-Token': token }
  const request = (path: string, init?: RequestInit) => fetch(origin + path, {
    signal: AbortSignal.timeout(8_000), headers, ...init,
  })
  const get = (path: string) => request('/api/' + path)
  const post = (path: string, body: unknown = {}) => request('/api/' + path, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const state = async () => (await get('state')).json()
  return { request, get, post, state }
}

async function start(t: TestContext, options: Partial<PcCompanionServerOptions> = {}) {
  const sent: DeviceGatewayFrame[] = []
  let online = true
  async function sendFrame(frame: DeviceGatewayFrame) {
    if (online) sent.push(frame)
    return online
  }
  const node: PcDesktopNodeHandle = {
    connect: async () => online, disconnect: () => { online = false },
    getStatus: () => ({ deviceId, name: deviceName, platform: 'windows_pc', connected: online, capabilities: [] }),
    sendFrame,
    sendClientPrompt: input => sendFrame({ type: 'client_prompt', ...input }),
    submitCrossDeviceTask: input => sendFrame({ type: 'task_submit', ...input }),
    sendApprovalDecision: input => sendFrame({ type: 'approval_decision', ...input }),
    requestCompanionSync: requestId => sendFrame({ type: 'companion_sync', requestId }),
    requestCompanionHistory: input => sendFrame({ type: 'companion_request_history', ...input }),
    setCompanionSession: input => sendFrame({ type: 'companion_set_session', ...input }),
    reportUpdateStatus: input => sendFrame({ type: 'update_status', ...input }),
  }
  const server = await createPcCompanionServer({ deviceId, deviceName, hubConsoleUrl, node, port: 0, now: () => 100, ...options })
  t.after(() => server.close())
  return { server, sent, node, ...client(server.port, server.token) }
}

async function readEvents(api: ReturnType<typeof client>) {
  const response = await api.get('events')
  assert.equal(response.status, 200)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  async function next() {
    while (!pending.includes('\n\n')) {
      const { value, done } = await reader.read()
      assert.equal(done, false, 'Expected another SSE event')
      pending += value
    }
    const boundary = pending.indexOf('\n\n')
    const [event, data] = pending.slice(0, boundary).split('\n')
    pending = pending.slice(boundary + 2)
    assert.ok(event && data && event.startsWith('event: ') && data.startsWith('data: '))
    return { event: event.slice(7), data: JSON.parse(data.slice(6)) }
  }
  return { next, close: () => reader.cancel() }
}

test('assistant deltas and tool phases stream on one message and reconcile with the authoritative reply', async t => {
  const api = await start(t)
  const events = await readEvents(api)
  assert.equal((await events.next()).event, 'state')
  const prompt = await (await api.post('prompt', { prompt: '查看内存' })).json()
  assert.equal((await events.next()).data.id, prompt.requestId)
  assert.equal((await events.next()).event, 'presence')
  const ids = { requestId: prompt.requestId, sessionId: 'default' }
  const tool = { type: 'client_tool_event', ...ids, toolCallId: 'call-1', toolName: 'pc_process_list',
    phase: 'start', summary: '查看内存与进程排行', ts: 101 } as const
  api.server.handleClientToolEvent(tool)
  const first = await events.next()
  assert.equal(first.event, 'tool_event')
  assert.equal(first.data.toolCallId, tool.toolCallId)
  assert.deepEqual(first.data.message, { id: 'reply:' + prompt.requestId, role: 'assistant', author: 'Hespera',
    text: '', streaming: true, status: 'streaming', ts: 101,
    toolSteps: [{ toolCallId: 'call-1', toolName: 'pc_process_list', phase: 'start', summary: tool.summary, ts: 101 }] })

  for (const [delta, cumulative] of [['**内存** ', '**内存** '], ['超过一半。', '**内存** 超过一半。']]) {
    api.server.handleClientStreamDelta({ type: 'client_stream_delta', ...ids, delta: delta!, personaName: '鸢尾', ts: 102 })
    const event = await events.next()
    assert.equal(event.event, 'stream_delta')
    assert.equal(event.data.delta, delta)
    assert.equal(event.data.message.text, cumulative)
    assert.equal(event.data.message.streaming, true)
  }
  api.server.handleClientToolEvent({ ...tool, phase: 'completed', ts: 103 })
  const done = await events.next()
  assert.equal(done.event, 'tool_event')
  assert.equal(done.data.message.toolSteps[0].phase, 'completed')
  assert.equal(done.data.message.toolSteps.length, 1)
  const approvals = [{ id: 'approval-1', title: '关闭指定进程', summary: 'PID 42' }]
  api.server.handleClientReply({ type: 'client_reply', requestId: ids.requestId, personaName: '鸢尾',
    reply: '<think>private reasoning</think>经核实，内存占用 **39%**。', status: 'awaiting_approval', pendingApprovals: approvals, ts: 104 })
  const final = await events.next()
  assert.equal(final.event, 'message')
  assert.equal(final.data.id, 'reply:' + prompt.requestId)
  assert.equal(final.data.text, '经核实，内存占用 **39%**。')
  assert.equal(final.data.streaming, false)
  assert.equal(final.data.status, 'awaiting_approval')
  assert.deepEqual(final.data.pendingApprovals, approvals)
  assert.deepEqual(final.data.toolSteps, done.data.message.toolSteps)
  assert.equal((await events.next()).event, 'presence')
  const refreshed = await events.next()
  assert.equal(refreshed.event, 'state')
  assert.equal(refreshed.data.personaName, '鸢尾')
  assert.deepEqual(refreshed.data.pendingApprovals, approvals)
  api.server.handleClientStreamDelta({ type: 'client_stream_delta', ...ids, delta: 'Late frame', ts: 105 })
  api.server.handleClientToolEvent({ ...tool, phase: 'failed', ts: 105 })
  assert.deepEqual((await api.state()).messages.at(-1), final.data)
  await events.close()
})

test('history keeps active turns by session, bounds tool steps, and preserves decorations on SQLite replay', async t => {
  const api = await start(t)
  const history = { type: 'companion_history', ...persona, sessionId: 'default', messages: [], ts: 100 } as Frame<'companion_history'>
  api.server.handleCompanionHistory(history)
  const prompt = await (await api.post('prompt', { prompt: '看看',
    attachments: [{ kind: 'image', name: 'screen.png', mime: 'image/png', base64: png.toString('base64') }] })).json()
  const requestId = prompt.requestId
  const preview = (await api.state()).messages[0].attachments[0].previewUrl
  const image = await api.request(preview)
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png)
  assert.equal((await api.request(preview, { headers: {} })).status, 401)

  api.server.handleClientStreamDelta({ type: 'client_stream_delta', requestId, sessionId: 'default', delta: '流式显示', ts: 102 })
  for (let index = 0; index < 18; index++) {
    api.server.handleClientToolEvent({ type: 'client_tool_event', sessionId: 'default', requestId,
      toolCallId: 'call-' + index, toolName: 'pc_disk_usage', phase: 'completed', ts: 102 + index })
  }
  const user = { id: 'stored-user', author: 'Owner', text: '看看', role: 'user', ts: 101 } as const
  api.server.handleCompanionHistory({ ...history, messages: [user], ts: 120 })
  let snapshot = await api.state()
  assert.equal(snapshot.messages.length, 2)
  assert.equal(snapshot.messages[0].attachments[0].previewUrl, preview)
  assert.equal(snapshot.messages[1].text, '流式显示')
  assert.equal(snapshot.messages[1].toolSteps.length, 16)
  assert.equal(snapshot.messages[1].toolSteps[0].toolCallId, 'call-2')

  api.server.handleCompanionHistory({ ...history, sessionId: 'desktop-temp', ts: 121, personaId: 'default', personaName: 'Hespera' })
  api.server.handleClientReply({ type: 'client_reply', requestId, personaName: persona.personaName,
    reply: '本机磁盘正常。', status: 'completed', ts: 122 })
  snapshot = await api.state()
  assert.deepEqual(snapshot.messages, [])
  assert.equal(snapshot.personaId, 'default')
  const storedReply = { id: 'stored-reply', role: 'assistant', author: persona.personaName, text: '本机磁盘正常。', ts: 121 } as const
  const replay = { ...history, messages: [user, storedReply], ts: 123 }
  api.server.handleCompanionHistory(replay)
  api.server.handleCompanionHistory(replay)
  snapshot = await api.state()
  assert.deepEqual(snapshot.messages.map((message: { id: string }) => message.id), [requestId, 'reply:' + requestId])
  assert.equal(snapshot.messages[1].streaming, false)
  assert.equal(snapshot.messages[1].toolSteps.at(-1).toolCallId, 'call-17')
  api.server.handleCompanionHistory({ ...replay, messages: [storedReply], ts: 124 })
  assert.equal((await api.state()).messages.length, 1)
  assert.equal((await api.request(preview)).status, 404)
})

test('Hub mood, persona, bubbles and history reach authenticated SSE subscribers', async t => {
  const api = await start(t)
  const sse = await readEvents(api)
  const initial = (await sse.next()).data
  assert.equal(initial.activeSessionId, 'default')
  assert.equal(initial.personaId, 'default')
  assert.deepEqual(initial.mood, { mood: 'idle', activity: 'idle', personaId: 'default', personaName: 'Hespera', ts: 100 })
  const sessions = [{ id: 'default', title: '主会话', updatedAt: 100 }, { id: 'desktop-1', title: '桌面', updatedAt: 90 }]
  api.server.handleCompanionState({
    type: 'companion_state', ...persona, activeSessionId: 'default', mood: 'happy', devices: [], pendingApprovals: [], recentTasks: [],
    availablePersonas: [{ id: 'iris', name: '鸢尾' }], availableSessions: sessions, checkInBubblesEnabled: true, ts: 101,
  })
  const state = (await sse.next()).data
  assert.equal(state.mood.mood, 'happy')
  assert.deepEqual(state.availablePersonas, [{ id: 'iris', name: '鸢尾' }])
  assert.deepEqual(state.availableSessions, sessions)
  assert.equal(state.checkInBubblesEnabled, true)
  api.server.handleCompanionMood(moodFrame)
  const { type: _type, ...mood } = moodFrame
  assert.deepEqual(await sse.next(), { event: 'mood', data: mood })
  api.server.handlePresenceHint({ type: 'presence_hint', state: 'idle', ts: 103 })
  assert.deepEqual((await api.state()).presence, { state: 'working', detail: mood.detail, ts: 102 })
  api.server.handleCompanionBubble(bubbleFrame)
  assert.deepEqual(await sse.next(), { event: 'bubble', data: bubbleFrame })
  api.server.handleCompanionBubble(bubbleFrame)
  const history = { type: 'companion_history', sessionId: 'desktop-1', ...persona, requestId: 'history-1',
    messages: [{ id: 'stored', author: '鸢尾', text: '来自 Web', ts: 90, role: 'assistant' }], ts: 104 } as const
  api.server.handleCompanionHistory(history)
  assert.deepEqual(await sse.next(), { event: 'history', data: history })
  const next = await sse.next()
  assert.equal(next.event, 'state')
  assert.equal(next.data.activeSessionId, 'desktop-1')
  assert.deepEqual(next.data.messages, history.messages)
  for (let index = 0; index < 23; index++) api.server.handleCompanionBubble({ ...bubbleFrame, bubbleId: 'extra-' + index })
  const snapshot = await api.state()
  assert.deepEqual(snapshot.mood, mood)
  assert.equal(snapshot.bubbles.length, 20)
  assert.equal(snapshot.bubbles[0].bubbleId, 'extra-3')
  await sse.close()
})

test('session, history and sync requests use bounded protocol frames and route prompts to the active Web session', async t => {
  const api = await start(t)
  const change = { sessionId: 'desktop-session', personaId: null, checkInBubblesEnabled: false }
  const selection = await api.post('session', change)
  assert.equal(selection.status, 200)
  const { requestId } = await selection.json()
  assert.match(requestId, /^[a-f0-9-]{36}$/u)
  assert.deepEqual(api.sent, [{ type: 'companion_set_session', requestId, ...change }])
  api.server.handleCompanionHistory({ type: 'companion_history', ...persona, sessionId: change.sessionId, messages: [], ts: 105 })
  const history = await api.post('history', { limit: 50 })
  assert.equal(history.status, 200)
  assert.deepEqual(api.sent[1], { type: 'companion_request_history', requestId: (await history.json()).requestId,
    sessionId: change.sessionId, limit: 50 })
  const explicit = await api.post('history', { sessionId: 'default' })
  assert.deepEqual(api.sent[2], { type: 'companion_request_history', requestId: (await explicit.json()).requestId, sessionId: 'default' })
  assert.deepEqual(await (await api.post('sync')).json(), { ok: true })
  const sync = api.sent[3] as Frame<'companion_sync'>
  const syncHistory = api.sent[4] as Frame<'companion_request_history'>
  assert.equal(sync.type, 'companion_sync')
  assert.match(sync.requestId, /^[a-f0-9-]{36}$/u)
  assert.equal(syncHistory.type, 'companion_request_history')
  assert.notEqual(sync.requestId, syncHistory.requestId)
  assert.equal(syncHistory.sessionId, change.sessionId)
  assert.equal(syncHistory.limit, 40)
  const sent = await api.post('prompt', { prompt: '你好' })
  assert.deepEqual(api.sent[5], { type: 'client_prompt', requestId: (await sent.json()).requestId, sessionId: change.sessionId, prompt: '你好' })
  for (const body of [{ sessionId: '../private' }, { sessionId: 's'.repeat(129) }, { personaId: 'x'.repeat(129) },
    { checkInBubblesEnabled: 1 }, { unrecognized: true }]) assert.equal((await api.post('session', body)).status, 400)
  for (const body of [{ sessionId: 'web:default' }, { limit: 51 }, { limit: 0 }, { limit: 3.5 }]) {
    assert.equal((await api.post('history', body)).status, 400)
  }
  assert.equal(api.sent.length, 6)
  api.node.disconnect()
  assert.equal((await api.post('session', change)).status, 503)
  assert.equal((await api.post('history')).status, 503)
})

test('pre-summon window cache is sanitized and shared with the adapter for fallback', async t => {
  let now = 600_000
  const companion = { appName: 'sHiLoHcOmPaNiOn', title: 'Desktop companion', pid: 99 }
  let foreground: Omit<PcDesktopWindowInfo, 'capturedAt'> | undefined = companion
  const updates: PcDesktopWindowInfo[] = []
  const api = await start(t, { now: () => now,
    readActiveWindow: async () => {
      if (!foreground) throw new Error('foreground adapter failed')
      return { ...foreground, capturedAt: now }
    },
    onExternalWindowUpdated: window => { updates.push(window) },
  })
  assert.equal((await api.state()).lastExternalWindow, null)
  const window = { appName: 'Editor', title: 'design.md', pid: 101, capturedAt: now - 1 }
  const sent = await api.post('context/external-window', { ...window, appName: '  Editor\u0000 ', title: 'design.md\u202e' })
  assert.deepEqual(await sent.json(), { ok: true, window })
  assert.deepEqual(updates, [window])
  assert.deepEqual((await api.state()).lastExternalWindow, window)
  for (const bad of [companion, { ...window, pid: -1 }, { ...window, capturedAt: now + 6_000 }, { ...window, title: 'x'.repeat(1025) }]) {
    assert.equal((await api.post('context/external-window', bad)).status, 400)
  }
  assert.deepEqual(await (await api.post('context/window')).json(), { ok: true, window })
  assert.deepEqual(updates, [window])
  now += 300_000
  assert.deepEqual((await (await api.post('context/window')).json()).window, { ...companion, capturedAt: now })
  assert.deepEqual((await api.state()).lastExternalWindow, window)
  foreground = { appName: 'Terminal', title: 'Build' }
  const live = { ...foreground, capturedAt: now }
  assert.deepEqual((await (await api.post('context/window')).json()).window, live)
  assert.deepEqual(updates, [window, live])
  foreground = undefined
  now += 400_000
  assert.deepEqual((await (await api.post('context/window')).json()).window, live)
  const inferredTime = await api.post('context/external-window', { appName: 'Explorer', title: '' })
  assert.deepEqual((await inferredTime.json()).window, { appName: 'Explorer', title: '', capturedAt: now })
})

test('local resources load in parallel and gracefully handle partial or unavailable adapters', async t => {
  const started: string[] = []
  const system = { memoryTotalBytes: 32 * 1024 ** 3, memoryFreeBytes: 20 * 1024 ** 3 }
  const processes = Array.from({ length: 10 }, (_, pid) => ({ pid: pid + 1, name: 'app-' + pid, memoryMb: 2100 - pid, cpuSeconds: 50 }))
  const disks = [{ name: 'C:', label: 'Windows', totalGb: 100, freeGb: 32, usedGb: 68, usedPercent: 68 }]
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  async function read<T>(adapter: string, data: T): Promise<T> {
    started.push(adapter)
    if (started.length === 3) release()
    await ready
    return data
  }
  const api = await start(t, {
    readSystemInfo: () => read('system', system),
    listProcesses: options => {
      assert.deepEqual(options, { sortBy: 'memory', limit: 8 })
      return read('processes', processes)
    },
    listDisks: () => read('disks', disks),
  })
  const result = await api.get('quick/resources')
  assert.equal(result.status, 200)
  assert.deepEqual(new Set(started), new Set(['system', 'processes', 'disks']))
  assert.deepEqual(await result.json(), { ok: true, system, topProcesses: processes.slice(0, 8), disks, capturedAt: 100 })
  assert.deepEqual(api.sent, [])
  const partial = await start(t, { readSystemInfo: () => { throw new Error('not supported') }, listDisks: () => disks })
  assert.deepEqual(await (await partial.get('quick/resources')).json(), { ok: true, system: null, topProcesses: [], disks, capturedAt: 100 })
})

test('PNG, GIF and WebP avatar skins support fallback precedence, atomic replacement, reset and SSE versions', async t => {
  const avatarsDir = join(await tempDirectory(t), 'avatars')
  const api = await start(t, { avatarsDir })
  const events = await readEvents(api)
  await events.next()
  const missing = await api.get('avatar/iris/alert')
  assert.equal(missing.status, 404)
  assert.deepEqual(await missing.json(), { error: 'not_found' })
  const names = ['idle', 'happy', 'thinking', 'working', 'alert', 'sleepy']
  const blank = Object.fromEntries(names.map(mood => [mood, null]))
  assert.deepEqual(await (await api.get('avatars?persona=iris')).json(),
    { ok: true, personaId: 'iris', avatarVersion: 0, moods: blank })

  let version = 0
  async function upload(personaId: string, mood: string, data: Buffer | null): Promise<string> {
    const uploaded = await api.post('avatar', { personaId, mood, ...(data ? { base64: data.toString('base64') } : { remove: true }) })
    assert.equal(uploaded.status, 200)
    const url = '/api/avatar/' + personaId + '/' + mood + '?v=' + ++version
    assert.deepEqual(await uploaded.json(), { ok: true, url, avatarVersion: version })
    assert.deepEqual(await events.next(),
      { event: 'avatar_updated', data: { personaId, mood, url, avatarVersion: version } })
    return url
  }
  async function assertImage(path: string, data: Buffer, mime: string) {
    const response = await api.request(path)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), mime)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), data)
  }
  await upload('default', 'idle', png)
  await upload('default', 'happy', gif)
  await upload('iris', 'idle', webp)
  await assertImage('/api/avatar/iris/happy', gif, 'image/gif')
  await assertImage('/api/avatar/iris/sleepy', webp, 'image/webp')
  await assertImage('/api/avatar/unknown/sleepy', png, 'image/png')
  const happy = await upload('iris', 'happy', png)
  await assertImage(happy, png, 'image/png')
  const replacement = await upload('iris', 'happy', webp)
  await assertImage(replacement, webp, 'image/webp')
  assert.deepEqual((await readdir(join(avatarsDir, 'iris'))).sort(), ['happy.webp', 'idle.webp'])
  const manifest = await (await api.get('avatars?persona=iris')).json()
  assert.deepEqual(manifest, { ok: true, personaId: 'iris', avatarVersion: 5, moods: { ...blank, idle: '/api/avatar/iris/idle?v=5', happy: replacement } })
  await upload('iris', 'happy', null)
  await assertImage('/api/avatar/iris/happy', gif, 'image/gif')
  assert.equal((await (await api.get('avatars?persona=iris')).json()).moods.happy, null)
  assert.equal((await (await api.get('avatars?persona=..%2Firis')).json()).personaId, 'default')
  assert.equal((await api.state()).avatarVersion, 6)
  await events.close()
})

test('avatar writes reject malformed images, traversal, junctions, and requests beyond both size limits', async t => {
  const directory = await tempDirectory(t)
  const avatarsDir = join(directory, 'avatars')
  const outside = join(directory, 'outside')
  await mkdir(avatarsDir)
  await mkdir(outside)
  await writeFile(join(outside, 'idle.png'), png)
  await symlink(outside, join(avatarsDir, 'linked'), 'junction')
  await mkdir(join(avatarsDir, 'hard'))
  await link(join(outside, 'idle.png'), join(avatarsDir, 'hard', 'idle.png'))
  const api = await start(t, { avatarsDir })
  const newSkin = { mood: 'idle', personaId: 'iris', base64: png.toString('base64') }
  for (const body of [
    { ...newSkin, mood: 'other' }, { ...newSkin, personaId: '../outside' }, { ...newSkin, personaId: '..' },
    { ...newSkin, personaId: 'a..b' }, { ...newSkin, personaId: 'linked' }, { ...newSkin, personaId: 'hard' },
    { ...newSkin, personaId: 'x\\outside' }, { ...newSkin, personaId: 'CON' }, { ...newSkin, personaId: 'x'.repeat(65) },
    { ...newSkin, base64: Buffer.from('<svg/>').toString('base64') }, { ...newSkin, base64: '____' },
    { ...newSkin, base64: Buffer.from('RIFF0000WAVE').toString('base64') }, { ...newSkin, remove: true },
    { personaId: 'linked', mood: 'idle', remove: true }, { personaId: 'hard', mood: 'idle', remove: true },
  ]) assert.equal((await api.post('avatar', body)).status, 400)
  for (const path of ['linked/idle', 'hard/idle', '%2E%2E%2Foutside/idle', 'iris/%2e%2e%5csecret', 'iris/other']) {
    assert.equal((await api.get('avatar/' + path)).status, 404)
  }
  const oversized = Buffer.alloc(2 * 1024 * 1024 + 1)
  png.copy(oversized)
  const oversizedImage = await api.post('avatar', { ...newSkin, base64: oversized.toString('base64') })
  assert.equal(oversizedImage.status, 413)
  assert.deepEqual(await oversizedImage.json(), { error: 'payload_too_large' })
  assert.equal((await api.post('avatar', { ...newSkin, base64: 'A'.repeat(3 * 1024 * 1024) })).status, 413)
  assert.deepEqual(await readFile(join(outside, 'idle.png')), png)
  assert.equal((await api.state()).avatarVersion, 0)
})

test('concurrent writes serialize avatar extension changes and increment the shared version', async t => {
  const avatarsDir = join(await tempDirectory(t), 'avatars')
  const api = await start(t, { avatarsDir })
  const writes = await Promise.all([png, gif, webp].map(async (image) => {
    const result = await api.post('avatar', { personaId: 'iris', mood: 'working', base64: image.toString('base64') })
    assert.equal(result.status, 200)
    return { version: (await result.json()).avatarVersion, image }
  }))
  writes.sort((a, b) => a.version - b.version)
  assert.deepEqual(writes.map(write => write.version), [1, 2, 3])
  assert.equal((await readdir(join(avatarsDir, 'iris'))).length, 1)
  const latest = await api.get('avatar/iris/working')
  assert.deepEqual(Buffer.from(await latest.arrayBuffer()), writes[2]!.image)
})

test('new APIs require bridge credentials and reject cross-site navigation and requests', async t => {
  const read = t.mock.fn(() => ({}))
  const api = await start(t, { readSystemInfo: read })
  const paths = ['avatars', 'avatar/default/idle', 'quick/resources', 'events']
  for (const path of paths) assert.equal((await api.request('/api/' + path, { headers: {} })).status, 401)
  for (const path of ['session', 'history', 'sync', 'avatar', 'context/external-window']) {
    assert.equal((await api.request('/api/' + path, { method: 'POST', headers: {}, body: '{}' })).status, 401)
  }
  for (const headers of [
    { 'X-Companion-Token': api.server.token, Origin: 'https://example.test' },
    { 'X-Companion-Token': api.server.token, 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    assert.equal((await api.request('/api/quick/resources', { headers: new Headers(headers as Record<string, string>) })).status, 403)
    assert.equal((await api.request('/?token=' + api.server.token, { headers: new Headers(headers as Record<string, string>) })).status, 403)
  }
  assert.equal(read.mock.callCount(), 0)
  assert.deepEqual(api.sent, [])
})

test('the glass UI builds its DOM safely and serves script, style, image and native-hook contracts', async t => {
  const source = await readFile(join(root, 'packages/core/control-plane/devices/infrastructure/pcCompanionUi.ts'), 'utf8')
  for (const content of [source, pcCompanionHtml]) {
    assert.doesNotMatch(content, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new\s+Function|<select\b|new\s+Option|bl-chat|bl-agent|BL_CHAT|贾维斯/iu)
  }
  const api = await start(t)
  const response = await api.request('/?token=' + api.server.token)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), pcCompanionHtml)
  const policy = response.headers.get('content-security-policy')!
  assert.equal(policy, pcCompanionContentSecurityPolicy)
  for (const directive of ["default-src 'none'", "img-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'"]) {
    assert.ok(policy.split('; ').includes(directive))
  }
  for (const tag of ['script', 'style']) {
    const text = pcCompanionHtml.split('<' + tag + '>')[1]!.split('</' + tag + '>')[0]!
    assert.ok(policy.split('; ').includes(tag + "-src 'sha256-" + createHash('sha256').update(text).digest('base64') + "'"))
    if (tag === 'script') assert.doesNotThrow(() => new Script(text))
  }
  for (const feature of [
    'document.createElementNS', 'dataset.host', 'webview2', 'height: 100dvh',
    'menuitemradio', 'menuitemcheckbox', 'navigator.clipboard.writeText',
    'window.__shilohFocusInput', 'window.__shilohAttachCapture', 'window.__shilohCaptureCancelled',
    'window.__shilohOpenBubbleContext', 'request_screen_capture', 'open_avatars_dir',
    "addEventListener('paste'", 'clipboardData?.items', "startsWith('image/')", 'quick/resources',
    'stream_delta', 'tool_event', 'avatar_updated',
  ]) assert.ok(pcCompanionHtml.includes(feature), feature)
})

async function waitFor<T>(get: () => T | Promise<T>, description: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 7000
  do {
    const value = await get()
    if (value) return value
    await delay(20)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + description)
}

test('the runner requests default Web history on connect and routes all new Hub frames to the live bridge', { timeout: 20_000 }, async t => {
  const directory = await tempDirectory(t)
  const sessionFile = join(directory, 'companion-session.json')
  const hub = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const received: DeviceGatewayFrame[] = []
  t.after(async () => {
    for (const socket of hub.clients) socket.terminate()
    await new Promise<void>(resolve => hub.close(() => resolve()))
  })
  await once(hub, 'listening')
  const port = (hub.address() as AddressInfo).port
  hub.on('connection', socket => {
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw)) as DeviceGatewayFrame
      received.push(frame)
      if (frame.type === 'auth_hello') {
        socket.send(JSON.stringify({ type: 'auth_ok', deviceId, sessionToken: 'runner-rotated', heartbeatIntervalMs: 30_000 }))
      } else if (frame.type === 'companion_request_history') {
        socket.send(JSON.stringify({
          type: 'companion_history', requestId: frame.requestId, sessionId: 'default', ...persona,
          messages: [{ id: 'web-1', role: 'user', author: 'Owner', text: '来自 Web 控制台', ts: 100 }], ts: 101,
        }))
      } else if (frame.type === 'client_prompt') {
        const ids = { requestId: frame.requestId, sessionId: frame.sessionId }
        const outbound = [
          moodFrame,
          { type: 'client_tool_event', ...ids, toolCallId: 'tool-1', toolName: 'pc_process_list', phase: 'completed', ts: 106 },
          { type: 'client_stream_delta', ...ids, delta: '内存', ts: 107 },
          { type: 'client_reply', requestId: frame.requestId, personaName: '鸢尾', reply: '内存 39%。', status: 'completed', ts: 108 },
          bubbleFrame,
        ]
        for (const event of outbound) socket.send(JSON.stringify(event))
      }
    })
  })
  // Use IPC to exercise the normal shutdown handler on Windows as well as POSIX.
  const signals = 'data:text/javascript,' + encodeURIComponent("process.on('message', () => { process.emit('SIGTERM'); process.disconnect() })")
  const runner = spawn(process.execPath, [
    '--import', signals, join(root, 'scripts', 'run-pc-desktop-node.mjs'), '--url', 'ws://127.0.0.1:' + port + '/ws/devices',
    '--device-id', deviceId, '--platform', 'windows_pc', '--token-env', 'SHILOH_BRIDGE_TEST_CREDENTIAL',
    '--companion-port', '0', '--companion-session-file', sessionFile,
  ], { cwd: root, env: { ...process.env, SHILOH_BRIDGE_TEST_CREDENTIAL: 'runner-fixture' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  const exited = once(runner, 'close')
  t.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill()
    await exited
  })
  let stderr = ''
  runner.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const history = await waitFor(() => received.find(frame => frame.type === 'companion_request_history'), 'runner history request')
  const sync = received.find(frame => frame.type === 'companion_sync')
  assert.ok(sync)
  assert.equal(history.limit, 40)
  assert.equal(history.sessionId, undefined)
  assert.notEqual(history.requestId, sync.requestId)
  const session = JSON.parse(await readFile(sessionFile, 'utf8'))
  const api = client(session.port, session.token)
  await waitFor(async () => (await api.state()).messages[0]?.id === 'web-1', 'Web history in bridge')
  const events = await readEvents(api)
  assert.equal((await events.next()).data.personaId, persona.personaId)
  const prompt = await api.post('prompt', { prompt: '内存使用量？' })
  assert.equal(prompt.status, 200)
  const { requestId } = await prompt.json()
  assert.ok(received.some(frame => frame.type === 'client_prompt' && frame.sessionId === 'default' && frame.requestId === requestId))
  const seen = new Map<string, unknown>()
  while (!seen.has('bubble')) {
    const { event, data } = await events.next()
    seen.set(event, data)
  }
  assert.ok(seen.has('mood') && seen.has('stream_delta') && seen.has('tool_event'))
  const snapshot = await api.state()
  assert.equal(snapshot.mood.mood, moodFrame.mood)
  assert.deepEqual(snapshot.bubbles, [bubbleFrame])
  const reply = snapshot.messages.find((message: { id: string }) => message.id === 'reply:' + requestId)
  assert.equal(reply.text, '内存 39%。')
  assert.equal(reply.toolSteps[0].toolCallId, 'tool-1')
  assert.equal((await api.post('context/external-window', { appName: 'Editor', title: 'Work' })).status, 200)
  assert.equal((await api.state()).lastExternalWindow.title, 'Work')
  assert.equal((await api.post('avatar', { personaId: 'iris', mood: 'idle', base64: png.toString('base64') })).status, 200)
  assert.deepEqual(await readFile(join(directory, 'avatars', 'iris', 'idle.png')), png)
  await events.close()
  runner.send('shutdown')
  const [code] = await exited
  assert.equal(code, 0, stderr)
})
