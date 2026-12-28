import assert from 'node:assert/strict'
import test from 'node:test'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { createSseStreamParser } = await load('modules/kernel/domain/sseStreamParser.js')
const { createOpenAiStreamingProvider } = await load('modules/kernel/infrastructure/openaiStreamingProvider.js')
const { createModelPool, weightedStreamingProvider } = await load('bootstrap/standaloneModelPool.js')
const { createAgentKernel } = await load('modules/kernel/infrastructure/agentKernel.js')
const { createSqliteUnifiedStorage } = await load('modules/storage/infrastructure/sqliteUnifiedStorage.js')
const endpointUrl = 'https://model.example.test/chat/completions'
const request = { model: 'fixture', messages: [], stream: true }
const frame = payload => 'data: ' + JSON.stringify(payload) + '\n\n'
const delta = content => frame({ choices: [{ delta: content }] })
const finish = finish_reason => frame({ choices: [{ finish_reason }] })
const done = 'data: [DONE]\n\n'
const reply = Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
const sse = body => new Response(body, { headers: { 'content-type': 'text/event-stream' } })
const pool = () => createModelPool(['a', 'b'].map(backend => ({ backend, weight: 1 })))

test('a parser cannot turn a failed stream into success on any later push or flush', () => {
  for (const invalid of ['data: {bad\n\n', frame({ error: { message: 'upstream' } }), finish('unknown')]) {
    const parser = createSseStreamParser()
    parser.push(delta({ content: 'prefix' }))
    assert.throws(() => parser.push(invalid))
    assert.throws(() => parser.push(finish('stop') + done))
    assert.throws(() => parser.flush())
  }
})

test('provider yields a valid prefix before rejecting a malformed frame in the same network chunk', async () => {
  const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch() {
    return sse(delta({ content: 'valid prefix' }) + frame({ choices: [{ delta: [] }] }) + finish('stop') + done)
  } })
  const chunks = provider.streamCompletion(request)[Symbol.asyncIterator]()
  assert.deepEqual(await chunks.next(), { value: { type: 'text_delta', delta: 'valid prefix' }, done: false })
  await assert.rejects(chunks.next(), /Malformed OpenAI/u)
})

test('an SSE failure after output fails the entire kernel turn without recording an assistant reply', async t => {
  const storage = createSqliteUnifiedStorage({ now: 2_000 })
  t.after(() => storage.close())
  const scope = { trustDomain: 'owner', agentId: 'fixture', scopeKind: 'private', scopeId: 'fixture-owner' }
  const backends = []
  const modelProvider = weightedStreamingProvider(pool(), backend => createOpenAiStreamingProvider({
    endpointUrl,
    async fetch() {
      backends.push(backend)
      return sse(delta({ content: 'prefix' }) + finish('stop') + frame({ error: { code: 429 } }) + done)
    },
  }))
  const kernel = createAgentKernel({ storage, modelProvider, defaultModel: request.model, baseSystemPrompt: 'Fixture', now: () => 2_000 })
  const result = await kernel.runTurn({
    turnId: 'broken-stream', platform: 'web', scope, senderId: 'owner', senderName: 'Owner',
    occurredAt: 1_000, text: 'Hello', directlyAddressed: false,
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.replyText, '')
  assert.deepEqual((await storage.working.listRecentMessages(scope)).map(message => message.role), ['user'])
  assert.deepEqual(backends, ['a'])
})

test('provider rejects an incomplete tool frame and an HTTP-200 JSON completion error', async () => {
  for (const [response, error] of [
    [sse(delta({ tool_calls: [{ index: 0, function: { name: 'write' } }] }) + finish('tool_calls') + done), /incomplete tool calls/u],
    [sse(delta({ tool_calls: [{ id: 'call', function: { name: 'write', arguments: '{"incomplete":' } }] }) + finish('tool_calls') + done),
      /incomplete tool arguments/u],
    [Response.json({ error: { code: 429 }, choices: [{ message: { content: 'ignored' } }] }), /upstream error/u],
  ]) {
    const provider = createOpenAiStreamingProvider({ endpointUrl, fetch: async () => response })
    await assert.rejects(Array.fromAsync(provider.streamCompletion(request)), error)
  }
})

test('a complete SSE releases the body without waiting for a keepalive connection to close', async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(delta({ content: 'ok' }) + finish('stop') + done)) },
    cancel() { cancelled = true },
  })
  const provider = createOpenAiStreamingProvider({ endpointUrl, fetch: async () => sse(body) })
  assert.deepEqual(await Array.fromAsync(provider.streamCompletion(request)), [
    { type: 'text_delta', delta: 'ok' }, { type: 'done', finishReason: 'stop' },
  ])
  assert.equal(cancelled, true)
})

test('routing never replays a model request after text, reasoning, tool or usage output', async () => {
  for (const chunk of [
    { type: 'text_delta', delta: 'prefix' }, { type: 'reasoning_delta', delta: 'plan' },
    { type: 'tool_call_delta', index: 0, argumentsDelta: '{' }, { type: 'usage', usage: { inputTokens: 0 } },
  ]) {
    const calls = []
    const provider = weightedStreamingProvider(pool(), backend => ({
      async *streamCompletion() {
        calls.push(backend)
        yield chunk
        throw Object.assign(new Error('rate limited'), { httpStatus: 429 })
      },
    }))
    await assert.rejects(Array.fromAsync(provider.streamCompletion(request)), { httpStatus: 429 })
    assert.deepEqual(calls, ['a'])
  }
})

test('compatibility changes and failover share four physical attempts across backends', async () => {
  const calls = []
  const replies = [
    () => new Response('Unsupported parameter: reasoning_effort', { status: 400 }),
    () => new Response('Unsupported response_format', { status: 422 }),
    () => new Response('', { status: 429 }),
    () => new Response('Unsupported parameter: reasoning_effort', { status: 400 }),
  ]
  const provider = weightedStreamingProvider(pool(), backend => createOpenAiStreamingProvider({
    endpointUrl,
    async fetch(_url, options) {
      calls.push({ backend, body: JSON.parse(options.body) })
      return replies[calls.length - 1]?.() ?? reply.clone()
    },
  }))
  await assert.rejects(Array.fromAsync(provider.streamCompletion({
    ...request, reasoningEffort: 'high', responseFormat: 'json_object',
  })), { httpStatus: 400 })
  assert.deepEqual(calls.map(call => [call.backend, call.body.reasoning_effort, call.body.response_format?.type]), [
    ['a', 'high', 'json_object'], ['a', undefined, 'json_object'], ['a', undefined, undefined], ['b', 'high', 'json_object'],
  ])
})

test('failover keeps the exact original deadline signal', async () => {
  const signals = []
  const provider = weightedStreamingProvider(pool(), backend => createOpenAiStreamingProvider({
    endpointUrl, timeoutMs: 10_000,
    async fetch(_url, options) {
      signals.push(options.signal)
      return backend === 'a' ? new Response('', { status: 429 }) : reply.clone()
    },
  }))
  await Array.fromAsync(provider.streamCompletion(request))
  assert.equal(signals.length, 2)
  assert.ok(signals[0])
  assert.equal(signals[1], signals[0])
})

test('a shorter deadline on an alternate still includes time spent on the original route', async () => {
  const calls = []
  const provider = weightedStreamingProvider(pool(), backend => createOpenAiStreamingProvider({
    endpointUrl, timeoutMs: backend === 'a' ? 10_000 : 0,
    async fetch() {
      calls.push(backend)
      return new Response('', { status: 429 })
    },
  }))
  await assert.rejects(Array.fromAsync(provider.streamCompletion(request)), { name: 'TimeoutError' })
  assert.deepEqual(calls, ['a'])
})

test('a later round cannot retry a compatibility failure or switch on a rate limit', async () => {
  for (const [status, detail] of [[400, 'Unsupported parameter: reasoning_effort'], [429, 'rate limited']]) {
    const calls = []
    const provider = weightedStreamingProvider(pool(), backend => createOpenAiStreamingProvider({
      endpointUrl,
      async fetch(_url, options) {
        calls.push([backend, JSON.parse(options.body).reasoning_effort])
        return calls.length === 1 ? reply.clone() : new Response(detail, { status })
      },
    })).forTurn()
    await Array.fromAsync(provider.streamCompletion(request))
    await assert.rejects(Array.fromAsync(provider.streamCompletion({ ...request, reasoningEffort: 'high' })), { httpStatus: status })
    assert.deepEqual(calls, [['a', undefined], ['a', 'high']])
  }
})

test('optional controls do not turn unrelated or unspecified HTTP rejections into retries', async () => {
  for (const detail of ['', 'Unsupported request', 'Invalid tool schema', 'Unsupported parameter: response_format']) {
    let attempts = 0
    const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch() {
      attempts++
      return new Response(detail, { status: 400 })
    } })
    await assert.rejects(Array.fromAsync(provider.streamCompletion({ ...request, disableThinking: true })), { httpStatus: 400 })
    assert.equal(attempts, 1)
  }
})
