import test from 'node:test'
import assert from 'node:assert/strict'
import { sideLLMCall } from '../../apps/server/adapters/sideLLM.js'

const okResponse = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))

test('sideLLMCall 给渠道基址补全 /chat/completions，完整地址保持不变', async () => {
  const endpoints: Parameters<typeof fetch>[0][] = []
  const fetchImpl: typeof fetch = async url => { endpoints.push(url); return okResponse() }
  await sideLLMCall({ url: 'https://open.bigmodel.cn/api/coding/paas/v4', apikey: 'k', model: 'm', messages: [{ role: 'user', content: 'q' }], fetchImpl })
  await sideLLMCall({ url: 'https://open.bigmodel.cn/api/coding/paas/v4/', apikey: 'k', model: 'm', messages: [{ role: 'user', content: 'q' }], fetchImpl })
  await sideLLMCall({ url: 'https://api.deepseek.com/chat/completions', apikey: 'k', model: 'm', messages: [{ role: 'user', content: 'q' }], fetchImpl })
  await sideLLMCall({ url: 'https://x.test/v1', apikey: 'k', model: 'm', messages: [{ role: 'user', content: 'q' }], fetchImpl })
  assert.equal(endpoints[0], 'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions')
  assert.equal(endpoints[1], 'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions')
  assert.equal(endpoints[2], 'https://api.deepseek.com/chat/completions')
  assert.equal(endpoints[3], 'https://x.test/v1/chat/completions')
})

test('vision can disable GLM thinking and retain metered usage for a truncated response', async () => {
  const bodies: Array<{ thinking: unknown; max_tokens: unknown }> = []
  const usage = { prompt_tokens: 50, completion_tokens: 250, completion_tokens_details: { reasoning_tokens: 250 } }
  const fetchImpl: typeof fetch = async (_url, options) => {
    assert.ok(typeof options?.body === 'string')
    const body: unknown = JSON.parse(options.body)
    assert.ok(body && typeof body === 'object')
    bodies.push({ thinking: 'thinking' in body ? body.thinking : undefined, max_tokens: 'max_tokens' in body ? body.max_tokens : undefined })
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '' } }], usage }))
  }
  const options = { apikey: 'fixture', model: 'glm-5.3-flash', maxTokens: 250, messages: [{ role: 'user', content: '描述合成图' }], fetchImpl }
  const url = 'https://open.bigmodel.cn/api/paas/v4'
  const result = await sideLLMCall({ ...options, url, disableThinking: true })
  assert.ok(!result.ok)
  assert.equal(result.code, 'model_response_truncated')
  assert.equal(result.limit, 250)
  assert.deepEqual(result.usage, usage)
  await sideLLMCall({ ...options, url })
  await sideLLMCall({ ...options, url: 'https://provider.example/v1', disableThinking: true })
  assert.deepEqual(bodies.map(body => body.thinking), [{ type: 'disabled' }, undefined, undefined])
  assert.deepEqual(bodies.map(body => body.max_tokens), [250, 250, 250])
})
