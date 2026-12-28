import assert from 'node:assert/strict'
import test from 'node:test'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { createModelPool, weightedStreamingProvider } = await load('bootstrap/standaloneModelPool.js')
const { createOpenAiStreamingProvider } = await load('modules/kernel/infrastructure/openaiStreamingProvider.js')
const context = (sessionId = 'one', agentId = 'agent') => ({ agentId, sessionId })
const request = { model: 'fixture', messages: [], stream: false }
const routes = ['A', 'B'].map(backend => ({ backend, weight: 1 }))
const poolFor = (strategy = 'CacheFirst', stickiness = 'Session', now = Date.now) =>
  createModelPool(routes, now, { strategy, stickiness })
const failure = (httpStatus, retryAfter) => Object.assign(new Error('upstream failure'), { httpStatus, retryAfter })
const answer = backend => ({ type: 'text_delta', delta: backend })
const run = async (provider, ctx = context(), options, input = request) =>
  (await Array.fromAsync(provider.forTurn(ctx).streamCompletion(input, options))).find(chunk => chunk.type === 'text_delta')?.delta
const echo = backend => ({ async *streamCompletion() { yield answer(backend) } })

test('Session and Agent affinity isolate agents and preserve a warm model across turns', async () => {
  for (const stickiness of ['Session', 'Agent']) {
    const provider = weightedStreamingProvider(poolFor('CacheFirst', stickiness), echo)
    assert.equal(await run(provider, context('one', 'first')), 'A')
    assert.equal(await run(provider, context('one', 'second')), 'B')
    assert.equal(await run(provider, context('one', 'first')), 'A')
    assert.equal(await run(provider, context('two', 'first')), 'A')
    assert.equal(await run(provider, context('three', 'first')), stickiness === 'Session' ? 'B' : 'A')
  }
})

test('CacheFirst retries transient HTTP failures in place twice, then surfaces the failure', async () => {
  const calls = []
  const provider = weightedStreamingProvider(poolFor(), backend => ({
    async *streamCompletion() { calls.push(backend); throw failure(503) },
  }))
  await assert.rejects(run(provider), { httpStatus: 503 })
  assert.deepEqual(calls, ['A', 'A', 'A'])
})

test('CacheFirst switches away from an explicit rate limit and keeps the replacement warm', async () => {
  let at = Date.parse('2026-01-01T00:00:00Z')
  const switches = []
  const calls = []
  const pool = poolFor('CacheFirst', 'Session', () => at)
  const provider = weightedStreamingProvider(pool, backend => ({
    async *streamCompletion() {
      calls.push(backend)
      if (backend === 'A' && calls.length === 1) throw failure(429, new Date(at + 1_200_000).toUTCString())
      yield answer(backend)
    },
  }), status => switches.push(status))
  assert.equal(await run(provider), 'B')
  at += 1_199_999
  assert.equal(pool.available('B'), false)
  assert.equal(await run(provider), 'B')
  at++
  assert.equal(pool.available('B'), true)
  assert.equal(await run(provider), 'B')
  assert.deepEqual(calls, ['A', 'B', 'B', 'B'])
  assert.deepEqual(switches, [429])
})

test('short upstream hints still impose a 60-second cooldown and concurrent success cannot revoke it', async () => {
  let at = 0
  const pool = poolFor('Balance', 'Session', () => at)
  const provider = weightedStreamingProvider(pool, backend => ({
    async *streamCompletion() {
      if (backend === 'A') throw failure(429, '1')
      yield answer(backend)
    },
  }))
  assert.equal(await run(provider), 'B')
  pool.succeeded('A')
  at = 59_999
  assert.equal(pool.available('B'), false)
  at++
  assert.equal(pool.available('B'), true)
})

test('Balance accounts for in-flight work and releases the load when the consumer exits early', async () => {
  const pool = poolFor('Balance')
  const provider = weightedStreamingProvider(pool, echo)
  const first = provider.forTurn(context('first')).streamCompletion(request)
  assert.equal((await first.next()).value.delta, 'A')
  const second = provider.forTurn(context('second')).streamCompletion(request)
  assert.equal((await second.next()).value.delta, 'B')
  await first.return()
  assert.equal(await run(provider, context('third')), 'A')
  await second.return()
})

test('balanced fresh turns retain configured weights and PerformanceFirst prefers the quicker route', async () => {
  const weighted = createModelPool([{ backend: 'A', weight: 3 }, { backend: 'B', weight: 1 }], Date.now,
    { strategy: 'Balance', stickiness: 'Session' })
  const balanced = weightedStreamingProvider(weighted, echo)
  const result = []
  for (let index = 0; index < 8; index++) result.push(await run(balanced, context(String(index))))
  assert.equal(result.filter(backend => backend === 'A').length, 6)

  let at = 0
  const fast = weightedStreamingProvider(poolFor('PerformanceFirst', 'Session', () => at), backend => ({
    async *streamCompletion() { at += backend === 'A' ? 100 : 10; yield answer(backend) },
  }))
  assert.equal(await run(fast, context('first')), 'A')
  assert.equal(await run(fast, context('second')), 'B')
  assert.equal(await run(fast, context('third')), 'B')
  assert.equal(await run(fast, context('first')), 'A')
})

test('availability is checked before assigning a sticky backend and again on later rounds', async () => {
  const calls = []
  const enabled = new Set(['B'])
  const provider = weightedStreamingProvider(poolFor(), backend => ({
    async *streamCompletion() { calls.push(backend); yield answer(backend) },
  }), undefined, backend => enabled.has(backend))
  const turn = provider.forTurn(context())
  assert.equal((await Array.fromAsync(turn.streamCompletion(request)))[0].delta, 'B')
  enabled.delete('B')
  enabled.add('A')
  await assert.rejects(Array.fromAsync(turn.streamCompletion(request)), { httpStatus: 429, cooling: true })
  assert.equal(await run(provider), 'A')
  assert.deepEqual(calls, ['B', 'A'])
})

test('compatibility, GraceRetry and switching share the same four HTTP attempts and deadline', async () => {
  const calls = []
  const responses = [
    () => new Response('Unsupported parameter: reasoning_effort', { status: 400 }),
    () => new Response('', { status: 503 }),
    () => new Response('', { status: 429, headers: { 'retry-after': '90' } }),
    () => new Response('Unsupported parameter: reasoning_effort', { status: 400 }),
  ]
  const provider = weightedStreamingProvider(poolFor(), backend => createOpenAiStreamingProvider({
    endpointUrl: 'https://fixture.test',
    async fetch(_url, { signal, body }) {
      const ordinal = calls.length
      calls.push({ backend, signal, effort: JSON.parse(body).reasoning_effort })
      return responses[ordinal]()
    },
  }))
  await assert.rejects(run(provider, context(), undefined, { ...request, reasoningEffort: 'high' }), { httpStatus: 400 })
  assert.deepEqual(calls.map(call => call.backend), ['A', 'A', 'A', 'B'])
  assert.equal(calls[1].effort, undefined)
  assert.ok(calls[0].signal)
  assert.ok(calls.every(call => call.signal === calls[0].signal))
})

test('configured retries reject ambiguity, tool side effects, stale authority and any committed output', async () => {
  for (const scenario of [
    { chunk: answer('partial') },
    { chunk: { type: 'reasoning_delta', delta: 'plan' } },
    { chunk: { type: 'tool_call_delta', index: 0 } },
    { chunk: { type: 'usage', usage: { inputTokens: 0 } } },
    { chunk: { type: 'done', finishReason: 'stop' } },
    { input: { ...request, messages: [{ role: 'tool', content: 'executed' }] } },
    { error: new TypeError('unknown transport failure') },
    { revoke: true },
    { cancel: true },
  ]) {
    let current = true
    const abort = new AbortController()
    const calls = []
    const provider = weightedStreamingProvider(poolFor(), backend => ({
      async *streamCompletion() {
        calls.push(backend)
        if (scenario.chunk) yield scenario.chunk
        if (scenario.revoke) current = false
        if (scenario.cancel) abort.abort()
        throw scenario.error ?? failure(503)
      },
    }))
    await assert.rejects(run(provider, context(), { signal: abort.signal, isCurrent: () => current }, scenario.input))
    assert.deepEqual(calls, ['A'])
  }
})

test('a 429 without Retry-After switches immediately when an alternate is available', async () => {
  const calls = []
  const provider = weightedStreamingProvider(poolFor(), backend => ({
    async *streamCompletion() {
      calls.push(backend)
      if (backend === 'A') throw failure(429)
      yield answer(backend)
    },
  }))
  assert.equal(await run(provider), 'B')
  assert.deepEqual(calls, ['A', 'B'])
})
