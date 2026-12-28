import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type {
  KernelModelRequest,
  KernelStreamEvent,
  KernelToolDefinition,
  KernelTurnInput,
  ModelStreamChunk,
  StreamingModelProvider,
} from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { PersonaExtensionPipeline } from '../../packages/plugin-sdk/contracts/personaExtension.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createSseStreamParser, createToolCallAccumulator } from '../../packages/core/kernel/domain/sseStreamParser.js'
import { classifyKernelTurn, composeKernelSystemPrompt } from '../../packages/plugin-sdk/modules/kernel/domain/turnClassifier.js'
import { createAgentKernel, type AgentKernelOptions } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createOpenAiStreamingProvider } from '../../packages/core/kernel/infrastructure/openaiStreamingProvider.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const ownerScope = { trustDomain: 'owner', agentId: 'shiloh', scopeKind: 'private', scopeId: 'owner-dm' } satisfies UnifiedScopeKey
const groupScope = { trustDomain: 'public', agentId: 'shiloh', scopeKind: 'group', scopeId: 'group-a' } satisfies UnifiedScopeKey
const endpointUrl = 'https://model.example.test/v1/chat/completions'
const timestamp = 2_000
const modelRequest: KernelModelRequest = { model: 'test-model', messages: [{ role: 'user', content: 'Hello' }], stream: true }

function turn(overrides: Partial<KernelTurnInput> = {}): KernelTurnInput {
  return {
    turnId: 'turn-1', platform: 'web', scope: ownerScope, senderId: 'owner-1', senderName: 'Lin',
    text: '你好', directlyAddressed: false, occurredAt: 1_000, ...overrides,
  }
}

function setupKernel(context: TestContext, modelProvider: StreamingModelProvider, options: Partial<AgentKernelOptions> = {}) {
  const storage = createSqliteUnifiedStorage({ now: timestamp })
  context.after(() => storage.close())
  const kernel = createAgentKernel({ storage, modelProvider, defaultModel: 'test-model', baseSystemPrompt: 'You are Shiloh.', now: () => timestamp, ...options })
  return { kernel, storage }
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = []
  for await (const value of stream) collected.push(value)
  return collected
}

function sseResponse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
}

test('classifies owner and public turns and gates only unaddressed public turns', () => {
  const cases = [
    [ownerScope, false, '你好呀', undefined, 'owner_direct', 'casual_chat', false],
    [{ ...ownerScope, scopeKind: 'device' }, false, '为什么会这样？', undefined, 'owner_direct', 'question', false],
    [ownerScope, false, ' /restart', undefined, 'owner_direct', 'owner_command', true],
    [ownerScope, true, '#ops', undefined, 'owner_direct', 'owner_command', true],
    [ownerScope, true, '查看日志', undefined, 'owner_direct', 'owner_command', true],
    [ownerScope, false, '帮我完成这件事', undefined, 'owner_direct', 'owner_command', true],
    [ownerScope, false, '帮我重启容器', undefined, 'owner_direct', 'device_control', true],
    [ownerScope, false, '请翻译这段话', undefined, 'owner_direct', 'explicit_task', true],
    [groupScope, true, '@Shiloh，检查NAS', undefined, 'public_addressed', 'device_control', true],
    [groupScope, true, '帮我分析一下这个问题', undefined, 'public_addressed', 'explicit_task', true],
    [groupScope, true, 'How much time is left?', undefined, 'public_addressed', 'question', false],
    [groupScope, true, '晚上好', undefined, 'public_addressed', 'casual_chat', false],
    [groupScope, false, '晚上好', undefined, 'public_ambient', 'ambient_group', false],
    [groupScope, false, '总结刚才的内容', undefined, 'public_ambient', 'explicit_task', true],
    [groupScope, false, '关灯', 'question', 'public_ambient', 'question', false],
  ] as const

  for (const [scope, directlyAddressed, text, forcedIntent, mode, intent, taskFirst] of cases) {
    const classification = classifyKernelTurn({ scope, directlyAddressed, text, ...(forcedIntent ? { forcedIntent } : {}) })
    assert.deepEqual(
      [classification.mode, classification.intent, classification.taskFirst, classification.requiresParticipationPreCheck],
      [mode, intent, taskFirst, mode === 'public_ambient'],
      text,
    )
  }
})

test('layers task guidance, scoped context and supplied persona content', () => {
  const classification = classifyKernelTurn(turn({ text: '请翻译这段话' }))
  assert.deepEqual(composeKernelSystemPrompt({
    baseSystemPrompt: '  Identity  ',
    classification,
    workingSummary: '  Summary  ',
    longTermMemoryLines: ['', '  Retrieved fact  '],
    personaPromptBlock: '  Task-compatible style  ',
  }).split('\n\n'), [
    'Identity',
    '当前为明确任务/指令，优先准确、直接、高效地完成请求与调用工具，不被闲聊情绪或作息状态干扰。',
    '【会话摘要，仅供参考】\nSummary',
    '【检索到的记忆，仅供参考】\n- Retrieved fact',
    '【人设扩展】\nTask-compatible style',
  ])
  assert.equal(composeKernelSystemPrompt({ baseSystemPrompt: 'Identity', classification: classifyKernelTurn(turn()) }), 'Identity')
})

test('parses split CRLF SSE frames and assembles interleaved native tool calls', () => {
  const parser = createSseStreamParser()
  const accumulator = createToolCallAccumulator()
  const wire = [
    ': keepalive', '',
    'data: {"choices":[',
    `data: ${JSON.stringify({ delta: {
      content: '你好', reasoning_content: 'plan', tool_calls: [
        { index: 1, id: 'call_', function: { name: 'sta' } },
        { index: 0, id: 'ca', function: { name: 're', arguments: '{"q":' } },
      ],
    } })}]}`, '',
    `data:${JSON.stringify({ choices: [{ delta: {
      reasoning: ' check', tool_calls: [
        { index: 0, id: 'll_read', function: { name: 'ad', arguments: '"雪"}' } },
        { index: 1, id: 'status', function: { name: 'tus' } },
      ],
    } }] })}`, '',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}', '',
    'data: {"choices":[],"usage":{"prompt_tokens":14,"completion_tokens":8,"prompt_tokens_details":{"cached_tokens":5},"total_tokens":22}}', '',
    'data: [DONE]', '', '',
  ].join('\r\n')
  const chunks: ModelStreamChunk[] = []
  for (let index = 0; index < wire.length; index += 3) chunks.push(...parser.push(wire.slice(index, index + 3)))
  chunks.push(...parser.flush())
  for (const chunk of chunks) if (chunk.type === 'tool_call_delta') accumulator.push(chunk)

  assert.deepEqual(chunks.filter(chunk => chunk.type !== 'tool_call_delta'), [
    { type: 'text_delta', delta: '你好' },
    { type: 'reasoning_delta', delta: 'plan' },
    { type: 'reasoning_delta', delta: ' check' },
    { type: 'done', finishReason: 'tool_calls' },
    { type: 'usage', usage: { inputTokens: 14, outputTokens: 8, cachedTokens: 5, totalTokens: 22 } },
  ])
  assert.deepEqual(accumulator.finalize(), [
    { id: 'call_read', name: 'read', argumentsJson: '{"q":"雪"}' },
    { id: 'call_status', name: 'status', argumentsJson: '{}' },
  ])
})

test('flushes an unterminated marker and accepts standalone records without blank separators', () => {
  const parser = createSseStreamParser()
  assert.deepEqual(parser.push('data:{"choices":[{"finish_reason":"stop"}]}\ndata:{"usage":{"input_tokens":0,"output_tokens":2}}\ndata:'), [])
  assert.deepEqual(parser.push(' [DONE]'), [])
  assert.deepEqual(parser.flush(), [
    { type: 'done', finishReason: 'stop' }, { type: 'usage', usage: { inputTokens: 0, outputTokens: 2 } },
  ])
  assert.deepEqual(parser.flush(), [])
})

test('posts OpenAI wire messages and streams split UTF-8 before EOF', async () => {
  const encoder = new TextEncoder()
  const first = encoder.encode('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n')
  const split = first.indexOf(0xe4) + 1
  let writer!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = controller
      writer.enqueue(first.subarray(0, split))
      writer.enqueue(first.subarray(split))
    },
  })
  const tools = [{ type: 'function', function: { name: 'lookup', description: 'Look up a value', parameters: { type: 'object' } } }] as const
  let fetchCalls = 0
  let authorityChecks = 0
  const provider = createOpenAiStreamingProvider({
    endpointUrl,
    apiKey: 'test-key',
    headers: { 'X-Trace-Id': 'trace-id' },
    async fetch(url, init) {
      fetchCalls++
      assert.equal(authorityChecks, 1)
      assert.equal(url, endpointUrl)
      assert.equal(init?.method, 'POST')
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('authorization'), 'Bearer test-key')
      assert.equal(headers.get('content-type'), 'application/json')
      assert.equal(headers.get('x-trace-id'), 'trace-id')
      assert.deepEqual(JSON.parse(String(init?.body)), {
        model: 'test-model', tools, temperature: 0.25, max_tokens: 50, stream: true, stream_options: { include_usage: true },
        messages: [
          { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"id":1}' } }] },
          { role: 'tool', content: 'found', name: 'lookup', tool_call_id: 'call-1' },
        ],
      })
      return sseResponse(body)
    },
  })
  const iterator = provider.streamCompletion({
    ...modelRequest, tools, temperature: 0.25, maxTokens: 50,
    messages: [
      { role: 'assistant', content: null, toolCalls: [{ id: 'call-1', name: 'lookup', argumentsJson: '{"id":1}' }] },
      { role: 'tool', content: 'found', name: 'lookup', toolCallId: 'call-1' },
    ],
  }, { async ensureCurrent() { authorityChecks++ } })[Symbol.asyncIterator]()
  try {
    assert.deepEqual(await iterator.next(), { value: { type: 'text_delta', delta: '你好' }, done: false })
    assert.equal(authorityChecks, 2)
    writer.enqueue(encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'))
    writer.close()
    assert.deepEqual(await iterator.next(), { value: { type: 'done', finishReason: 'stop' }, done: false })
    assert.equal((await iterator.next()).done, true)
    assert.equal(fetchCalls, 1)
    assert.equal(authorityChecks, 3)
  } finally {
    await iterator.return?.()
  }
})

test('normalizes JSON fallback for both streaming and non-streaming requests', async () => {
  for (const stream of [true, false]) {
    const provider = createOpenAiStreamingProvider({
      endpointUrl,
      async fetch(_url, init) {
        const request = JSON.parse(String(init?.body))
        assert.equal(request.stream, stream)
        assert.deepEqual(request.stream_options, stream ? { include_usage: true } : undefined)
        return Response.json({
          choices: [{
            message: {
              content: 'I will look it up.', reasoning_content: 'Need a value.',
              tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
            },
            finish_reason: 'tool_calls',
          }],
          usage: { input_tokens: 5, output_tokens: 7, prompt_tokens_details: { cached_tokens: 2 }, total_tokens: 12 },
        })
      },
    })
    assert.deepEqual(await collect(provider.streamCompletion({ ...modelRequest, stream })), [
      { type: 'text_delta', delta: 'I will look it up.' },
      { type: 'reasoning_delta', delta: 'Need a value.' },
      { type: 'tool_call_delta', index: 0, id: 'call-1', name: 'lookup', argumentsDelta: '{}' },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 7, cachedTokens: 2, totalTokens: 12 } },
      { type: 'done', finishReason: 'tool_calls' },
    ])
  }
})

test('rechecks authority after the asynchronous check and before fetching', async () => {
  let current = true
  let fetched = false
  const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch() { fetched = true; return Response.json({}) } })
  await assert.rejects(collect(provider.streamCompletion(modelRequest, {
    isCurrent: () => current,
    async ensureCurrent() {
      await Promise.resolve()
      current = false
    },
  })), /authority revoked/u)
  assert.equal(fetched, false)
})

test('cancels the reader when a running SSE request is aborted or revoked', async () => {
  for (const interruption of ['abort', 'revocation'] as const) {
    let cancelled = false
    let current = true
    const abort = new AbortController()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'))
      },
      cancel() { cancelled = true },
    })
    const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch() { return sseResponse(body) } })
    const iterator = provider.streamCompletion(modelRequest, { signal: abort.signal, isCurrent: () => current })[Symbol.asyncIterator]()
    try {
      assert.deepEqual(await iterator.next(), { value: { type: 'text_delta', delta: 'first' }, done: false })
      if (interruption === 'abort') {
        const pendingRead = iterator.next()
        abort.abort(new Error('request cancelled'))
        await assert.rejects(pendingRead, /request cancelled/u)
      } else {
        current = false
        await assert.rejects(iterator.next(), /authority revoked/u)
      }
      assert.equal(cancelled, true)
      assert.equal(body.locked, false)
    } finally {
      await iterator.return?.()
    }
  }
})

test('includes HTTP status and a bounded response body in provider errors', async () => {
  const provider = createOpenAiStreamingProvider({
    endpointUrl,
    async fetch() { return new Response(`rate limit ${'x'.repeat(2_000)} omitted-tail`, { status: 429, statusText: 'Too Many Requests' }) },
  })
  await assert.rejects(collect(provider.streamCompletion(modelRequest)), (error: Error) => {
    assert.match(error.message, /HTTP 429 Too Many Requests\): rate limit/u)
    assert.ok(error.message.length < 1_100)
    assert.doesNotMatch(error.message, /omitted-tail/u)
    return true
  })
})

test('streams an owner turn in one model call and persists both messages', async context => {
  const events: KernelStreamEvent[] = []
  let requests = 0
  let preChecks = 0
  const { kernel, storage } = setupKernel(context, {
    async *streamCompletion(request) {
      requests++
      assert.deepEqual(request.messages, [{ role: 'system', content: 'You are Shiloh.' }, { role: 'user', content: '你好' }])
      assert.equal(request.stream, true)
      yield { type: 'reasoning_delta', delta: 'Greeting' }
      assert.deepEqual(events.map(event => event.type), ['turn_classified', 'reasoning_delta'])
      yield { type: 'text_delta', delta: '你好' }
      assert.equal(events.at(-1)?.type, 'text_delta')
      yield { type: 'text_delta', delta: '，Lin！' }
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 3 } }
      yield { type: 'done', finishReason: 'stop' }
    },
  }, { async participationPreCheck() { preChecks++; return { shouldRespond: false, reason: 'Quiet' } } })

  const result = await kernel.runTurn(turn({ platformMessageId: 'web-1' }), event => events.push(event))
  assert.equal(requests, 1)
  assert.equal(preChecks, 0)
  assert.equal(result.status, 'completed')
  assert.equal(result.classification.mode, 'owner_direct')
  assert.equal(result.rounds, 1)
  assert.equal(result.replyText, '你好，Lin！')
  assert.deepEqual(result.usage, { inputTokens: 5, outputTokens: 3 })
  assert.deepEqual(events.at(-1), { type: 'turn_complete', result })
  const messages = await storage.working.listRecentMessages(ownerScope)
  assert.deepEqual(messages.map(({ role, text, platformMessageId, senderId }) => [role, text, platformMessageId, senderId]), [
    ['user', '你好', 'web-1', 'owner-1'], ['assistant', '你好，Lin！', null, 'shiloh'],
  ])
})

test('runs L0 and L1 tools in a native round and streams the answer using their results', async context => {
  const operations: string[] = []
  const tools: KernelToolDefinition[] = [
    {
      name: 'read_note', description: 'Read a note', parameters: { type: 'object' }, riskTier: 'L0_READ',
      async execute(args, toolContext) {
        assert.deepEqual(args, { id: 3 })
        assert.equal(toolContext.taskFirst, true)
        await toolContext.ensureCurrent()
        operations.push('read')
        return { status: 'succeeded', content: 'note three' }
      },
    },
    {
      name: 'save_note', description: 'Save a note', parameters: { type: 'object' }, riskTier: 'L1_SAFE_WRITE',
      async execute(args) {
        assert.deepEqual(args, { text: 'draft' })
        operations.push('save')
        return { status: 'succeeded', content: 'saved' }
      },
    },
  ]
  let round = 0
  const { kernel } = setupKernel(context, {
    async *streamCompletion(request) {
      round++
      assert.deepEqual(request.tools?.map(spec => spec.function.name), ['read_note', 'save_note'])
      if (round === 1) {
        yield { type: 'tool_call_delta', index: 1, id: 'save-1', name: 'save_note', argumentsDelta: '{"text":"draft"}' }
        yield { type: 'tool_call_delta', index: 0, id: 'read-', name: 'read_', argumentsDelta: '{"id":' }
        yield { type: 'tool_call_delta', index: 0, id: '1', name: 'note', argumentsDelta: '3}' }
        yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 12, totalTokens: 20 } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        assert.deepEqual(request.messages.slice(-3), [
          { role: 'assistant', content: null, toolCalls: [
            { id: 'read-1', name: 'read_note', argumentsJson: '{"id":3}' },
            { id: 'save-1', name: 'save_note', argumentsJson: '{"text":"draft"}' },
          ] },
          { role: 'tool', toolCallId: 'read-1', name: 'read_note', content: 'note three' },
          { role: 'tool', toolCallId: 'save-1', name: 'save_note', content: 'saved' },
        ])
        yield { type: 'text_delta', delta: 'Read and saved.' }
        yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } }
      }
    },
  }, { toolResolver: () => tools })
  const events: KernelStreamEvent[] = []
  const result = await kernel.runTurn(turn({ text: '整理这些笔记' }), event => events.push(event))
  assert.equal(result.status, 'completed')
  assert.equal(result.rounds, 2)
  assert.equal(result.replyText, 'Read and saved.')
  assert.equal(result.toolCallsExecuted, 2)
  assert.deepEqual(result.usage, { inputTokens: 28, outputTokens: 17, totalTokens: 45 })
  assert.deepEqual(operations, ['read', 'save'])
  assert.deepEqual(events.map(event => event.type), [
    'turn_classified', 'tool_call_start', 'tool_call_result', 'tool_call_start', 'tool_call_result', 'text_delta', 'turn_complete',
  ])
})

test('pins the selected provider through tool execution and synthesis, then reselects for the next turn', async context => {
  let selections = 0
  const requests: number[] = []
  const { kernel } = setupKernel(context, {
    async *streamCompletion() { assert.fail('Expected a turn-scoped provider') },
    forTurn() {
      const channel = ++selections
      return {
        async *streamCompletion(request) {
          requests.push(channel)
          if (request.tools) yield { type: 'tool_call_delta', index: 0, id: 'lookup', name: 'lookup' }
          else yield { type: 'text_delta', delta: 'Done' }
        },
      }
    },
  }, {
    maxToolRounds: 1,
    toolResolver: () => [{
      name: 'lookup', description: 'Lookup', parameters: {}, riskTier: 'L0_READ', readOnly: true,
      async execute() { return { status: 'succeeded', content: 'Found.' } },
    }],
  })
  assert.equal((await kernel.runTurn(turn())).status, 'completed')
  assert.equal((await kernel.runTurn(turn({ turnId: 'turn-2' }))).status, 'completed')
  assert.deepEqual(requests, [1, 1, 2, 2])
})

test('records an ambient message once and skips the main model when participation declines', async context => {
  let preChecks = 0
  let requests = 0
  const { kernel, storage } = setupKernel(context, {
    async *streamCompletion() { requests++ },
  }, {
    async participationPreCheck(input) {
      preChecks++
      assert.equal(input.text, '晚上好')
      assert.deepEqual(input.recentMessages, [])
      return { shouldRespond: false, reason: 'Conversation is between group members' }
    },
  })
  const input = turn({ scope: groupScope, platform: 'qq', platformMessageId: 'group-msg-1', text: '晚上好' })
  const stream = kernel.streamTurn(input)
  const events: KernelStreamEvent[] = []
  let next = await stream.next()
  while (!next.done) {
    events.push(next.value)
    next = await stream.next()
  }
  assert.equal(next.value.status, 'skipped')
  assert.equal(next.value.rounds, 0)
  assert.deepEqual(events[1], { type: 'skipped', reason: 'Conversation is between group members' })
  assert.deepEqual(events[2], { type: 'turn_complete', result: next.value })
  assert.equal((await kernel.runTurn(input)).status, 'skipped')
  assert.equal(preChecks, 2)
  assert.equal(requests, 0)
  assert.deepEqual((await storage.working.listRecentMessages(groupScope)).map(message => message.platformMessageId), ['group-msg-1'])
})

test('keeps owner and redacted memories out of a public prompt', async context => {
  const groupB = { ...groupScope, scopeId: 'group-b' }
  const prompts: string[] = []
  let preChecks = 0
  const { kernel, storage } = setupKernel(context, {
    async *streamCompletion(request) {
      prompts.push(request.messages[0]?.content ?? '')
      yield { type: 'text_delta', delta: 'Found the available project notes.' }
    },
  }, { async participationPreCheck() { preChecks++; return { shouldRespond: false, reason: 'Quiet' } } })

  for (const [scope, content, subjectId] of [
    [ownerScope, 'lunar project owner-secret', 'owner-1'],
    [groupScope, 'lunar project public-summary', 'group-member'],
    [groupScope, 'lunar project redacted-note', 'redacted-member'],
    [groupB, 'lunar project other-scene-note', 'redacted-member'],
  ] as const) {
    await storage.longTerm.upsertEntry({
      scope, content, subjectId, kind: 'knowledge', epistemic: 'reported', now: 1_000,
      provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), occurredAt: 1_000 },
    })
  }
  await storage.longTerm.recordRedaction({
    agentId: groupScope.agentId, subjectId: 'redacted-member', scopeKey: serializeUnifiedScopeKey(groupScope),
    disabled: true, erasedBeforeAt: 0, updatedAt: 1_500,
  })

  const text = 'What do we know about the lunar project?'
  await kernel.runTurn(turn({ text }))
  await kernel.runTurn(turn({ turnId: 'public-turn', scope: groupScope, directlyAddressed: true, text }))
  await kernel.runTurn(turn({ turnId: 'group-b-turn', scope: groupB, directlyAddressed: true, text }))
  assert.equal(preChecks, 0)
  assert.match(prompts[0] ?? '', /owner-secret/u)
  assert.match(prompts[1] ?? '', /public-summary/u)
  assert.doesNotMatch(prompts[1] ?? '', /owner-secret|redacted-note|other-scene-note/u)
  assert.match(prompts[2] ?? '', /other-scene-note/u)
  assert.doesNotMatch(prompts[2] ?? '', /owner-secret|redacted-note/u)
})

test('passive recall skips acknowledgements and expands short follow-ups from the prior user topic', async context => {
  const prompts: string[] = []
  const embedded: string[] = []
  const { kernel, storage } = setupKernel(context, {
    async *streamCompletion(request) {
      prompts.push(request.messages[0]?.content ?? '')
      yield { type: 'text_delta', delta: 'I can help.' }
    },
  }, {
    workingHistoryLimit: 10,
    embeddingPort: {
      configured: true,
      async embed(text) {
        embedded.push(text)
        return { vector: [1, 0], model: 'test-embedding' }
      },
    },
  })
  const search = context.mock.method(storage.longTerm, 'hybridSearch')
  const scopeKey = serializeUnifiedScopeKey(ownerScope)
  for (const [id, content, embedding] of [
    ['lexical', 'Orchard irrigation schedule', undefined],
    ['semantic', 'Pear trees need a bit more water', [1, 0]],
    ['noise', 'Garage parking permit', [0.4, 0.9165]],
  ] as const) {
    await storage.longTerm.upsertEntry({
      id, scope: ownerScope, content, kind: 'knowledge', epistemic: 'reported', now: 1_000,
      provenance: { sourceScopeKey: scopeKey, occurredAt: 1_000 },
      ...(embedding ? { embedding, embeddingModel: 'test-embedding' } : {}),
    })
  }

  const topic = `Orchard irrigation plan ${'more detail '.repeat(20)}`
  assert.equal((await kernel.runTurn(turn({ text: topic }))).status, 'completed')
  for (const text of ['OK!', '好的', '嗯嗯', '收到，谢谢！', '哈哈哈', '了解', '明白', '行', '是的', '对', '？', '...']) {
    assert.equal((await kernel.runTurn(turn({ turnId: `phatic-${text}`, text }))).status, 'completed')
    assert.doesNotMatch(prompts.at(-1) ?? '', /irrigation schedule|more water/u)
  }
  assert.deepEqual(embedded, [topic])
  assert.equal(search.mock.callCount(), 1)

  const followUp = '然后呢？'
  assert.equal((await kernel.runTurn(turn({ turnId: 'follow-up', text: followUp }))).status, 'completed')
  const expanded = `${topic.trim().slice(0, 200)}\n${followUp}`
  assert.equal(embedded.at(-1), expanded)
  assert.equal(search.mock.calls.at(-1)?.arguments[0].queryText, expanded)
  assert.equal(search.mock.calls.at(-1)?.arguments[0].minVectorSimilarity, 0.45)
  assert.match(prompts.at(-1) ?? '', /Orchard irrigation schedule/u)
  assert.match(prompts.at(-1) ?? '', /Pear trees need a bit more water/u)
  assert.doesNotMatch(prompts.at(-1) ?? '', /Garage parking permit/u)
  assert.equal((await storage.longTerm.getEntry('noise'))?.lastAccessedAt, null)

  await kernel.runTurn(turn({ turnId: 'second-follow-up', text: '为什么？' }))
  assert.equal(embedded.at(-1), `${topic.trim().slice(0, 200)}\n为什么？`)

  for (const text of ['AI', '谁？']) {
    await kernel.runTurn(turn({ turnId: `substantive-${text}`, text }))
    assert.equal(embedded.at(-1), text)
  }
})

test('passive recall accepts an explicit threshold and acknowledgement override', async context => {
  const { kernel, storage } = setupKernel(context, {
    async *streamCompletion() { yield { type: 'text_delta', delta: 'Done.' } },
  }, {
    minMemoryVectorSimilarity: 0.65,
    skipPhaticRecall: false,
    embeddingPort: { configured: true, async embed() { return { vector: [1, 0], model: 'test-embedding' } } },
  })
  const search = context.mock.method(storage.longTerm, 'hybridSearch')
  assert.equal((await kernel.runTurn(turn({ text: '收到' }))).status, 'completed')
  assert.equal(search.mock.calls[0]?.arguments[0].minVectorSimilarity, 0.65)
  assert.deepEqual(search.mock.calls[0]?.arguments[0].queryEmbedding, [1, 0])
})

test('passes task-first to the persona pipeline and includes the rolling summary', async context => {
  const prompts: string[] = []
  const taskFirstValues: boolean[] = []
  const contribution = { extensionId: 'mood', kind: 'mood', priority: 100, content: 'Relaxed and talkative today' } as const
  const personaPipeline: PersonaExtensionPipeline = {
    register() {},
    unregister() { return false },
    listExtensions() { return [] },
    async compose(input) {
      taskFirstValues.push(input.taskFirst)
      assert.equal(input.trustDomain, 'owner')
      if (input.taskFirst) return { promptBlock: ' ', applied: [], suppressedIds: ['mood'], audit: [] }
      return { promptBlock: contribution.content, applied: [contribution], suppressedIds: [], audit: [] }
    },
  }
  const { kernel, storage } = setupKernel(context, {
    async *streamCompletion(request) { prompts.push(request.messages[0]?.content ?? ''); yield { type: 'text_delta', delta: 'OK' } },
  }, { personaPipeline })
  const summary = await storage.working.saveSummary({
    scope: ownerScope, activeSummary: 'Prior discussion about a draft.', summaryThroughSeq: 0, expectedVersion: 0, now: 1_000,
  })
  assert.equal(summary.ok, true)

  const task = await kernel.runTurn(turn({ text: '总结这段话' }))
  const chat = await kernel.runTurn(turn({ turnId: 'chat-turn' }))
  assert.deepEqual(taskFirstValues, [true, false])
  assert.deepEqual(task.suppressedPersonaExtensions, ['mood'])
  assert.deepEqual(task.activePersonaExtensions, [])
  assert.deepEqual(chat.activePersonaExtensions, ['mood'])
  assert.match(prompts[0] ?? '', /当前为明确任务\/指令/u)
  assert.match(prompts[0] ?? '', /Prior discussion/u)
  assert.doesNotMatch(prompts[0] ?? '', /Relaxed and talkative/u)
  assert.match(prompts[1] ?? '', /Relaxed and talkative/u)
})

test('feeds denied, unknown, invalid and throwing tool outcomes back to the model', async context => {
  let executed = 0
  const tools: KernelToolDefinition[] = [
    { name: 'device', description: 'Device read', parameters: {}, deviceTool: true, riskTier: 'L0_READ', async execute() { executed++; throw new Error('unexpected execution') } },
    { name: 'read', description: 'Read data', parameters: {}, riskTier: 'L0_READ', async execute() { executed++; throw new Error('read failed') } },
  ]
  let round = 0
  const { kernel } = setupKernel(context, {
    async *streamCompletion(request) {
      if (round++ === 0) {
        yield { type: 'tool_call_delta', index: 0, id: 'denied', name: 'device' }
        yield { type: 'tool_call_delta', index: 1, id: 'missing', name: 'missing' }
        yield { type: 'tool_call_delta', index: 2, id: 'invalid', name: 'read', argumentsDelta: '{' }
        yield { type: 'tool_call_delta', index: 3, id: 'throws', name: 'read' }
      } else {
        const results = request.messages.filter(message => message.role === 'tool')
        assert.equal(results.length, 4)
        assert.match(results[0]?.content ?? '', /Permission denied/u)
        assert.match(results[1]?.content ?? '', /Unknown tool/u)
        assert.match(results[2]?.content ?? '', /Invalid arguments/u)
        assert.match(results[3]?.content ?? '', /read failed/u)
        yield { type: 'text_delta', delta: 'The data is unavailable.' }
      }
    },
  }, { toolResolver: () => tools })

  const events: KernelStreamEvent[] = []
  const result = await kernel.runTurn(turn({ scope: groupScope, directlyAddressed: true, text: '请读取数据' }), event => events.push(event))
  assert.equal(result.status, 'completed')
  assert.equal(result.toolCallsExecuted, 1)
  assert.equal(executed, 1)
  assert.deepEqual(events.flatMap(event => event.type === 'tool_call_result' ? [event.status] : []), ['failed', 'failed', 'failed', 'failed'])
})

for (const ending of [
  { wire: '', error: /completion marker/u },
  { wire: 'data: [DONE]\n\n', error: /completion marker/u },
  { wire: 'data: {broken json}\n\ndata: [DONE]\n\n', error: /Malformed OpenAI/u },
  { wire: 'data: {"choices":[{"delta":{"content":42}}]}\n\ndata: [DONE]\n\n', error: /Malformed OpenAI/u },
  { wire: 'data: {"error":{"message":"rate limited","code":429}}\n\ndata: [DONE]\n\n', error: /upstream error/u },
  { wire: 'data: {"choices":[{"finish_reason":"tool_calls"}]}\n\nevent: error\ndata: upstream failed\n\n', error: /upstream error/u },
]) test('a broken SSE ending cannot publish partial speech, text, or tool writes (' + ending.error.source + ')', async context => {
  const events: KernelStreamEvent[] = []
  let actions = 0
  const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch() {
    const delta = { content: 'Unfinished', reasoning_content: 'Thinking', tool_calls: [
      { id: 'a', function: { name: 'write', arguments: '{}' } },
    ] }
    return new Response('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n' + ending.wire,
      { headers: { 'Content-Type': 'text/event-stream' } })
  } })
  const { kernel, storage } = setupKernel(context, provider, {
    allowsOutputText: () => true,
    toolResolver: () => [{ name: 'write', description: 'Write', parameters: {}, riskTier: 'L1_SAFE_WRITE', readOnly: false,
      async execute() { actions++; return { status: 'succeeded', content: 'ok' } } }],
  })
  const result = await kernel.runTurn(turn(), event => events.push(event))
  assert.equal(result.status, 'failed')
  assert.equal(result.replyText, '')
  assert.match(result.errorMessage ?? '', ending.error)
  assert.ok(!events.some(event => event.type === 'text_delta' || event.type === 'reasoning_delta'))
  assert.equal(actions, 0)
  assert.deepEqual((await storage.working.listRecentMessages(ownerScope)).map(message => message.role), ['user'])
})

test('empty completions fail even when a previous tool round emitted progress', async context => {
  for (const withProgress of [false, true]) {
    const events: KernelStreamEvent[] = []
    const { kernel, storage } = setupKernel(context, {
      async *streamCompletion(request) {
        if (withProgress && !request.messages.some(message => message.role === 'tool')) {
          yield { type: 'text_delta', delta: 'Checking.' }
          yield { type: 'tool_call_delta', index: 0, id: 'lookup', name: 'lookup' }
          return
        }
        yield { type: 'reasoning_delta', delta: 'No answer' }
        yield { type: 'text_delta', delta: '  ' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }, {
      persistToolBreadcrumbs: true,
      toolResolver: () => [{
        name: 'lookup', description: 'Read data', parameters: {}, riskTier: 'L0_READ', readOnly: true,
        async execute() { return { status: 'succeeded', content: 'Found.' } },
      }],
    })
    const result = await kernel.runTurn(turn(), event => events.push(event))
    assert.equal(result.status, 'failed')
    assert.equal(result.toolCallsExecuted, Number(withProgress))
    assert.equal(events.find(event => event.type === 'error')?.code, 'turn_failed')
    assert.deepEqual((await storage.working.listRecentMessages(ownerScope)).map(message => message.role),
      withProgress ? ['user', 'tool'] : ['user'])
  }
})

test('an explicitly interrupted model round cannot dispatch its partial tool batch', async context => {
  for (const finishReason of ['length', 'content_filter']) {
    let writes = 0
    const { kernel, storage } = setupKernel(context, {
      async *streamCompletion() {
        yield { type: 'text_delta', delta: 'Working' }
        yield { type: 'tool_call_delta', index: 0, id: 'write', name: 'write', argumentsDelta: '{}' }
        yield { type: 'tool_call_delta', index: 1, id: 'approve', name: 'approve' }
        yield { type: 'done', finishReason }
        yield { type: 'usage', usage: { outputTokens: 42 } }
      },
    }, {
      toolResolver: () => (['write', 'approve'] as const).map(name => ({
        name, description: name, parameters: {}, riskTier: name === 'write' ? 'L1_SAFE_WRITE' : 'L2_CONFIRM_REQUIRED',
        async execute() { writes++; return { status: 'succeeded', content: 'Done' } },
      })),
    })
    const result = await kernel.runTurn(turn())
    assert.equal(result.status, 'failed')
    assert.match(result.errorMessage ?? '', new RegExp(finishReason))
    assert.equal(result.usage?.outputTokens, 42)
    assert.equal(writes, 0)
    assert.deepEqual(result.pendingApprovals, [])
    assert.deepEqual((await storage.working.listRecentMessages(ownerScope)).map(message => message.role), ['user'])
  }
})

test('an uncertain write is never repeated with the same arguments during a turn', async context => {
  let round = 0
  const writes: unknown[] = []
  const events: KernelStreamEvent[] = []
  const { kernel } = setupKernel(context, {
    async *streamCompletion(request) {
      if (++round === 1) {
        yield { type: 'tool_call_delta', index: 0, id: 'first', name: 'write', argumentsDelta: '{"target":1,"x":2}' }
        yield { type: 'tool_call_delta', index: 1, id: 'second', name: 'write', argumentsDelta: '{"target":2,"x":2}' }
      } else if (round === 2) {
        yield { type: 'tool_call_delta', index: 0, id: 'repeat', name: 'write', argumentsDelta: '{ "x": 2, "target": 1 }' }
      } else {
        assert.match(request.messages.at(-1)?.content ?? '', /unknown/u)
        yield { type: 'text_delta', delta: 'The first outcome is unknown.' }
      }
    },
  }, {
    toolResolver: () => [{
      name: 'write', description: 'Write data', parameters: {}, riskTier: 'L1_SAFE_WRITE',
      async execute(args) {
        writes.push(args.target)
        if (args.target === 1) throw new TypeError('Connection lost after dispatch')
        return { status: 'succeeded', content: 'Done' }
      },
    }],
  })
  const result = await kernel.runTurn(turn(), event => events.push(event))
  assert.deepEqual(writes, [1, 2])
  assert.equal(result.status, 'completed')
  assert.equal(result.toolCallsExecuted, 2)
  assert.deepEqual(events.flatMap(event => event.type === 'tool_call_result' ? [event.status] : []), ['unknown', 'succeeded', 'unknown'])
})

test('invalid L2 arguments return to the model for correction before requesting approval', async context => {
  let approvals = 0
  const events: KernelStreamEvent[] = []
  const { kernel } = setupKernel(context, {
    async *streamCompletion(request) {
      if (!request.messages.some(message => message.role === 'tool')) {
        yield { type: 'tool_call_delta', index: 0, id: 'broken', name: 'confirm', argumentsDelta: '{"value":' }
        yield { type: 'tool_call_delta', index: 1, id: 'array', name: 'confirm', argumentsDelta: '[]' }
        return
      }
      assert.ok(request.tools?.length)
      assert.match(request.messages.at(-1)?.content ?? '', /Invalid arguments/u)
      yield { type: 'text_delta', delta: 'Please clarify.' }
    },
  }, {
    onApprovalCreated() { approvals++ },
    toolResolver: () => [{
      name: 'confirm', description: 'Confirmed action', parameters: {}, riskTier: 'L2_CONFIRM_REQUIRED',
      async execute() { assert.fail('Should never dispatch invalid arguments') },
    }],
  })
  const result = await kernel.runTurn(turn(), event => events.push(event))
  assert.equal(approvals, 0)
  assert.equal(result.status, 'completed')
  assert.equal(result.toolCallsExecuted, 0)
  assert.deepEqual(result.pendingApprovals, [])
  assert.deepEqual(events.flatMap(event => event.type === 'tool_call_result' ? [event.status] : []), ['failed', 'failed'])
})

test('checks turn authority again after yielding tool_call_start', async context => {
  let current = true
  let executed = false
  const { kernel, storage } = setupKernel(context, {
    async *streamCompletion() { yield { type: 'tool_call_delta', index: 0, id: 'call-1', name: 'write' } },
  }, {
    toolResolver: () => [{
      name: 'write', description: 'Safe write', parameters: {}, riskTier: 'L1_SAFE_WRITE',
      async execute() { executed = true; return { status: 'succeeded', content: 'written' } },
    }],
  })
  const result = await kernel.runTurn(turn({ isCurrent: () => current }), event => {
    if (event.type === 'tool_call_start') current = false
  })
  assert.equal(result.status, 'aborted')
  assert.equal(result.toolCallsExecuted, 0)
  assert.equal(executed, false)
  assert.deepEqual((await storage.working.listRecentMessages(ownerScope)).map(message => message.role), ['user'])
})

test('gates an L2 tool until approval, persists the proof before dispatch, and executes once', async context => {
  let executed = 0
  let round = 0
  let commitmentId = ''
  const { kernel, storage } = setupKernel(context, {
    async *streamCompletion(request) {
      if (round++ === 0) {
        yield { type: 'tool_call_delta', index: 0, id: 'call-l2', name: 'device_update', argumentsDelta: '{"version":2}' }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        assert.equal(request.tools, undefined)
        assert.deepEqual(request.messages.at(-1), {
          role: 'tool', name: 'device_update', toolCallId: 'call-l2', content: 'Approval required for device_update',
        })
        yield { type: 'text_delta', delta: 'Please approve the update.' }
      }
    },
  }, {
    toolResolver: () => [{
      name: 'device_update', description: 'Update a connected device', parameters: {}, deviceTool: true, riskTier: 'L2_CONFIRM_REQUIRED',
      async execute(args, toolContext) {
        executed++
        assert.deepEqual(args, { version: 2 })
        assert.equal(toolContext.senderId, 'owner-1')
        await toolContext.ensureCurrent()
        const current = await storage.commitments.get(commitmentId)
        assert.equal(current?.status, 'executing')
        assert.equal(current?.leaseOwner, 'approval-worker')
        assert.match(current?.preDispatchProofSha256 ?? '', /^[0-9a-f]{64}$/u)
        return { status: 'succeeded', content: 'Updated.' }
      },
    }],
  })
  const { record: reminder } = await storage.commitments.create({
    agentId: ownerScope.agentId, trustDomain: 'owner', target: ownerScope, createdBy: 'owner-1',
    kind: 'reminder', riskTier: 'L0_READ', title: 'Reminder', payloadJson: '{}', scheduleAt: 1_500, now: 1_500,
  })

  const events: KernelStreamEvent[] = []
  const result = await kernel.runTurn(turn({ text: '控制设备并更新版本' }), event => events.push(event))
  assert.equal(result.status, 'awaiting_approval')
  assert.equal(result.replyText, 'Please approve the update.')
  assert.equal(result.toolCallsExecuted, 0)
  assert.equal(executed, 0)
  assert.equal(result.pendingApprovals.length, 1)
  const pending = result.pendingApprovals[0]!
  commitmentId = pending.commitmentId
  assert.deepEqual(events.find(event => event.type === 'approval_required'), {
    type: 'approval_required', callId: 'call-l2', commitmentId, toolName: 'device_update',
    riskTier: 'L2_CONFIRM_REQUIRED', summary: pending.summary,
  })
  const saved = await storage.commitments.get(commitmentId)
  assert.equal(saved?.status, 'awaiting_approval')
  assert.equal(saved?.preDispatchProofSha256, null)
  assert.equal(saved?.idempotencyKey, 'kernel-l2:turn-1:call-l2')
  assert.deepEqual(JSON.parse(saved?.payloadJson ?? 'null'), {
    toolName: 'device_update', argumentsJson: '{"version":2}', turnId: 'turn-1', callId: 'call-l2', platform: 'web',
  })

  const approval = { approvedBy: 'owner-1', now: 2_010, leaseOwner: 'approval-worker' }
  const outcomes = await Promise.all([
    kernel.approvePendingAction(commitmentId, approval), kernel.approvePendingAction(commitmentId, approval),
  ])
  assert.deepEqual(outcomes, [{ status: 'executed', output: 'Updated.' }, { status: 'not_awaiting_approval' }])
  assert.equal(executed, 1)
  const completed = await storage.commitments.get(commitmentId)
  assert.equal(completed?.status, 'completed')
  assert.equal(completed?.attempts, 1)
  assert.match(completed?.preDispatchProofSha256 ?? '', /^[0-9a-f]{64}$/u)
  assert.equal((await storage.commitments.get(reminder.id))?.status, 'pending')
})

test('retains unknown state after a confirmed tool throws', async context => {
  let executed = 0
  const { kernel, storage } = setupKernel(context, {
    async *streamCompletion() { yield { type: 'tool_call_delta', index: 0, id: 'call-l2', name: 'confirm' } },
  }, {
    maxToolRounds: 1,
    toolResolver: () => [{
      name: 'confirm', description: 'Confirmed action', parameters: {}, riskTier: 'L2_CONFIRM_REQUIRED',
      async execute() { executed++; throw new Error('Connection lost after dispatch') },
    }],
  })
  const result = await kernel.runTurn(turn({ text: '执行任务' }))
  assert.equal(result.status, 'awaiting_approval')
  assert.equal(result.rounds, 1)
  const { commitmentId } = result.pendingApprovals[0]!
  assert.deepEqual(await kernel.approvePendingAction(commitmentId, { approvedBy: 'owner-1' }), {
    status: 'unknown', output: 'Connection lost after dispatch',
  })
  assert.equal((await storage.commitments.get(commitmentId))?.status, 'unknown')
  assert.deepEqual(await kernel.approvePendingAction(commitmentId, { approvedBy: 'owner-1' }), { status: 'not_awaiting_approval' })
  assert.equal(executed, 1)
})

test('approved long-running tools retain a lease through their deadline and cannot settle after lease loss', async context => {
  for (const elapsed of [90_000, 180_000]) {
    let clock = timestamp
    let dispatches = 0
    let reaped = 0
    let modelCalls = 0
    const { kernel, storage } = setupKernel(context, {
      async *streamCompletion() {
        if (++modelCalls === 1) yield { type: 'tool_call_delta', index: 0, id: 'long', name: 'confirm' }
        else yield { type: 'text_delta', delta: 'Done' }
      },
    }, {
      now: () => clock,
      maxToolRounds: 1,
      toolResolver: () => [{
        name: 'confirm', description: 'Confirmed action', parameters: {}, riskTier: 'L2_CONFIRM_REQUIRED', timeoutMs: 120_000,
        async execute(_args, toolContext) {
          dispatches++
          clock += elapsed
          reaped = (await storage.commitments.reapExpiredLeases(clock)).markedUnknown
          if (elapsed < 120_000) await toolContext.ensureCurrent()
          return { status: 'succeeded', content: 'Done' }
        },
      }],
    })
    const { pendingApprovals } = await kernel.runTurn(turn())
    const { commitmentId } = pendingApprovals[0]!
    const receipt = await kernel.approvePendingAction(commitmentId, { approvedBy: 'owner-1', now: clock, resumeTurn: true })
    const record = await storage.commitments.get(commitmentId)
    const expired = elapsed > 120_000
    assert.equal(reaped, Number(expired))
    assert.equal(receipt.status, expired ? 'unknown' : 'executed')
    assert.equal(record?.status, expired ? 'unknown' : 'completed')
    assert.equal(record?.updatedAt, clock)
    assert.equal(modelCalls, expired ? 1 : 2)
    assert.equal(dispatches, 1)
  }
})

test('authorized artifact data goes to the current model round only and stays out of SSE, traces and working history', async t => {
  const events: KernelStreamEvent[] = []
  const marker = 'confidential evidence page'
  let round = 0
  const { kernel, storage } = setupKernel(t, {
    async *streamCompletion(request) {
      if (++round === 1) {
        yield { type: 'tool_call_delta', index: 0, id: 'page', name: 'read_artifact', argumentsDelta: '{}' }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        assert.equal(request.messages.at(-1)?.content, marker)
        yield { type: 'text_delta', delta: 'Verified.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    },
  }, {
    persistToolBreadcrumbs: true,
    toolResolver(input) {
      assert.equal(input.executionId, 'run')
      return [{ name: 'read_artifact', description: 'Read page', riskTier: 'L0_READ', readOnly: true,
        parameters: { type: 'object', properties: {} },
        async execute(_args, context) {
          assert.equal(context.executionId, 'run')
          return { status: 'succeeded', content: 'Page retrieved.', modelContent: marker }
        } }]
    },
  })
  const result = await kernel.runTurn(turn({ taskId: 'task', executionId: 'run' }), event => events.push(event))
  assert.equal(result.status, 'completed')
  assert.equal(round, 2)
  assert.equal(JSON.stringify([result, events, await storage.working.listRecentMessages(ownerScope)]).includes(marker), false)
})
