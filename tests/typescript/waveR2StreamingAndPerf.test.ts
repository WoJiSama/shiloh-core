import assert from 'node:assert/strict'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsoleJarvis.js'
import type {
  AgentKernel,
  KernelModelRequest,
  KernelStreamEvent,
  KernelTurnInput,
  KernelTurnResult,
  StreamingModelProvider,
} from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { JarvisWebServicePorts } from '../../packages/plugin-sdk/contracts/jarvisWeb.js'
import type { PersonaExtensionPipeline } from '../../packages/plugin-sdk/contracts/personaExtension.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { sanitizeFinalReplyText } from '../../packages/plugin-sdk/modules/conversation/domain/replySanitizer.js'
import { createCrossDeviceOrchestrator } from '../../packages/core/control-plane/devices/infrastructure/crossDeviceOrchestrator.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createSlidingStreamScreener, resolveStreamHoldbackChars } from '../../packages/plugin-sdk/modules/kernel/domain/kernelOutput.js'
import { classifyKernelTurn } from '../../packages/plugin-sdk/modules/kernel/domain/turnClassifier.js'
import { createAgentKernel, type AgentKernelOptions } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createAgentSecretTextCheck } from '../../plugins/channel-qq/modules/messaging/infrastructure/agentSecretText.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'wave-r2-agent'
const ownerUserId = 'wave-r2-owner'
const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' }
const timestamp = Date.UTC(2026, 11, 24, 6, 0, 0)
const redacted = '[内容包含敏感凭据，已拦截]'

function makeTurn(overrides: Partial<KernelTurnInput> = {}): KernelTurnInput {
  return {
    turnId: 'r2-turn-1',
    platform: 'web',
    scope: ownerScope,
    senderId: ownerUserId,
    senderName: 'Owner',
    directlyAddressed: true,
    text: 'Please respond with a detailed answer',
    occurredAt: timestamp,
    ...overrides,
  }
}

function setupKernel(t: TestContext, modelProvider: StreamingModelProvider, options: Partial<AgentKernelOptions> = {}) {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: timestamp })
  t.after(() => storage.close())
  const kernel = createAgentKernel({
    storage,
    modelProvider,
    defaultModel: 'test-model',
    baseSystemPrompt: 'Wave R2 test prompt',
    now: () => timestamp,
    ...options,
  })
  return { storage, kernel }
}

async function openWebConsole(t: TestContext, options: Pick<JarvisWebServicePorts, 'storage' | 'kernel' | 'allowsText' | 'sanitizeText'>) {
  const token = 'r2-console-token'
  const host = createStandaloneAgentConsole({
    frontendDir: tmpdir(),
    host: '127.0.0.1',
    port: 0,
    authority: { signal: new AbortController().signal, isCurrent: () => true },
    auth: {
      async state() { return { hasUser: true, username: 'Owner', tokenWorks: true, via: 'token' } },
      async authenticate({ token: supplied }) { return supplied === token ? { id: ownerUserId, username: 'Owner', via: 'token' } : undefined },
      async run() { return {} },
      async authorize() { return 'allowed' },
      isCurrent: () => true,
    },
    services: createStandaloneJarvisConsoleServices({ agentId, ownerUserId, now: () => timestamp, ...options }),
    bindings: { list: () => [], resolve: () => undefined },
    allowsResponse: () => true,
  })
  t.after(() => host.close())
  const { port } = await host.listen()
  return (path: string, body?: Record<string, unknown>) => fetch(`http://127.0.0.1:${port}/api/jarvis${path}`, {
    headers: { 'x-console-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  })
}

async function* readKernelSse(response: Response): AsyncGenerator<KernelStreamEvent> {
  assert.equal(response.status, 200)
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
        assert.ok(frame?.[2], 'Expected named SSE event')
        pending = pending.slice(end + 2)
        const event = JSON.parse(frame[2]) as KernelStreamEvent
        assert.equal(event.type, frame[1])
        yield event
      }
    }
  } finally {
    reader.releaseLock()
  }
}

test('createAgentSecretTextCheck attaches maxSecretLength and preserves all encoded matching', () => {
  const emptyCheck = createAgentSecretTextCheck([])
  assert.equal(emptyCheck.maxSecretLength, 0)
  assert.equal(emptyCheck('anything'), true)

  const secret = 'sk-r2-secret/token+123="quoted"'
  const check = createAgentSecretTextCheck(['', secret])
  const variants = [
    secret,
    JSON.stringify(secret).slice(1, -1),
    encodeURIComponent(secret),
    Buffer.from(secret).toString('base64'),
    Buffer.from(secret).toString('base64url'),
  ]
  const expectedMax = Math.max(...variants.map(v => v.length))
  assert.equal(check.maxSecretLength, expectedMax)

  for (const variant of variants) {
    assert.equal(check(`prefix ${variant} suffix`), false, `should block variant ${variant}`)
  }
  const unicodeEscaped = Array.from(secret, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')
  assert.equal(check(`encoded: ${unicodeEscaped}`), false, 'should block Unicode-escaped secret')
  assert.equal(check('completely safe text'), true)
})

test('resolveStreamHoldbackChars and createSlidingStreamScreener enforce holdback, tags, surrogates and short replies', () => {
  assert.equal(resolveStreamHoldbackChars(undefined), 0)
  assert.equal(resolveStreamHoldbackChars(createAgentSecretTextCheck([])), 0)
  assert.equal(resolveStreamHoldbackChars(createAgentSecretTextCheck(['short-key-123'])), 128)
  assert.equal(resolveStreamHoldbackChars(createAgentSecretTextCheck(['a'.repeat(200)])), Math.ceil(Buffer.from('a'.repeat(200)).toString('base64').length) + 32)
  assert.equal(resolveStreamHoldbackChars(createAgentSecretTextCheck(['a'.repeat(800)])), 512)
  assert.equal(resolveStreamHoldbackChars(() => true), 256)

  // Unclosed <think>, <tool_call>, [CQ:], <mood: tags never split across chunks
  const tagScreener = createSlidingStreamScreener({
    allowsText: createAgentSecretTextCheck(['r2-secret-key']),
    sanitizeText: sanitizeFinalReplyText,
    holdbackChars: 16,
  })
  const tagChunks: string[] = []
  tagChunks.push(...tagScreener.push('  Opening '))
  tagChunks.push(...tagScreener.push('<think>internal reasoning that is longer than holdback window'))
  assert.equal(tagChunks.join('').includes('internal reasoning'), false, 'unclosed <think> must never leak')
  tagChunks.push(...tagScreener.push('</think>middle [CQ:face,id=12345678901234567890] '))
  tagChunks.push(...tagScreener.push('<tool_call>{"secret_arg":"hidden-tool-body-long-enough"}</tool_call>'))
  tagChunks.push(...tagScreener.push('tail <mood:happy> end  '))
  const tagFlushed = tagScreener.flush()
  tagChunks.push(...tagFlushed.deltas)
  assert.equal(tagFlushed.blocked, false)
  assert.equal(tagChunks.join(''), tagFlushed.finalText)
  assert.doesNotMatch(tagFlushed.finalText, /internal reasoning|hidden-tool-body|\[CQ:/u)
  assert.match(tagFlushed.finalText, /^Opening\b/u)
  assert.doesNotMatch(tagFlushed.finalText, /\s+$/u)

  // Never splits UTF-16 surrogate pairs
  const emojiScreener = createSlidingStreamScreener({ holdbackChars: 3 })
  const emojiEmitted: string[] = []
  emojiEmitted.push(...emojiScreener.push('ab🎉cde'))
  for (const part of emojiEmitted) {
    assert.doesNotMatch(part, /[\uD800-\uDBFF]$/u, 'chunk must not end with high surrogate')
    assert.doesNotMatch(part, /^[\uDC00-\uDFFF]/u, 'chunk must not start with low surrogate')
  }
  const emojiFlushed = emojiScreener.flush()
  emojiEmitted.push(...emojiFlushed.deltas)
  assert.equal(emojiEmitted.join(''), 'ab🎉cde')
  assert.equal(emojiFlushed.finalText, 'ab🎉cde')

  // Short reply preserves protectKernelText behavior
  const shortScreener = createSlidingStreamScreener({
    allowsText: createAgentSecretTextCheck(['r2-secret']),
    sanitizeText: sanitizeFinalReplyText,
  })
  assert.deepEqual(shortScreener.push('  正常回复[CQ:face,id=1]  '), [])
  assert.deepEqual(shortScreener.flush(), { deltas: ['正常回复'], finalText: '正常回复', blocked: false })
})

test('agentKernel streams 500-char replies incrementally before model completion with allowsOutputText enabled', { timeout: 10_000 }, async t => {
  const secret = 'r2-live-stream-api-key-998877'
  const allowsText = createAgentSecretTextCheck([secret])
  assert.equal(resolveStreamHoldbackChars(allowsText), 128)

  const chunks = Array.from({ length: 10 }, (_, index) => `Segment-${String(index).padStart(2, '0')}: ${'hello '.repeat(6)}end.\n`)
  const fullExpected = chunks.join('').trim()
  assert.ok(fullExpected.length >= 500, `expected >= 500 chars, got ${fullExpected.length}`)

  const releaseLast = new AbortController()
  let modelFinished = false
  const { kernel, storage } = setupKernel(t, {
    async *streamCompletion(_request, options) {
      for (const chunk of chunks.slice(0, 8)) {
        yield { type: 'reasoning_delta', delta: 'thinking-step '.repeat(12) }
        yield { type: 'text_delta', delta: chunk }
      }
      if (!releaseLast.signal.aborted) {
        await once(releaseLast.signal, 'abort', { signal: options?.signal })
      }
      for (const chunk of chunks.slice(8)) {
        yield { type: 'text_delta', delta: chunk }
      }
      modelFinished = true
      yield { type: 'done', finishReason: 'stop' }
    },
  }, { allowsOutputText: allowsText, sanitizeOutput: sanitizeFinalReplyText })

  const earlyTextDeltas: string[] = []
  const earlyReasoningDeltas: string[] = []
  const allTextDeltas: string[] = []
  let sawComplete = false

  for await (const event of kernel.streamTurn(makeTurn({ turnId: 'r2-inc-stream' }))) {
    if (event.type === 'reasoning_delta' && !modelFinished) {
      earlyReasoningDeltas.push(event.delta)
    }
    if (event.type === 'text_delta') {
      allTextDeltas.push(event.delta)
      if (!modelFinished) {
        earlyTextDeltas.push(event.delta)
        if (!releaseLast.signal.aborted) releaseLast.abort()
      }
    }
    if (event.type === 'turn_complete') {
      sawComplete = true
      assert.equal(event.result.status, 'completed')
      assert.equal(event.result.replyText, fullExpected)
    }
  }

  assert.equal(sawComplete, true)
  assert.ok(earlyTextDeltas.length > 0, 'must emit text_delta BEFORE model stream finishes')
  assert.ok(earlyReasoningDeltas.length > 0, 'must emit reasoning_delta BEFORE model stream finishes')
  assert.equal(allTextDeltas.join(''), fullExpected)
  const stored = await storage.working.listRecentMessages(ownerScope)
  assert.equal(stored.at(-1)?.text, fullExpected)
})

test('agentKernel blocks split secrets mid-stream and at tail without leaking a single secret character', { timeout: 10_000 }, async t => {
  const secret = 'fixture-r2-split-secret-0123456789'
  const firstHalf = secret.slice(0, 15)
  const secondHalf = secret.slice(15)
  const allowsText = createAgentSecretTextCheck([secret])

  for (const placement of ['middle', 'tail', 'base64-middle'] as const) {
    await t.test(placement, async t => {
      const encoded = placement === 'base64-middle' ? Buffer.from(secret).toString('base64') : secret
      const partA = encoded.slice(0, Math.floor(encoded.length / 2))
      const partB = encoded.slice(Math.floor(encoded.length / 2))
      const safePrefix = 'Safe visible streaming line number one.\n'.repeat(10) // 400 chars

      const { kernel, storage } = setupKernel(t, {
        async *streamCompletion() {
          for (let i = 0; i < safePrefix.length; i += 50) {
            yield { type: 'text_delta', delta: safePrefix.slice(i, i + 50) }
          }
          yield { type: 'text_delta', delta: `Here is the credential: ${partA}` }
          yield { type: 'text_delta', delta: partB }
          if (placement !== 'tail') {
            yield { type: 'text_delta', delta: ' and trailing text '.repeat(15) }
          }
          yield { type: 'done', finishReason: 'stop' }
        },
      }, { allowsOutputText: allowsText, sanitizeOutput: sanitizeFinalReplyText })

      const events: KernelStreamEvent[] = []
      const result = await kernel.runTurn(makeTurn({ turnId: `r2-secret-${placement}` }), e => events.push(e))
      assert.equal(result.status, 'completed')

      const deltas = events.filter((e): e is Extract<KernelStreamEvent, { type: 'text_delta' }> => e.type === 'text_delta').map(e => e.delta)
      const wire = deltas.join('')
      assert.ok(deltas.length >= 2, 'should have streamed safe prefix before redaction notice')
      assert.equal(wire, result.replyText)
      assert.ok(wire.endsWith(`\n\n${redacted}`), 'must append redaction notice after already-streamed safe prefix')

      for (const forbidden of [secret, firstHalf, secondHalf, encoded, partA, partB, encoded.slice(0, 6)]) {
        assert.equal(wire.includes(forbidden), false, `wire leaked fragment: ${forbidden}`)
      }
      const stored = await storage.working.listRecentMessages(ownerScope)
      assert.equal(stored.at(-1)?.text, result.replyText)
      assert.equal(JSON.stringify(stored).includes(partA), false)
      assert.equal(JSON.stringify(stored).includes(partB), false)
    })
  }
})

test('Web SSE forwards early text_delta before turn_complete on long safe replies and blocks mid-stream split secrets', { timeout: 10_000 }, async t => {
  const secret = 'fixture-r2-web-sse-secret-987654'
  const allowsText = createAgentSecretTextCheck([secret])
  const releaseModel = new AbortController()
  let modelFinished = false

  const longChunks = Array.from({ length: 12 }, (_, idx) => `WebSSE chunk #${String(idx).padStart(2, '0')} carrying safe progress text.\n`)
  const { kernel, storage } = setupKernel(t, {
    async *streamCompletion(_request, options) {
      for (const chunk of longChunks.slice(0, 10)) {
        yield { type: 'text_delta', delta: chunk }
      }
      if (!releaseModel.signal.aborted) {
        await once(releaseModel.signal, 'abort', { signal: options?.signal })
      }
      for (const chunk of longChunks.slice(10)) {
        yield { type: 'text_delta', delta: chunk }
      }
      modelFinished = true
      yield { type: 'done', finishReason: 'stop' }
    },
  }, { allowsOutputText: allowsText, sanitizeOutput: sanitizeFinalReplyText })

  const request = await openWebConsole(t, { storage, kernel, allowsText, sanitizeText: sanitizeFinalReplyText })
  const response = await request('/chat/stream', { text: 'Stream a long answer' })

  const earlyDeltas: string[] = []
  const allDeltas: string[] = []
  let finalResult: KernelTurnResult | undefined
  for await (const event of readKernelSse(response)) {
    if (event.type === 'text_delta') {
      allDeltas.push(event.delta)
      if (!modelFinished) {
        earlyDeltas.push(event.delta)
        if (!releaseModel.signal.aborted) releaseModel.abort()
      }
    }
    if (event.type === 'turn_complete') finalResult = event.result
  }

  assert.ok(earlyDeltas.length > 0, 'Web SSE must forward early text_delta BEFORE model stream finishes')
  assert.ok(finalResult)
  assert.equal(allDeltas.join(''), finalResult.replyText)
  assert.equal(finalResult.replyText, longChunks.join('').trim())

  // Unsanitized mock kernel leaking split secret mid-stream after safe prefix
  const mockStorage = createSqliteUnifiedStorage({ filename: ':memory:', now: timestamp })
  t.after(() => mockStorage.close())
  const part1 = secret.slice(0, 14)
  const part2 = secret.slice(14)
  const mockKernel: AgentKernel = {
    async *streamTurn(input) {
      const safe = 'Mock safe streaming line.\n'.repeat(14) // 364 chars
      yield { type: 'text_delta', delta: safe }
      yield { type: 'text_delta', delta: `leak=${part1}` }
      yield { type: 'text_delta', delta: part2 }
      const result: KernelTurnResult = {
        turnId: input.turnId, status: 'completed', classification: classifyKernelTurn(input),
        replyText: `${safe}leak=${secret}`, rounds: 1, toolCallsExecuted: 0,
        pendingApprovals: [], suppressedPersonaExtensions: [], activePersonaExtensions: [],
      }
      yield { type: 'turn_complete', result }
      return result
    },
    async runTurn() { throw new Error('unused') },
    async approvePendingAction() { return { status: 'not_found' } },
  }
  const mockRequest = await openWebConsole(t, { storage: mockStorage, kernel: mockKernel, allowsText, sanitizeText: sanitizeFinalReplyText })
  const mockEvents: KernelStreamEvent[] = []
  for await (const event of readKernelSse(await mockRequest('/chat/stream', { text: 'Test mock leak' }))) {
    mockEvents.push(event)
  }
  const mockWire = mockEvents.filter((e): e is Extract<KernelStreamEvent, { type: 'text_delta' }> => e.type === 'text_delta').map(e => e.delta).join('')
  const mockComplete = mockEvents.find((e): e is Extract<KernelStreamEvent, { type: 'turn_complete' }> => e.type === 'turn_complete')
  assert.ok(mockComplete)
  assert.equal(mockWire, mockComplete.result.replyText)
  assert.ok(mockWire.endsWith(`\n\n${redacted}`))
  for (const forbidden of [secret, part1, part2]) {
    assert.equal(JSON.stringify(mockEvents).includes(forbidden), false, `SSE leaked ${forbidden}`)
  }
})

test('crossDeviceOrchestrator forwards early client_stream_delta before turn_complete and blocks mid-stream split secrets', { timeout: 10_000 }, async t => {
  const secret = 'fixture-r2-device-secret-554433'
  const allowsText = createAgentSecretTextCheck([secret])
  const deviceId = 'r2-desktop'
  const longChunks = Array.from({ length: 12 }, (_, idx) => `Desktop chunk #${String(idx).padStart(2, '0')} streaming live text.\n`)

  const releaseModel = new AbortController()
  let modelFinished = false
  let injectSecret = false

  const { kernel } = setupKernel(t, {
    async *streamCompletion(_request, options) {
      for (const chunk of longChunks.slice(0, 10)) {
        yield { type: 'text_delta', delta: chunk }
      }
      if (injectSecret) {
        yield { type: 'text_delta', delta: `secret=${secret.slice(0, 12)}` }
        yield { type: 'text_delta', delta: secret.slice(12) }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      if (!releaseModel.signal.aborted) {
        await once(releaseModel.signal, 'abort', { signal: options?.signal })
      }
      for (const chunk of longChunks.slice(10)) {
        yield { type: 'text_delta', delta: chunk }
      }
      modelFinished = true
      yield { type: 'done', finishReason: 'stop' }
    },
  }, { allowsOutputText: allowsText, sanitizeOutput: sanitizeFinalReplyText })

  const gateway = createDeviceNodeGateway({ now: () => timestamp })
  const ticket = gateway.issuePairingTicket({ deviceId, name: 'R2 Desktop', platform: 'windows_pc', ownerUserId })
  const frames: DeviceGatewayFrame[] = []
  let earlyStreamDeltaObserved = false
  const paired = await gateway.authenticateConnection({
    type: 'auth_hello', deviceId, token: ticket.token, version: '1.0.0', capabilities: [],
  }, {
    send(frame) {
      frames.push(frame)
      if (frame.type === 'client_stream_delta' && !modelFinished && !injectSecret) {
        earlyStreamDeltaObserved = true
        if (!releaseModel.signal.aborted) releaseModel.abort()
      }
    },
    close() {},
  })
  assert.equal(paired.ok, true)

  const orchestrator = createCrossDeviceOrchestrator({
    agentId, ownerUserId, kernel, gateway, allowsText, now: () => timestamp,
  })

  const first = await orchestrator.handleClientPrompt(deviceId, {
    requestId: 'req-long-safe', sessionId: 'default', prompt: 'Give a long reply',
  })
  assert.equal(earlyStreamDeltaObserved, true, 'must deliver client_stream_delta BEFORE model stream finishes')
  const firstDeltas = frames.filter((f): f is Extract<DeviceGatewayFrame, { type: 'client_stream_delta' }> =>
    f.type === 'client_stream_delta' && f.requestId === 'req-long-safe')
  const firstReply = frames.find((f): f is Extract<DeviceGatewayFrame, { type: 'client_reply' }> =>
    f.type === 'client_reply' && f.requestId === 'req-long-safe')
  assert.ok(firstReply)
  assert.equal(firstDeltas.map(f => f.delta).join(''), firstReply.reply)
  assert.equal(first.reply, longChunks.join('').trim())
  assert.ok(frames.indexOf(firstDeltas[0]!) < frames.indexOf(firstReply))

  // Second turn: split secret mid-stream
  frames.length = 0
  injectSecret = true
  const second = await orchestrator.handleClientPrompt(deviceId, {
    requestId: 'req-long-secret', sessionId: 'default', prompt: 'Leak split secret',
  })
  const secondDeltas = frames.filter((f): f is Extract<DeviceGatewayFrame, { type: 'client_stream_delta' }> =>
    f.type === 'client_stream_delta' && f.requestId === 'req-long-secret')
  const secondReply = frames.find((f): f is Extract<DeviceGatewayFrame, { type: 'client_reply' }> =>
    f.type === 'client_reply' && f.requestId === 'req-long-secret')
  assert.ok(secondReply)
  assert.equal(secondDeltas.map(f => f.delta).join(''), secondReply.reply)
  assert.equal(second.reply, secondReply.reply)
  assert.ok(secondReply.reply.endsWith(`\n\n${redacted}`))
  const wireJson = JSON.stringify(frames)
  for (const forbidden of [secret, secret.slice(0, 12), secret.slice(12)]) {
    assert.equal(wireJson.includes(forbidden), false, `device wire leaked ${forbidden}`)
  }
})

test('slow embedding port (>3s) falls back to SQLite BM25 lexical recall within ~2.5s without stalling the turn', { timeout: 10_000 }, async t => {
  for (const ignoresSignal of [false, true]) {
    await t.test(ignoresSignal ? 'ignores AbortSignal' : 'honors AbortSignal', async t => {
      const requests: KernelModelRequest[] = []
      let receivedSignal: AbortSignal | undefined
      const { kernel, storage } = setupKernel(t, {
        async *streamCompletion(request) {
          requests.push(request)
          yield { type: 'text_delta', delta: 'Found the schedule.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }, {
        isolateDynamicContext: true,
        embeddingPort: {
          configured: true,
          async embed(_text, options) {
            receivedSignal = options?.signal
            if (ignoresSignal) {
              await delay(4_500)
              return { vector: [1, 0], model: 'slow-embed' }
            }
            await delay(4_500, undefined, { signal: options?.signal })
            return { vector: [1, 0], model: 'slow-embed' }
          },
        },
      })

      await storage.longTerm.upsertEntry({
        scope: ownerScope,
        content: 'Orchard irrigation schedule runs every Tuesday morning',
        kind: 'knowledge',
        epistemic: 'confirmed',
        now: timestamp,
        provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), occurredAt: timestamp },
      })

      const startedAt = performance.now()
      const result = await kernel.runTurn(makeTurn({
        turnId: `r2-slow-embed-${ignoresSignal ? 'ignore' : 'honor'}`,
        text: 'What is the Orchard irrigation schedule?',
      }))
      const elapsedMs = performance.now() - startedAt

      assert.equal(result.status, 'completed')
      assert.ok(receivedSignal, 'embed should receive a bounded AbortSignal')
      assert.equal(receivedSignal.aborted, true, 'bounded embedding timeout signal should have aborted')
      assert.ok(elapsedMs < 3_800, `turn should fall back near 2.5s instead of waiting 4.5s (took ${Math.round(elapsedMs)}ms)`)
      const dynamicBlock = requests[0]?.messages.at(-2)?.content ?? ''
      assert.match(dynamicBlock, /Orchard irrigation schedule runs every Tuesday morning/u)
    })
  }
})

test('agentKernel parallelizes independent pre-turn lookups, passes turnId to resolveDynamicSupplementalContext, and fires onTurnComplete safely', { timeout: 10_000 }, async t => {
  let activeLookups = 0
  let peakConcurrency = 0
  const trackLookup = async <T>(work: () => Promise<T>): Promise<T> => {
    activeLookups++
    peakConcurrency = Math.max(peakConcurrency, activeLookups)
    try {
      await delay(80)
      return await work()
    } finally {
      activeLookups--
    }
  }

  const receivedTurnIds: string[] = []
  const orderLog: string[] = []
  const completions: Array<{ turnId: string; status: KernelTurnResult['status'] }> = []
  let throwInOnTurnComplete = false
  let shouldPreCheckRespond = true
  let failModel = false

  const personaPipeline: PersonaExtensionPipeline = {
    register() {},
    unregister: () => false,
    listExtensions: () => [],
    async compose() {
      return trackLookup(async () => ({
        promptBlock: 'Parallel persona note',
        applied: [{ extensionId: 'parallel-ext', kind: 'custom', priority: 10, content: 'Parallel persona note' }],
        suppressedIds: [],
        audit: [],
      }))
    },
  }

  const { kernel, storage } = setupKernel(t, {
    async *streamCompletion() {
      if (failModel) throw new Error('synthetic provider failure')
      yield { type: 'text_delta', delta: 'Done!' }
      yield { type: 'done', finishReason: 'stop' }
    },
  }, {
    isolateDynamicContext: true,
    personaPipeline,
    embeddingPort: {
      configured: true,
      async embed() {
        return trackLookup(async () => ({ vector: [1, 0], model: 'fast-embed' }))
      },
    },
    async resolveDynamicSupplementalContext(input) {
      receivedTurnIds.push(input.turnId)
      return trackLookup(async () => [`Supplemental for ${input.turnId}`])
    },
    async participationPreCheck() {
      return { shouldRespond: shouldPreCheckRespond, reason: 'ambient_decline' }
    },
    async onTurnComplete(result, input) {
      orderLog.push(`onTurnComplete:${result.turnId}:${result.status}`)
      completions.push({ turnId: input.turnId, status: result.status })
      if (throwInOnTurnComplete) throw new Error('observer boom')
    },
  })

  // Seed speaker card entry so loadSpeakerCard does real storage work too
  await storage.longTerm.upsertEntry({
    scope: ownerScope,
    subjectId: ownerUserId,
    content: 'Prefers concise answers',
    kind: 'preference',
    epistemic: 'confirmed',
    now: timestamp,
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), occurredAt: timestamp },
  })

  // 1. Completed turn: verifies parallel pre-turn lookups + turnId + onTurnComplete before turn_complete
  const startedAt = performance.now()
  const completed = await kernel.runTurn(makeTurn({ turnId: 'turn-parallel-1', text: 'Check parallel context' }), event => {
    if (event.type === 'turn_complete') orderLog.push(`event:turn_complete:${event.result.turnId}`)
  })
  const elapsedMs = performance.now() - startedAt
  assert.equal(completed.status, 'completed')
  assert.deepEqual(receivedTurnIds, ['turn-parallel-1'])
  assert.ok(peakConcurrency >= 3, `expected >= 3 concurrent pre-turn lookups, got ${peakConcurrency}`)
  assert.ok(elapsedMs < 230, `parallel lookups should finish faster than 3x80ms sequential (took ${Math.round(elapsedMs)}ms)`)
  assert.deepEqual(orderLog, ['onTurnComplete:turn-parallel-1:completed', 'event:turn_complete:turn-parallel-1'])

  // 2. Throwing onTurnComplete must NOT break the turn
  throwInOnTurnComplete = true
  const resilient = await kernel.runTurn(makeTurn({ turnId: 'turn-observer-throws', text: 'Still succeeds' }))
  assert.equal(resilient.status, 'completed')
  assert.equal(resilient.replyText, 'Done!')
  throwInOnTurnComplete = false

  // 3. Skipped turn fires onTurnComplete
  shouldPreCheckRespond = false
  const publicGroup: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'group-r2' }
  const skipped = await kernel.runTurn(makeTurn({
    turnId: 'turn-skipped',
    platform: 'qq',
    scope: publicGroup,
    directlyAddressed: false,
    text: '随便聊聊',
  }))
  assert.equal(skipped.status, 'skipped')

  // 4. Failed turn fires onTurnComplete
  shouldPreCheckRespond = true
  failModel = true
  const failed = await kernel.runTurn(makeTurn({ turnId: 'turn-failed', text: 'Trigger failure' }))
  assert.equal(failed.status, 'failed')
  failModel = false

  // 5. Aborted turn fires onTurnComplete
  const abortController = new AbortController()
  abortController.abort(new DOMException('client cancelled', 'AbortError'))
  const aborted = await kernel.runTurn(makeTurn({ turnId: 'turn-aborted', signal: abortController.signal }))
  assert.equal(aborted.status, 'aborted')

  assert.deepEqual(completions, [
    { turnId: 'turn-parallel-1', status: 'completed' },
    { turnId: 'turn-observer-throws', status: 'completed' },
    { turnId: 'turn-skipped', status: 'skipped' },
    { turnId: 'turn-failed', status: 'failed' },
    { turnId: 'turn-aborted', status: 'aborted' },
  ])
})
