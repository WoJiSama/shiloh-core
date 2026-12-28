import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { Script } from 'node:vm'
import type { CompanionFocusState, DeviceGatewayFrame, ShilohMoodKind } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import { parseDeviceGatewayFrame } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createPcCompanionServer, pcCompanionContentSecurityPolicy } from '../../packages/core/control-plane/devices/infrastructure/pcCompanionServer.js'
import type { PcCompanionServerOptions } from '../../packages/core/control-plane/devices/infrastructure/pcCompanionServer.js'
import { pcCompanionHtml } from '../../packages/core/control-plane/devices/infrastructure/pcCompanionUi.js'
import type { PcDesktopNodeHandle } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'

const deviceId = 'windows-owner'
const deviceName = 'Windows PC'
const hubConsoleUrl = 'https://hub.example.test/#/shiloh'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+m7X8AAAAASUVORK5CYII=', 'base64')
const focusStates = ['normal', 'deep_focus', 'fullscreen_game', 'away'] as const satisfies readonly CompanionFocusState[]
const extendedMoods = ['curious', 'amused', 'cozy', 'focused'] as const satisfies readonly ShilohMoodKind[]
const baseAvatarMoods = ['idle', 'happy', 'thinking', 'working', 'alert', 'sleepy'] as const satisfies readonly ShilohMoodKind[]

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

async function start(t: TestContext, options: {
  server?: Partial<PcCompanionServerOptions>
  withReportCompanionPresence?: boolean
} = {}) {
  const sent: DeviceGatewayFrame[] = []
  const reportedPresence: Array<{ focusState: CompanionFocusState; ts: number }> = []
  let online = true
  async function sendFrame(frame: DeviceGatewayFrame) {
    if (online) sent.push(frame)
    return online
  }
  const node: PcDesktopNodeHandle = {
    connect: async () => online,
    disconnect: () => { online = false },
    getStatus: () => ({ deviceId, name: deviceName, platform: 'windows_pc', connected: online, capabilities: [] }),
    sendFrame,
    sendClientPrompt: input => sendFrame({ type: 'client_prompt', ...input }),
    submitCrossDeviceTask: input => sendFrame({ type: 'task_submit', ...input }),
    sendApprovalDecision: input => sendFrame({ type: 'approval_decision', ...input }),
    requestCompanionSync: requestId => sendFrame({ type: 'companion_sync', requestId }),
    requestCompanionHistory: input => sendFrame({ type: 'companion_request_history', ...input }),
    setCompanionSession: input => sendFrame({ type: 'companion_set_session', ...input }),
    reportUpdateStatus: input => sendFrame({ type: 'update_status', ...input }),
    ...(options.withReportCompanionPresence === false
      ? {}
      : {
          reportCompanionPresence: async input => {
            if (!online) return false
            reportedPresence.push(input)
            return true
          },
        }),
  }
  const server = await createPcCompanionServer({
    deviceId, deviceName, hubConsoleUrl, node, port: 0, now: () => 500, ...options.server,
  })
  t.after(() => server.close())
  return { server, sent, reportedPresence, node, ...client(server.port, server.token) }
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

test('parseDeviceGatewayFrame validates companion_presence focusState values and rejects invalid frames', () => {
  for (const focusState of focusStates) {
    assert.deepEqual(
      parseDeviceGatewayFrame({ type: 'companion_presence', focusState, ts: 12345 }),
      { type: 'companion_presence', focusState, ts: 12345 },
    )
    assert.deepEqual(
      parseDeviceGatewayFrame(JSON.stringify({ type: 'companion_presence', focusState, ts: 0 })),
      { type: 'companion_presence', focusState, ts: 0 },
    )
  }

  for (const bad of [
    { type: 'companion_presence', focusState: 'gaming', ts: 100 },
    { type: 'companion_presence', focusState: '', ts: 100 },
    { type: 'companion_presence', focusState: 1, ts: 100 },
    { type: 'companion_presence', focusState: 'normal', ts: -1 },
    { type: 'companion_presence', focusState: 'normal', ts: 1.5 },
    { type: 'companion_presence', focusState: 'normal', ts: '100' },
    { type: 'companion_presence', focusState: 'normal' },
    { type: 'companion_presence', focusState: 'normal', ts: 100, extra: true },
  ]) {
    assert.throws(() => parseDeviceGatewayFrame(bad), TypeError)
  }
})

test('pcCompanionServer POST /api/presence enforces auth/validation, forwards to node, and handles offline state', async t => {
  const api = await start(t)

  const unauth = await api.request('/api/presence', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ focusState: 'deep_focus' }),
  })
  assert.equal(unauth.status, 401)
  assert.equal(api.reportedPresence.length, 0)

  for (const body of [{}, { focusState: 'unknown' }, { focusState: 42 }, { focusState: null }]) {
    assert.equal((await api.post('presence', body)).status, 400)
  }
  assert.equal(api.reportedPresence.length, 0)

  for (const focusState of focusStates) {
    const response = await api.post('presence', { focusState })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, focusState, ts: 500 })
  }
  assert.deepEqual(
    api.reportedPresence,
    focusStates.map(focusState => ({ focusState, ts: 500 })),
  )
  assert.equal(api.sent.length, 0)

  api.node.disconnect()
  assert.equal((await api.post('presence', { focusState: 'away' })).status, 503)

  const fallback = await start(t, { withReportCompanionPresence: false })
  const fallbackRes = await fallback.post('presence', { focusState: 'fullscreen_game' })
  assert.equal(fallbackRes.status, 200)
  assert.deepEqual(fallback.sent, [{ type: 'companion_presence', focusState: 'fullscreen_game', ts: 500 }])
})

test('pcCompanionServer broadcasts extended moods over SSE and keeps avatar skin slots limited to base moods', async t => {
  const avatarsDir = await mkdtemp(join(tmpdir(), 'shiloh-phase-e-avatars-'))
  t.after(() => rm(avatarsDir, { recursive: true, force: true }))
  const api = await start(t, { server: { avatarsDir } })
  const sse = await readEvents(api)
  assert.equal((await sse.next()).event, 'state')

  for (const [index, mood] of extendedMoods.entries()) {
    const activity = mood === 'focused' ? 'working' : 'idle'
    const frame = {
      type: 'companion_mood',
      mood,
      activity,
      personaId: 'default',
      personaName: '希洛',
      detail: `状态:${mood}`,
      ts: 600 + index,
    } as const
    api.server.handleCompanionMood(frame)
    const event = await sse.next()
    assert.equal(event.event, 'mood')
    assert.deepEqual(event.data, {
      mood,
      activity,
      personaId: 'default',
      personaName: '希洛',
      detail: `状态:${mood}`,
      ts: 600 + index,
    })
    const snapshot = await api.state()
    assert.equal(snapshot.mood.mood, mood)
    assert.equal(snapshot.presence.state, activity)
  }

  // Upload idle fallback avatar and verify extended mood endpoint resolves cleanly.
  assert.equal((await api.post('avatar', { personaId: 'default', mood: 'idle', base64: png.toString('base64') })).status, 200)
  for (const mood of extendedMoods) {
    const avatar = await api.get(`avatar/default/${mood}`)
    assert.equal(avatar.status, 200)
    assert.equal(avatar.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await avatar.arrayBuffer()), png)
  }

  // Skin drawer list remains strictly scoped to the 6 base avatar moods.
  const manifest = await (await api.get('avatars?persona=default')).json()
  assert.deepEqual(Object.keys(manifest.moods), [...baseAvatarMoods])
  await sse.close()
})

test('pcCompanionUi includes window.__shilohHandleDrop, extended mood styles/labels, and valid CSP script', () => {
  assert.doesNotMatch(
    pcCompanionHtml,
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new\s+Function|<select\b|new\s+Option/iu,
  )

  const scriptText = pcCompanionHtml.split('<script>')[1]!.split('</script>')[0]!
  const styleText = pcCompanionHtml.split('<style>')[1]!.split('</style>')[0]!
  assert.doesNotThrow(() => new Script(scriptText))

  const directives = pcCompanionContentSecurityPolicy.split('; ')
  assert.ok(directives.includes("script-src 'sha256-" + createHash('sha256').update(scriptText).digest('base64') + "'"))
  assert.ok(directives.includes("style-src 'sha256-" + createHash('sha256').update(styleText).digest('base64') + "'"))

  assert.ok(pcCompanionHtml.includes('window.__shilohHandleDrop'))
  assert.ok(pcCompanionHtml.includes('已接住拖入内容，按回车发送'))
  assert.ok(pcCompanionHtml.includes('attachFiles(files)'))
  assert.ok(pcCompanionHtml.includes('sourceWindow'))
  assert.ok(pcCompanionHtml.includes('avatarMoodKeys'))

  for (const mood of extendedMoods) {
    assert.ok(styleText.includes(`.avatar[data-mood="${mood}"]`), `missing CSS rule for ${mood}`)
    assert.ok(scriptText.includes(`${mood}:`), `missing mood definition for ${mood}`)
  }
  for (const label of ['好奇', '开心打趣', '惬意', '专注']) {
    assert.ok(scriptText.includes(`'${label}'`), `missing mood label ${label}`)
  }
})
