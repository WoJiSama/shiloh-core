import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { WebSocketServer } from 'ws'
import type { WebSocket } from 'ws'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import { createPcCompanionServer } from '../../packages/core/control-plane/devices/infrastructure/pcCompanionServer.js'
import type { PcCompanionServerHandle, PcCompanionServerOptions } from '../../packages/core/control-plane/devices/infrastructure/pcCompanionServer.js'
import type { PcDesktopNodeHandle } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'

const deviceId = 'win-pc-main'
const deviceName = 'Windows PC'
const hubId = 'prod-shiloh-hub'
const hubConsoleUrl = 'https://hub.example.test/#/shiloh'
const screenshot = {
  mime: 'image/png', width: 1, height: 1, capturedAt: 42,
  base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+m7X8AAAAASUVORK5CYII=',
} as const
const windowInfo = { appName: 'Editor', title: '<notes>.txt', pid: 100, capturedAt: 42 }
const hubDevice = { deviceId: hubId, name: 'Hub', platform: 'linux_server', online: true, version: '2.0.0', capabilitiesCount: 2 } as const
const pending = { id: 'commitment-1', title: '<confirm> this action', riskTier: 'L2_CONFIRM_REQUIRED', createdAt: 41 } as const
const root = fileURLToPath(new URL('../../../', import.meta.url))

async function temporaryDirectory(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shiloh-companion-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function httpClient(server: Pick<PcCompanionServerHandle, 'url' | 'token'>) {
  const headers = { 'x-companion-token': server.token }
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, server.url), {
    signal: AbortSignal.timeout(5000), ...init,
  })
  const get = (path: string) => request('/api/' + path, { headers })
  const post = (path: string, body: unknown = {}) => request('/api/' + path, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  return { request, get, post, headers }
}

async function startCompanion(t: TestContext, options: Partial<PcCompanionServerOptions> = {}) {
  const sent: DeviceGatewayFrame[] = []
  let online = true
  const sendFrame = async (frame: DeviceGatewayFrame): Promise<boolean> => {
    if (online) sent.push(frame)
    return online
  }
  const node: PcDesktopNodeHandle = {
    connect: async () => online, disconnect: () => { online = false },
    getStatus: () => ({ deviceId, name: deviceName, platform: 'windows_pc', connected: online, capabilities: [] }),
    sendFrame,
    sendClientPrompt: input => sendFrame({ ...input, type: 'client_prompt' }),
    submitCrossDeviceTask: input => sendFrame({ ...input, type: 'task_submit' }),
    sendApprovalDecision: input => sendFrame({ ...input, type: 'approval_decision' }),
    requestCompanionSync: requestId => sendFrame({ type: 'companion_sync', requestId }),
    requestCompanionHistory: input => sendFrame({ ...input, type: 'companion_request_history' }),
    setCompanionSession: input => sendFrame({ ...input, type: 'companion_set_session' }),
    reportUpdateStatus: input => sendFrame({ ...input, type: 'update_status' }),
  }
  const server = await createPcCompanionServer({ deviceId, deviceName, hubConsoleUrl, node, port: 0, now: () => 42, ...options })
  t.after(() => server.close())
  return { server, node, sent, ...httpClient(server) }
}

test('the companion binds only loopback and exchanges the launch token for a strict cookie', async t => {
  const dir = await temporaryDirectory(t)
  const sessionFile = join(dir, 'nested', 'companion-session.json')
  const { server, request, headers } = await startCompanion(t, { sessionFile })
  assert.match(server.token, /^[0-9a-f]{64}$/u)
  assert.equal(server.url, `http://127.0.0.1:${server.port}/?token=${server.token}`)
  assert.deepEqual(JSON.parse(await readFile(sessionFile, 'utf8')), {
    schema: 1, port: server.port, token: server.token, deviceId, hubConsoleUrl, pid: process.pid, updatedAt: 42,
  })
  assert.deepEqual(await readdir(join(dir, 'nested')), ['companion-session.json'])
  if (process.platform !== 'win32') assert.equal((await stat(sessionFile)).mode & 0o777, 0o600)

  const alternate = createTcpServer()
  try {
    await once(alternate.listen(server.port, '127.0.0.2'), 'listening')
  } catch (error) {
    if (process.platform !== 'darwin' || (error as NodeJS.ErrnoException).code !== 'EADDRNOTAVAIL') throw error
  } finally {
    if (alternate.listening) await new Promise<void>(settle => alternate.close(() => settle()))
  }
  assert.equal((await request('/')).status, 401)
  assert.equal((await request('/?token=' + '0'.repeat(64))).status, 401)
  assert.equal((await request('/api/state?token=' + server.token)).status, 401)
  assert.equal((await request('/api/events')).status, 401)

  const login = await request(new URL(server.url).search)
  assert.equal(login.status, 200)
  assert.equal(login.headers.get('set-cookie'), `shiloh_companion=${server.token}; HttpOnly; SameSite=Strict; Path=/`)
  assert.equal(login.headers.get('referrer-policy'), 'no-referrer')
  const html = await login.text()
  assert.match(html, /history\.replaceState/u)
  assert.ok(!html.includes(server.token))

  const cookie = `other=fixture; shiloh_companion=${server.token}`
  const origin = new URL(server.url).origin
  assert.equal((await request('/', { headers: { cookie } })).status, 200)
  const state = await request('/api/state', { headers: { cookie, origin } })
  assert.equal(state.status, 200)
  assert.equal(state.headers.get('cache-control'), 'no-store')
  const snapshot = await state.text()
  assert.ok(!snapshot.includes(server.token))
  assert.equal(JSON.parse(snapshot).personaName, 'Hespera')
  assert.equal((await request('/api/state', { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await request('/api/state', { headers: { ...headers, origin: 'https://external.example.test' } })).status, 403)
  assert.equal((await request('/api/state', { headers: { cookie, origin: 'null' } })).status, 403)
  assert.equal((await request('/api/state', { headers: { cookie, origin: 'http://127.0.0.1:1' } })).status, 403)
  assert.equal((await request('/api/state', { headers: { ...headers, origin: 'http://localhost' } })).status, 200)

  await Promise.all([server.close(), server.close()])
  await assert.rejects(stat(sessionFile), { code: 'ENOENT' })
})

test('a replacement companion has a fresh token and retains its session file when the previous server closes', async t => {
  const sessionFile = join(await temporaryDirectory(t), 'companion-session.json')
  const first = await startCompanion(t, { sessionFile })
  const replacement = await startCompanion(t, { sessionFile })
  assert.notEqual(first.server.token, replacement.server.token)
  assert.equal((await replacement.request('/api/state', { headers: first.headers })).status, 401)
  await first.server.close()
  assert.equal(JSON.parse(await readFile(sessionFile, 'utf8')).token, replacement.server.token)
  await replacement.server.close()
  await assert.rejects(stat(sessionFile), { code: 'ENOENT' })
})

test('prompts send attachments directly and route other devices through task submission', async t => {
  const { node, sent, post, get } = await startCompanion(t)
  const { mime, base64 } = screenshot
  const attachments = [{ kind: 'image', name: 'screen.png', mime, base64 }]
  const direct = await post('prompt', { prompt: ' ', targetDeviceId: deviceId, attachments, contextNote: '窗口 · Editor' })
  assert.equal(direct.status, 200)
  const prompt = await direct.json()
  assert.deepEqual(prompt, { ok: true, requestId: prompt.requestId, mode: 'prompt' })
  assert.match(prompt.requestId, /^[0-9a-f-]{36}$/u)
  assert.deepEqual(sent[0], {
    type: 'client_prompt', requestId: prompt.requestId, sessionId: 'default', prompt: '请查看附件\n\n窗口 · Editor', attachments,
  })
  let state = await (await get('state')).json()
  assert.deepEqual(state.presence, { state: 'thinking', ts: 42 })
  assert.deepEqual(state.messages, [{
    id: prompt.requestId, role: 'user', author: deviceName, text: '请查看附件', ts: 42,
    attachments: [{ kind: 'image', name: 'screen.png', mime, previewUrl: `/api/attachment/${prompt.requestId}/0` }],
  }])

  const taskResponse = await post('prompt', { prompt: '  查看磁盘\n空间  ', targetDeviceId: hubId, contextNote: '卷 C:' })
  assert.equal(taskResponse.status, 200)
  const task = await taskResponse.json()
  assert.deepEqual(task, { ok: true, requestId: task.requestId, mode: 'task' })
  assert.deepEqual(sent[1], {
    type: 'task_submit', taskId: task.requestId, title: '查看磁盘 空间', targetDeviceId: hubId,
    instruction: '查看磁盘\n空间\n\n卷 C:',
  })
  state = await (await get('state')).json()
  assert.equal(state.messages[1].text, '查看磁盘\n空间')
  assert.equal(state.recentTasks[0].status, 'queued')
  for (const body of [
    { prompt: '  ' }, { prompt: 7 }, { prompt: '', attachments: [{ kind: 'image', base64: 'invalid' }] },
    { prompt: 'check', targetDeviceId: '../hub' }, { prompt: 'check', contextNote: {} },
  ]) assert.equal((await post('prompt', body)).status, 400)

  node.disconnect()
  for (const targetDeviceId of [undefined, hubId]) {
    const result = await post('prompt', { prompt: 'Offline', targetDeviceId })
    assert.equal(result.status, 503)
    assert.deepEqual(await result.json(), { error: 'node_offline' })
  }
  assert.equal(sent.length, 2)
  assert.equal((await (await get('state')).json()).messages.length, 2)
})

test('approval and sync use gateway request IDs and report failed approval delivery', async t => {
  const { node, post, sent } = await startCompanion(t)
  for (const action of ['approve', 'reject'] as const) {
    const decision = { commitmentId: pending.id, action, ...(action === 'reject' && { reason: 'Skip' }) }
    const response = await post('approval', decision)
    assert.equal(response.status, 200)
    const { requestId } = await response.json()
    assert.match(requestId, /^[0-9a-f-]{36}$/u)
    assert.deepEqual(sent.at(-1), { type: 'approval_decision', requestId, ...decision })
  }
  assert.equal((await post('approval', { commitmentId: '', action: 'approve' })).status, 400)
  assert.equal((await post('approval', { commitmentId: pending.id, action: 'ignore' })).status, 400)
  assert.deepEqual(await (await post('sync')).json(), { ok: true })
  assert.equal(sent.length, 4)
  assert.equal(sent[2]?.type, 'companion_sync')
  assert.match((sent[2] as Extract<DeviceGatewayFrame, { type: 'companion_sync' }>).requestId, /^[0-9a-f-]{36}$/u)
  assert.deepEqual(sent[3], { type: 'companion_request_history', requestId: (sent[3] as { requestId: string }).requestId,
    sessionId: 'default', limit: 40 })
  node.disconnect()
  const offline = await post('approval', { commitmentId: pending.id, action: 'approve' })
  assert.equal(offline.status, 503)
  assert.deepEqual(await offline.json(), { error: 'node_offline' })
})

test('context capture follows the screen opt-in and clips clipboard text on a Unicode boundary', async t => {
  const captureScreen = t.mock.fn(async () => screenshot)
  const disabled = await startCompanion(t, { captureScreen })
  assert.equal((await disabled.post('context/screen')).status, 403)
  assert.equal(captureScreen.mock.callCount(), 0)
  const prefix = '字'.repeat(7999)
  const enabled = await startCompanion(t, {
    captureScreen, allowScreenCapture: true,
    readClipboard: async () => prefix + '🙂' + 'x'.repeat(100),
    readActiveWindow: async () => windowInfo,
  })
  const { mime, width, height, base64 } = screenshot
  assert.deepEqual(await (await enabled.post('context/screen')).json(), { ok: true, mime, width, height, base64 })
  assert.equal(captureScreen.mock.callCount(), 1)
  assert.deepEqual(await (await enabled.post('context/clipboard')).json(), { ok: true, text: prefix })
  assert.deepEqual(await (await enabled.post('context/window')).json(), { ok: true, window: windowInfo })
})

test('both declared and streamed JSON body sizes are enforced before any action', async t => {
  const readClipboard = t.mock.fn(async () => 'fixture')
  const { server, sent, request, headers } = await startCompanion(t, { readClipboard })
  const large = await request('/api/prompt', { method: 'POST', headers, body: 'x'.repeat(8 * 1024 * 1024 + 1) })
  assert.equal(large.status, 413)
  assert.deepEqual(await large.json(), { error: 'payload_too_large' })

  const chunked = await new Promise<number | undefined>((settle, reject) => {
    const client = httpRequest(new URL('/api/context/clipboard', server.url), {
      method: 'POST', headers: { ...headers, 'Transfer-Encoding': 'chunked' }, signal: AbortSignal.timeout(5000),
    }, response => {
      response.resume()
      settle(response.statusCode)
    })
    client.once('error', reject)
    client.write('x'.repeat(64 * 1024))
    client.end('x')
  })
  assert.equal(chunked, 413)
  assert.equal(readClipboard.mock.callCount(), 0)
  assert.equal(sent.length, 0)
})

function readEvents(response: Response) {
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/u)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let pendingText = ''
  async function next() {
    let boundary = pendingText.indexOf('\n\n')
    while (boundary === -1) {
      const { value, done } = await reader.read()
      assert.equal(done, false, 'The event stream closed before the expected event')
      pendingText += decoder.decode(value, { stream: true })
      boundary = pendingText.indexOf('\n\n')
    }
    const event = pendingText.slice(0, boundary)
    pendingText = pendingText.slice(boundary + 2)
    const [name, data] = event.split('\n')
    return { name: name?.slice('event: '.length), data: data === undefined ? undefined : JSON.parse(data.slice('data: '.length)) }
  }
  return { reader, next }
}

test('SSE streams snapshots, replies, task updates, presence, and notifications and closes cleanly', async t => {
  const { server, get } = await startCompanion(t)
  const events = readEvents(await get('events'))
  const initial = await events.next()
  assert.equal(initial.name, 'state')
  assert.equal(initial.data.connected, true)
  server.setConnected(false)
  assert.equal((await events.next()).data.connected, false)
  server.setConnected(true)
  assert.equal((await events.next()).data.connected, true)

  const task = { taskId: 'hub-task', title: '查磁盘', targetDeviceId: hubId, status: 'queued', updatedAt: 40 } as const
  server.handleCompanionState({ type: 'companion_state', personaName: '阮溪', devices: [hubDevice],
    pendingApprovals: [pending], recentTasks: [task], ts: 41 })
  const synced = await events.next()
  assert.equal(synced.name, 'state')
  assert.equal(synced.data.personaName, '阮溪')
  assert.deepEqual(synced.data.devices, [hubDevice])
  assert.deepEqual(synced.data.pendingApprovals, [pending])

  const replyApproval = { id: 'commitment-2', title: '打开应用', summary: '<confirm>' }
  server.handleClientReply({ type: 'client_reply', requestId: 'req-1', status: 'awaiting_approval',
    reply: '<img src=x onerror=alert(1)>', personaName: '星彩', pendingApprovals: [replyApproval], ts: 43 })
  assert.deepEqual(await events.next(), { name: 'message', data: {
    id: 'reply:req-1', role: 'assistant', author: '星彩', text: '<img src=x onerror=alert(1)>',
    status: 'awaiting_approval', streaming: false, pendingApprovals: [replyApproval], ts: 43,
  } })
  const updated = await events.next()
  assert.equal(updated.name, 'state')
  assert.equal(updated.data.personaName, '星彩')
  assert.deepEqual(updated.data.pendingApprovals, [pending, replyApproval])

  server.handleTaskProgress({ type: 'task_progress', taskId: task.taskId, status: 'running', summary: '正在检查', updatedAt: 44 })
  assert.deepEqual(await events.next(), { name: 'task_progress', data: {
    ...task, status: 'running', summary: '正在检查', updatedAt: 44,
  } })
  const presence = { state: 'working', detail: 'Checking', ts: 45 } as const
  server.handlePresenceHint({ type: 'presence_hint', ...presence })
  assert.deepEqual(await events.next(), { name: 'presence', data: presence })
  const notification = { type: 'ui_notify', notificationId: 'ui-1', severity: 'warn', title: 'Notice', message: 'Needs attention' } as const
  server.handleUiNotify(notification)
  assert.deepEqual(await events.next(), { name: 'notify', data: { ...notification, ts: 42 } })

  const second = readEvents(await get('events'))
  assert.deepEqual((await second.next()).data, await (await get('state')).json())
  await second.reader.cancel()
  await server.close()
  assert.deepEqual(await events.reader.read(), { done: true, value: undefined })
})

test('history and reply-only approvals retain their newest bounded entries', async t => {
  const { server, get } = await startCompanion(t)
  server.handleCompanionState({ type: 'companion_state', personaName: 'Hespera', devices: [], pendingApprovals: [pending], recentTasks: [], ts: 42 })
  for (let index = 0; index < 100; index++) {
    server.handleClientReply({ type: 'client_reply', requestId: String(index), status: 'awaiting_approval',
      reply: 'Done', ts: index, pendingApprovals: [{ id: String(index), title: 'Review' }] })
    server.handleTaskProgress({ type: 'task_progress', taskId: String(index), status: 'completed', summary: 'Done', updatedAt: index })
    server.handleUiNotify({ type: 'ui_notify', notificationId: String(index), severity: 'info', title: 'Done', message: 'Done' })
  }
  const state = await (await get('state')).json()
  assert.equal(state.messages.length, 80)
  assert.equal(state.messages[0].id, 'reply:20')
  assert.equal(state.recentTasks.length, 40)
  assert.equal(state.recentTasks[0].taskId, '99')
  assert.equal(state.notifications.length, 20)
  assert.equal(state.notifications[0].notificationId, '80')
  assert.equal(state.pendingApprovals.length, 81)
  assert.deepEqual(state.pendingApprovals[0], pending)
  assert.equal(state.pendingApprovals[1].id, '20')
})

async function waitFor<T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  const end = Date.now() + 5000
  do {
    const value = await read()
    if (value) return value
    await delay(20)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for ' + label)
}

test('runner syncs on each authentication and cleans up the default session file on shutdown', { timeout: 15_000 }, async t => {
  const dir = await temporaryDirectory(t)
  const sessionFile = join(dir, 'companion-session.json')
  const hub = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    for (const socket of hub.clients) socket.terminate()
    await new Promise<void>(settle => hub.close(() => settle()))
  })
  await once(hub, 'listening')
  const origin = `127.0.0.1:${(hub.address() as AddressInfo).port}`
  const sockets: WebSocket[] = []
  const syncs: string[] = []
  const credentials: string[] = []
  hub.on('connection', socket => {
    sockets.push(socket)
    socket.on('message', packet => {
      const frame = JSON.parse(packet.toString()) as DeviceGatewayFrame
      if (frame.type === 'auth_hello') {
        credentials.push(frame.token)
        socket.send(JSON.stringify({ type: 'auth_ok', deviceId, sessionToken: 'rotated-credential', heartbeatIntervalMs: 30_000 }))
      }
      if (frame.type === 'companion_sync') {
        syncs.push(frame.requestId)
        socket.send(JSON.stringify({ type: 'companion_state', personaName: 'Persona ' + syncs.length, devices: [hubDevice],
          pendingApprovals: [pending], recentTasks: [], requestId: frame.requestId, ts: 42 }))
      }
    })
  })

  // Deliver the signal through IPC so the runner's handler can be exercised on Windows.
  const signalHarness = 'data:text/javascript,' + encodeURIComponent(`process.on('message', signal => {
    process.emit(signal)
    process.disconnect()
  })`)
  const runner = spawn(process.execPath, [
    '--import', signalHarness, resolve(root, 'scripts/run-pc-desktop-node.mjs'), '--url', 'ws://' + origin + '/ws/devices',
    '--companion-port', '0', '--reconnect', '--device-id', deviceId, '--platform', 'windows_pc',
    '--state-file', join(dir, 'credential.json'), '--token-env', 'SHILOH_TEST_COMPANION_CREDENTIAL',
  ], { cwd: root, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, SHILOH_TEST_COMPANION_CREDENTIAL: 'initial-credential' } })
  const closed = once(runner, 'close')
  t.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill()
    await closed
  })
  let stderr = ''
  assert.ok(runner.stderr)
  runner.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  await waitFor(() => syncs[0], 'initial sync')
  const session = JSON.parse(await readFile(sessionFile, 'utf8'))
  assert.equal(session.pid, runner.pid)
  const companion = httpClient({ url: `http://127.0.0.1:${session.port}/`, token: session.token })
  const readState = async () => (await companion.get('state')).json()
  const first = await waitFor(async () => {
    const state = await readState()
    return state.personaName === 'Persona 1' && state
  }, 'initial companion state')
  assert.equal(first.connected, true)
  assert.equal(first.hubConsoleUrl, 'http://' + origin + '/#/workspace/chat')
  assert.deepEqual(first.pendingApprovals, [pending])

  sockets[0]!.terminate()
  await waitFor(async () => !(await readState()).connected, 'offline state')
  await waitFor(async () => (await readState()).personaName === 'Persona 2', 'reconnect state')
  assert.equal((await readState()).connected, true)
  assert.equal(new Set(syncs).size, 2)
  assert.deepEqual(credentials, ['initial-credential', 'rotated-credential'])
  runner.send('SIGTERM')
  const [code] = await closed
  assert.equal(code, 0, stderr)
  await assert.rejects(stat(sessionFile), { code: 'ENOENT' })
})

test('companion sources avoid unsafe DOM writes and legacy UI labels', async t => {
  const sourceDir = resolve(root, 'packages/core/control-plane/devices/infrastructure')
  const serverSource = await readFile(join(sourceDir, 'pcCompanionServer.ts'), 'utf8')
  const uiSource = await readFile(join(sourceDir, 'pcCompanionUi.ts'), 'utf8')
  assert.match(serverSource, /server\.listen\(port, '127\.0\.0\.1'\)/u)
  for (const source of [serverSource, uiSource]) assert.doesNotMatch(source, /innerHTML|bl-chat|bl-agent|贾维斯/u)
  const { server, request } = await startCompanion(t)
  const html = await (await request(new URL(server.url).search)).text()
  const script = /<script>([\s\S]+)<\/script>/u.exec(html)?.[1]
  assert.ok(script)
  assert.doesNotThrow(() => new Script(script))
})
