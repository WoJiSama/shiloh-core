import { enableOwnerAlerts } from './helpers/ownerNotifications.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type { AgentConsoleAuthPort } from '../../packages/core/contracts/agentConsole.js'
import type { JarvisLiveStreamEvent, JarvisSettingsSnapshot } from '../../packages/plugin-sdk/contracts/jarvisSettings.js'
import { createWsDeviceClientTransport } from '../../apps/server/core/index.js'
import { createServerOpsNode } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'

const consoleToken = 'phase5-live-e2e-token'
const agentId = 'shiloh-jarvis'
const ownerUserId = 'owner-1'

function createAuthPort(): AgentConsoleAuthPort {
  return {
    async state(credentials, guard) {
      guard.ensureCurrent()
      const ok = credentials.token === consoleToken
      return { hasUser: true, username: null, tokenWorks: ok, via: ok ? 'token' : null }
    },
    async authenticate(credentials, guard) {
      guard.ensureCurrent()
      return credentials.token === consoleToken ? { id: 'console-owner', username: 'Owner', via: 'token' } : undefined
    },
    async run() { return {} },
    async authorize(_principal, operation, _binding, guard) {
      guard.ensureCurrent()
      return operation.startsWith('jarvis.') ? 'allowed' : 'denied'
    },
    isCurrent: () => true,
  }
}

async function* readSseFrames(response: Response): AsyncGenerator<{ event: string; data: unknown }> {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  assert.ok(response.body)
  const decoder = new TextDecoder()
  const reader = response.body.getReader()
  let buf = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      for (let end = buf.indexOf('\n\n'); end !== -1; end = buf.indexOf('\n\n')) {
        const match = /^event: (.+)\ndata: (.+)$/u.exec(buf.slice(0, end))
        assert.ok(match?.[1] && match?.[2], 'Expected SSE frame')
        buf = buf.slice(end + 2)
        yield { event: match[1], data: JSON.parse(match[2]) as unknown }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

test('Phase 5 Live E2E: /ws/devices TCP ServerOpsNode + live /api/jarvis/events/stream + hot-reloaded settings + QQ/Push proactive delivery', { timeout: 15_000 }, async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'shiloh-p5-e2e-'))
  const qqDeliveries: string[] = []
  const pushDeliveries: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = []
  let currentTime = Date.UTC(2026, 11, 3, 4, 0, 0) // 12:00 UTC+8 (daytime)
  const now = () => currentTime

  const runtime = createStandaloneJarvisRuntime({
    dataDir,
    agentId,
    ownerUserId,
    env: { PUSH_SECRET_ENV: 'live-push-bearer' },
    resolveChatBackend: () => ({}),
    sendQqOwnerText: async text => { qqDeliveries.push(text); return true },
    webSearch: async query => `mock-search:${query}`,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      pushDeliveries.push({
        url,
        auth: headers.get('authorization'),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    now,
  })

  const authority = new AbortController()
  const app = createStandaloneAgentConsole({
    frontendDir: tmpdir(),
    host: '127.0.0.1',
    port: 0,
    auth: createAuthPort(),
    services: runtime.services,
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: () => true,
  })
  runtime.wsDeviceServer.attachToHttpServer(app.server)

  const streamAbort = new AbortController()
  let opsNode: ReturnType<typeof createServerOpsNode> | undefined
  try {
    const addr = await app.listen()
    const baseUrl = `http://127.0.0.1:${addr.port}/api/jarvis`
    const api = (pathname: string, options: { method?: string; body?: Record<string, unknown> } = {}) => fetch(`${baseUrl}${pathname}`, {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers: {
        'x-console-token': consoleToken,
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    })

    // 1. Pair and connect a REAL ServerOpsNode over REAL TCP WebSocket ws://127.0.0.1:<port>/ws/devices
    const pairRes = await api('/devices/pair', { body: { deviceId: 'prod-self', name: 'Prod Linux', platform: 'linux_server' } })
    assert.equal(pairRes.status, 200)
    const { pairingCode } = await pairRes.json() as { pairingCode: string }

    opsNode = createServerOpsNode({
      deviceId: 'prod-self',
      name: 'Prod Linux',
      platform: 'linux_server',
      agentId,
      token: pairingCode,
      connectTransport: handlers => createWsDeviceClientTransport({
        url: `ws://127.0.0.1:${addr.port}/ws/devices`,
        ...handlers,
      }),
      runCommand: async () => ({
        stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 500000 150000 350000 30% /\n',
        stderr: '',
      }),
      now,
    })
    assert.equal(await opsNode.connect(), true)
    assert.equal(runtime.wsDeviceServer.getConnectedCount(), 1)

    const devicesJson = await (await api('/devices')).json() as { devices: Array<{ deviceId: string }> }
    assert.deepEqual(devicesJson.devices.map(d => d.deviceId), ['prod-self'])

    // 2. Load & hot-save Phase 5 settings with a geofence zone and webhook push channel
    const initialRes = await api('/settings')
    assert.equal(initialRes.status, 200)
    const initial = await initialRes.json() as { settings: JarvisSettingsSnapshot }
    assert.equal(initial.settings.version, 0)

    const saveRes = await api('/settings', {
      method: 'PUT',
      body: {
        expectedVersion: 0,
        settings: {
          quietHours: initial.settings.quietHours,
          voice: initial.settings.voice,
          zones: [{ id: 'home', name: '家', kind: 'home', latitude: 31.2304, longitude: 121.4737, radiusMeters: 200, exitHysteresisMeters: 25 }],
          pushChannels: [{
            id: 'bark-1', name: 'Owner Phone', channel: 'bark', targetId: 'iphone-main',
            url: 'https://push.example.test/owner', tokenEnv: 'PUSH_SECRET_ENV', enabled: true,
          }],
          personaExtensions: initial.settings.personaExtensions,
          qqOwnerMemorySync: true,
        },
      },
    })
    assert.equal(saveRes.status, 200)
    const saved = await saveRes.json() as { ok: boolean; settings: JarvisSettingsSnapshot }
    assert.equal(saved.ok, true)
    assert.equal(saved.settings.version, 1)

    // Verify hot-reload immediately reflected in GET /api/jarvis/mobile/zones
    const zonesJson = await (await api('/mobile/zones')).json() as { available: boolean; zones: Array<{ id: string }> }
    assert.equal(zonesJson.available, true)
    assert.deepEqual(zonesJson.zones.map(z => z.id), ['home'])

    // 3. Connect REAL live SSE stream GET /api/jarvis/events/stream and observe live push on location ingest + warning webhook!
    const streamRes = await fetch(`${baseUrl}/events/stream`, {
      headers: { 'x-console-token': consoleToken },
      signal: streamAbort.signal,
    })
    const receivedStreamEvents: JarvisLiveStreamEvent[] = []
    const readerDone = (async () => {
      try {
        for await (const frame of readSseFrames(streamRes)) {
          receivedStreamEvents.push(frame.data as JarvisLiveStreamEvent)
          if (receivedStreamEvents.filter(e => e.type === 'jarvis_event').length >= 2) {
            streamAbort.abort()
            break
          }
        }
      } catch {
        // Expected on abort
      }
    })()

    // Wait briefly for initial snapshot, then trigger mobile geofence enter + warning webhook alert
    await new Promise(resolve => setTimeout(resolve, 40))
    const locRes = await api('/mobile/location', {
      body: { deviceId: 'iphone-main', latitude: 31.2304, longitude: 121.4737, recordedAt: currentTime },
    })
    assert.equal(locRes.status, 200)

    await enableOwnerAlerts(runtime)
    const alertRes = await api('/events/webhook/ops', {
      body: { title: '备份校验告警', summary: '昨日备份校验耗时偏高', severity: 'warn', category: 'ops_metric' },
    })
    assert.equal(alertRes.status, 200)

    await readerDone
    assert.equal(receivedStreamEvents[0]?.type, 'snapshot')
    assert.equal(receivedStreamEvents.filter(e => e.type === 'jarvis_event').length, 2)

    // Verify warning alert automatically routed through OwnerBridge to BOTH QQ Owner & hot-reloaded Bark push with Bearer token!
    assert.equal(qqDeliveries.length, 1)
    assert.match(qqDeliveries[0] ?? '', /备份校验告警/u)
    assert.equal(pushDeliveries.length, 1)
    assert.equal(pushDeliveries[0]?.url, 'https://push.example.test/owner')
    assert.equal(pushDeliveries[0]?.auth, 'Bearer live-push-bearer')

    // 4. Verify QQ Owner private chat mirror is searchable via jarvis_memory_search
    const mirrored = await runtime.ownerBridge.mirrorQqOwnerMessage({
      role: 'user',
      text: '下周三记得给 NAS 换一块新固态硬盘',
      platformMessageId: 'qq-msg-999',
      createdAt: currentTime,
    })
    assert.equal(mirrored.mirrored, true)
    const qqHistory = await runtime.ownerBridge.getRecentQqOwnerContext(5)
    assert.equal(qqHistory.length, 1)
    assert.match(qqHistory[0]?.text ?? '', /固态硬盘/u)
  } finally {
    streamAbort.abort()
    opsNode?.disconnect('test_done')
    await app.close()
    await runtime.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
