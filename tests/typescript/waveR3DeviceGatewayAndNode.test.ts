import { enableOwnerAlerts } from './helpers/ownerNotifications.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { WebSocket, WebSocketServer } from 'ws'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type { DeviceGatewayFrame, DeviceNodeGateway } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import { createDeviceClientConnection, type DeviceClientConnectionOptions } from '../../packages/core/control-plane/devices/infrastructure/deviceClientConnection.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createPcCompanionServer } from '../../packages/core/control-plane/devices/infrastructure/pcCompanionServer.js'
import { pcCompanionHtml } from '../../packages/core/control-plane/devices/infrastructure/pcCompanionUi.js'
import { createPcDesktopAdapters, createPcDesktopNode, type PcDesktopNodeOptions } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'
import { attachWsSocketToGateway, createWsDeviceClientTransport } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'

type Frame<T extends DeviceGatewayFrame['type']> = Extract<DeviceGatewayFrame, { type: T }>
const device = { deviceId: 'wave-r3-pc', name: 'Wave R3 PC', platform: 'windows_pc', ownerUserId: 'wave-r3-owner' } as const
const ts = Date.UTC(2026, 11, 7, 4)
const version = '1.0.0'
const hello = (token: string): Frame<'auth_hello'> => ({
  type: 'auth_hello', deviceId: device.deviceId, token, version, capabilities: [],
})

function recordingTransport() {
  const frames: DeviceGatewayFrame[] = []
  const closures: (string | undefined)[] = []
  return {
    frames, closures,
    send(frame: DeviceGatewayFrame) { frames.push(frame) },
    close(reason?: string) { closures.push(reason) },
  }
}

async function authenticate(gateway: DeviceNodeGateway, token: string, transport = recordingTransport()) {
  const result = await gateway.authenticateConnection(hello(token), transport)
  assert.ok(result.ok, result.ok ? undefined : result.code)
  assert.deepEqual(transport.frames.find(frame => frame.type === 'auth_ok')?.sessionToken, result.sessionToken)
  return { token: result.sessionToken, transport }
}

async function assertRejected(gateway: DeviceNodeGateway, token: string) {
  const transport = recordingTransport()
  const result = await gateway.authenticateConnection(hello(token), transport)
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.code, 'invalid_device_credentials')
  assert.deepEqual(transport.frames.map(frame => frame.type), ['auth_error'])
}

for (const confirmation of ['heartbeat_ping', 'register_capabilities'] as const) {
  test(`a lost auth_ok leaves a grace token until ${confirmation} confirms the rotation`, async () => {
    let now = ts
    const gateway = createDeviceNodeGateway({ now: () => now })
    const initial = await authenticate(gateway, gateway.issuePairingTicket(device).token)
    gateway.disconnectDevice(device.deviceId)

    const lost = await authenticate(gateway, initial.token)
    await assertRejected(gateway, initial.token)
    gateway.disconnectDevice(device.deviceId, 'wire_lost_before_confirmation')
    now += 60_000
    const recovered = await authenticate(gateway, initial.token)
    assert.notEqual(recovered.token, lost.token)

    gateway.handleDeviceFrame(device.deviceId, confirmation === 'heartbeat_ping'
      ? { type: 'heartbeat_ping', ts: now }
      : { type: 'register_capabilities', capabilities: [] })
    if (confirmation === 'heartbeat_ping') {
      assert.deepEqual(recovered.transport.frames.at(-1), { type: 'heartbeat_pong', ts: now })
    }
    gateway.disconnectDevice(device.deviceId)
    // Recovery rotated the lost auth_ok token into the previous slot.
    await assertRejected(gateway, lost.token)
    await authenticate(gateway, recovered.token)
  })
}

test('the unconfirmed previous session token expires at the grace deadline', async () => {
  let now = ts
  const gateway = createDeviceNodeGateway({ now: () => now })
  const first = await authenticate(gateway, gateway.issuePairingTicket(device).token)
  gateway.disconnectDevice(device.deviceId)
  const second = await authenticate(gateway, first.token)
  gateway.disconnectDevice(device.deviceId)
  now += 5 * 60_000
  await assertRejected(gateway, first.token)
  await authenticate(gateway, second.token)
})

test('gateway callbacks report disconnect, reap and revoke, and revocation clears both token slots', async () => {
  const disconnected: [string, string | undefined][] = []
  const gateway = createDeviceNodeGateway({
    now: () => ts, onDeviceDisconnected: (id, reason) => { disconnected.push([id, reason]) },
  })
  const first = await authenticate(gateway, gateway.issuePairingTicket(device).token)
  gateway.disconnectDevice(device.deviceId, 'wire_closed')
  assert.deepEqual(first.transport.closures, ['wire_closed'])

  const second = await authenticate(gateway, first.token)
  assert.deepEqual(gateway.reapStaleDevices(ts + 101, 100), [device.deviceId])
  assert.deepEqual(second.transport.closures, ['heartbeat_timeout'])

  const third = await authenticate(gateway, second.token)
  assert.equal(gateway.revokeDevice(device.deviceId), true)
  assert.deepEqual(third.transport.frames.at(-1), { type: 'revoke', reason: 'device_revoked' })
  assert.deepEqual(third.transport.closures, ['device_revoked'])
  assert.deepEqual(disconnected, [
    [device.deviceId, 'wire_closed'], [device.deviceId, 'heartbeat_timeout'], [device.deviceId, 'device_revoked'],
  ])
  assert.deepEqual(gateway.listConnectedDevices(), [])
  await assertRejected(gateway, third.token)
  await assertRejected(gateway, second.token)
})

const deadline = () => AbortSignal.timeout(3_000)

async function waitFor(predicate: () => boolean, description: string) {
  const signal = deadline()
  while (!predicate()) {
    try { await delay(5, undefined, { signal }) }
    catch { assert.fail(`Timed out waiting for ${description}`) }
  }
}

async function listen(t: TestContext, onConnection: (socket: WebSocket) => void) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  server.on('connection', onConnection)
  t.after(async () => {
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  await once(server, 'listening', { signal: deadline() })
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/devices`
}

test('an unauthenticated WebSocket closes with code 4008 at the configured auth deadline', async t => {
  const gateway = createDeviceNodeGateway()
  const url = await listen(t, socket => attachWsSocketToGateway({ socket, gateway, authTimeoutMs: 75 }))
  const client = new WebSocket(url)
  const closed = once(client, 'close', { signal: deadline() })
  await once(client, 'open', { signal: deadline() })
  const [code, reason] = await closed as [number, Buffer]
  assert.equal(code, 4008)
  assert.equal(reason.toString(), 'auth_timeout')
  assert.deepEqual(gateway.listConnectedDevices(), [])
})

test('the transport reaper closes a stale authenticated WebSocket without an explicit reap call', async t => {
  let now = ts
  const disconnected: [string, string | undefined][] = []
  const gateway = createDeviceNodeGateway({
    now: () => now, onDeviceDisconnected: (id, reason) => { disconnected.push([id, reason]) },
  })
  const url = await listen(t, socket => attachWsSocketToGateway({
    socket, gateway, now: () => now, authTimeoutMs: 1_000, reapIntervalMs: 10,
  }))
  const client = new WebSocket(url)
  await once(client, 'open', { signal: deadline() })
  const message = once(client, 'message', { signal: deadline() })
  client.send(JSON.stringify(hello(gateway.issuePairingTicket(device).token)))
  const [raw] = await message as [Buffer]
  assert.equal(JSON.parse(raw.toString()).type, 'auth_ok')
  assert.equal(gateway.listConnectedDevices()[0]?.deviceId, device.deviceId)
  const closed = once(client, 'close', { signal: deadline() })
  now += 90_001
  const [code, reason] = await closed as [number, Buffer]
  assert.equal(code, 1000)
  assert.equal(reason.toString(), 'heartbeat_timeout')
  assert.deepEqual(disconnected, [[device.deviceId, 'heartbeat_timeout']])
  assert.deepEqual(gateway.listConnectedDevices(), [])
})

test('missing heartbeat pongs close the zombie WebSocket and reconnect with the rotated credential', async t => {
  let now = ts
  const sockets: WebSocket[] = []
  const tokens: string[] = []
  const pings: number[] = []
  const states: boolean[] = []
  const url = await listen(t, socket => {
    const index = sockets.push(socket) - 1
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as DeviceGatewayFrame
      if (frame.type === 'auth_hello') {
        tokens.push(frame.token)
        socket.send(JSON.stringify({
          type: 'auth_ok', deviceId: device.deviceId, sessionToken: `rotated-token-${index}`, heartbeatIntervalMs: 10,
        }))
      } else if (frame.type === 'heartbeat_ping') {
        pings.push(index)
        if (index > 0) socket.send(JSON.stringify({ type: 'heartbeat_pong', ts: frame.ts }))
      }
    })
  })
  const connectTransport: DeviceClientConnectionOptions['connectTransport'] = handlers =>
    createWsDeviceClientTransport({ ...handlers, url })
  const options = {
    deviceId: device.deviceId, token: 'initial-token', heartbeatTimeoutMs: 50,
    autoReconnect: { enabled: true, initialDelayMs: 5, maxDelayMs: 5 },
    connectTransport,
  }
  const client = createDeviceClientConnection(options, {
    deviceId: device.deviceId, version, now: () => now, capabilities: [], async invoke() {},
    interactive: options,
    connectionObserver: { onConnectionStateChanged(connected) { states.push(connected) } },
  })
  t.after(() => client.disconnect())
  assert.equal(await client.connect(), true)
  await waitFor(() => pings.includes(0), 'the first unanswered heartbeat')
  assert.equal(sockets[0]?.readyState, WebSocket.OPEN)
  now += 51
  await waitFor(() => tokens.length === 2 && client.isConnected() && pings.includes(1), 'the authenticated reconnect')
  assert.deepEqual(tokens, ['initial-token', 'rotated-token-0'])
  assert.deepEqual(states, [true, false, true])
  await waitFor(() => sockets[0]?.readyState === WebSocket.CLOSED, 'the original WebSocket to close at the peer')
})

async function searchNode(t: TestContext, options: Pick<PcDesktopNodeOptions, 'allowlist' | 'searchFiles'>) {
  let inbound!: (frame: DeviceGatewayFrame) => void
  const results: Frame<'tool_result'>[] = []
  const node = createPcDesktopNode({
    ...device, ...options, token: 'pairing-token',
    async connectTransport({ onFrame }) {
      inbound = onFrame
      return {
        close() {},
        send(frame) {
          if (frame.type === 'auth_hello') {
            onFrame({ type: 'auth_ok', deviceId: device.deviceId, sessionToken: 'session-token', heartbeatIntervalMs: 30_000 })
          } else if (frame.type === 'tool_result') results.push(frame)
        },
      }
    },
  })
  t.after(() => node.disconnect())
  assert.equal(await node.connect(), true)
  return {
    node, results,
    search(query: string, contentQuery?: string) {
      inbound({
        type: 'invoke_tool', requestId: 'search-1', toolName: 'pc_search_files',
        argumentsJson: JSON.stringify({ query, contentQuery }), timeoutMs: 5_000,
      })
    },
  }
}

async function searchDirectory(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'shiloh-wave-r3-search-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('pc_search_files applies its file budget after matching filenames in a directory with 80 distractors', async t => {
  const root = await searchDirectory(t)
  const name = 'zz-target.txt'
  const content = 'Unique search needle'
  await Promise.all(Array.from({ length: 80 }, (_, i) => writeFile(path.join(root, `unrelated-${i}.txt`), content)))
  await writeFile(path.join(root, name), content)
  const desktop = await searchNode(t, { allowlist: { allowedRoots: [root] } })
  desktop.search('TARGET', 'needle')
  await waitFor(() => desktop.results.length === 1, 'the file search result')
  const result = desktop.results[0]!
  assert.equal(result.status, 'succeeded', result.content)
  assert.deepEqual(JSON.parse(result.content), {
    matches: [{ path: path.join(root, name), name, sizeBytes: Buffer.byteLength(content) }], truncated: false,
  })
})

test('disconnect aborts the in-flight pc_search_files signal and suppresses its stale result', { timeout: 5000 }, async t => {
  const root = await searchDirectory(t)
  await writeFile(path.join(root, 'fixture.txt'), 'searchable')
  const defaultSearch = createPcDesktopAdapters('windows_pc').searchFiles
  let activeSignal: AbortSignal | undefined
  let pendingSearch: ReturnType<typeof defaultSearch> | undefined
  let signalEntry!: () => void
  const entered = new Promise<void>(resolve => { signalEntry = resolve })
  const desktop = await searchNode(t, {
    allowlist: { allowedRoots: [root] },
    searchFiles(options) {
      activeSignal = options.signal
      pendingSearch = defaultSearch(options)
      signalEntry()
      return pendingSearch
    },
  })
  desktop.search('fixture')
  // Path checks may await realpath before the search adapter receives the signal.
  await entered
  assert.ok(activeSignal && pendingSearch)
  assert.equal(activeSignal.aborted, false)
  desktop.node.disconnect()
  assert.equal(activeSignal.aborted, true)
  await assert.rejects(Promise.resolve(pendingSearch), /Desktop tool execution was cancelled/u)
  assert.deepEqual(desktop.results, [])
})

test('external window context requires JSON and accepts +3s skew while rejecting +10s', async t => {
  const node = createPcDesktopNode({
    ...device, token: 'unused',
    async connectTransport() { throw new Error('The companion endpoint does not need a Hub connection') },
  })
  const updates: unknown[] = []
  const server = await createPcCompanionServer({
    deviceId: device.deviceId, deviceName: device.name, node, port: 0, now: () => ts,
    hubConsoleUrl: 'https://hub.example.invalid/', onExternalWindowUpdated: window => { updates.push(window) },
  })
  t.after(() => server.close())
  const endpoint = `http://127.0.0.1:${server.port}/api/context/external-window`
  const window = { appName: 'explorer', title: 'Documents', pid: 123, capturedAt: ts + 3_000 }
  const post = (contentType: string, capturedAt = window.capturedAt) => fetch(endpoint, {
    method: 'POST',
    headers: { 'x-companion-token': server.token, 'content-type': contentType },
    body: JSON.stringify({ ...window, capturedAt }),
    signal: deadline(),
  })
  const plain = await post('text/plain')
  assert.equal(plain.status, 415)
  assert.deepEqual(await plain.json(), { error: 'unsupported_media_type' })
  assert.deepEqual(updates, [])

  const accepted = await post('application/json; charset=utf-8')
  assert.equal(accepted.status, 200)
  assert.deepEqual(await accepted.json(), { ok: true, window })
  const rejected = await post('application/json', ts + 10_000)
  assert.equal(rejected.status, 400)
  assert.deepEqual(await rejected.json(), { error: 'invalid_request' })
  assert.deepEqual(updates, [window])
})

type Draft = { attachment: { kind: string; name: string; mime: string; base64: string } }

function dropHarness() {
  const script = pcCompanionHtml.split('<script>')[1]!.split('</script>')[0]!
  function section(start: string, end: string) {
    const first = script.indexOf(start)
    const last = script.indexOf(end, first)
    assert.ok(first >= 0 && last > first, `Missing companion UI section ${start}`)
    return script.slice(first, last)
  }
  class MemoryFileReader extends EventTarget {
    result = ''
    async readAsDataURL(file: File) {
      this.result = `data:${file.type};base64,${Buffer.from(await file.arrayBuffer()).toString('base64')}`
      this.dispatchEvent(new Event('load'))
    }
  }
  const drafts = new Map<string, Draft>()
  const command = { value: '', style: {}, scrollHeight: 0, maxLength: 16_000, dispatchEvent() {} }
  const handlers = new Map<string, (event: { dataTransfer: { files: File[] }; preventDefault(): void }) => void>()
  const panel = { dataset: {}, addEventListener: (event: string, handler: NonNullable<ReturnType<typeof handlers.get>>) => handlers.set(event, handler) }
  const window = { __shilohFocusInput() {} }
  const { attachFiles, setSending, hostDrop } = runInNewContext([
    'let sending = false; const capturing = new Set();',
    section('const imageExtensions = ', ';\n') + ';',
    section('function putDraft(', 'async function captureContext('),
    section('function autosizeCommand(', 'window.__shilohOpenBubbleContext'),
    section("panel.addEventListener('drop'", "form.addEventListener('submit'"),
    '({ attachFiles, setSending: value => { sending = value; }, hostDrop: window.__shilohHandleDrop })',
  ].join('\n'), {
    window, panel, command, drafts, File, FileReader: MemoryFileReader, atob, crypto, Event,
    skinLayer: { hidden: true }, announce: { dataset: {} }, maxAttachments: 4, maxAttachmentBase64: 10_000,
    renderDrafts() {}, renderComposer() {}, feedback() {}, closeMenu() {},
  }) as { attachFiles(files: File[]): Promise<boolean>; setSending(value: boolean): void; hostDrop(payload: unknown): void }
  return { drafts, command, hostDrop, attachFiles, setSending, directDrop: handlers.get('drop')! }
}

test('the companion accepts direct .ts, .cs and .py drops with a generic MIME type', async () => {
  const ui = dropHarness()
  const files = ['fixture.ts', 'fixture.cs', 'fixture.py'].map(name =>
    new File([`sample ${name}`], name, { type: 'application/octet-stream' }))
  let handled = false
  ui.directDrop({ dataTransfer: { files }, preventDefault() { handled = true } })
  assert.equal(handled, true)
  await waitFor(() => ui.drafts.size === files.length, 'all directly dropped source files to become drafts')
  assert.deepEqual(Array.from(ui.drafts.values(), ({ attachment }) => [
    attachment.kind, attachment.name, attachment.mime, Buffer.from(attachment.base64, 'base64').toString('utf8'),
  ]), files.map(({ name }) => ['file', name, 'text/plain', `sample ${name}`]))
})

test('attachFiles returns false when a companion send is in flight', async () => {
  const ui = dropHarness()
  const files = [new File(['sample'], 'fixture.ts', { type: 'text/plain' })]
  ui.setSending(true)
  assert.equal(await ui.attachFiles(files), false)
  assert.equal(ui.drafts.size, 0)
  ui.setSending(false)
  assert.equal(await ui.attachFiles(files), true)
  assert.equal(ui.drafts.size, 1)
})

test('the companion omits the explorer source prefix on pure image drops', async () => {
  const ui = dropHarness()
  const sourceWindow = { appName: 'explorer' }
  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/9ioAAAAASUVORK5CYII='
  ui.hostDrop({ sourceWindow, items: [{ kind: 'image', name: 'capture.png', mime: 'image/png', base64 }] })
  await waitFor(() => ui.drafts.size === 1, 'the image attachment')
  const attachment = Array.from(ui.drafts.values())[0]?.attachment
  assert.equal(attachment?.kind, 'image')
  assert.equal(attachment?.base64, base64)
  assert.equal(ui.command.value, '')

  ui.hostDrop({ sourceWindow, items: [{ kind: 'text', text: 'Dropped text' }] })
  assert.equal(ui.command.value, '[来自 explorer]\n\nDropped text')
})

async function focusRuntime(t: TestContext) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'shiloh-wave-r3-flow-'))
  const agentId = 'wave-r3-agent'
  const runtime = createStandaloneJarvisRuntime({
    dataDir, agentId, ownerUserId: device.ownerUserId, env: {}, now: () => ts,
    resolveChatBackend: () => ({ apiUrl: 'https://model.example.invalid/v1', apiKey: 'fixture', model: 'fixture' }),
    async fetch() { throw new Error('Unexpected network request in the Flow Guard test') },
  })
  t.after(async () => {
    try { await runtime.close() }
    finally { await rm(dataDir, { recursive: true, force: true }) }
  })
  await runtime.start()
  await enableOwnerAlerts(runtime)
  const gateway = runtime.deviceGateway
  return {
    gateway,
    presence(focusState: Frame<'companion_presence'>['focusState']) {
      gateway.handleDeviceFrame(device.deviceId, { type: 'companion_presence', focusState, ts })
    },
    notify(id: string) {
      return runtime.ownerBridge.deliverOwnerEvent({
        id, agentId, trustDomain: 'owner', category: 'device_alert', source: 'device_monitor', severity: 'warn',
        title: id, summary: `Details for ${id}`, payload: {}, occurredAt: ts,
      })
    },
  }
}

const bubbles = ({ frames }: ReturnType<typeof recordingTransport>) =>
  frames.filter((frame): frame is Frame<'companion_bubble'> => frame.type === 'companion_bubble')

test('Flow Guard flushes both deferred bubbles once on deep_focus -> away -> normal', async t => {
  const { gateway, presence, notify } = await focusRuntime(t)
  const { transport } = await authenticate(gateway, gateway.issuePairingTicket(device).token)
  presence('deep_focus')
  await notify('first-deferred')
  await notify('second-deferred')
  assert.deepEqual(bubbles(transport), [])
  presence('away')
  assert.deepEqual(bubbles(transport), [])
  presence('normal')
  const flushed = bubbles(transport)
  assert.equal(flushed.length, 1)
  assert.match(flushed[0]!.message, /Details for first-deferred[\s\S]*Details for second-deferred/u)
  presence('normal')
  await notify('delivered-normally')
  assert.deepEqual(bubbles(transport).slice(1).map(frame => frame.bubbleId), ['delivered-normally'])
})

test('Flow Guard clears the focus state and deferred bubbles when the device disconnects', async t => {
  const { gateway, presence, notify } = await focusRuntime(t)
  const first = await authenticate(gateway, gateway.issuePairingTicket(device).token)
  presence('deep_focus')
  await notify('stale-deferred')
  assert.deepEqual(bubbles(first.transport), [])

  gateway.disconnectDevice(device.deviceId)
  const second = await authenticate(gateway, first.token)
  await notify('new-after-reconnect')
  assert.deepEqual(bubbles(second.transport).map(frame => frame.bubbleId), ['new-after-reconnect'])
  presence('normal')
  assert.deepEqual(bubbles(second.transport).map(frame => frame.bubbleId), ['new-after-reconnect'])
})
