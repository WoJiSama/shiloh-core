import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { createPlatformConversation } from '../../apps/server/bootstrap/platformConversation.js'
import { modelSecretSuffix, readModelChatStream } from '../../apps/server/bootstrap/platformModelStream.js'
import { modelBudgetWindow, openPlatformModels, type PlatformModelMessage } from '../../apps/server/bootstrap/platformModels.js'
import { nextStandaloneConfigDatabaseContent, writeStandaloneConfigDatabase } from '../../apps/server/bootstrap/standaloneAgentConfigDatabase.js'
import { initializeStandardHost, openStandardHost, readStandardConfig } from '../../apps/server/bootstrap/standaloneStandardHost.js'
import { ChannelNodeRegistry, channelSignature } from '../../packages/core/control-plane/channels/infrastructure/channelNodeRegistry.js'
import { createRemoteChannelAdapter } from '../../packages/core/control-plane/channels/infrastructure/remoteChannelAdapter.js'
import { AccountRouteError, AsyncAccountControlPlane } from '../../packages/core/storage-sql/accounts/infrastructure/accountControlPlane.js'
import { AccountPoolRepository, AccountRepository } from '../../packages/core/storage-sql/accounts/infrastructure/accounts.js'
import { createSqlMemoryStorage } from '../../packages/core/storage-sql/memory/infrastructure/memory.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { PlatformAuthority, ScopedDocuments } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const scope = { tenantId: 'tenant', ownerUserId: 'owner', actorUserId: 'owner' }
const reply = (content: string) => ({ choices: [{ message: { content } }] })
const modelKey = 'fixture-shared-provider-credential'

test('streaming never publishes the prefix of a provider credential split across frames', async () => {
  const result = new Response([
    { choices: [{ delta: { content: 'Safe text ' + modelKey.slice(0, 14) } }] },
    { choices: [{ delta: { content: modelKey.slice(14) } }] },
  ].map(frame => 'data: ' + JSON.stringify(frame) + '\r\n\r\n').join('') + 'data: [DONE]\r\n\r\n')
  const published: string[] = []
  await assert.rejects(readModelChatStream(result, {
    allowsText: value => !value.includes(modelKey),
    heldSuffix: value => modelSecretSuffix(value, [modelKey]),
    publish: value => { published.push(value) },
  }), /Invalid model stream/u)
  assert.deepEqual(published, ['Safe text '])
})

test('daily ledgers roll over on a running host without moving reservations that settle late', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const budgets = new AccountRepository(db)
  let at = Date.UTC(2026, 10, 25, 23, 59, 59)
  const now = () => at
  const accounts = new AsyncAccountControlPlane(new AccountPoolRepository(db), budgets, { now })
  const signal = new AbortController().signal
  await budgets.configureBudget(scope, 'platform-model-calls', 2)
  await budgets.configureBudget(scope, 'platform-personal-model-calls', 3)
  await budgets.reserve(scope, { budgetId: 'platform-model-calls', reservationId: 'legacy-held', amount: 1,
    nowMs: at - 1_000, model: 'fixture', accountId: 'legacy' })
  assert.equal(await budgets.dispatch(scope, 'legacy-held'), true)

  let release!: (response: Response) => void
  let started!: () => void
  const pending = new Promise<Response>(resolve => { release = resolve })
  const dispatched = new Promise<void>(resolve => { started = resolve })
  let calls = 0
  const models = await openPlatformModels({ db, scope, publicScope: scope, accounts, dataDir: process.cwd(),
    instance: 'fixture', signal, now, env: { SHILOH_MODEL_FIXTURE_KEY: modelKey },
    host: { model: { name: 'fixture', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'SHILOH_MODEL_FIXTURE_KEY' } },
    fetch: async () => {
      if (++calls === 1) { started(); return pending }
      return Response.json(reply('next day'))
    },
  })
  const before = modelBudgetWindow(at)
  const outstanding = models.chat('held just before midnight', signal)
  await dispatched
  assert.deepEqual((await models.dailyBudgets()).public, { limit: 2, used: 0, held: 1, remaining: 1 })
  assert.equal(await models.chat('second call before midnight', signal), 'next day')
  await assert.rejects(models.chat('over budget', signal), /budget_exhausted/u)
  assert.equal((await models.dailyBudgets()).publicRemaining, 0)
  assert.equal(calls, 2)
  at = before.resetsAt
  assert.deepEqual(await models.dailyBudgets(), { startsAt: at, resetsAt: at + 86_400_000,
    public: { limit: 2, used: 0, held: 0, remaining: 2 }, personal: { limit: 3, used: 0, held: 0, remaining: 3 }, publicRemaining: 2 })
  assert.equal(await models.chat('after midnight', signal), 'next day')
  release(Response.json(reply('late reply')))
  assert.equal(await outstanding, 'late reply')
  assert.deepEqual(await budgets.budget(scope, before.publicId), { limit: 2, used: 2, held: 0 })
  assert.deepEqual(await budgets.budget(scope, before.personalId), { limit: 3, used: 2, held: 0 })
  assert.deepEqual(await budgets.budget(scope, modelBudgetWindow(at).publicId), { limit: 2, used: 1, held: 0 })
  assert.deepEqual(await budgets.budget(scope, 'platform-model-calls'), { limit: 2, used: 0, held: 1 })
  await budgets.settle(scope, 'legacy-held', { kind: 'refunded', proof: 'not_billed', nowMs: at })
  assert.deepEqual(await budgets.budget(scope, 'platform-model-calls'), { limit: 2, used: 0, held: 0 })
})

async function httpFixture(t: TestContext, stream?: (response: ServerResponse, request: { stream?: boolean }, count: number) => void) {
  const prompts: PlatformModelMessage[][] = []
  let responseStatus = 200
  const provider = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString())
    prompts.push(body.messages)
    if (stream) return stream(response, body, prompts.length)
    response.writeHead(responseStatus, { 'content-type': 'application/json' })
    response.end(JSON.stringify(responseStatus === 200 ? reply('answer ' + prompts.length) : { error: 'provider rejection' }))
  })
  t.after(() => new Promise<void>(resolve => provider.close(() => resolve())))
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const dir = await mkdtemp(path.join(process.env.SHILOH_TEST_PRIVATE_ROOT ?? process.cwd(), '.hespera-chat-budget-'))
  let host: Awaited<ReturnType<typeof openStandardHost>> | undefined
  t.after(async () => {
    try { await host?.close() }
    finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }) }
  })
  const file = path.join(dir, 'config', 'agent-config.sqlite')
  const env = { SHILOH_MODEL_FIXTURE_KEY: modelKey, SHILOH_MODEL_CALL_BUDGET: '3', SHILOH_PERSONAL_MODEL_CALL_BUDGET: '2' }
  initializeStandardHost(file)
  const { sourceSnapshot: { sources } } = readStandardConfig(file, env)
  const configDb = new DatabaseSync(file)
  try {
    writeStandaloneConfigDatabase(configDb, nextStandaloneConfigDatabaseContent({ ...sources, host: JSON.stringify({
      ...JSON.parse(sources.host), model: { name: 'fixture', baseUrl: 'http://127.0.0.1:' + (provider.address() as AddressInfo).port + '/v1',
        apiKeyEnv: 'SHILOH_MODEL_FIXTURE_KEY' },
    }) }))
  } finally { configDb.close() }
  const config = readStandardConfig(file, env)
  host = await openStandardHost({ ...config, console: { ...config.console, port: 0 } },
    { signal: new AbortController().signal, onLost: () => assert.fail('host lost lease') })
  const origin = 'http://127.0.0.1:' + host.address!.port
  const request = (route: string, cookie: string, body?: object) => fetch(origin + '/api/' + route, {
    headers: { cookie, origin, 'content-type': 'application/json' }, signal: AbortSignal.timeout(12000),
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
  async function json(route: string, cookie: string, body?: object, status = 200) {
    const response = await request(route, cookie, body)
    const payload = await response.json()
    assert.equal(response.status, status, JSON.stringify({ route, payload }))
    return payload
  }
  async function login(action: string, username: string, password: string) {
    const response = await request('auth/' + action, '', { username, password })
    assert.equal(response.status, 200)
    await response.json()
    return response.headers.get('set-cookie')!.split(';')[0]!
  }
  const owner = await login('setup', 'Owner', randomUUID())
  return { request, json, login, owner, prompts, status: (value: number) => { responseStatus = value } }
}

test('workspace roles use the chat persona library and both pages continue the same session after a switch', { timeout: 30000 }, async t => {
  const { request, json, login, owner, prompts } = await httpFixture(t)
  const empty = await json('workspace-sessions', owner)
  assert.deepEqual(empty.roles, [{ personaId: 'default', name: 'Hespera' }])
  const { roles } = await json('workspace-sessions', owner, { action: 'role', name: 'Research reviewer' })
  const personaId = roles.find((role: { name: string }) => role.name === 'Research reviewer').personaId
  await json('workspace-sessions', owner, { action: 'role', name: 'research reviewer' }, 409)
  const catalog = await json('jarvis/personas', owner)
  assert.ok(catalog.personas.some((row: { id: string }) => row.id === personaId))
  const { sessions: [session] } = await json('workspace-sessions', owner, { action: 'session', personaId, title: 'Review notes' })
  const sessionId = session.sessionId
  const historyRoute = 'jarvis/sessions/' + sessionId + '/messages'
  const emptyHistory = await json(historyRoute, owner)
  assert.equal(emptyHistory.personaId, personaId)
  assert.equal(emptyHistory.bindingRevision, 1)
  const page = await json('jarvis/sessions?q=Review', owner)
  assert.equal(page.sessions[0].sessionId, sessionId)
  assert.equal(page.sessions[0].bindingRevision, 1)
  const initial = await request('jarvis/chat/stream', owner, { sessionId, personaId, revision: 1, text: 'Remember the notes' })
  assert.match(await initial.text(), /event: turn_complete/u)
  assert.match(prompts[0]![0]!.content, /Research reviewer/u)
  const changed = await json('workspace-sessions', owner, { action: 'bind', sessionId, personaId: 'default', revision: 1 })
  assert.equal(changed.sessions[0].sessionId, sessionId)
  assert.equal(changed.sessions[0].revision, 2)
  await json('workspace-sessions', owner, { action: 'bind', sessionId, personaId, revision: 1 }, 409)
  const next = await request('jarvis/chat/stream', owner, { sessionId, personaId: 'default', revision: 2, text: 'What were the notes?' })
  assert.match(await next.text(), /event: turn_complete/u)
  assert.match(prompts[1]![0]!.content, /Hespera/u)
  assert.ok(prompts[1]!.some(row => row.content === 'Remember the notes'))
  const history = await json(historyRoute, owner)
  assert.equal(history.bindingRevision, 2)
  assert.equal(history.personaId, 'default')
  assert.deepEqual(history.messages.map((row: { text: string }) => row.text), ['Remember the notes', 'answer 1', 'What were the notes?', 'answer 2'])
  const error = await request('jarvis/chat/stream', owner, { sessionId, personaId: 'default', revision: 2, text: 'Third question' })
  const frame = await error.text()
  assert.match(frame, /event: error/u)
  assert.match(frame, /"code":"budget_exhausted"/u)
  assert.match(frame, /daily model call budget/u)
  assert.equal(prompts.length, 2)
  const accountPool = await json('account-pool', owner)
  const platformPool = await json('platform/accounts', owner)
  assert.deepEqual(accountPool.dailyBudgets, platformPool.dailyBudgets)
  assert.deepEqual(accountPool.dailyBudgets.public, { limit: 3, used: 2, held: 0, remaining: 1 })
  assert.deepEqual(accountPool.dailyBudgets.personal, { limit: 2, used: 2, held: 0, remaining: 0 })
  assert.equal(accountPool.dailyBudgets.publicRemaining, 0)
  const password = randomUUID()
  await json('platform/users', owner, { action: 'create', username: 'Member', password })
  const member = await login('login', 'Member', password)
  await json('workspace-sessions', member, { action: 'role', name: 'Member role' }, 403)
  await json('workspace-sessions', member, { action: 'bind', sessionId, personaId, revision: 0 }, 404)
})

test('provider rejections produce terminal SSE errors during cooldown and after keys are disabled', { timeout: 30000 }, async t => {
  const { request, json, owner, status } = await httpFixture(t)
  const { keys: [key] } = await json('platform/accounts', owner)
  const changeKey = (action: 'enable' | 'disable') => json('platform/accounts', owner, { action, channelId: key.channelId, keyId: key.keyId })
  async function expectError(code: string) {
    const response = await request('jarvis/chat/stream', owner, { text: 'A question' })
    assert.equal(response.status, 200)
    assert.match(await response.text(), new RegExp('event: error\\ndata:.*"code":"' + code + '"', 'u'))
  }
  status(429)
  await expectError('rate_limited')
  await expectError('rate_limited')
  await changeKey('enable')
  status(401)
  await expectError('unauthorized')
  await expectError('unauthorized')
  await changeKey('disable')
  await expectError('no_model')
})

test('standard chat emits upstream OpenAI and Anthropic deltas before completion and keeps ambiguous usage status-only', { timeout: 30000 }, async t => {
  let finish: (() => void) | undefined
  let seenPrefix = false
  const { request, json, owner, prompts } = await httpFixture(t, (response, body, count) => {
    assert.equal(body.stream, true)
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    if (count === 1) {
      const first = Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"第一段"}}]}\r\n\r\n')
      const split = first.indexOf(Buffer.from('第')) + 1
      response.write(first.subarray(0, split))
      response.write(first.subarray(split))
      finish = () => response.end('data: {"choices":[{"index":0,"delta":{"content":"后续"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    } else {
      response.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"partial response"}}\n\n')
      finish = () => response.end('event: error\ndata: {"type":"error","error":{"message":"internal details"}}\n\n')
    }
  })
  const capabilities = await json('jarvis/workspace', owner)
  assert.deepEqual(capabilities, { attachmentProfile: 'standard', builtInTools: [],
    approvals: { list: true, decide: false, createInChat: false }, reminders: { list: true, createInChat: false }, turnStatus: true })
  async function stream(clientTurnId: string, expected: string) {
    const response = await request('jarvis/chat/stream', owner, { text: 'A question ' + clientTurnId, clientTurnId })
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let frames = ''
    try {
      while (!frames.includes('event: text_delta')) {
        const result = await reader.read()
        assert.equal(result.done, false)
        frames += decoder.decode(result.value, { stream: true })
      }
      assert.match(frames, new RegExp(expected, 'u'))
      assert.doesNotMatch(frames, /turn_complete/u)
      seenPrefix = true
      const status = await json('jarvis/sessions/default/turns/' + clientTurnId, owner)
      assert.equal(status.state, 'inflight')
      assert.ok(status.leaseExpiresAt > status.updatedAt)
    } finally { finish?.() }
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      frames += decoder.decode(result.value, { stream: true })
    }
    return frames
  }
  assert.match(await stream('first', '第一段'), /"replyText":"第一段后续"/u)
  assert.equal((await json('jarvis/sessions/default/turns/first', owner)).state, 'complete')
  const partial = await stream('ambiguous', 'partial response')
  assert.match(partial, /"code":"turn_unknown"/u)
  assert.doesNotMatch(partial, /turn_complete|internal details/u)
  assert.ok(seenPrefix)
  const status = await json('jarvis/sessions/default/turns/ambiguous', owner)
  assert.equal(status.state, 'unknown')
  assert.equal(status.retryable, false)
  assert.equal(status.errorCode, 'turn_unknown')
  const duplicate = await request('jarvis/chat/stream', owner, { text: 'A question ambiguous', clientTurnId: 'ambiguous' })
  assert.match(await duplicate.text(), /turn_unknown/u)
  assert.equal(prompts.length, 2)
  assert.deepEqual((await json('account-pool', owner)).dailyBudgets.personal, { limit: 2, used: 1, held: 1, remaining: 0 })
})

test('known failures can retry the same web turn with a 6,000-character UTF-8 attachment and JSON fallback', { timeout: 30000 }, async t => {
  const { request, json, owner, prompts, status } = await httpFixture(t)
  const { keys: [key] } = await json('platform/accounts', owner)
  const content = '中文'.repeat(3_000)
  const input = { text: 'Summarize the file', clientTurnId: 'file-turn', attachments: [
    { kind: 'file', name: '资料.md', mime: 'text/markdown', base64: Buffer.from(content, 'utf-8').toString('base64') },
  ] }
  status(401)
  const first = await request('jarvis/chat/stream', owner, input)
  assert.equal(first.status, 200)
  assert.match(await first.text(), /"code":"unauthorized"/u)
  const failed = await json('jarvis/sessions/default/turns/file-turn', owner)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.retryable, true)
  assert.equal(failed.errorCode, 'unauthorized')
  await json('platform/accounts', owner, { action: 'enable', channelId: key.channelId, keyId: key.keyId })
  status(200)
  const again = await request('jarvis/chat/stream', owner, input)
  assert.match(await again.text(), /"replyText":"answer 2"/u)
  assert.ok(prompts[1]!.at(-1)!.content.includes(content))
  const replay = await request('jarvis/chat/stream', owner, input)
  assert.match(await replay.text(), /"replyText":"answer 2"/u)
  assert.equal(prompts.length, 2)
  const history = await json('jarvis/sessions/default/messages', owner)
  assert.deepEqual(history.messages.map((item: { role: string }) => item.role), ['user', 'assistant'])
  assert.deepEqual(history.messages[0].attachments, [{ kind: 'file', name: '资料.md', mime: 'text/plain',
    sizeBytes: 18_000, status: 'full_text' }])
})

test('an explicit stream rejection allows one unbilled fallback while an ordinary provider error does not', { timeout: 30000 }, async t => {
  const modes: (boolean | undefined)[] = []
  const { request, json, owner } = await httpFixture(t, (response, body, count) => {
    modes.push(body.stream)
    response.writeHead(count === 2 ? 200 : 400, { 'content-type': 'application/json' })
    response.end(JSON.stringify(count === 1 ? { error: { code: 'unsupported_parameter', param: 'stream' } }
      : count === 2 ? reply('nonstream reply') : { error: { code: 'bad_request', message: 'Unable to start this request' } }))
  })
  const first = await request('jarvis/chat/stream', owner, { text: 'Fallback question', clientTurnId: 'fallback' })
  assert.match(await first.text(), /"replyText":"nonstream reply"/u)
  const failed = await request('jarvis/chat/stream', owner, { text: 'Different question', clientTurnId: 'failed' })
  assert.match(await failed.text(), /"code":"provider_rejected"/u)
  assert.deepEqual(modes, [true, false, true])
  assert.deepEqual((await json('account-pool', owner)).dailyBudgets.personal, { limit: 2, used: 1, held: 0, remaining: 1 })
})

test('a cancelled or expired web preparation can retry, and a superseded attempt cannot dispatch', { timeout: 10000 }, async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, { ...scope, agentId: 'agent' })
  await auth.bootstrap()
  const memory = createSqlMemoryStorage(db, auth.scope)
  const cancelled = new AbortController()
  const owner = await auth.authenticatedOwner('console', 'owner', new AbortController().signal)
  const firstOwner = await auth.authenticatedOwner('console', 'owner', cancelled.signal)
  let clock = Date.now()
  let calls = 0
  let pause: Promise<void> | undefined
  let started: (() => void) | undefined
  let release!: () => void
  function pausePreparation() {
    const start = new Promise<void>(resolve => { started = resolve })
    pause = new Promise<void>(resolve => { release = resolve })
    return start
  }
  const conversation = createPlatformConversation({ db, auth, memory, host: {}, now: () => clock,
    models: { allowsText: () => true, async chat() { return 'reply ' + ++calls }, async ownerQueryEmbedding() {
      const waiting = pause
      pause = undefined
      started?.()
      started = undefined
      await waiting
      return undefined
    } } })
  const first = { id: 'default', turnId: 'cancelled', text: 'cancel during preparation' }
  const cancellationStarted = pausePreparation()
  const firstReply = conversation.replyWeb(firstOwner, first, 'Owner')
  await cancellationStarted
  cancelled.abort()
  release()
  await assert.rejects(firstReply, { code: 'turn_cancelled' })
  assert.equal((await conversation.turnStatus(owner, first.id, first.turnId)).state, 'cancelled')
  assert.equal(await conversation.replyWeb(owner, first, 'Owner'), 'reply 1')
  const second = { id: 'default', turnId: 'elapsed', text: 'lease expired during preparation' }
  const expirationStarted = pausePreparation()
  const secondReply = conversation.replyWeb(owner, second, 'Owner')
  await expirationStarted
  await assert.rejects(conversation.replyWeb(owner, second, 'Owner'), { code: 'turn_inflight' })
  clock += 91_000
  assert.equal((await conversation.turnStatus(owner, second.id, second.turnId)).retryable, true)
  try { assert.equal(await conversation.replyWeb(owner, second, 'Owner'), 'reply 2') } finally { release() }
  await assert.rejects(secondReply, { code: 'turn_lease_expired' })
  assert.equal((await conversation.turnStatus(owner, second.id, second.turnId)).state, 'complete')
  const history = await conversation.history('default', { limit: 10 })
  assert.deepEqual(history.messages.map(message => message.text), [first.text, 'reply 1', second.text, 'reply 2'])
})

test('external delivery can retry after context retrieval and provider rejections without duplicating its user message', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const signal = new AbortController().signal
  const auth = new PlatformAuthority(db, { ...scope, agentId: 'agent' })
  await auth.bootstrap()
  const channel = await auth.authenticatedOwner('channel', 'sender', signal)
  const budgets = new AccountRepository(db)
  let now = Date.UTC(2026, 10, 26)
  const clock = () => now
  const accounts = new AsyncAccountControlPlane(new AccountPoolRepository(db), budgets, { now: clock })
  let calls = 0
  const models = await openPlatformModels({ db, scope, accounts, dataDir: process.cwd(), instance: 'fixture', now: clock,
    env: { SHILOH_MODEL_FIXTURE_KEY: modelKey }, signal,
    host: { model: { name: 'fixture', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'SHILOH_MODEL_FIXTURE_KEY' } },
    fetch: async (_request, init) => {
      calls++
      assert.equal(JSON.parse(String(init?.body)).messages.filter((row: PlatformModelMessage) => row.role === 'user').length, 1)
      return calls === 1 ? Response.json({}, { status: 429 }) : Response.json(reply('recovered'))
    },
  })
  const memory = createSqlMemoryStorage(db, auth.scope)
  let searchFails = true
  const conversation = createPlatformConversation({ db, auth, memory: {
    ...memory,
    longTerm: { ...memory.longTerm, hybridSearch(input) {
      if (searchFails) throw new Error('Context retrieval failed before dispatch')
      return memory.longTerm.hybridSearch(input)
    } },
  }, models, host: {}, now: clock })
  const origin = { nodeId: 'device', messageId: 'message', address: { kind: 'direct', accountId: 'account', conversationId: 'sender' } } as const
  await assert.rejects(conversation.replyExternal('External request', channel, origin), /Context retrieval failed/u)
  assert.equal(calls, 0)
  searchFails = false
  await assert.rejects(conversation.replyExternal('External request', channel, origin), /provider_rejected/u)
  now += 61_000
  assert.equal(await conversation.replyExternal('External request', channel, origin), 'recovered')
  assert.equal(await conversation.replyExternal('External request', channel, origin), 'recovered')
  assert.equal(calls, 2)
  const [session] = await memory.working.listSessions!({ agentId: auth.agentId, ownerUserId: scope.ownerUserId, trustDomain: 'owner', scopeKind: 'private' })
  assert.deepEqual((await memory.working.listRecentMessages(session!.scope)).map(row => row.text), ['External request', 'recovered'])
})

test('channel lease takeover fences a stale context loader before model dispatch and reports ambiguous usage', {timeout: 10000}, async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, { ...scope, agentId: 'agent' })
  await auth.bootstrap()
  const memory = createSqlMemoryStorage(db, auth.scope)
  const signal = new AbortController().signal
  let clock = Date.now(), calls = 0, sends = 0, searches = 0
  const now = () => clock
  let started!: () => void, release!: () => void
  const startedSearch = new Promise<void>(resolve => { started = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  const conversation = createPlatformConversation({ db, auth, host: {}, now, memory: {
    ...memory, longTerm: { ...memory.longTerm, async hybridSearch(input) {
      if (++searches === 1) { started(); await blocked }
      return memory.longTerm.hybridSearch(input)
    } },
  }, models: { allowsText: () => true, async chat() {
    if (++calls === 1) return 'one answer'
    throw new AccountRouteError('provider_usage_unknown')
  } } })
  const notices: string[] = []
  const registry = new ChannelNodeRegistry(db, auth.scope, {
    authorize: (id, abort) => auth.authenticatedOwner('channel', id, abort),
    handleMessage: (text, actor, origin) => conversation.replyExternal(text, actor, origin),
    async handleCommand() { assert.fail('unexpected command') },
    async applyApproval() { return false },
    async webApprovalUrl() { return '' },
    async deliveryProblem(_node, _event, reason) { notices.push(reason) },
  }, now)
  t.after(() => registry.close())
  const nodeId = 'channel', signingKey = Buffer.alloc(32, 1), senderId = 'sender'
  const address = { kind: 'direct', accountId: 'account', conversationId: senderId } as const
  const adapter = createRemoteChannelAdapter({ nodeId, signingKey, now, endpoint: 'http://127.0.0.1/send',
    fetch: async () => Response.json({ status: 'sent', messageId: String(++sends) }) })
  await registry.register({ nodeId, signingKey, owner: { senderId, address }, adapter })
  function receive(messageId: string) {
    const raw = Buffer.from(JSON.stringify({ kind: 'message', address, senderId, messageId, text: 'Continue' }))
    const timestamp = String(clock)
    return registry.receive(nodeId, { timestamp, signature: channelSignature(signingKey, 'inbound', nodeId, timestamp, raw) }, raw, signal)
  }
  const stale = receive('first')
  await startedSearch
  clock += 80_000
  try { assert.deepEqual(await receive('first'), { kind: 'message' }) } finally { release() }
  await assert.rejects(stale, { reason: 'busy' })
  assert.deepEqual(await receive('first'), { kind: 'duplicate' })
  assert.equal(calls, 1)
  assert.equal(sends, 1)
  assert.deepEqual(notices, [])
  await assert.rejects(receive('second'), { reason: 'uncertain' })
  clock += 80_000
  await assert.rejects(receive('second'), { reason: 'uncertain' })
  assert.deepEqual(notices, ['uncertain'])
  assert.equal(calls, 2)
  assert.equal(sends, 1)
})

test('switching a pre-existing workspace role keeps its legacy scoped history', async t => {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, { ...scope, agentId: 'agent' })
  await auth.bootstrap()
  const actor = await auth.authenticatedOwner('console', 'owner', new AbortController().signal)
  const memory = createSqlMemoryStorage(db, auth.scope)
  const documents = new ScopedDocuments(db, auth.scope)
  const id = 'ws-old'
  const legacy = { trustDomain: 'owner', ownerUserId: scope.ownerUserId, agentId: auth.agentId, scopeKind: 'owner', scopeId: 'work:review:' + id } as const
  await documents.save('conversation_role', id, { personaId: 'review', revision: 1, title: 'Old review' }, 0)
  await memory.working.appendMessage({ scope: legacy, senderId: 'owner', senderName: 'Owner', role: 'user', text: 'Old review notes', createdAt: 100 })
  const conversation = createPlatformConversation({ db, auth, memory, models: { allowsText: () => true, chat: async () => 'Reply' },
    host: {}, personas: { personas: [{ id: 'review', name: 'Review' }] } })
  await conversation.bind(id, 'default', 1, actor)
  const result = await conversation.list({ limit: 1, search: 'Old review notes' })
  assert.equal(result.sessions[0]?.sessionId, id)
  assert.equal(result.sessions[0]?.personaId, 'default')
  const page = await conversation.history(id, { limit: 1 })
  assert.equal(page.bindingRevision, 2)
  assert.equal(page.messages[0]?.text, 'Old review notes')
  assert.deepEqual(await conversation.memoryScope(id), legacy)
})
