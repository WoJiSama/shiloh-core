import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsoleJarvis.js'
import { createStandalonePhase4ConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsolePhase4.js'
import type { AgentConsoleAuthPort } from '../../packages/core/contracts/agentConsole.js'
import type { StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { JarvisEvent } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { MobilePushPayload } from '../../packages/plugin-sdk/contracts/mobileCompanion.js'
import type { SmartHomeAdapter, SmartHomeServiceCall } from '../../packages/core/contracts/smartHomeNode.js'
import type { StreamingTtsProvider, VoiceSessionEvent } from '../../packages/plugin-sdk/contracts/voiceSession.js'
import {
  buildDeviceKernelToolName,
  createAgentKernel,
  createDeviceNodeGateway,
  createJarvisEventBus,
  createMobileCompanionNode,
  createMobilePushRouter,
  createSmartHomeBridgeNode,
  createVoiceSessionController,
} from '../../apps/server/core/index.js'
import { createPcDesktopNode } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'
import { createLoopbackDeviceConnector } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const consoleToken = 'phase4-omni-e2e-token'
const agentId = 'shiloh-jarvis'
const ownerUserId = 'owner-1'

async function* readSseJson<T>(response: Response): AsyncGenerator<T> {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  assert.ok(response.body)
  const decoder = new TextDecoder()
  const reader = response.body.getReader()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
        const match = /^event: (.+)\ndata: (.+)$/u.exec(buffer.slice(0, end))
        assert.ok(match?.[2], 'Expected SSE frame')
        buffer = buffer.slice(end + 2)
        yield JSON.parse(match[2]) as T
      }
    }
  } finally {
    reader.releaseLock()
  }
}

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

test('Phase 4 Omni-Device E2E: Voice SSE orchestrates Smart Home + PC Desktop, gates L2 door unlock, tracks Mobile geofence and bypasses quiet hours for critical leak alert', { timeout: 15_000 }, async () => {
  const workspaceDir = mkdtempSync(path.join(tmpdir(), 'shiloh-p4-e2e-pc-'))
  const notePath = path.join(workspaceDir, 'todo.txt')
  writeFileSync(notePath, '今晚九点部署新版本。', 'utf8')

  // 01:00 Asia/Shanghai (UTC+8) inside quiet hours 23:00-07:00
  let currentTime = Date.UTC(2026, 11, 2, 17, 0, 0)
  const now = () => currentTime

  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: currentTime })
  const deviceGateway = createDeviceNodeGateway({ now })
  const pushedPayloads: MobilePushPayload[] = []
  const deferredPayloads: Array<{ title: string; wakeAt: number }> = []

  const pushRouter = createMobilePushRouter({
    providers: [{
      channel: 'apns',
      targetId: 'owner-iphone',
      async send(payload) {
        pushedPayloads.push(payload)
        return { ok: true }
      },
    }],
    quietHours: { sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 },
    onDeferred(payload, wakeAt) {
      deferredPayloads.push({ title: payload.title, wakeAt })
    },
    now,
  })

  const eventBus = createJarvisEventBus({
    storage,
    now,
    getQuietHours: () => ({ sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 }),
    onNotifyOwner: async event => {
      await pushRouter.send({
        title: event.title,
        body: event.summary,
        severity: event.severity,
        deepLink: '/#/jarvis',
        ...(event.dedupeKey ? { dedupeKey: event.dedupeKey } : {}),
      })
    },
    initialRules: [
      { id: 'device-push', categories: ['device_alert'], minSeverity: 'info', action: 'notify_owner', respectQuietHours: true },
    ],
  })

  const haCalls: SmartHomeServiceCall[] = []
  const haAdapter: SmartHomeAdapter = {
    providerName: 'Home Assistant',
    async listEntities() {
      return [
        { entityId: 'light.living_room', domain: 'light', name: '客厅灯', state: 'off', attributes: {} },
        { entityId: 'lock.front_door', domain: 'lock', name: '入户门锁', state: 'locked', attributes: {} },
        { entityId: 'binary_sensor.kitchen_leak', domain: 'binary_sensor', name: '厨房漏水传感器', state: 'on', attributes: {} },
      ]
    },
    async getEntityState(entityId) {
      return (await this.listEntities()).find(e => e.entityId === entityId) ?? null
    },
    async callService(call) {
      haCalls.push(call)
      return { ok: true, ...(call.entityId ? { entityId: call.entityId } : {}) }
    },
  }

  const pcReadTool = buildDeviceKernelToolName('pc-workstation', 'pc_read_file')
  const homeServiceTool = buildDeviceKernelToolName('home-ha', 'home_call_service')
  const homeSecurityTool = buildDeviceKernelToolName('home-ha', 'home_security_action')

  const modelProvider: StreamingModelProvider = {
    async *streamCompletion(request) {
      const last = request.messages.at(-1)
      if (last?.role === 'tool') {
        yield { type: 'text_delta', delta: '客厅灯已经打开了。' }
        yield { type: 'text_delta', delta: '桌面备忘写着今晚九点部署新版本。' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      if (last?.content?.includes('客厅灯')) {
        yield {
          type: 'tool_call_delta', index: 0, id: 'call-light', name: homeServiceTool,
          argumentsDelta: JSON.stringify({ domain: 'light', service: 'turn_on', entityId: 'light.living_room' }),
        }
        yield {
          type: 'tool_call_delta', index: 1, id: 'call-note', name: pcReadTool,
          argumentsDelta: JSON.stringify({ path: notePath }),
        }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      if (last?.content?.includes('大门')) {
        yield {
          type: 'tool_call_delta', index: 0, id: 'call-unlock', name: homeSecurityTool,
          argumentsDelta: JSON.stringify({ domain: 'lock', service: 'unlock', entityId: 'lock.front_door' }),
        }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      yield { type: 'text_delta', delta: '收到。' }
      yield { type: 'done', finishReason: 'stop' }
    },
  }

  const kernel = createAgentKernel({
    storage,
    modelProvider,
    defaultModel: 'jarvis-p4-e2e',
    baseSystemPrompt: '你是希洛全设备管家。',
    now,
    toolResolver: ({ scope }) => scope.trustDomain === 'owner'
      ? deviceGateway.projectKernelTools({ ownerUserId, now })
      : [],
  })

  const spokenSegments: string[] = []
  const ttsProvider: StreamingTtsProvider = {
    async *synthesizeStream(text) {
      spokenSegments.push(text)
      yield { format: 'mp3', mime: 'audio/mpeg', base64: Buffer.from(`tts:${text}`, 'utf8').toString('base64') }
    },
  }
  const voiceController = createVoiceSessionController({ kernel, ttsProvider, now })

  const zones = [{ id: 'home', name: '家', kind: 'home' as const, latitude: 31.2304, longitude: 121.4737, radiusMeters: 150 }]
  const authority = new AbortController()
  const app = createStandaloneAgentConsole({
    frontendDir: tmpdir(),
    host: '127.0.0.1',
    port: 0,
    auth: createAuthPort(),
    services: [
      ...createStandaloneJarvisConsoleServices({ agentId, ownerUserId, storage, kernel, deviceGateway, eventBus, now }),
      ...createStandalonePhase4ConsoleServices({ agentId, ownerUserId, voiceController, zones, eventBus, pushRouter, now }),
    ],
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: () => true,
  })

  const pcTicket = deviceGateway.issuePairingTicket({ deviceId: 'pc-workstation', name: 'Work PC', platform: 'windows_pc', ownerUserId, now: currentTime })
  const haTicket = deviceGateway.issuePairingTicket({ deviceId: 'home-ha', name: 'Home HA', platform: 'smart_home', ownerUserId, now: currentTime })
  const phoneTicket = deviceGateway.issuePairingTicket({ deviceId: 'iphone-owner', name: 'Owner iPhone', platform: 'ios', ownerUserId, now: currentTime })

  const pcNode = createPcDesktopNode({
    deviceId: 'pc-workstation',
    name: 'Work PC',
    platform: 'windows_pc',
    token: pcTicket.token,
    allowlist: { allowedRoots: [workspaceDir] },
    connectTransport: createLoopbackDeviceConnector(deviceGateway, 'pc-workstation'),
    now,
  })
  const haNode = createSmartHomeBridgeNode({
    deviceId: 'home-ha',
    name: 'Home HA',
    agentId,
    token: haTicket.token,
    adapter: haAdapter,
    sensorRules: [{
      id: 'kitchen-leak',
      entityId: 'binary_sensor.kitchen_leak',
      equalsState: 'on',
      severity: 'critical',
      title: '厨房漏水告警',
    }],
    connectTransport: createLoopbackDeviceConnector(deviceGateway, 'home-ha'),
    onEvent: async event => { await eventBus.publish(event) },
    now,
  })
  const phoneNode = createMobileCompanionNode({
    deviceId: 'iphone-owner',
    name: 'Owner iPhone',
    platform: 'ios',
    agentId,
    token: phoneTicket.token,
    zones,
    connectTransport: createLoopbackDeviceConnector(deviceGateway, 'iphone-owner'),
    now,
  })

  try {
    assert.equal(await pcNode.connect(), true)
    assert.equal(await haNode.connect(), true)
    assert.equal(await phoneNode.connect(), true)
    assert.equal(deviceGateway.listConnectedDevices().length, 3)

    const addr = await app.listen()
    const base = `http://127.0.0.1:${addr.port}/api/jarvis`
    const api = (pathname: string, body?: Record<string, unknown>) => fetch(`${base}${pathname}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-console-token': consoleToken, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

    // 1. Voice SSE turn with wake word -> runs L1 Smart Home + L0 PC Desktop tools -> streams ordered TTS audio chunks
    const sessionId = 'omni-' + 'x'.repeat(123)
    const voiceRes = await api('/voice/turn', {
      sessionId,
      transcript: '希洛，帮我打开客厅灯，顺便看看桌面文件',
      config: { requireWakeWord: true },
    })
    const voiceEvents: VoiceSessionEvent[] = []
    for await (const event of readSseJson<VoiceSessionEvent>(voiceRes)) voiceEvents.push(event)
    assert.ok(voiceEvents.some(e => e.type === 'wake_detected' && e.wakeWord === '希洛'))
    assert.equal(haCalls.length, 1)
    assert.deepEqual(haCalls[0], { domain: 'light', service: 'turn_on', entityId: 'light.living_room' })
    const ttsChunks = voiceEvents.filter(e => e.type === 'tts_audio_chunk')
    assert.ok(ttsChunks.length >= 2, 'Expected sentence-chunked TTS audio chunks')
    assert.ok(spokenSegments.join('').includes('客厅灯已经打开了'))

    // 2. L2 door unlock pauses for Owner approval -> executes once after HTTP approve
    currentTime += 1_000
    const lockRes = await api('/voice/turn', { sessionId, transcript: '帮我打开入户大门' })
    let approvalId: string | undefined
    for await (const event of readSseJson<VoiceSessionEvent>(lockRes)) {
      if (event.type === 'kernel_event' && event.event.type === 'approval_required') {
        approvalId = event.event.commitmentId
      }
    }
    assert.ok(approvalId, 'Expected L2 approval_required for lock.unlock')
    assert.equal(haCalls.length, 1, 'Front door must stay locked before Owner approval')

    const approveRes = await api(`/approvals/${approvalId}/approve`, {})
    assert.equal(approveRes.status, 200)
    assert.equal(haCalls.length, 2)
    assert.deepEqual(haCalls[1], { domain: 'lock', service: 'unlock', entityId: 'lock.front_door' })

    // 3. Mobile geofence enter over HTTP -> coordinate-free Owner event (deferred during 01:00 quiet hours)
    currentTime += 1_000
    const locRes = await api('/mobile/location', {
      deviceId: 'iphone-owner', latitude: 31.2304, longitude: 121.4737, recordedAt: currentTime,
    })
    assert.equal(locRes.status, 200)
    const locJson = await locRes.json() as { transitions: Array<{ zoneId: string; transition: string }>; activeZoneIds: string[] }
    assert.deepEqual(locJson.activeZoneIds, ['home'])
    assert.equal(locJson.transitions[0]?.transition, 'enter')
    assert.equal(pushedPayloads.length, 0, 'Non-critical geofence info must not wake Owner at 01:00')

    // 4. Critical smart-home water leak alert at 01:00 -> bypasses quiet hours and delivers immediately to Owner iPhone push!
    const sensorEval = await haNode.evaluateSensors(currentTime)
    assert.equal(sensorEval.alerts.length, 1)
    assert.equal(pushedPayloads.length, 1)
    assert.equal(pushedPayloads[0]?.severity, 'critical')
    assert.equal(pushedPayloads[0]?.title, '厨房漏水告警')

    // Verify all events visible and zero raw GPS coordinates leaked into EventBus
    const eventsJson = await (await api('/events')).json() as { events: JarvisEvent[] }
    const serialized = JSON.stringify(eventsJson.events)
    assert.ok(!serialized.includes('31.2304') && !serialized.includes('121.4737'), 'Raw GPS coordinates must never enter EventBus')
    assert.equal(deferredPayloads.length, 0) // Deferred inside EventBus quiet-hours commitment before reaching pushRouter
  } finally {
    pcNode.disconnect('done')
    haNode.disconnect('done')
    phoneNode.disconnect('done')
    voiceController.close()
    await app.close()
    await storage.close()
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})
