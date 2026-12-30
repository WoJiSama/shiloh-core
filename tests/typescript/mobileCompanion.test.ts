import assert from 'node:assert/strict'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandalonePhase4ConsoleServices, type Phase4ConsoleServicePorts } from '../../apps/server/bootstrap/standaloneAgentConsolePhase4.js'
import type { AgentConsoleAuthPort } from '../../packages/core/contracts/agentConsole.js'
import type { MobilePushPayload } from '../../packages/plugin-sdk/contracts/mobileCompanion.js'
import type { VoiceSessionController, VoiceSessionEvent, VoiceTurnInput } from '../../packages/plugin-sdk/contracts/voiceSession.js'
import { validateMobilePushPayload } from '../../packages/core/control-plane/mobile/domain/mobilePolicy.js'
import { createMobilePushRouter, createWebhookPushProvider } from '../../packages/core/control-plane/mobile/infrastructure/mobilePushRouter.js'

const device = { deviceId: 'phone-01', name: 'Phone', platform: 'ios', ownerUserId: 'owner-01' } as const
const agentId = 'shiloh'
const timestamp = Date.UTC(2026, 11, 3, 23, 30)
const now = () => timestamp
const push: MobilePushPayload = { title: 'Server health', body: 'Check the server.', severity: 'info' }

test('mobile push payload validation bounds text and accepts only supported deep links', () => {
  for (const deepLink of ['/mobile/zones', 'https://jarvis.example.test/zones', 'jarvis://mobile/zones']) {
    assert.equal(validateMobilePushPayload({ ...push, deepLink }).deepLink, deepLink)
  }
  for (const deepLink of ['javascript:alert(1)', 'data:text/html,hello', 'http://example.test', '//example.test', '/\\example.test', '/zones\n']) {
    assert.throws(() => validateMobilePushPayload({ ...push, deepLink }), TypeError)
  }
  for (const fields of [{ title: '' }, { title: 'a'.repeat(161) }, { body: '' }, { body: 'a'.repeat(2001) }, { dedupeKey: '' }]) {
    assert.throws(() => validateMobilePushPayload({ ...push, ...fields }), TypeError)
  }
})

test('mobile pushes defer for quiet hours, deduplicate, and escalate immediately to critical on every working channel', async () => {
  let currentTime = timestamp
  const deferred: { payload: MobilePushPayload; wakeAt: number }[] = []
  const delivered: MobilePushPayload[] = []
  const router = createMobilePushRouter({
    now: () => currentTime,
    quietHours: { sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 0 },
    onDeferred: (payload, wakeAt) => { deferred.push({ payload, wakeAt }) },
    providers: [
      { channel: 'apns', targetId: 'offline', async send() { throw new Error('provider-private-error') } },
      { channel: 'fcm', targetId: 'denied', async send() { return { ok: false, error: 'Denied' } } },
      { channel: 'ntfy', targetId: 'phone', async send(payload) { delivered.push(payload); return { ok: true } } },
    ],
  })
  const info = { ...push, dedupeKey: 'health' }
  const warn = { ...push, severity: 'warn', dedupeKey: 'warning' } as const
  for (const payload of [info, warn]) {
    const receipts = await router.send(payload)
    assert.equal(receipts.length, 3)
    assert.ok(receipts.every(receipt => !receipt.delivered && receipt.deferredForQuietHours))
  }
  const wakeAt = Date.UTC(2026, 11, 4, 7)
  assert.deepEqual(deferred, [{ payload: info, wakeAt }, { payload: warn, wakeAt }])
  assert.deepEqual(delivered, [])
  assert.ok((await router.send({ ...info, severity: 'warn' })).every(receipt => receipt.status === 'deferred' && receipt.wakeAt === wakeAt))

  const critical = { ...info, severity: 'critical' } as const
  const [receipts, concurrent] = await Promise.all([router.send(critical), router.send(critical)])
  assert.deepEqual(receipts, [
    { channel: 'apns', targetId: 'offline', delivered: false, status: 'unknown', error: 'Push provider outcome unknown' },
    { channel: 'fcm', targetId: 'denied', delivered: false, status: 'rejected', error: 'Denied' },
    { channel: 'ntfy', targetId: 'phone', delivered: true, status: 'delivered' },
  ])
  assert.deepEqual(concurrent, receipts)
  assert.deepEqual(delivered, [critical])
  currentTime += 60_000
  assert.equal((await router.send(critical))[2]?.delivered, true)
  currentTime = wakeAt
  assert.equal((await router.send(info))[2]?.delivered, true)
  assert.equal((await router.send({ ...info, severity: 'warn' }))[2]?.deduplicated, true)
  assert.equal((await router.send(critical))[2]?.delivered, true)
})

test('webhook push sends JSON with redirect protection and keeps request credentials out of errors', async () => {
  const token = 'fixture-webhook-secret'
  const requests: Request[] = []
  let fail = false
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    requests.push(request)
    if (fail) throw new Error(`Upstream rejected ${request.headers.get('authorization')}`)
    return new Response(null, { status: 204 })
  }
  for (const url of ['ftp://example.test', 'https://user:secret@example.test', 'not a URL']) {
    assert.throws(() => createWebhookPushProvider({ targetId: 'phone', url, fetch: fetcher }), /Invalid push webhook URL/u)
  }
  const provider = createWebhookPushProvider({
    targetId: 'phone', url: 'http://example.test/push', headers: { authorization: `Bearer ${token}` }, fetch: fetcher,
  })
  const controller = new AbortController()
  assert.deepEqual(await provider.send(push, { signal: controller.signal }), { ok: true })
  const request = requests[0]
  assert.ok(request)
  assert.equal(request.method, 'POST')
  assert.equal(request.redirect, 'error')
  assert.equal(request.headers.get('content-type'), 'application/json')
  assert.equal(request.headers.get('authorization'), `Bearer ${token}`)
  assert.deepEqual(await request.json(), push)
  controller.abort()
  assert.equal(request.signal.aborted, true)
  fail = true
  const rejected = await provider.send(push)
  assert.equal(rejected.ok, false)
  assert.ok(!rejected.error?.includes(token))
  assert.equal(requests.length, 2)
})

async function consoleFixture(t: TestContext, ports: Omit<Phase4ConsoleServicePorts, 'agentId' | 'ownerUserId' | 'now'>) {
  const token = 'fixture-console-token'
  const auth: AgentConsoleAuthPort = {
    async state() { return { hasUser: true, username: 'Web Owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials, guard) {
      guard.ensureCurrent()
      return credentials.token === token ? { id: 'web-owner', username: 'Web Owner', via: 'token' } : undefined
    },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent: () => true,
  }
  const authority = new AbortController()
  const app = createStandaloneAgentConsole({
    frontendDir: tmpdir(), host: '127.0.0.1', port: 0, auth,
    services: createStandalonePhase4ConsoleServices({ agentId, ownerUserId: device.ownerUserId, now, ...ports }),
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: () => true,
  })
  t.after(() => app.close())
  const address = await app.listen()
  return (pathname: string, body?: unknown, signal?: AbortSignal) => {
    const deadline = AbortSignal.timeout(5000)
    return fetch(`http://127.0.0.1:${address.port}/api/jarvis${pathname}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-console-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
  }
}

function voiceController(runVoiceTurn: VoiceSessionController['runVoiceTurn']): VoiceSessionController {
  return { getState: () => 'idle', interrupt: () => false, runVoiceTurn, close() {} }
}

async function expectJson(response: Response, status: number, body: unknown): Promise<void> {
  assert.equal(response.status, status)
  assert.deepEqual(await response.json(), body)
}

test('Phase 4 HTTP serves voice SSE and push test receipts', { timeout: 10_000 }, async t => {
  const turns: VoiceTurnInput[] = []
  const events: VoiceSessionEvent[] = [
    { type: 'state_changed', from: 'idle', to: 'listening', at: timestamp },
    { type: 'asr_final', text: 'Read my calendar.', at: timestamp },
    { type: 'tts_done', totalChunks: 1, at: timestamp },
  ]
  const sent: MobilePushPayload[] = []
  const request = await consoleFixture(t, {
    voiceController: voiceController(async function* (input) { turns.push(input); yield* events }),
    pushRouter: createMobilePushRouter({
      now, providers: [{ channel: 'web_push', targetId: 'browser', async send(payload) { sent.push(payload); return { ok: true } } }],
    }),
  })
  const config = { wakeWords: ['Jarvis'], language: 'en', requireWakeWord: false, bargeInEnabled: true,
    silenceTimeoutMs: 500, maxUtteranceMs: 30_000, ttsVoice: 'test', ttsFormat: 'opus', minChunkChars: 20, maxChunkChars: 200 }
  const audio = Uint8Array.of(1, 2, 3, 4)
  const voice = await request('/voice/turn', { sessionId: 'mobile', audioBase64: Buffer.from(audio).toString('base64'), audioFormat: 'wav', config })
  assert.equal(voice.status, 200)
  assert.match(voice.headers.get('content-type') ?? '', /^text\/event-stream/u)
  assert.equal(await voice.text(), events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  const turn = turns[0]
  assert.ok(turn)
  assert.deepEqual(turn.scope, { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:mobile' })
  assert.equal(turn.senderId, device.ownerUserId)
  assert.equal(turn.senderName, 'Web Owner')
  assert.deepEqual(turn.config, config)
  assert.equal(turn.audio?.format, 'wav')
  assert.deepEqual(Array.from(turn.audio?.bytes ?? []), Array.from(audio))

  const notification = { title: 'Push test', body: 'Hello', deepLink: '/mobile/zones', dedupeKey: 'test' }
  await expectJson(await request('/mobile/push/test', notification), 200, {
    ok: true, receipts: [{ channel: 'web_push', targetId: 'browser', delivered: true, status: 'delivered' }],
  })
  assert.deepEqual(sent, [{ ...notification, severity: 'info' }])

  const malformed: readonly [string, unknown][] = [
    ['/voice/turn', {}],
    ['/voice/turn', { transcript: 'Hello', sessionId: 'other/session' }],
    ['/voice/turn', { audioBase64: 'invalid!' }],
    ['/voice/turn', { audioBase64: 'AQ==', audioFormat: 'aac' }],
    ['/voice/turn', { transcript: 'Hello', config: { bargeInEnabled: 'yes' } }],
    ['/voice/turn', { transcript: 'Hello', config: { minChunkChars: 20, maxChunkChars: 10 } }],
    ['/mobile/push/test', { ...notification, title: '' }],
    ['/mobile/push/test', { ...notification, severity: 'emergency' }],
    ['/mobile/push/test', { ...notification, deepLink: 'data:text/plain,hello' }],
  ]
  for (const [pathname, body] of malformed) {
    await expectJson(await request(pathname, body), 400, { error: 'invalid_request' })
  }
  assert.equal(turns.length, 1)
  assert.equal(sent.length, 1)
})

test('disconnecting a real HTTP voice stream aborts the controller while the turn is running', { timeout: 10_000 }, async t => {
  const client = new AbortController()
  const waiting = new AbortController()
  const stopped = new AbortController()
  const deadline = AbortSignal.timeout(5000)
  t.after(() => client.abort())
  const request = await consoleFixture(t, {
    voiceController: voiceController(async function* ({ signal, transcript, scope }) {
      assert.ok(signal)
      assert.equal(transcript, 'Hello')
      assert.equal(scope.scopeId, 'web:default')
      yield { type: 'asr_final', text: transcript, at: timestamp }
      waiting.abort()
      try {
        if (!signal.aborted) await once(signal, 'abort', { signal: deadline })
      } finally {
        if (signal.aborted) stopped.abort()
      }
    }),
  })
  const response = await request('/voice/turn', { transcript: 'Hello' }, client.signal)
  assert.equal(response.status, 200)
  assert.ok(response.body)
  const reader = response.body.getReader()
  try {
    const decoder = new TextDecoder()
    let frame = ''
    while (!frame.includes('\n\n')) {
      const { done, value } = await reader.read()
      assert.equal(done, false)
      frame += decoder.decode(value, { stream: true })
    }
    assert.match(frame, /^event: asr_final\n/u)
    if (!waiting.signal.aborted) await once(waiting.signal, 'abort', { signal: deadline })
    assert.equal(stopped.signal.aborted, false)
    client.abort()
    if (!stopped.signal.aborted) await once(stopped.signal, 'abort', { signal: deadline })
  } finally {
    reader.releaseLock()
  }
})

test('Phase 4 HTTP reports unavailable integrations when ports are omitted', { timeout: 10_000 }, async t => {
  const request = await consoleFixture(t, {})
  for (const pathname of ['/voice/turn', '/mobile/push/test']) {
    await expectJson(await request(pathname, {}), 503, { error: 'unavailable' })
  }
})
