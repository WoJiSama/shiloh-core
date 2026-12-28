import assert from 'node:assert/strict'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { createStandalonePhase9ConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsolePhase9.js'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createWorkspaceSessions } from '../../apps/server/bootstrap/standaloneWorkspaceSessions.js'
import { createStandaloneJarvisConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsoleJarvis.js'
import type { AgentConsoleAuthPort, AgentConsoleRequest, AgentConsoleContext, AgentConsoleJson, AgentConsoleService, AgentConsoleSseEvent } from '../../packages/core/contracts/agentConsole.js'
import type { KernelStreamEvent, KernelToolDefinition, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEvent, JarvisEventBus, JarvisEventPublishReceipt } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { JarvisApprovalItem, JarvisChatMessageDto, JarvisDeviceSummary, JarvisSessionSummary } from '../../packages/plugin-sdk/contracts/jarvisWeb.js'
import { WEB_CHAT_MAX_FILE_BYTES, WEB_CHAT_MAX_TEXT_CHARS } from '../../packages/plugin-sdk/contracts/jarvisWebAttachments.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createJarvisOwnerBridge } from '../../packages/core/control-plane/events/infrastructure/jarvisOwnerBridge.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createOpenAiStreamingProvider } from '../../packages/core/kernel/infrastructure/openaiStreamingProvider.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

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
  const workspaceSessions = createWorkspaceSessions(storage.database,{agentId,ownerUserId,tenantId:'tenant'},now,()=>true)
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
    services: [...createStandaloneJarvisConsoleServices({ agentId, ownerUserId, storage, kernel, now, workspaceSessions,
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
  const request = (pathname: string, { body, authenticated = true, signal, method }: {
    body?: Record<string, unknown>; authenticated?: boolean; signal?: AbortSignal; method?: string
  } = {}) => {
    const deadline = AbortSignal.timeout(5_000)
    return fetch(`http://127.0.0.1:${address.port}${api}${pathname}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { ...(authenticated ? { 'x-console-token': consoleToken } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
  }
  return { app, storage, deviceGateway, eventBus, request, workspaceSessions }
}

async function* readSseFrames(response: Response): AsyncGenerator<{ name: string; data: unknown }> {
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
        pending = pending.slice(end + 2)
        yield { name: frame[1]!, data: JSON.parse(frame[2]) as unknown }
      }
    }
    assert.equal(pending + decoder.decode(), '')
  } finally {
    reader.releaseLock()
  }
}

async function* readKernelEvents(response: Response): AsyncGenerator<KernelStreamEvent> {
  for await (const { name, data } of readSseFrames(response)) {
    const event = data as KernelStreamEvent
    assert.equal(event.type, name)
    yield event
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

  const clientTurnId = '61d21e46-7a95-11ee-b962-0242ac120002'
  const response = await f.request('/chat/stream', { body: { text: 'Hello Jarvis', clientTurnId, attachments: [{ kind: 'file', name: 'notes.txt' }] } })
  assert.equal(response.headers.get('cache-control'), 'no-store, no-transform')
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
  assert.deepEqual(data.messages.map(message => message.clientTurnId), [clientTurnId, clientTurnId])
  assert.deepEqual(data.messages[0]?.attachments, [{ kind: 'file', name: 'notes.txt', status: 'metadata_only' }])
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

test('Owner history pages through older sessions and messages with stable titles and sequence cursors', async t => {
  const f = await fixture(t)
  const write = (sessionId: string, text: string, role: 'user' | 'assistant' = 'user') => f.storage.working.appendMessage({
    scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: `web:${sessionId}` },
    role, senderId: ownerUserId, senderName: 'Web Owner', text, createdAt: timestamp,
  })
  for (let i = 0; i < 55; i++) await write(`saved-${String(i).padStart(2, '0')}`, `Initial topic ${i}`)
  for (let i = 1; i <= 125; i++) await write('long', `Long conversation #${i}`, i % 2 ? 'user' : 'assistant')
  const sessions = async (suffix: string) => (await (await f.request(`/sessions${suffix}`)).json()) as
    { sessions: JarvisSessionSummary[]; nextCursor: string | null }
  const first = await sessions('')
  assert.equal(first.sessions.length, 50)
  assert.ok(first.nextCursor)
  const second = await sessions(`?cursor=${encodeURIComponent(first.nextCursor)}`)
  assert.equal(second.sessions.length, 6)
  assert.equal(second.nextCursor, null)
  assert.equal(new Set([...first.sessions, ...second.sessions].map(row => row.sessionId)).size, 56)
  assert.equal(second.sessions.at(-1)?.title, 'Initial topic 54')
  assert.equal((await sessions('?q=topic+54')).sessions[0]?.sessionId, 'saved-54')
  const renamed = await f.request('/sessions/saved-54', { method: 'PUT', body: { title: 'Reading club' } })
  assert.equal(renamed.status, 200)
  assert.equal((await sessions('?q=Reading+club')).sessions[0]?.title, 'Reading club')
  assert.equal((await f.request('/sessions/nonexistent', { method: 'PUT', body: { title: 'Missing' } })).status, 404)

  const readMessages = async (query: string) => (await (await f.request(`/sessions/long/messages?${query}`)).json()) as {
    session: JarvisSessionSummary; messages: JarvisChatMessageDto[]; nextBeforeSeq: number | null; nextAfterSeq: number | null
  }
  const latest = await readMessages('limit=100')
  assert.equal(latest.session.title, 'Long conversation #1')
  assert.equal(latest.session.preview, 'Long conversation #125')
  assert.deepEqual(latest.messages.map(row => row.seq), Array.from({ length: 100 }, (_, i) => i + 26))
  assert.equal(latest.nextBeforeSeq, 26)
  const earlier = await readMessages(`beforeSeq=${latest.nextBeforeSeq}&limit=100`)
  assert.deepEqual(earlier.messages.map(row => row.seq), Array.from({ length: 25 }, (_, i) => i + 1))
  assert.equal(earlier.nextBeforeSeq, null)
  const increment = await readMessages('afterSeq=121&limit=2')
  assert.deepEqual(increment.messages.map(row => row.seq), [122, 123])
  assert.equal(increment.nextAfterSeq, 123)
  assert.deepEqual((await readMessages('afterSeq=123&limit=2')).messages.map(row => row.seq), [124, 125])
})

test('Web receives a scheduled reminder before external settlement and reconnect replays the same row’s receipt', { timeout: 10_000 }, async t => {
  const f = await fixture(t)
  const scope = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' } as const
  const controller = new AbortController()
  const external = new AbortController()
  const bridge = createJarvisOwnerBridge({
    storage: f.storage, agentId, ownerUserId, now: () => timestamp,
    async sendQqOwnerText() {
      if (!external.signal.aborted) await once(external.signal, 'abort')
      return false
    },
  })
  const { record } = await f.storage.commitments.create({
    agentId, trustDomain: 'owner', target: scope, createdBy: ownerUserId, kind: 'reminder', title: 'Submit notes',
    riskTier: 'L1_SAFE_WRITE', payloadJson: '{}', scheduleAt: timestamp, now: timestamp,
  })
  const messages = async (query = '') => (await (await f.request(`/sessions/default/messages${query}`)).json()) as {
    messages: JarvisChatMessageDto[]; revision: number
  }
  const stream = readSseFrames(await f.request('/sessions/default/messages/stream?afterRevision=0', { signal: controller.signal }))
  let outcome: ReturnType<typeof bridge.dispatchScheduledCommitment> | undefined
  try {
    assert.equal((await stream.next()).value?.name, 'messages_changed')
    outcome = bridge.dispatchScheduledCommitment(record)
    assert.equal((await stream.next()).value?.name, 'messages_changed')
    const pending = await messages('?afterSeq=0')
    assert.equal(pending.messages.length, 1)
    assert.equal(pending.messages[0]?.notification?.settled, false)
    assert.equal(pending.messages[0]?.notification?.kind, 'reminder')
    external.abort()
    assert.equal((await outcome).status, 'completed')
    const changed = await stream.next()
    assert.equal(changed.value?.name, 'messages_changed')
    const receipt = changed.value?.data as { lastSeq: number; changedMessages: JarvisChatMessageDto[] }
    assert.equal(receipt.lastSeq, 1)
    assert.equal(receipt.changedMessages[0]?.id, pending.messages[0]?.id)
    assert.deepEqual(receipt.changedMessages[0]?.notification?.failedChannels, ['qq_owner'])
    assert.deepEqual(receipt.changedMessages[0]?.notification?.deliveredChannels, [])

    const replay = readSseFrames(await f.request(`/sessions/default/messages/stream?afterRevision=${pending.revision}`, { signal: controller.signal }))
    try {
      const replayed = (await replay.next()).value?.data as typeof receipt
      assert.deepEqual(replayed.changedMessages, receipt.changedMessages)
    } finally {
      await replay.return(undefined)
    }
    await bridge.dispatchScheduledCommitment(record)
    assert.equal((await messages()).messages.length, 1)
  } finally {
    controller.abort()
    external.abort()
    await outcome
    await stream.return(undefined)
  }
})

test('Web attachment preflight and provider agree on text excerpts, unsupported files, image fallback and body limits', async t => {
  const payloads: { messages: { content: unknown }[] }[] = []
  const provider = createOpenAiStreamingProvider({
    endpointUrl: 'https://model.example.test/chat/completions',
    async fetch(_url, init) {
      payloads.push(JSON.parse(String(init?.body)))
      if (payloads.length === 1) return Response.json({ error: { code: 'invalid_image' } }, { status: 400 })
      return Response.json({ choices: [{ message: { content: 'I can summarize the text.' }, finish_reason: 'stop' }] })
    },
  })
  const f = await fixture(t, { modelProvider: provider })
  const files = [
    { kind: 'file', name: 'notes.txt', mime: 'text/plain', base64: Buffer.from(`BEGIN${'a'.repeat(WEB_CHAT_MAX_TEXT_CHARS)}END MARKER`).toString('base64') },
    { kind: 'file', name: 'report.pdf', mime: 'application/pdf', base64: Buffer.from('PDF CONTENT').toString('base64') },
    { kind: 'file', name: 'broken.txt', mime: 'text/plain', base64: '/w==' },
    { kind: 'image', name: 'photo.png', mime: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' },
  ]
  const requestBody = { text: 'Review these files', attachments: files }
  const response = await f.request('/chat/stream', { body: requestBody })
  const events = await response.text()
  assert.equal(response.status, 200)
  assert.match(events, /event: attachment_access/u)
  assert.match(events, /event: turn_complete/u)
  const wire = JSON.stringify(payloads.at(-1))
  assert.match(wire, /BEGINa/u)
  assert.match(wire, /report\.pdf/u)
  assert.doesNotMatch(wire, /END MARKER|PDF CONTENT/u)
  const stored = await f.storage.working.listRecentMessages({ trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' })
  assert.doesNotMatch(stored[0]?.attachmentsJson ?? '', /BEGIN|base64|PDF CONTENT|iVBOR/u)
  const history = await (await f.request('/sessions/default/messages')).json() as { messages: JarvisChatMessageDto[] }
  assert.deepEqual(history.messages[0]?.attachments?.map(({ status }) => status), ['excerpt', 'metadata_only', 'unreadable', 'unreadable'])
  assert.equal((await f.request('/chat/stream', { body: { ...requestBody, attachments: Array(9).fill(files[1]) } })).status, 400)
  const boundary = { kind: 'file', name: 'limit.txt', base64: Buffer.alloc(WEB_CHAT_MAX_FILE_BYTES).toString('base64') }
  assert.equal((await f.request('/chat/stream', { body: { ...requestBody, attachments: [boundary] } })).status, 413)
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
  const change=(body:AgentConsoleJson)=>f.workspaceSessions.services[1]!.handle!({body} as AgentConsoleRequest,
    {ensureCurrent(){}} as AgentConsoleContext)
  await change({action:'role',name:'Review'})
  const personaId=String(f.workspaceSessions.list().roles[0]!.personaId)
  for (const title of ['One','Two']) await change({action:'session',title,personaId})
  const [a,b]=f.workspaceSessions.list().sessions
  const selectors=(sessionId:string)=>'?'+new URLSearchParams({personaId,sessionId})
  const response=await f.request('/chat/stream',{body:{sessionId:String(a!.sessionId),personaId,revision:1,text:'Review'}})
  assert.equal(response.status,200)
  let id:string|undefined
  for await(const event of readKernelEvents(response)) if(event.type==='approval_required')id=event.commitmentId
  assert.ok(id)
  const item=await (await f.request('/approvals'+selectors(String(a!.sessionId)))).json() as typeof pending
  assert.deepEqual(item.approvals.map(entry=>entry.id),[id])
  assert.deepEqual(await (await f.request('/approvals'+selectors(String(b!.sessionId)))).json(),{approvals:[]})
  assert.equal((await f.request('/approvals/'+id+'/approve'+selectors(String(b!.sessionId)),{body:{}})).status,404)
  assert.equal((await f.request('/approvals/'+id+'/reject'+selectors(String(a!.sessionId)),{body:{}})).status,200)
  assert.equal(executions,1)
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

test('inner-life HTTP endpoints require a current authenticated principal and accept only an empty wake request', async t => {
  const storage = createSqliteUnifiedStorage()
  const living = storage.living!
  const extraServices = createStandalonePhase9ConsoleServices({
    livingMemory: living, agentId, allowsText: text => !text.includes(hostSecret),
    async tickInnerLife(signal, isCurrent) {
      signal.throwIfAborted()
      assert.equal(isCurrent(), true)
      await living.updateInnerState(agentId, timestamp, state => ({
        ...state, currentActivity: '在看书', currentThought: hostSecret, deferredThought: '未发送的文字',
      }))
    },
  })
  try {
    const { request } = await fixture(t, { extraServices })
    const path = '/inner-life'
    const tick = path + '/tick'
    assert.equal((await request(path, { authenticated: false })).status, 401)
    assert.equal((await request(tick, { authenticated: false, method: 'POST' })).status, 401)
    assert.equal((await request(tick, { body: { action: 'publish_qzone' } })).status, 400)
    assert.deepEqual(await (await request(path)).json(), { state: null })
    const wake = await request(tick, { method: 'POST' })
    assert.equal(wake.status, 200)
    const content = await wake.text()
    assert.ok(!content.includes(hostSecret) && !content.includes('未发送的文字'))
    assert.equal(JSON.parse(content).state.currentActivity, '在看书')
    assert.deepEqual(await (await request(path)).json(), JSON.parse(content))
  } finally {
    await storage.close()
  }
})
