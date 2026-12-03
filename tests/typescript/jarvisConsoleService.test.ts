import assert from 'node:assert/strict'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { createStandaloneAgentConsole } from '../../src/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisConsoleServices } from '../../src/bootstrap/standaloneAgentConsoleJarvis.js'
import type { AgentConsoleAuthPort, AgentConsoleJson, AgentConsoleService, AgentConsoleSseEvent } from '../../src/contracts/agentConsole.js'
import type { KernelStreamEvent, KernelToolDefinition, StreamingModelProvider } from '../../src/contracts/agentKernel.js'
import type { DeviceGatewayFrame } from '../../src/contracts/deviceGateway.js'
import type { JarvisEvent, JarvisEventBus, JarvisEventPublishReceipt } from '../../src/contracts/eventBus.js'
import type { JarvisApprovalItem, JarvisChatMessageDto, JarvisDeviceSummary, JarvisSessionSummary } from '../../src/contracts/jarvisWeb.js'
import { createDeviceNodeGateway } from '../../src/modules/devices/infrastructure/deviceNodeGateway.js'
import { createAgentKernel } from '../../src/modules/kernel/infrastructure/agentKernel.js'
import { createSqliteUnifiedStorage } from '../../src/modules/storage/infrastructure/sqliteUnifiedStorage.js'

const consoleToken = 'fixture-jarvis-console-bearer'
const hostSecret = 'fixture-jarvis-provider-key'
const agentId = 'test-jarvis'
const ownerUserId = 'owner-user'
const timestamp = 1_700_000_000_000
const api = '/api/jarvis'

function mockEventBus(): JarvisEventBus {
  const events: JarvisEvent[] = []
  const unexpected = () => assert.fail('Unexpected event-bus operation')
  return {
    async publish(input) {
      const event = { ...input, id: input.id ?? `event-${events.length + 1}`, payload: input.payload ?? {},
        occurredAt: input.occurredAt ?? timestamp }
      events.unshift(event)
      return { event, deduplicated: false, matchedRuleIds: [], deferredForQuietHours: false, deliveredActions: [] }
    },
    subscribe: unexpected,
    registerRule: unexpected,
    removeRule: unexpected,
    listRules: () => [],
    listRecent({ agentId, category, severity, limit } = {}) {
      return events.filter(event => (agentId === undefined || event.agentId === agentId) &&
        (category === undefined || event.category === category) && (severity === undefined || event.severity === severity)).slice(0, limit)
    },
    getStats: () => ({ published: events.length, deduplicated: 0, deferred: 0, ruleErrors: 0 }),
  }
}

async function fixture(t: TestContext, options: {
  modelProvider?: StreamingModelProvider
  tools?: readonly KernelToolDefinition[]
  listSessionIds?: () => Promise<readonly string[]>
  extraServices?: readonly AgentConsoleService[]
  integrations?: boolean
} = {}) {
  const now = () => timestamp
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: now() })
  const deviceGateway = createDeviceNodeGateway({ now })
  const eventBus = mockEventBus()
  const modelProvider = options.modelProvider ?? { streamCompletion: () => assert.fail('Unexpected model call') }
  const kernel = createAgentKernel({ storage, modelProvider, defaultModel: 'test', baseSystemPrompt: 'Jarvis', now,
    toolResolver: () => options.tools ?? [] })
  const auth: AgentConsoleAuthPort = {
    async state(credentials, guard) {
      guard.ensureCurrent()
      const tokenWorks = credentials.token === consoleToken
      return { hasUser: true, username: null, tokenWorks, via: tokenWorks ? 'token' : null }
    },
    async authenticate(credentials, guard) {
      guard.ensureCurrent()
      return credentials.token === consoleToken ? { id: 'console-owner', username: 'Web Owner', via: 'token' } : undefined
    },
    async run() { return {} },
    async authorize(_principal, operation, _binding, guard) {
      guard.ensureCurrent()
      return operation.startsWith('jarvis.') ? 'allowed' : 'denied'
    },
    isCurrent: () => true,
  }
  const authority = new AbortController()
  const app = createStandaloneAgentConsole({
    frontendDir: tmpdir(), host: '127.0.0.1', port: 0, auth,
    services: [...createStandaloneJarvisConsoleServices({ agentId, ownerUserId, storage, kernel, now,
      ...(options.integrations === false ? {} : { deviceGateway, eventBus }),
      ...(options.listSessionIds ? { listSessionIds: options.listSessionIds } : {}) }), ...(options.extraServices ?? [])],
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: (body, contentType) => contentType === 'application/json' && !body.toString().includes(hostSecret),
  })
  t.after(async () => {
    try { await app.close() } finally { await storage.close() }
  })
  const address = await app.listen()
  const request = (pathname: string, { body, authenticated = true, signal }: {
    body?: Record<string, unknown>; authenticated?: boolean; signal?: AbortSignal
  } = {}) => {
    const deadline = AbortSignal.timeout(5_000)
    return fetch(`http://127.0.0.1:${address.port}${api}${pathname}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(authenticated ? { 'x-console-token': consoleToken } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
  }
  return { app, storage, deviceGateway, eventBus, request }
}

async function* readKernelEvents(response: Response): AsyncGenerator<KernelStreamEvent> {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  assert.ok(response.body)
  const decoder = new TextDecoder()
  const reader = response.body.getReader()
  let pending = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      pending += decoder.decode(value, { stream: true })
      for (let end = pending.indexOf('\n\n'); end !== -1; end = pending.indexOf('\n\n')) {
        const frame = /^event: (.+)\ndata: (.+)$/u.exec(pending.slice(0, end))
        assert.ok(frame?.[2], 'Expected a named SSE frame with one data line')
        const event = JSON.parse(frame[2]) as KernelStreamEvent
        assert.equal(event.type, frame[1])
        pending = pending.slice(end + 2)
        yield event
      }
    }
    assert.equal(pending + decoder.decode(), '')
  } finally {
    reader.releaseLock()
  }
}

test('Jarvis streams chat incrementally and reads it back from Owner Web working memory', { timeout: 10_000 }, async t => {
  const finishModel = new AbortController()
  let modelFinished = false
  const f = await fixture(t, {
    listSessionIds: async () => ['saved-session', 'default', 'invalid/session', 'empty-session'],
    modelProvider: {
      async *streamCompletion(_request, options) {
        yield { type: 'text_delta', delta: 'Hello ' }
        if (!finishModel.signal.aborted) await once(finishModel.signal, 'abort', { signal: options?.signal })
        modelFinished = true
        yield { type: 'text_delta', delta: 'from Jarvis.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    },
  })
  const saved = await f.storage.working.appendMessage({
    scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:saved-session' },
    role: 'user', senderId: ownerUserId, senderName: 'Web Owner', text: 'Earlier message', createdAt: timestamp - 1_000,
  })

  const response = await f.request('/chat/stream', { body: { text: 'Hello Jarvis', attachments: [{ kind: 'file', name: 'notes.txt' }] } })
  assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform')
  assert.equal(response.headers.get('connection'), 'keep-alive')
  assert.equal(response.headers.get('x-accel-buffering'), 'no')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
  const events: KernelStreamEvent[] = []
  for await (const event of readKernelEvents(response)) {
    events.push(event)
    if (event.type === 'text_delta' && event.delta === 'Hello ') {
      assert.equal(modelFinished, false)
      assert.deepEqual(events.map(event => event.type), ['turn_classified', 'text_delta'])
      finishModel.abort()
    }
  }
  assert.deepEqual(events.map(event => event.type), ['turn_classified', 'text_delta', 'text_delta', 'turn_complete'])
  const classified = events[0]
  assert.ok(classified?.type === 'turn_classified')
  assert.equal(classified.classification.mode, 'owner_direct')
  const completed = events.at(-1)
  assert.ok(completed?.type === 'turn_complete')
  assert.equal(completed.result.status, 'completed')
  assert.equal(completed.result.replyText, 'Hello from Jarvis.')

  const list = await f.request('/sessions')
  assert.equal(list.status, 200)
  const { sessions } = await list.json() as { sessions: JarvisSessionSummary[] }
  assert.deepEqual(sessions.map(session => session.sessionId), ['default', 'saved-session'])
  assert.equal(sessions[1]?.scopeKey, saved.record.scopeKey)

  const history = await f.request('/sessions/default/messages')
  assert.equal(history.status, 200)
  const data = await history.json() as { sessionId: string; session: JarvisSessionSummary; messages: JarvisChatMessageDto[] }
  assert.equal(data.sessionId, 'default')
  assert.equal(data.session.lastSeq, 2)
  assert.deepEqual(data.session, sessions[0])
  assert.deepEqual(data.messages.map(({ seq, role, senderId, senderName, text }) => ({ seq, role, senderId, senderName, text })), [
    { seq: 1, role: 'user', senderId: ownerUserId, senderName: 'Web Owner', text: 'Hello Jarvis' },
    { seq: 2, role: 'assistant', senderId: agentId, senderName: 'assistant', text: 'Hello from Jarvis.' },
  ])
  const previous = await f.request('/sessions/default/messages?limit=0&beforeSeq=2')
  assert.equal(previous.status, 200)
  const page = await previous.json() as typeof data
  assert.deepEqual(page.messages, [data.messages[0]])

  assert.equal((await f.request('/sessions/default/messages?beforeSeq=2.5')).status, 400)
  assert.equal((await f.request('/chat/stream', { body: { sessionId: 'invalid/session', text: 'Hello' } })).status, 400)
  assert.equal((await f.request('/chat/stream', { body: { text: 'Hello', attachments: [{ kind: 'image', url: false }] } })).status, 400)
})

test('Jarvis lists L2 approvals, executes one concurrent approval, and rejects another', { timeout: 10_000 }, async t => {
  let executions = 0
  const f = await fixture(t, {
    tools: [{
      name: 'confirm_fixture', description: 'Exercise the approval gate', parameters: { type: 'object' }, riskTier: 'L2_CONFIRM_REQUIRED',
      async execute(_input, context) {
        await context.ensureCurrent()
        assert.equal(context.platform, 'web')
        assert.equal(context.senderId, 'Web Owner')
        executions++
        return { status: 'succeeded', content: 'Confirmed' }
      },
    }],
    modelProvider: {
      async *streamCompletion(request) {
        if (request.tools?.length) {
          yield { type: 'tool_call_delta', index: 0, id: 'call-confirm', name: 'confirm_fixture', argumentsDelta: '{}' }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text_delta', delta: 'Please confirm this action.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
    },
  })

  async function requestApproval() {
    const response = await f.request('/chat/stream', { body: { sessionId: 'actions', text: 'Run a confirmation test' } })
    let commitmentId: string | undefined
    for await (const event of readKernelEvents(response)) {
      if (event.type === 'approval_required') commitmentId = event.commitmentId
      if (event.type === 'turn_complete') assert.equal(event.result.status, 'awaiting_approval')
    }
    assert.ok(commitmentId)
    return commitmentId
  }

  const first = await requestApproval()
  const pending = await (await f.request('/approvals')).json() as { approvals: JarvisApprovalItem[] }
  assert.deepEqual(pending.approvals.map(({ id, status }) => ({ id, status })), [{ id: first, status: 'awaiting_approval' }])
  assert.equal(executions, 0)
  const approve = `/approvals/${first}/approve`
  const responses = await Promise.all([f.request(approve, { body: {} }), f.request(approve, { body: {} })])
  const [accepted, conflict] = responses.sort((a, b) => a.status - b.status)
  assert.ok(accepted && conflict)
  assert.equal(accepted.status, 200)
  assert.deepEqual(await accepted.json(), { ok: true, id: first, status: 'executed', output: 'Confirmed' })
  assert.equal(conflict.status, 409)
  assert.equal(executions, 1)

  const second = await requestApproval()
  const reject = `/approvals/${second}/reject`
  const rejected = await f.request(reject, { body: { reason: 'No longer needed' } })
  assert.equal(rejected.status, 200)
  assert.deepEqual(await rejected.json(), { ok: true, id: second, status: 'cancelled' })
  assert.equal((await f.storage.commitments.get(second))?.failureReason, 'No longer needed')
  assert.equal((await f.request(reject, { body: {} })).status, 409)
  assert.equal((await f.request('/approvals/missing/reject', { body: {} })).status, 404)
  assert.equal((await f.request('/approvals/missing/approve', { body: {} })).status, 404)
  assert.equal(executions, 1)
  assert.deepEqual(await (await f.request('/approvals')).json(), { approvals: [] })
  const resolved = await (await f.request('/approvals?includeResolved=true')).json() as typeof pending
  assert.deepEqual(new Map(resolved.approvals.map(({ id, status }) => [id, status])), new Map([[first, 'completed'], [second, 'cancelled']]))
  assert.deepEqual(f.eventBus.listRecent({ category: 'approval_update' }).map(event => event.payload), [
    { id: second, status: 'cancelled' }, { id: first, status: 'executed' },
  ])
  const sessions = await (await f.request('/sessions')).json() as { sessions: JarvisSessionSummary[] }
  assert.deepEqual(sessions.sessions.map(session => session.sessionId), ['actions'])
})

test('Jarvis pairs, lists and revokes an authenticated device', { timeout: 10_000 }, async t => {
  const f = await fixture(t)
  const paired = await f.request('/devices/pair', { body: { deviceId: 'nas-home', name: 'Home NAS', platform: 'nas', ttlMs: 10_000 } })
  assert.equal(paired.status, 200)
  const ticket = await paired.json() as { ok: boolean; deviceId: string; pairingCode: string; expiresAt: number }
  assert.deepEqual(Object.keys(ticket).sort(), ['deviceId', 'expiresAt', 'ok', 'pairingCode'])
  assert.equal(ticket.ok, true)
  assert.equal(ticket.deviceId, 'nas-home')
  assert.equal(ticket.expiresAt, timestamp + 10_000)
  assert.match(ticket.pairingCode, /^[a-f0-9]{64}$/u)

  const frames: DeviceGatewayFrame[] = []
  const closed: (string | undefined)[] = []
  const capability = { name: 'disk_usage', description: 'Read disk usage', declaredRiskTier: 'L0_READ', readOnly: true } as const
  const hello = { type: 'auth_hello', deviceId: ticket.deviceId, token: ticket.pairingCode, version: '1.0',
    capabilities: [{ ...capability, parameters: { type: 'object' } }] } as const
  const transport = {
    send(frame: DeviceGatewayFrame) { frames.push(frame) },
    close(reason?: string) { closed.push(reason) },
  }
  const connected = await f.deviceGateway.authenticateConnection(hello, transport)
  assert.ok(connected.ok)

  const other = f.deviceGateway.issuePairingTicket({ deviceId: 'nas-other', name: 'Other NAS', platform: 'nas', ownerUserId: 'other-user' })
  assert.equal((await f.deviceGateway.authenticateConnection({ ...hello, deviceId: other.deviceId, token: other.token }, {
    send() {}, close() {},
  })).ok, true)
  const listed = await f.request('/devices')
  assert.equal(listed.status, 200)
  const result = await listed.json() as { available: boolean; devices: JarvisDeviceSummary[] }
  assert.deepEqual(result, { available: true, devices: [{ deviceId: ticket.deviceId, name: 'Home NAS', platform: 'nas', ownerUserId,
    version: '1.0', online: true, connectedAt: timestamp, lastHeartbeatAt: timestamp, lastSeenAt: timestamp, capabilities: [capability] }] })

  assert.equal((await f.request('/devices/nas-other/revoke', { body: {} })).status, 404)
  const revoked = await f.request('/devices/nas-home/revoke', { body: { reason: 'Owner revoked the device' } })
  assert.equal(revoked.status, 200)
  assert.deepEqual(await revoked.json(), { ok: true, deviceId: ticket.deviceId, revoked: true })
  assert.deepEqual(frames.map(frame => frame.type), ['auth_ok', 'revoke'])
  assert.deepEqual(closed, ['Owner revoked the device'])
  assert.equal((await f.deviceGateway.authenticateConnection({ ...hello, token: connected.sessionToken }, transport)).ok, false)
  assert.deepEqual(await (await f.request('/devices')).json(), { available: true, devices: [] })
})

test('Jarvis ingests and filters Owner events over HTTP', { timeout: 10_000 }, async t => {
  const f = await fixture(t)
  const input = { title: 'Backup finished', summary: 'NAS backup succeeded', dedupeKey: 'nas-backup-1', payload: { files: 12 } }
  const ingested = await f.request('/events/webhook/nas', { body: input })
  assert.equal(ingested.status, 200)
  const result = await ingested.json() as { ok: boolean; receipt: JarvisEventPublishReceipt }
  assert.equal(result.ok, true)
  assert.deepEqual(result.receipt.event, { ...input, id: 'event-1', source: 'nas', severity: 'info', category: 'webhook',
    trustDomain: 'owner', agentId, occurredAt: timestamp })
  assert.equal((await f.request('/events/webhook/nas', { body: { ...input, severity: 'warn', category: 'device_alert' } })).status, 200)
  const recent = await f.request('/events?category=webhook&severity=info&limit=1')
  assert.equal(recent.status, 200)
  assert.deepEqual(await recent.json(), { available: true, events: [result.receipt.event],
    stats: { published: 2, deduplicated: 0, deferred: 0, ruleErrors: 0 } })
  assert.equal((await f.request('/events?severity=urgent')).status, 400)
  assert.equal((await f.request('/events/webhook/nas', { body: { ...input, payload: [] } })).status, 400)
})

test('Jarvis requires authentication and terminates SSE on any credential-bearing frame', { timeout: 10_000 }, async t => {
  const submittedSecret = 'fixture-submitted-secret'
  let delta = consoleToken
  const f = await fixture(t, { modelProvider: {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: 'Safe prefix' }
      yield { type: 'text_delta', delta }
    },
  } })
  const unauthenticated = await f.request('/chat/stream', { body: { text: 'Hello' }, authenticated: false })
  assert.equal(unauthenticated.status, 401)
  assert.deepEqual(await unauthenticated.json(), { error: 'unauthorized' })

  for (const secret of [consoleToken, hostSecret, submittedSecret]) {
    delta = secret
    const response = await f.request('/chat/stream', { body: { text: 'Hello', metadata: { password: submittedSecret } } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
    const wire = await response.text()
    assert.match(wire, /event: text_delta\ndata: \{"type":"text_delta","delta":"Safe prefix"\}\n\n/u)
    assert.ok(wire.endsWith('event: error\ndata: {"error":"request_failed"}\n\n'))
    assert.ok(!wire.includes(secret))
    assert.ok(!wire.includes('event: turn_complete'))
  }
})

test('Jarvis cancels the kernel when the HTTP client aborts an active SSE stream', { timeout: 10_000 }, async t => {
  const client = new AbortController()
  const modelWaiting = new AbortController()
  const modelStopped = new AbortController()
  const f = await fixture(t, { modelProvider: {
    async *streamCompletion(_request, options) {
      const signal = options?.signal
      assert.ok(signal)
      try {
        yield { type: 'text_delta', delta: 'First chunk' }
        modelWaiting.abort()
        if (!signal.aborted) await once(signal, 'abort')
      } finally {
        if (signal.aborted) modelStopped.abort()
      }
    },
  } })
  const response = await f.request('/chat/stream', { body: { text: 'Keep streaming' }, signal: client.signal })
  const deadline = AbortSignal.timeout(4_000)
  for await (const event of readKernelEvents(response)) {
    if (event.type === 'text_delta') {
      if (!modelWaiting.signal.aborted) await once(modelWaiting.signal, 'abort', { signal: deadline })
      client.abort()
      break
    }
  }
  assert.equal(client.signal.aborted, true)
  if (!modelStopped.signal.aborted) await once(modelStopped.signal, 'abort', { signal: deadline })
  await f.app.close()
  assert.equal(f.app.server.listening, false)
})

test('The HTTP SSE boundary rejects invalid results and closes each opened iterator once', { timeout: 10_000 }, async t => {
  const closed: string[] = []
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  const f = await fixture(t, { extraServices: [{
    operation: 'jarvis.stream-fixture', path: '/api/jarvis/stream-fixture', method: 'GET', scope: 'global',
    async handle({ query }) {
      const scenario = query.scenario ?? 'valid'
      if (scenario === 'invalid-stream') return { kind: 'sse', stream: [] as unknown as AsyncIterable<AgentConsoleSseEvent> }
      const event = scenario === 'invalid-event' ? 'line\nbreak' : scenario === 'credential-event' ? consoleToken : undefined
      const data = scenario === 'invalid-data' ? cyclic as unknown as AgentConsoleJson : { sample: true }
      const stream = {
        [Symbol.asyncIterator]() {
          let sent = false
          return {
            async next() {
              if (sent) return { done: true, value: undefined } as const
              sent = true
              return { done: false, value: { ...(event === undefined ? {} : { event }), data } } as const
            },
            async return() {
              closed.push(scenario)
              return { done: true, value: undefined } as const
            },
          }
        },
      }
      return { kind: 'sse', status: scenario === 'invalid-status' ? 300 : 201, stream }
    },
  }] })
  for (const scenario of ['invalid-stream', 'invalid-status']) {
    const response = await f.request(`/stream-fixture?scenario=${scenario}`)
    assert.equal(response.status, 500)
    assert.deepEqual(await response.json(), { error: 'request_failed' })
  }
  const valid = await f.request('/stream-fixture')
  assert.equal(valid.status, 201)
  assert.equal(await valid.text(), 'data: {"sample":true}\n\n')
  for (const scenario of ['invalid-event', 'credential-event', 'invalid-data']) {
    const response = await f.request(`/stream-fixture?scenario=${scenario}`)
    assert.equal(response.status, 201)
    assert.equal(await response.text(), 'event: error\ndata: {"error":"request_failed"}\n\n')
  }
  assert.deepEqual(closed, ['valid', 'invalid-event', 'credential-event', 'invalid-data'])
})

test('Jarvis reports optional integrations as unavailable when they are omitted', { timeout: 10_000 }, async t => {
  const f = await fixture(t, { integrations: false })
  assert.deepEqual(await (await f.request('/devices')).json(), { available: false, devices: [] })
  assert.deepEqual(await (await f.request('/events')).json(), { available: false, events: [], stats: null })
  for (const route of ['/devices/pair', '/devices/nas-home/revoke', '/events/webhook/nas']) {
    const response = await f.request(route, { body: {} })
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { error: 'unavailable' })
  }
})
