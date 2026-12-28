import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFetchWithTimeout } from '../../apps/server/adapters/modelFetch.js'
import type { ChatProviderConfig } from '../../packages/plugin-sdk/contracts/modelGateway.js'
import { classifyChatRequestFailure, executeChatRequestWithRecovery } from '../../apps/server/modules/models/application/chatRequestRecovery.js'
import { buildChatRequestData, resolveChatModel } from '../../apps/server/modules/models/domain/modelGateway.js'

const CONFIG: ChatProviderConfig = {
  providers: 'oneapi',
  chatAiConfig: { chatApiModel: 'gpt-test' },
  useTools: true
}

test('resolveChatModel uses chatApiModel only for the oneapi provider', () => {
  assert.equal(resolveChatModel(CONFIG), 'gpt-test')
  assert.equal(resolveChatModel({ ...CONFIG, providers: 'openai' }), undefined)
  assert.equal(resolveChatModel({}), undefined)
})

test('buildChatRequestData preserves sampling parameters, model, and messages', () => {
  const messages = [{ role: 'user', content: 'hi' }]
  const data = buildChatRequestData(CONFIG, messages, [], 'auto')
  assert.equal(data.model, 'gpt-test')
  assert.equal(data.temperature, 0.7)
  assert.equal(data.top_p, 0.9)
  assert.deepEqual(data.messages, [{ role: 'user', content: 'hi' }])
  assert.equal(data.tools, undefined, 'empty tools are omitted')
})

test('tools are injected only when enabled and selected, and a forced tool is forwarded', () => {
  const tools = [{ type: 'function', function: { name: 't' } }]
  assert.deepEqual(buildChatRequestData(CONFIG, [], tools, 'auto').tools, tools)
  assert.equal(buildChatRequestData(CONFIG, [], tools, 'none').tools, undefined)
  assert.equal(buildChatRequestData({ ...CONFIG, useTools: false }, [], tools, 'auto').tools, undefined)
  const choice = { type: 'function', function: { name: 't' } }
  const forced = buildChatRequestData(CONFIG, [], tools, choice)
  assert.deepEqual(forced.tool_choice, { type: 'function', function: { name: 't' } })
})

test('the compiled default fetchWithTimeout uses the platform fetch', async () => {
  const artifactUrl = new URL('../../../dist/backend/adapters/modelFetch.js', import.meta.url)
  const { fetchWithTimeout }: typeof import('../../apps/server/adapters/modelFetch.js') = await import(artifactUrl.href)
  const response = await fetchWithTimeout('data:text/plain,ok', { method: 'GET' }, 5000)
  assert.equal(response.status, 200)
})

const waitingFetch: typeof fetch = async (_input, options) => new Promise<Response>((_resolve, reject) => {
  options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
})
test('transport timeout converts only its own deadline to friendly error', async () => {
  await assert.rejects(createFetchWithTimeout(waitingFetch)('https://fixture.invalid', {}, 5), /秒没有返回/)
  const original = new Error('socket unavailable')
  await assert.rejects(createFetchWithTimeout(async () => { throw original })('https://fixture.invalid'), error => error === original)
})
test('external cancellation reason and pre-aborted signal survive transport', async () => {
  const controller = new AbortController()
  const reason = new Error('caller cancelled')
  const request = createFetchWithTimeout(waitingFetch)('https://fixture.invalid', { signal: controller.signal }, 1000)
  controller.abort(reason)
  await assert.rejects(request, error => error === reason)
  let called = false
  await assert.rejects(createFetchWithTimeout(async () => { called = true; return new Response() })('https://fixture.invalid', { signal: controller.signal }), error => error === reason)
  assert.equal(called, false)
})
test('successful transport preserves response and removes external abort listener', async () => {
  const response = new Response('ok')
  const controller = new AbortController()
  let received: AbortSignal | null | undefined
  const fetcher: typeof fetch = async (_input, init) => { received = init?.signal; return response }
  const result = await createFetchWithTimeout(fetcher)('https://fixture.invalid', { signal: controller.signal })
  assert.equal(result.status, response.status)
  assert.equal(await result.text(), 'ok')
  controller.abort()
  assert.equal(received?.aborted, false)
})
test('balance exhaustion and thrown authentication failures do not retry', async () => {
  assert.equal(classifyChatRequestFailure({ error: '429 Too Many Requests 余额不足或无可用资源包,请充值。' })?.kind, 'balance')
  assert.equal(classifyChatRequestFailure({ error: '429 rate limit' })?.retryable, true)
  for (const message of ['429 insufficient_quota', '401 unauthorized', '400 invalid request']) {
    let calls = 0
    await executeChatRequestWithRecovery(async () => { calls++; throw new Error(message) }, {}, { retries: 3 })
    assert.equal(calls, 1)
  }
})
test('cancelled retry operation preserves cancellation and stops retries', async () => {
  const controller = new AbortController()
  const reason = new Error('stop')
  let calls = 0
  await assert.rejects(executeChatRequestWithRecovery(async () => {
    calls++; controller.abort(reason); throw reason
  }, {}, { retries: 3, signal: controller.signal }), error => error === reason)
  assert.equal(calls, 1)
})
