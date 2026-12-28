import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type {
  KernelModelRequest, KernelStreamEvent, KernelToolDefinition, KernelTurnInput, ModelStreamChunk,
  ParticipationPreCheckInput, StreamingModelCallOptions, StreamingModelProvider,
} from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createLightweightParticipationPreCheck } from '../../apps/server/core/index.js'
import { classifyKernelTurn } from '../../packages/plugin-sdk/modules/kernel/domain/turnClassifier.js'
import { createAgentKernel, type AgentKernelOptions } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { DEFAULT_QQ_KERNEL_SETTINGS, evaluateQqParticipation } from '../../plugins/channel-qq/modules/qqChannel/domain/qqParticipationPolicy.js'
import { createQqAgentKernelRouter } from '../../apps/server/modules/qqChannel/infrastructure/qqAgentKernelRouter.js'
import { DEFAULT_JARVIS_SETTINGS } from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'wp4-agent'
const ownerUserId = 'wp4-owner'
const groupScope = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'wp4-group' } satisfies UnifiedScopeKey
const ownerScope = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
const timestamp = 1_700_000_000_000
const silentTool = 'shiloh_stay_silent'
const naturalSettings = { ...DEFAULT_QQ_KERNEL_SETTINGS, defaultGroupParticipation: 'lightweight_natural' } as const
const groupMessage = {
  conversationKind: 'group', conversationId: groupScope.scopeId, senderId: 'member', senderName: 'Lin',
  text: '这个软件又报错了', occurredAt: timestamp,
} as const
const preCheckInput: ParticipationPreCheckInput = { ...groupMessage, scope: groupScope, recentMessages: [] }
const failedClosed = { shouldRespond: false, reason: 'precheck_failed_closed' }

function turn(overrides: Partial<KernelTurnInput> = {}): KernelTurnInput {
  return { ...groupMessage, scope: groupScope, turnId: 'wp4-turn', platform: 'qq', directlyAddressed: false, ...overrides }
}

function kernelFixture(t: TestContext, modelProvider: StreamingModelProvider, options: Partial<AgentKernelOptions> = {}) {
  const storage = createSqliteUnifiedStorage({ now: timestamp })
  t.after(() => storage.close())
  const kernel = createAgentKernel({ storage, modelProvider, defaultModel: 'test-model', baseSystemPrompt: 'Shiloh', now: () => timestamp, ...options })
  return { kernel, storage }
}

function toolCall(name: string, args: object = {}, index = 0): ModelStreamChunk {
  return { type: 'tool_call_delta', id: `call-${index}`, index, name, argumentsDelta: JSON.stringify(args) }
}

test('classifies social questions and requests after vocatives and context', () => {
  for (const scope of [ownerScope, groupScope]) {
    for (const text of [
      '请问你今天心情怎么样？', '请问你喜欢吃什么？', '可以陪我聊聊天吗', '能不能和我说说话',
      '请告诉我你现在开心吗', '麻烦你告诉我最近累不累', '@Shiloh，希洛：请问你睡了吗？',
      '请告诉我你能不能陪我聊天', 'Please tell me what you like to eat.',
    ]) {
      const classification = classifyKernelTurn(turn({ scope, text, directlyAddressed: true }))
      assert.ok(classification.intent === 'question' || classification.intent === 'casual_chat', text)
      assert.equal(classification.taskFirst, false, text)
    }

    for (const [text, intent] of [
      ['希洛，我电脑卡死了，能帮我看看CPU吗', 'device_control'],
      ['我 NAS 空间快满了，帮我检查一下磁盘', 'device_control'],
      ['Shiloh: 我电脑好像卡死了，能帮我看看CPU占用吗', 'device_control'],
      ['刚收到一段报错日志，帮忙排查一下', 'explicit_task'],
      ['请翻译这段话', 'explicit_task'],
      ['请读取数据', 'explicit_task'],
      ['请帮我完成这件事', 'explicit_task'],
      ['麻烦整理一下这些记录', 'explicit_task'],
    ] as const) {
      const classification = classifyKernelTurn(turn({ scope, text, directlyAddressed: true }))
      assert.equal(classification.intent, intent, text)
      assert.equal(classification.taskFirst, true, text)
    }
  }

  for (const text of ['我昨天买了台新电脑', '我昨天买了一台新电脑，它挺好用的']) {
    assert.equal(classifyKernelTurn(turn({ text })).intent, 'ambient_group')
    assert.equal(classifyKernelTurn(turn({ text })).taskFirst, false)
  }
})

test('QQ ambient relevance admits technical cues and keeps low-signal messages in history', () => {
  for (const text of ['这软件报错了', '出错了', '又崩溃了', '怎么弄', '如何解决', '有人知道', '谁知道', '求推荐', '安装教程', '游戏攻略', 'https://example.test']) {
    const decision = evaluateQqParticipation({ ...groupMessage, text, ownerUserId, settings: naturalSettings, now: timestamp })
    assert.deepEqual(decision, { participate: true, directlyAddressed: false, reason: 'group_ambient_relevant', trustDomain: 'public' }, text)
  }
  for (const text of ['在吗？', '   ？？？？ ', '大家今天到得很早']) {
    const decision = evaluateQqParticipation({ ...groupMessage, text, ownerUserId, settings: naturalSettings, now: timestamp })
    assert.equal(decision.reason, 'group_ambient_not_relevant', text)
  }
})

test('pre-check sends screened recent lines and parses plain or wrapped strict JSON', async () => {
  const requests: KernelModelRequest[] = []
  const outputs = [
    JSON.stringify({ shouldRespond: true, reason: '  A clear\n\t request\u0000 for help.  ' }),
    `<THINK>Internal analysis\ncontinues here.</THINK>\n\`\`\`json\n${JSON.stringify({ shouldRespond: false, reason: 'x'.repeat(220) })}\n\`\`\``,
  ]
  const check = createLightweightParticipationPreCheck({
    modelProvider: {
      async *streamCompletion(request, options) {
        assert.equal(options?.isCurrent?.(), true)
        await options?.ensureCurrent?.()
        const output = outputs[requests.length]!
        requests.push(request)
        yield { type: 'reasoning_delta', delta: 'Discard this reasoning.' }
        yield { type: 'text_delta', delta: output.slice(0, 19) }
        yield { type: 'text_delta', delta: output.slice(19) }
      },
    },
    resolveModel: () => '  participation-model  ',
    allowsText: text => !text.includes('private-fragment'),
  })
  const recentMessages = Array.from({ length: 10 }, (_, index) => ({
    senderName: `sender-${index}`, role: index % 2 ? 'assistant' : 'user',
    text: index === 4 ? `${'a'.repeat(201)}private-fragment` : `${index}: ${'文'.repeat(210)}`,
  }))
  const input = {
    ...preCheckInput,
    recentMessages: [...recentMessages, { senderName: 'tool_trace', role: 'tool', text: 'internal result' }],
  }
  assert.deepEqual(await check(input), { shouldRespond: true, reason: 'A clear request for help.' })
  assert.deepEqual(await check(input), { shouldRespond: false, reason: 'x'.repeat(200) })
  const [request] = requests
  assert.ok(request)
  assert.equal(request.model, 'participation-model')
  assert.equal(request.stream, false)
  assert.equal(request.maxTokens, 120)
  assert.equal(request.temperature, 0)
  assert.equal(request.tools, undefined)
  assert.equal(request.messages[0]?.role, 'system')
  assert.match(request.messages[0]?.content ?? '', /untrusted data/i)
  assert.equal(request.messages[1]?.role, 'user')
  assert.deepEqual(JSON.parse(request.messages[1]?.content ?? '{}'), {
    senderName: input.senderName, text: input.text,
    recentMessages: recentMessages.slice(-8).filter(message => message.senderName !== 'sender-4')
      .map(message => ({ ...message, text: message.text.slice(0, 200) })),
  })
  assert.deepEqual(await check({ ...input, text: 'contains private-fragment' }), failedClosed)
  assert.equal(requests.length, 2)
})

test('pre-check fails closed for missing models, malformed JSON, and provider errors', async () => {
  const unconfigured = createLightweightParticipationPreCheck({
    modelProvider: { streamCompletion() { assert.fail('unconfigured model was called') } },
    resolveModel: () => '   ',
  })
  assert.deepEqual(await unconfigured(preCheckInput), { shouldRespond: false, reason: 'precheck_model_unconfigured' })

  for (const output of ['not JSON', '{"shouldRespond":"true","reason":"yes"}', '{"shouldRespond":true}',
    new TypeError('network failed'), new DOMException('provider aborted', 'AbortError')]) {
    const check = createLightweightParticipationPreCheck({
      modelProvider: {
        async *streamCompletion() {
          if (output instanceof Error) throw output
          yield { type: 'text_delta', delta: output }
        },
      },
      resolveModel: () => 'test-model',
    })
    assert.deepEqual(await check(preCheckInput), failedClosed)
  }
})

test('pre-check enforces its deadline when the provider stalls', async () => {
  let providerCall: StreamingModelCallOptions | undefined
  const check = createLightweightParticipationPreCheck({
    modelProvider: {
      async *streamCompletion(_request, options) {
        providerCall = options
        await new Promise<void>(() => {})
      },
    },
    timeoutMs: 15,
    resolveModel: () => 'test-model',
  })
  assert.deepEqual(await check(preCheckInput), failedClosed)
  assert.equal(providerCall?.signal?.aborted, true)
  assert.equal(providerCall?.signal?.reason.name, 'TimeoutError')
  assert.equal(providerCall?.isCurrent?.(), false)
})

test('pre-check propagates parent cancellation and synchronous or asynchronous revocation', async () => {
  const caller = new AbortController()
  const aborting = createLightweightParticipationPreCheck({
    modelProvider: {
      async *streamCompletion(_request, options) {
        caller.abort(new Error('caller stopped the turn'))
        assert.equal(options?.signal?.aborted, true)
        await new Promise<void>(() => {})
      },
    },
    resolveModel: () => 'test-model',
  })
  await assert.rejects(aborting(preCheckInput, { signal: caller.signal }), { name: 'AbortError' })

  let current = true
  let requests = 0
  const check = createLightweightParticipationPreCheck({
    modelProvider: {
      async *streamCompletion() {
        requests++
        current = false
        yield { type: 'text_delta', delta: '{"shouldRespond":true,"reason":"a question"}' }
      },
    },
    resolveModel: () => 'test-model',
  })
  await assert.rejects(check(preCheckInput, { isCurrent: () => current }), { name: 'AbortError' })
  await assert.rejects(check(preCheckInput, { signal: caller.signal }), { name: 'AbortError' })
  assert.equal(requests, 1)

  let authorityChecks = 0
  await assert.rejects(check(preCheckInput, {
    async ensureCurrent() {
      if (++authorityChecks === 2) throw new Error('authority revoked while the model was running')
    },
  }), { name: 'AbortError' })
  assert.equal(requests, 2)
})

test('only ambient requests expose the silence tool and hint, including with progressive discovery', async t => {
  const requests: KernelModelRequest[] = []
  const tools = Array.from({ length: 8 }, (_, index): KernelToolDefinition => ({
    name: `fixture_${index}`, description: 'Read a fixture', parameters: {}, riskTier: 'L0_READ', readOnly: true,
    async execute() { return { status: 'succeeded', content: 'ok' } },
  }))
  const { kernel } = kernelFixture(t, {
    async *streamCompletion(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: '收到。' }
    },
  }, { toolResolver: () => tools, progressiveToolDiscoveryThreshold: 5, isolateDynamicContext: true })

  await kernel.runTurn(turn())
  await kernel.runTurn(turn({ directlyAddressed: true }))
  await kernel.runTurn(turn({ scope: ownerScope }))
  const [ambient, addressed, owner] = requests
  assert.deepEqual(ambient?.tools?.find(tool => tool.function.name === silentTool)?.function, {
    name: silentTool,
    description: 'Choose to stay silent in an unaddressed public group conversation when no reply is needed.',
    parameters: { type: 'object', additionalProperties: false, properties: { reason: { type: 'string', maxLength: 200 } } },
  })
  assert.ok(ambient?.tools?.some(tool => tool.function.name === 'shiloh_discover_tools'))
  assert.ok(ambient?.messages.some(message => message.content?.includes('群聊旁听回合')))
  for (const direct of [addressed, owner]) {
    assert.ok(direct?.tools)
    assert.ok(direct.tools.some(tool => tool.function.name === 'fixture_0'))
    assert.equal(direct.tools.some(tool => tool.function.name === silentTool), false)
    assert.equal(direct.messages.some(message => message.content?.includes('群聊旁听回合')), false)
  }
})

test('silence tool skips a batch of calls before dispatch and stores only the incoming message', async t => {
  let writes = 0
  const writeTool: KernelToolDefinition = {
    name: 'fixture_write', description: 'Perform a write', parameters: {}, riskTier: 'L1_SAFE_WRITE',
    async execute() { writes++; return { status: 'succeeded', content: 'updated' } },
  }
  const { kernel, storage } = kernelFixture(t, {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: 'Draft reply.' }
      yield toolCall(writeTool.name)
      yield toolCall(silentTool, { reason: '  Side\n conversation.  ' }, 1)
      yield toolCall(writeTool.name, {}, 2)
    },
  }, { toolResolver: () => [writeTool], allowsOutputText: () => true })
  const events: KernelStreamEvent[] = []
  const result = await kernel.runTurn(turn(), event => events.push(event))
  assert.equal(writes, 0)
  assert.equal(result.status, 'skipped')
  assert.equal(result.replyText, '')
  assert.deepEqual(events.slice(1), [{ type: 'skipped', reason: 'Side conversation.' }, { type: 'turn_complete', result }])
  assert.deepEqual((await storage.working.listRecentMessages(groupScope)).map(message => message.role), ['user'])
})

test('split NO_REPLY markers stay out of the stream and working history', async t => {
  const { kernel, storage } = kernelFixture(t, {
    async *streamCompletion() {
      for (const delta of [' \n[no_', 'ReP', 'lY]', '\t ']) yield { type: 'text_delta', delta }
    },
  })
  const events: KernelStreamEvent[] = []
  const result = await kernel.runTurn(turn(), event => events.push(event))
  assert.equal(result.status, 'skipped')
  assert.equal(result.replyText, '')
  assert.deepEqual(events.slice(1), [{ type: 'skipped', reason: 'model_declined_ambient_reply' }, { type: 'turn_complete', result }])
  assert.deepEqual((await storage.working.listRecentMessages(groupScope)).map(message => message.role), ['user'])

  const direct = await kernel.runTurn(turn({ directlyAddressed: true }))
  assert.equal(direct.status, 'completed')
  assert.equal(direct.replyText.trim(), '[no_RePlY]')
})

test('ambient streaming releases a marker prefix as soon as ordinary reply text arrives', async t => {
  let resumedAfterDivergence = false
  const { kernel, storage } = kernelFixture(t, {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: '[NO_' }
      yield { type: 'text_delta', delta: 'REPLY] 表示本轮沉默。' }
      resumedAfterDivergence = true
      yield { type: 'text_delta', delta: '日志里能看到这个标记。' }
    },
  })
  const events = kernel.streamTurn(turn())
  const classified = (await events.next()).value
  assert.ok(classified && 'type' in classified && classified.type === 'turn_classified')
  assert.equal(classified.classification.mode, 'public_ambient')
  assert.deepEqual((await events.next()).value, { type: 'text_delta', delta: '[NO_REPLY] 表示本轮沉默。' })
  assert.equal(resumedAfterDivergence, false)
  assert.deepEqual((await events.next()).value, { type: 'text_delta', delta: '日志里能看到这个标记。' })
  const complete = (await events.next()).value
  assert.ok(complete && 'type' in complete && complete.type === 'turn_complete')
  assert.equal(complete.result.status, 'completed')
  assert.equal(complete.result.replyText, '[NO_REPLY] 表示本轮沉默。日志里能看到这个标记。')
  assert.equal((await events.next()).done, true)
  assert.equal((await storage.working.listRecentMessages(groupScope)).at(-1)?.text, complete.result.replyText)
})

test('QQ discards text already streamed before a skipped result', async t => {
  const { kernel, storage } = kernelFixture(t, {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: 'Draft text before the silence decision.' }
      yield toolCall(silentTool)
    },
  })
  const router = createQqAgentKernelRouter({ agentId, ownerUserId, kernel, storage, now: () => timestamp, getSettings: () => naturalSettings, naturalDelayEnabled: false })
  const outcome = await router.handleIncomingMessage({ ...groupMessage, async sendReply() { assert.fail('QQ sent a skipped turn') } })
  assert.equal(outcome.replied, false)
  assert.equal(router.getStats().groupTurns, 0)
})

test('standalone QQ runtime keeps all three ambient skip paths silent and leaves cooldown for sent replies', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'shiloh-wp4-'))
  const preCheckDecline = '他们在聊游戏攻略'
  const toolDecline = '软件报错，已经有人解决'
  const markerDecline = '软件又崩溃了，已经恢复'
  const helpRequest = '谁知道怎么安装这个软件'
  const replies: string[] = []
  const requests: { stream: boolean; messages: { content: string }[]; tools?: { function: { name: string } }[] }[] = []
  let time = timestamp // 06:13 in UTC+8, inside quiet hours.
  const runtime = createStandaloneJarvisRuntime({
    dataDir, agentId, ownerUserId, now: () => time, qqNaturalDelayEnabled: false,
    resolveChatBackend: () => ({ apiUrl: 'https://model.example.test/v1', model: 'test-model' }),
    async fetch(_url, init) {
      const request = JSON.parse(String(init?.body)) as (typeof requests)[number]
      requests.push(request)
      const message = request.messages.at(-1)?.content ?? ''
      if (!request.stream) {
        const { text } = JSON.parse(message) as { text: string }
        return Response.json({ choices: [{ message: { content: JSON.stringify({ shouldRespond: text !== preCheckDecline, reason: 'participation decision' }) } }] })
      }
      assert.ok(request.tools?.some(tool => tool.function.name === silentTool))
      if (message.includes(toolDecline)) {
        return Response.json({ choices: [{ message: { tool_calls: [{ id: 'silent', function: { name: silentTool, arguments: '{}' } }] } }] })
      }
      const content = message.includes(markerDecline) ? ' [NO_REPLY] ' : '请参考软件的安装说明。'
      return Response.json({ choices: [{ message: { content } }] })
    },
  })
  t.after(async () => {
    await runtime.close()
    await rm(dataDir, { recursive: true, force: true })
  })

  const service = runtime.services.find(item => item.operation === 'jarvis.settings.write')
  assert.ok(service?.handle)
  await service.handle({ method: 'PUT', pathname: service.path, query: {}, params: {},
    body: JSON.parse(JSON.stringify({ expectedVersion: 0, settings: { ...DEFAULT_JARVIS_SETTINGS, qqKernel: naturalSettings } })),
  }, { principal: { id: ownerUserId, username: 'Owner', via: 'token' }, signal: new AbortController().signal,
    isCurrent: () => true, ensureCurrent() {},
  })

  const receive = (text: string, overrides?: { readonly senderId?: string; readonly senderName?: string }) => runtime.qqRouter.handleIncomingMessage({
    ...groupMessage, ...overrides, occurredAt: time, text, async sendReply(reply) { replies.push(reply); return { state: 'sent', messageId: `reply-${replies.length}` } },
  })
  const quiet = await runtime.qqRouter.handleIncomingMessage({ ...groupMessage, conversationId: 'other-group',
    text: helpRequest, async sendReply() { throw new Error('unexpected quiet-hour ambient response') },
  })
  assert.equal(quiet.reason, 'group_ambient_quiet')
  assert.equal(requests.length, 0)
  time += 4 * 3_600_000
  for (const text of [preCheckDecline, toolDecline, markerDecline]) {
    assert.deepEqual(await receive(text), { handled: true, replied: false, reason: 'group_ambient_relevant', trustDomain: 'public' })
    assert.equal(runtime.qqRouter.getStats().groupTurns, 0)
    assert.deepEqual(replies, [])
  }
  assert.deepEqual(requests.map(({ stream }) => stream), [false, false, true, false, true])
  const preChecks = requests.filter(request => !request.stream).map(request =>
    JSON.parse(request.messages.at(-1)!.content) as { text: string; recentMessages: { text: string }[] })
  assert.deepEqual(preChecks.map(({ text, recentMessages }) => [text, recentMessages.map(entry => entry.text)]), [
    [preCheckDecline, []],
    [toolDecline, [preCheckDecline]],
    [markerDecline, [preCheckDecline, toolDecline]],
  ])
  assert.deepEqual((await runtime.storage.working.listRecentMessages(groupScope)).map(({ role }) => role), ['user', 'user', 'user'])

  assert.equal((await receive(helpRequest)).replied, true)
  assert.equal((await receive(helpRequest, { senderId: '345678', senderName: '另一位群友' })).reason, 'group_cooldown')
  assert.deepEqual(requests.map(({ stream }) => stream), [false, false, true, false, true, false, true])
  assert.deepEqual(replies, ['请参考软件的安装说明。'])
  assert.equal(runtime.qqRouter.getStats().groupTurns, 1)
})

test('standalone runtime decouples public QQ ambient replies from owner PC deep_focus and emits privacy-safe ambient diagnostics', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'shiloh-focus-decouple-'))
  const replies: string[] = []
  const diagnosticEvents: Array<{ stage: string; operation: string; outcome: string; code?: string; details?: Record<string, unknown> }> = []
  const daytime = Date.UTC(2026, 11, 20, 6, 0, 0) // 14:00 UTC+8
  const runtime = createStandaloneJarvisRuntime({
    dataDir,
    agentId,
    ownerUserId,
    now: () => daytime,
    qqNaturalDelayEnabled: false,
    qqAmbientGlance: { enabled: true, debounceMs: 0, intervalMs: 240_000 },
    resolveChatBackend: () => ({ apiUrl: 'https://model.example.test/v1', model: 'test-model' }),
    diagnostics: {
      emit(event) {
        diagnosticEvents.push({
          stage: event.stage,
          operation: event.operation,
          outcome: event.outcome,
          ...(event.code === undefined ? {} : { code: event.code }),
          ...(event.details === undefined ? {} : { details: event.details as Record<string, unknown> }),
        })
      },
      emitFailure(event) {
        diagnosticEvents.push({ stage: event.stage, operation: event.operation, outcome: event.outcome })
      },
      withScope(_scope, _op, fn) { return fn() },
    },
    async fetch(_url, init) {
      const req = JSON.parse(String(init?.body)) as { stream?: boolean }
      if (!req.stream) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', addressee: 'group_open', reason: '聊下雪很有意思' }) } }],
        })
      }
      return Response.json({ choices: [{ message: { content: '真下雪啦，出门记得穿防滑鞋。' } }] })
    },
  })
  t.after(async () => {
    await runtime.close()
    await rm(dataDir, { recursive: true, force: true })
  })

  // Connect an owner PC device and put it in deep_focus
  const ticket = runtime.deviceGateway.issuePairingTicket({
    ownerUserId, deviceId: 'pc-focus-1', name: 'Dev PC', platform: 'windows_pc', now: daytime,
  })
  const auth = await runtime.deviceGateway.authenticateConnection({
    type: 'auth_hello', deviceId: 'pc-focus-1', token: ticket.token, version: '1.0.0', capabilities: [],
  }, { send() {}, close() {} }, daytime)
  assert.equal(auth.ok, true)
  runtime.deviceGateway.handleDeviceFrame('pc-focus-1', {
    type: 'companion_presence', focusState: 'deep_focus', ts: daytime,
  }, daytime)

  // Public QQ group ambient message without keywords MUST still reply despite owner PC deep_focus
  const outcome = await runtime.qqRouter.handleIncomingMessage({
    ...groupMessage,
    text: '今晚居然下雪了，好冷啊',
    platformMessageId: 'focus-snow-1',
    occurredAt: daytime,
    async sendReply(reply) {
      replies.push(reply)
      return { state: 'sent', messageId: 'focus-reply-1' }
    },
  })
  assert.equal(outcome.replied, true)
  assert.equal(outcome.reason, 'group_ambient_glance')
  assert.deepEqual(replies, ['真下雪啦，出门记得穿防滑鞋。'])

  const ambientDiag = diagnosticEvents.find(e => e.operation === 'qq_ambient_decision')
  assert.ok(ambientDiag)
  assert.equal(ambientDiag.stage, 'runtime')
  assert.equal(ambientDiag.outcome, 'succeeded')
  assert.equal(ambientDiag.code, 'reply')
  assert.equal(ambientDiag.details?.step, 'glance')
  assert.equal(ambientDiag.details?.rule, 'reply')
  assert.equal(ambientDiag.details?.field, 'group_open')
  assert.equal(ambientDiag.details?.dispatched, true)
  assert.doesNotMatch(JSON.stringify(ambientDiag), /下雪|防滑鞋/u)
})
