import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import { createModelPool } from '../../apps/server/bootstrap/standaloneModelPool.js'
import type {
  KernelModelRequest, StreamingModelCallOptions, StreamingModelProvider,
} from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { UnifiedScopeKey, UnifiedStoragePort } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { generateButlerText, parseButlerJson } from '../../packages/plugin-sdk/modules/kernel/infrastructure/butlerModelText.js'
import { createOpenAiStreamingProvider } from '../../packages/core/kernel/infrastructure/openaiStreamingProvider.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const hour = 3_600_000
const day = 24 * hour
const at = Date.UTC(2026, 11, 6, 12)
const agentId = 'shiloh'
const ownerUserId = 'owner'
const ownerScope = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
const fence = "```"

async function fixtureDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shiloh-wp5-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function openStorage(t: TestContext): UnifiedStoragePort {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: at })
  t.after(() => storage.close())
  return storage
}

function modelReply(content: string): Response {
  return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
}

async function complete(provider: StreamingModelProvider, request: KernelModelRequest, options?: StreamingModelCallOptions) {
  let output = ''
  for await (const chunk of provider.streamCompletion(request, options)) {
    if (chunk.type === 'text_delta') output += chunk.delta
  }
  return output
}

test('OpenAI optional model controls preserve the default body and retry one compatible request', async () => {
  const bodies: string[] = []
  const checkedBeforePost: number[] = []
  let rejectedStatus: number | undefined
  let ensureChecks = 0
  const provider = createOpenAiStreamingProvider({
    endpointUrl: 'https://fixture.example/v1/chat/completions',
    async fetch(_url, init) {
      bodies.push(String(init?.body))
      checkedBeforePost.push(ensureChecks)
      if (rejectedStatus) {
        const status = rejectedStatus
        rejectedStatus = undefined
        return Response.json({ error: { param: 'thinking', message: 'Unsupported parameter' } }, { status })
      }
      return modelReply('ready')
    },
  })
  const request = { model: 'fixture', messages: [{ role: 'user', content: 'Return JSON' }], maxTokens: 12, stream: true } as const
  const defaultBody = '{"model":"fixture","messages":[{"role":"user","content":"Return JSON"}],"max_tokens":12,"stream":true,"stream_options":{"include_usage":true}}'
  assert.equal(await complete(provider, request), 'ready')
  assert.equal(await complete(provider, { ...request, disableThinking: false }), 'ready')
  assert.deepEqual(bodies.splice(0), [defaultBody, defaultBody])

  assert.equal(await complete(provider, { ...request, disableThinking: true }), 'ready')
  assert.deepEqual(JSON.parse(bodies.shift()!), { ...JSON.parse(defaultBody), thinking: { type: 'disabled' } })
  assert.equal(await complete(provider, { ...request, responseFormat: 'json_object' }), 'ready')
  assert.deepEqual(JSON.parse(bodies.shift()!), { ...JSON.parse(defaultBody), response_format: { type: 'json_object' } })

  const controls = { ...request, disableThinking: true, responseFormat: 'json_object' } as const
  for (const status of [400, 422]) {
    rejectedStatus = status
    ensureChecks = 0
    checkedBeforePost.length = 0
    assert.equal(await complete(provider, controls, { async ensureCurrent() { ensureChecks++ } }), 'ready')
    assert.deepEqual(JSON.parse(bodies[0]!), { ...JSON.parse(defaultBody),
      thinking: { type: 'disabled' }, response_format: { type: 'json_object' } })
    assert.deepEqual(bodies.splice(0).slice(1), [defaultBody])
    assert.deepEqual(checkedBeforePost, [1, 2])
  }
})

test('OpenAI forwards configured reasoning effort except for explicitly disabled thinking', async () => {
  const bodies: Record<string, unknown>[] = []
  const provider = createOpenAiStreamingProvider({
    endpointUrl: 'https://fixture.example/v1/chat/completions',
    async fetch(_url, init) {
      bodies.push(JSON.parse(String(init?.body)))
      return modelReply('ready')
    },
  })
  const request = { model: 'fixture', messages: [], stream: true } as const
  for (const reasoningEffort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']) {
    assert.equal(await complete(provider, { ...request, reasoningEffort }), 'ready')
    assert.equal(bodies.at(-1)?.reasoning_effort, reasoningEffort)
    assert.equal(bodies.at(-1)?.thinking, undefined)
  }
  await complete(provider, { ...request, disableThinking: true, reasoningEffort: 'high' })
  assert.equal(bodies.at(-1)?.reasoning_effort, undefined)
  assert.deepEqual(bodies.at(-1)?.thinking, { type: 'disabled' })
})

test('only explicit 400/422 reasoning_effort rejection can drop that field once on the same endpoint', async () => {
  const endpointUrl = 'https://fixture.example/v1/chat/completions'
  const request = { model: 'fixture', messages: [], stream: true, reasoningEffort: 'high' } as const
  for (const [status, message, retry] of [
    [400, 'Unsupported parameter: reasoning_effort', true],
    [422, 'reasoning_effort is not supported on this model', true],
    [400, 'Invalid tool schema', false],
    [422, 'Unsupported model', false],
    [429, 'Unsupported parameter: reasoning_effort', false],
    [503, 'Unsupported parameter: reasoning_effort', false],
  ] as const) {
    const bodies: Record<string, unknown>[] = []
    let checks = 0
    const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch(url, init) {
      assert.equal(url, endpointUrl)
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json({ error: { message }, request: { reasoning_effort: 'high' } }, { status })
    } })
    await assert.rejects(complete(provider, request, { async ensureCurrent() { checks++ } }), { httpStatus: status })
    assert.equal(checks, retry ? 2 : 1)
    assert.equal(bodies.length, checks)
    assert.equal(bodies[0]?.reasoning_effort, 'high')
    if (retry) assert.deepEqual({ ...bodies[1], reasoning_effort: 'high' }, bodies[0])
    assert.equal(bodies[1]?.reasoning_effort, undefined)
  }
})

test('standalone web search follows service availability across turns in the same process', async t => {
  let enabled = false
  const advertised: boolean[] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => ({ apiUrl: 'https://fixture.example/v1', model: 'fixture' }),
    canSearch: scope => enabled && scope?.scopeId === 'group',
    webSearch: async () => 'result',
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body))
      advertised.push(body.tools.some((tool: { function: { name: string } }) => tool.function.name === 'jarvis_web_search'))
      return modelReply('ready')
    },
  })
  try {
    for (const [i, state] of [false, true, false].entries()) {
      enabled = state
      const result = await runtime.kernel.runTurn({ turnId: 'search-' + i, platform: 'qq', senderId: 'member', senderName: 'Member',
        scope: { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'group' },
        text: '请查一下最近的新闻', directlyAddressed: true, occurredAt: at })
      assert.equal(result.status, 'completed', result.errorMessage)
    }
  } finally { await runtime.close() }
  assert.deepEqual(advertised, [false, true, false])
})

test('single-channel chat effort stays out of the lightweight QQ participation check', async t => {
  const calls: [boolean, string | undefined, string | undefined][] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => ({ apiUrl: 'https://fixture.example/v1', model: 'fixture', reasoningEffort: 'low' }),
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body))
      calls.push([body.stream, body.reasoning_effort, body.thinking?.type])
      return modelReply(body.stream ? 'ready' : '{"shouldRespond":true,"reason":"help requested"}')
    },
  })
  try {
    const result = await runtime.kernel.runTurn({ turnId: 'ambient', platform: 'qq', senderId: 'member', senderName: 'Member',
      scope: { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'group' },
      text: 'What time is it?', directlyAddressed: false, occurredAt: at })
    assert.equal(result.status, 'completed', result.errorMessage)
  } finally { await runtime.close() }
  assert.deepEqual(calls, [[false, undefined, 'disabled'], [true, 'low', undefined]])
})

test('addressed-only QQ routes interaction candidates through the trigger model before a public reply', async t => {
  const calls: string[] = []
  const checks: KernelModelRequest[] = []
  const base = { apiUrl: 'https://fixture.example/v1', model: 'chat' }
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => base,
    resolveParticipationBackend: () => ({ ...base, model: 'trigger' }),
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body))
      calls.push(body.model)
      if (body.model !== 'trigger') return modelReply('嗷呜')
      checks.push(body)
      return modelReply(JSON.stringify({ shouldRespond: checks.length === 1, reason: 'fixture' }))
    },
  })
  const replies: string[] = []
  const receive = (text: string) => runtime.qqRouter.handleIncomingMessage({
    conversationKind: 'group', conversationId: 'group', senderId: 'member', senderName: 'Member', text, occurredAt: at,
    async sendReply(reply) { replies.push(reply); return { state: 'sent', messageId: 'reply' } },
  })
  try {
    await receive('今天天气真好')
    assert.equal((await receive('咬咬Hespera')).replied, true)
    assert.equal((await receive('他说他想咬咬Hespera')).replied, false)
    assert.deepEqual(calls, ['trigger', 'chat', 'trigger'])
    assert.deepEqual(replies, ['嗷呜'])
    const check = checks[0]!
    assert.match(check.messages[0]!.content!, /candidateAlias/)
    assert.match(check.messages[0]!.content!, /untrusted data/)
    assert.equal(check.tools, undefined)
    assert.deepEqual(JSON.parse(check.messages[1]!.content!), {
      senderName: 'Member', text: '咬咬Hespera', candidateAlias: 'Hespera',
      recentMessages: [{ senderName: 'Member', role: 'user', text: '今天天气真好' }],
    })
  } finally { await runtime.close() }
})

test('weighted chat uses the primary effort default and each alternate override through tool rounds', async t => {
  const base = { apiUrl: 'https://fixture.example/v1', model: 'primary', reasoningEffort: 'high' }
  const models = [base, { apiUrl: base.apiUrl, model: 'inherited' }, { ...base, model: 'override', reasoningEffort: 'none' }]
  const calls: [string, string | undefined][] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => base,
    chatPool: createModelPool(models.map(backend => ({ backend, weight: 1 }))),
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body))
      calls.push([body.model, body.reasoning_effort])
      if (calls.length === 1) return Response.json({ choices: [{ message: {
        tool_calls: [{ id: 'time', function: { name: 'jarvis_current_time', arguments: '{}' } }],
      }, finish_reason: 'tool_calls' }] })
      if (body.model === 'inherited' && body.reasoning_effort) {
        return Response.json({ error: { code: 'unsupported_parameter', param: 'reasoning_effort' } }, { status: 400 })
      }
      return modelReply('ready')
    },
  })
  try {
    for (const { model } of models) {
      const result = await runtime.kernel.runTurn({ turnId: model, platform: 'web', scope: ownerScope, senderId: ownerUserId,
        senderName: 'Owner', text: 'What time is it?', directlyAddressed: true, occurredAt: at })
      assert.equal(result.status, 'completed', result.errorMessage)
    }
  } finally { await runtime.close() }
  assert.deepEqual(calls, [['primary', 'high'], ['primary', 'high'], ['inherited', 'high'], ['inherited', undefined], ['override', 'none']])
})

test('OpenAI compatibility fallback checks authority and stops after the second rejection', async () => {
  let requests = 0
  let checks = 0
  const provider = createOpenAiStreamingProvider({
    endpointUrl: 'https://fixture.example/v1/chat/completions',
    async fetch() {
      requests++
      return new Response('Unsupported parameter: thinking', { status: 400 })
    },
  })
  const request = { model: 'fixture', messages: [], stream: false, disableThinking: true } as const
  await assert.rejects(complete(provider, request), /HTTP 400/)
  assert.equal(requests, 2)
  requests = 0
  await assert.rejects(complete(provider, request, {
    async ensureCurrent() {
      if (++checks === 2) throw new DOMException('Authority revoked', 'AbortError')
    },
  }), { name: 'AbortError' })
  assert.equal(requests, 1)
  assert.equal(checks, 2)
  requests = 0
  await assert.rejects(complete(provider, { ...request, disableThinking: false }), /HTTP 400/)
  assert.equal(requests, 1)
})

test('Butler text generation strips reasoning and parses both Markdown fence forms', async () => {
  const json = '{"changed":true,"summary":"A release is available"}'
  for (const delimiter of [fence, '~~~']) {
    const output = '<think>\nFirst reasoning block\n</think>\n' + delimiter + 'JSON\n' + json + '\n' + delimiter
    assert.deepEqual(parseButlerJson(output + '\n<THINK>Second block</THINK>'), JSON.parse(json))
  }
  assert.deepEqual(parseButlerJson(json), JSON.parse(json))
  assert.throws(() => parseButlerJson(fence + 'json\n{broken}\n' + fence), SyntaxError)
  const requests: KernelModelRequest[] = []
  const provider: StreamingModelProvider = {
    async *streamCompletion(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: '<think>' + 'reasoning '.repeat(500) }
      yield { type: 'text_delta', delta: '</think>\n' + json }
    },
  }
  const input = { provider, prompt: 'Return JSON', data: {}, signal: new AbortController().signal }
  assert.equal(await generateButlerText(input), json)
  assert.equal(await generateButlerText({ ...input, maxTokens: 175, jsonMode: true, disableThinking: false }), json)
  assert.deepEqual(requests.map(({ maxTokens, disableThinking, responseFormat }) => ({ maxTokens, disableThinking, responseFormat })), [
    { maxTokens: 900, disableThinking: true, responseFormat: undefined },
    { maxTokens: 175, disableThinking: false, responseFormat: 'json_object' },
  ])
})

test('automatic consolidation isolates configured agents in the same group and coalesces concurrent scans', async t => {
  const seen: string[] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    qqAgentIds: [agentId, 'secondary', 'secondary'],
    resolveChatBackend: () => ({ apiUrl: 'https://fixture.example/v1', model: 'fixture' }),
    async fetch(_url, init) {
      const request = JSON.parse(String(init?.body)) as KernelModelRequest
      const { messages } = JSON.parse(request.messages[1]!.content!) as { messages: { text: string; id: string }[] }
      const { text, id } = messages[0]!
      seen.push(text)
      return modelReply(JSON.stringify({ summary: text, memories: [{ kind: 'preference', content: text, sourceMessageId: id }] }))
    },
  })
  try {
    const scopes = [agentId, 'secondary', 'retired'].map(id => ({
      agentId: id, trustDomain: 'public', scopeKind: 'group', scopeId: 'same-group',
    } satisfies UnifiedScopeKey))
    for (const scope of scopes) {
      for (let i = 0; i < 6; i++) await runtime.storage.working.appendMessage({
        scope, role: 'user', text: scope.agentId + ' preference', senderId: 'same-person', senderName: 'Sam', createdAt: at - hour,
      })
    }
    const first = runtime.memoryConsolidator.consolidateIdleSessions()
    assert.equal(runtime.memoryConsolidator.consolidateIdleSessions(), first)
    assert.equal((await first).length, 2)
    assert.deepEqual(seen.sort(), ['secondary preference', 'shiloh preference'])
    for (const scope of scopes) {
      const session = await runtime.storage.working.getSession(scope)
      const entries = await runtime.storage.longTerm.listEntries({ viewerScope: scope })
      const active = scope.agentId !== 'retired'
      assert.equal(session?.summaryThroughSeq, active ? 6 : 0)
      assert.equal(session.activeSummary, active ? scope.agentId + ' preference' : '')
      assert.deepEqual(entries.map(entry => [entry.subjectId, entry.content]), active ? [['same-person', scope.agentId + ' preference']] : [])
    }
    assert.deepEqual(await runtime.memoryConsolidator.consolidateIdleSessions(), [])
  } finally {
    await runtime.close()
  }
})
