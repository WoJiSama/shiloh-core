import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsoleJarvis.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type { AgentConsoleAuthPort } from '../../packages/core/contracts/agentConsole.js'
import type { KernelStreamEvent, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { JarvisEvent } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { JarvisApprovalItem, JarvisDeviceSummary } from '../../packages/plugin-sdk/contracts/jarvisWeb.js'
import {
  buildDeviceKernelToolName,
  createAgentKernel,
  createDeviceNodeGateway,
  createJarvisEventBus,
  createProactiveScheduler,
} from '../../apps/server/core/index.js'
import { createLoopbackDeviceConnector, createServerOpsNode } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const consoleToken = 'phase3-e2e-bearer-token'
const agentId = 'shiloh-jarvis'
const ownerUserId = 'owner-1'

async function* readSse(response: Response): AsyncGenerator<KernelStreamEvent> {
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
        assert.ok(match?.[2], 'Expected SSE frame')
        buf = buf.slice(end + 2)
        yield JSON.parse(match[2]) as KernelStreamEvent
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

function createDistFixture(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'shiloh-p3-dist-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body>Jarvis</body></html>', 'utf8')
  writeFileSync(path.join(dir, 'manifest.webmanifest'), JSON.stringify({ name: 'Jarvis', start_url: './#/jarvis' }), 'utf8')
  writeFileSync(path.join(dir, 'sw.js'), 'self.addEventListener("install", () => {});\n', 'utf8')
  return dir
}

test('Phase 3 E2E: HTTP SSE -> L0 ServerOpsNode read + L2 one-click approval -> EventBus audit', { timeout: 15_000 }, async t => {
  let currentTime = Date.UTC(2026, 11, 3, 4, 0, 0) // 12:00 UTC+8 (daytime)
  const now = () => currentTime
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: currentTime })
  const deviceGateway = createDeviceNodeGateway({ now })
  const eventBus = createJarvisEventBus({ storage, now })
  const executedCommands: Array<{ command: string; args: readonly string[] }> = []

  const diskToolName = buildDeviceKernelToolName('nas-prod', 'disk_usage')
  const restartToolName = buildDeviceKernelToolName('nas-prod', 'docker_restart')

  const modelProvider: StreamingModelProvider = {
    async *streamCompletion(request) {
      const last = request.messages.at(-1)
      if (last?.role === 'tool') {
        yield { type: 'text_delta', delta: `NAS 磁盘检查完成：${last.content}` }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      if (last?.content?.includes('磁盘')) {
        yield { type: 'tool_call_delta', index: 0, id: 'call-disk', name: diskToolName, argumentsDelta: '{}' }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      if (last?.content?.includes('重启')) {
        yield { type: 'tool_call_delta', index: 0, id: 'call-restart', name: restartToolName, argumentsDelta: '{"name":"jellyfin"}' }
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
    defaultModel: 'jarvis-e2e',
    baseSystemPrompt: '你是希洛 Jarvis 管家。',
    now,
    toolResolver: ({ scope }) => scope.trustDomain === 'owner'
      ? deviceGateway.projectKernelTools({ ownerUserId, now })
      : [],
  })

  const authority = new AbortController()
  const app = createStandaloneAgentConsole({
    frontendDir: createDistFixture(t),
    host: '127.0.0.1',
    port: 0,
    auth: createAuthPort(),
    services: createStandaloneJarvisConsoleServices({ agentId, ownerUserId, storage, kernel, deviceGateway, eventBus, now }),
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: () => true,
  })
  t.after(async () => {
    try { await app.close() } finally { await storage.close() }
  })
  const address = await app.listen()
  const baseUrl = `http://127.0.0.1:${address.port}`
  const api = (pathname: string, body?: Record<string, unknown>) => fetch(`${baseUrl}/api/jarvis${pathname}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-console-token': consoleToken, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

  // 1. Pair & connect real ServerOpsNode over loopback gateway transport
  const pairRes = await api('/devices/pair', { deviceId: 'nas-prod', name: 'Prod NAS', platform: 'nas' })
  assert.equal(pairRes.status, 200)
  const { pairingCode } = await pairRes.json() as { pairingCode: string }

  const opsNode = createServerOpsNode({
    deviceId: 'nas-prod',
    name: 'Prod NAS',
    platform: 'nas',
    agentId,
    token: pairingCode,
    allowlist: { allowedContainers: ['jellyfin'], allowedUnits: ['nginx.service'] },
    connectTransport: createLoopbackDeviceConnector(deviceGateway, 'nas-prod'),
    runCommand: async (command, args) => {
      executedCommands.push({ command, args })
      if (command === 'df') {
        return {
          stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/nvme0n1p1 100000 42000 58000 42% /data\n',
          stderr: '',
        }
      }
      if (command === 'docker' && args[0] === 'restart') {
        return { stdout: 'jellyfin\n', stderr: '' }
      }
      return { stdout: '', stderr: '' }
    },
    now,
  })
  t.after(() => opsNode.disconnect('test_done'))
  assert.equal(await opsNode.connect(), true)

  const devicesBody = await (await api('/devices')).json() as { available: boolean; devices: JarvisDeviceSummary[] }
  assert.equal(devicesBody.available, true)
  assert.equal(devicesBody.devices.length, 1)
  assert.equal(devicesBody.devices[0]?.deviceId, 'nas-prod')
  assert.equal(devicesBody.devices[0]?.capabilities.length, 7)

  // 2. Stream L0 read-only disk_usage request (executes directly without approval gate)
  const l0Res = await api('/chat/stream', { sessionId: 'ops', text: '检查 NAS 磁盘空间' })
  const l0Events: KernelStreamEvent[] = []
  for await (const event of readSse(l0Res)) l0Events.push(event)
  const l0Complete = l0Events.at(-1)
  assert.equal(l0Complete?.type, 'turn_complete')
  assert.equal(l0Complete.result.status, 'completed')
  assert.match(l0Complete.result.replyText, /\/data/u)
  assert.match(l0Complete.result.replyText, /42/u)
  assert.deepEqual(executedCommands, [{ command: 'df', args: ['-P', '-k'] }])

  // 3. Stream L2 docker_restart request (pauses with approval_required; command NOT executed yet)
  currentTime += 1_000
  const l2Res = await api('/chat/stream', { sessionId: 'ops', text: '帮我重启容器 jellyfin' })
  let commitmentId: string | undefined
  for await (const event of readSse(l2Res)) {
    if (event.type === 'approval_required') commitmentId = event.commitmentId
  }
  assert.ok(commitmentId, 'Expected L2 approval_required SSE event')
  assert.equal(executedCommands.length, 1, 'L2 command must not execute before Owner approval')

  const pendingApprovals = await (await api('/approvals')).json() as { approvals: JarvisApprovalItem[] }
  assert.deepEqual(pendingApprovals.approvals.map(a => ({ id: a.id, status: a.status })), [
    { id: commitmentId, status: 'awaiting_approval' },
  ])

  // 4. Owner clicks one-click approve over HTTP -> executes allowlisted docker restart + records EventBus audit
  currentTime += 1_000
  const approveRes = await api(`/approvals/${commitmentId}/approve`, {})
  assert.equal(approveRes.status, 200)
  const approved = await approveRes.json() as { ok: boolean; status: string; output: string }
  assert.equal(approved.ok, true)
  assert.equal(approved.status, 'executed')
  assert.match(approved.output, /jellyfin/u)
  assert.deepEqual(executedCommands[1], { command: 'docker', args: ['restart', '--', 'jellyfin'] })

  const eventsRes = await (await api('/events?category=approval_update')).json() as { events: JarvisEvent[] }
  assert.equal(eventsRes.events.length, 1)
  assert.deepEqual(eventsRes.events[0]?.payload, { id: commitmentId, status: 'executed' })
})

test('Phase 3 E2E: Proactive quiet-hours deferral, critical alert bypass, webhook bounds, and PWA static files', { timeout: 15_000 }, async t => {
  // 01:00 Asia/Shanghai (UTC+8) -> 17:00 UTC previous day, inside quiet hours 23:00-07:00
  const nightTime = Date.UTC(2026, 11, 2, 17, 0, 0)
  const morningTime = Date.UTC(2026, 11, 2, 23, 0, 0) // 07:00 Asia/Shanghai
  let currentTime = nightTime
  const now = () => currentTime

  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: currentTime })
  const deviceGateway = createDeviceNodeGateway({ now })
  const immediateAlerts: JarvisEvent[] = []
  const morningDelivered: string[] = []

  const eventBus = createJarvisEventBus({
    storage,
    now,
    getQuietHours: () => ({ sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 }),
    onNotifyOwner: event => { immediateAlerts.push(event) },
    initialRules: [{ id: 'ops-notify', categories: ['device_alert'], minSeverity: 'warn', action: 'notify_owner', respectQuietHours: true }],
  })

  const scheduler = createProactiveScheduler({
    storage,
    eventBus,
    leaseOwner: 'jarvis-e2e-worker',
    agentId,
    now,
    dispatchCommitment: async record => {
      morningDelivered.push(record.title)
      return { status: 'completed', resultJson: JSON.stringify({ delivered: true }) }
    },
  })

  const opsNode = createServerOpsNode({
    deviceId: 'nas-night',
    name: 'Night NAS',
    platform: 'nas',
    agentId,
    token: 'unused-for-health-check',
    connectTransport: createLoopbackDeviceConnector(deviceGateway, 'nas-night'),
    readSystemInfo: () => ({
      hostname: 'nas-night', platform: 'linux', uptimeSeconds: 86_400, cpuCount: 4, loadAvg1m: 1.2,
      memoryTotalBytes: 1000, memoryFreeBytes: 100, // 90% memory -> warn (deferred during quiet hours)
    }),
    runCommand: async command => {
      if (command === 'df') {
        return {
          stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100000 96000 4000 96% /data\n',
          stderr: '',
        }
      }
      return { stdout: '', stderr: '' }
    },
    onEvent: async event => { await eventBus.publish(event) },
    now,
  })

  // 1. Run health check at 01:00 local: critical disk (96%) bypasses quiet hours, warn memory (90%) deferred to 07:00
  const health = await opsNode.runHealthCheck(nightTime)
  assert.equal(health.alerts.length, 2)
  assert.equal(immediateAlerts.length, 1)
  assert.equal(immediateAlerts[0]?.severity, 'critical')
  assert.match(immediateAlerts[0]?.title ?? '', /\/data/u)
  assert.equal(eventBus.getStats().deferred, 1)

  // Before 07:00, scheduler claims nothing; at 07:00, morning reminder dispatches cleanly
  const earlyTick = await scheduler.tick(nightTime + 60_000)
  assert.equal(earlyTick.claimedCount, 0)
  currentTime = morningTime
  const morningTick = await scheduler.tick(morningTime)
  assert.equal(morningTick.completedCount, 1)
  assert.deepEqual(morningDelivered, ['High memory usage'])

  // 2. Verify HTTP console PWA static serving (/manifest.webmanifest, /sw.js) & webhook max-length validation (HTTP 400)
  const kernel = createAgentKernel({
    storage,
    modelProvider: { async *streamCompletion() { yield { type: 'done', finishReason: 'stop' } } },
    defaultModel: 'unused',
    baseSystemPrompt: 'Jarvis',
    now,
  })
  const authority = new AbortController()
  const app = createStandaloneAgentConsole({
    frontendDir: createDistFixture(t),
    host: '127.0.0.1',
    port: 0,
    auth: createAuthPort(),
    services: createStandaloneJarvisConsoleServices({ agentId, ownerUserId, storage, kernel, deviceGateway, eventBus, now }),
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: () => true,
  })
  t.after(async () => {
    try { await app.close() } finally { await storage.close() }
  })
  const address = await app.listen()
  const baseUrl = `http://127.0.0.1:${address.port}`

  const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`)
  assert.equal(manifestRes.status, 200)
  assert.equal(manifestRes.headers.get('content-type'), 'application/manifest+json; charset=utf-8')
  assert.equal(manifestRes.headers.get('cache-control'), 'no-store')

  const swRes = await fetch(`${baseUrl}/sw.js`)
  assert.equal(swRes.status, 200)
  assert.equal(swRes.headers.get('content-type'), 'text/javascript; charset=utf-8')
  assert.equal(swRes.headers.get('cache-control'), 'no-store')

  const oversized = await fetch(`${baseUrl}/api/jarvis/events/webhook/github`, {
    method: 'POST',
    headers: { 'x-console-token': consoleToken, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'x'.repeat(161), summary: 'too long title' }),
  })
  assert.equal(oversized.status, 400)
})

test('Phase 3 E2E: StandaloneJarvisRuntime mounts live services and restores SQLite sessions across restarts', { timeout: 15_000 }, async t => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'shiloh-p3-jarvis-runtime-'))
  try {
    const runtime1 = createStandaloneJarvisRuntime({
      dataDir,
      agentId,
      ownerUserId,
      resolveChatBackend: () => ({}),
      fetch: globalThis.fetch,
    })
    const authority1 = new AbortController()
    const app1 = createStandaloneAgentConsole({
      frontendDir: createDistFixture(t),
      host: '127.0.0.1',
      port: 0,
      auth: createAuthPort(),
      services: runtime1.services,
      bindings: { list: () => [], resolve: () => undefined },
      authority: { signal: authority1.signal, isCurrent: () => !authority1.signal.aborted },
      allowsResponse: () => true,
    })
    const addr1 = await app1.listen()
    try {
      // Without configured chatApiUrl, streams a helpful guidance reply without crashing
      const res = await fetch(`http://127.0.0.1:${addr1.port}/api/jarvis/chat/stream`, {
        method: 'POST',
        headers: { 'x-console-token': consoleToken, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'persisted-ops', text: '测试持久化会话' }),
      })
      const events: KernelStreamEvent[] = []
      for await (const event of readSse(res)) events.push(event)
      const complete = events.at(-1)
      assert.equal(complete?.type, 'turn_complete')
      assert.match(complete.result.replyText, /配置/u)
      const rename = await fetch(`http://127.0.0.1:${addr1.port}/api/jarvis/sessions/persisted-ops`, {
        method: 'PUT', headers: { 'x-console-token': consoleToken, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '旧会话读书会' }),
      })
      assert.equal(rename.status, 200)
      const newerAt = Date.now() + 1000
      for (let i = 0; i < 55; i++) {
        await runtime1.storage.working.appendMessage({
          scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: `web:newer-${i}` },
          senderId: ownerUserId, senderName: 'Owner', role: 'user', createdAt: newerAt + i, text: `New topic ${i}`,
        })
      }
    } finally {
      await app1.close()
      await runtime1.close()
    }

    // Reopen runtime against the same SQLite dataDir and confirm persisted-ops appears in GET /api/jarvis/sessions
    const runtime2 = createStandaloneJarvisRuntime({
      dataDir,
      agentId,
      ownerUserId,
      resolveChatBackend: () => ({}),
      fetch: globalThis.fetch,
    })
    const authority2 = new AbortController()
    const app2 = createStandaloneAgentConsole({
      frontendDir: createDistFixture(t),
      host: '127.0.0.1',
      port: 0,
      auth: createAuthPort(),
      services: runtime2.services,
      bindings: { list: () => [], resolve: () => undefined },
      authority: { signal: authority2.signal, isCurrent: () => !authority2.signal.aborted },
      allowsResponse: () => true,
    })
    try {
      const addr2 = await app2.listen()
      const list = async (query = '') => {
        const response = await fetch(`http://127.0.0.1:${addr2.port}/api/jarvis/sessions${query}`, {
          headers: { 'x-console-token': consoleToken },
        })
        assert.equal(response.status, 200)
        return await response.json() as { sessions: Array<{ sessionId: string; lastSeq: number; title: string }>; nextCursor: string | null }
      }
      const first = await list()
      assert.equal(first.sessions.length, 50)
      assert.ok(first.nextCursor)
      assert.ok(first.sessions.every(session => session.sessionId !== 'persisted-ops'))
      const second = await list(`?cursor=${encodeURIComponent(first.nextCursor)}`)
      const persisted = second.sessions.find(session => session.sessionId === 'persisted-ops')
      assert.deepEqual({ seq: persisted?.lastSeq, title: persisted?.title }, { seq: 2, title: '旧会话读书会' })
      assert.equal((await list(`?q=${encodeURIComponent('读书会')}`)).sessions[0]?.sessionId, 'persisted-ops')
    } finally {
      await app2.close()
      await runtime2.close()
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
