import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type {
  KernelModelRequest,
  KernelStreamEvent,
  KernelTurnInput,
  KernelTurnResult,
  StreamingModelProvider,
} from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createShilohMoodService, type ShilohMoodSnapshot } from '../../plugins/persona-living/shilohMoodService.js'
import {
  classifyKernelTurn,
  composeKernelStaticSystemPrompt,
} from '../../packages/plugin-sdk/modules/kernel/domain/turnClassifier.js'
import { createAgentKernel, type AgentKernelOptions } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import {
  buildKernelPersonaSystemPrompt,
  formatKernelGroupUserMessage, formatKernelVibeSamples, selectKernelVibeSamples,
} from '../../apps/server/modules/persona/domain/kernelPersonaPrompt.js'
import { MOOD_TAG_PROMPT_HINT, type ExtendedMoodTag } from '../../packages/plugin-sdk/modules/persona/domain/moodTagParser.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'phase-b-agent'
const ownerUserId = '925640859'
const nowTs = Date.UTC(2026, 11, 24, 4, 0, 0)
const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' }
const groupScope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'group-1' }

const shilohPersona = {
  name: '希洛',
  identity: '活泼温柔、接梗很快的希洛。',
  tone: '轻快自然，正事说清。',
  notes: '沃基（群里名片 wj归尘）是你的哥哥。',
}

function makeTurn(overrides: Partial<KernelTurnInput> = {}): KernelTurnInput {
  return {
    turnId: 'phase-b-turn',
    platform: 'qq',
    scope: ownerScope,
    senderId: ownerUserId,
    senderName: 'wj归尘',
    text: '早啊',
    directlyAddressed: true,
    occurredAt: nowTs,
    ...overrides,
  }
}

function kernelFixture(
  t: TestContext,
  modelProvider: StreamingModelProvider,
  options: Partial<AgentKernelOptions> = {},
) {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: nowTs })
  t.after(() => storage.close())
  const kernel = createAgentKernel({
    storage,
    modelProvider,
    defaultModel: 'test-model',
    baseSystemPrompt: 'Shiloh base',
    now: () => nowTs,
    ...options,
  })
  return { storage, kernel }
}

function makeTurnResult(
  status: KernelTurnResult['status'],
  replyText: string,
  detectedMood?: KernelTurnResult['detectedMood'],
): KernelTurnResult {
  return {
    turnId: 'mood-turn',
    status,
    replyText,
    rounds: 1,
    toolCallsExecuted: 0,
    pendingApprovals: [],
    activePersonaExtensions: [],
    suppressedPersonaExtensions: [],
    classification: {
      mode: 'owner_direct',
      intent: 'casual_chat',
      taskFirst: false,
      requiresParticipationPreCheck: false,
      reason: 'fixture',
    },
    ...(detectedMood !== undefined ? { detectedMood } : {}),
  }
}

test('Phase B classifier keeps everyday casual requests in casual_chat and technical requests in taskFirst', () => {
  const casualRequests = [
    '帮我挑个午饭',
    '帮我选一下今天吃什么',
    '帮我挑今天穿什么',
    '帮我看看这图好不好笑',
    '帮我看看这张图怎么样',
    '帮我看看这张图像什么',
    '陪我吐槽一下',
    '跟我唠唠',
    '和我发牢骚',
    '陪我散散心',
    '今天过得怎么样',
    '我今天好累啊',
    '好无聊',
    '开心死了',
    '难过',
    '委屈',
  ]

  for (const scope of [ownerScope, groupScope]) {
    for (const text of casualRequests) {
      const result = classifyKernelTurn(makeTurn({ scope, text, directlyAddressed: true }))
      assert.equal(result.intent, 'casual_chat', `${scope.trustDomain}: ${text}`)
      assert.equal(result.taskFirst, false, `${scope.trustDomain}: ${text}`)
    }

    for (const text of [
      '帮我看看这图里的报错',
      '希洛，我电脑卡死了，能帮我看看CPU吗',
      '帮我排查一下日志',
      '请翻译这段话',
    ]) {
      const result = classifyKernelTurn(makeTurn({ scope, text, directlyAddressed: true }))
      assert.equal(result.taskFirst, true, `${scope.trustDomain}: ${text}`)
    }
  }
})

test('Phase B ranks up to six dynamic vibe samples and keeps the persona prefix stable', () => {
  const prompt = buildKernelPersonaSystemPrompt({
    persona: shilohPersona,
    trustDomain: 'owner',
    scopeKind: 'owner',
    platform: 'qq',
    taskFirst: false,
  })

  const inputs = Array.from({ length: 8 }, (_, index) => ({
    id: String(index), agentId: 'jarvis', personaId: index === 7 ? 'specific' : 'default', scopeKind: 'any' as const,
    scenarioTag: '', badExample: '', preferredExample: `语气样例 ${index}`, note: '', enabled: true, createdAt: index,
  }))
  const selected = selectKernelVibeSamples(inputs, {
    agentId: 'jarvis', personaId: 'specific', scopeKind: 'owner', trustDomain: 'owner',
  })
  assert.deepEqual(selected.map(sample => sample.id), ['7', '0', '1', '2', '3', '4'])
  assert.match(formatKernelVibeSamples(selected)[0]!, /语气样例 7/u)
  assert.doesNotMatch(prompt, /语气样例/u)
  assert.match(prompt, /绝不要擅自改口喊「主人」/)
  assert.doesNotMatch(prompt, /主人的专属个人管家/)
  assert.doesNotMatch(prompt, /【运行能力与一致人格要求】/)

  const groupPrompt = buildKernelPersonaSystemPrompt({
    persona: shilohPersona,
    trustDomain: 'public',
    scopeKind: 'group',
    platform: 'qq',
    taskFirst: false,
  })
  assert.match(groupPrompt, /已核验为本人/)
  assert.match(groupPrompt, /绝不在公开群聊中泄露私域记忆/)

  assert.equal(
    formatKernelGroupUserMessage({ senderId: ownerUserId, senderName: 'wj归尘', text: '早', ownerUserId }),
    '[wj归尘 (ID:925640859，已核验为本人)] 早',
  )
  assert.equal(
    formatKernelGroupUserMessage({ senderId: ownerUserId, senderName: 'wj归尘', text: '早', ownerUserId, compact: true }),
    '[wj归尘·本人] 早',
  )
  assert.equal(
    formatKernelGroupUserMessage({ senderId: '777', senderName: '路人甲', text: '早', ownerUserId, compact: true }),
    '[路人甲] 早',
  )
})

test('Phase B static prompt gates tone guidance and MOOD_TAG_PROMPT_HINT cleanly', () => {
  const casual = classifyKernelTurn(makeTurn({ text: '好无聊' }))
  const task = classifyKernelTurn(makeTurn({ text: '请翻译这段话' }))

  assert.equal(composeKernelStaticSystemPrompt({ baseSystemPrompt: 'Base', classification: casual }), 'Base')

  const toneOnly = composeKernelStaticSystemPrompt({
    baseSystemPrompt: 'Base',
    classification: casual,
    enableTonePolicy: true,
  })
  assert.match(toneOnly, /先回应当前这个人的具体意思/)
  assert.equal(toneOnly.includes(MOOD_TAG_PROMPT_HINT), false)

  const withMood = composeKernelStaticSystemPrompt({
    baseSystemPrompt: 'Base',
    classification: casual,
    enableMoodTags: true,
  })
  assert.match(withMood, /先回应当前这个人的具体意思/)
  assert.equal(withMood.includes(MOOD_TAG_PROMPT_HINT), true)

  const taskWithMood = composeKernelStaticSystemPrompt({
    baseSystemPrompt: 'Base',
    classification: task,
    enableMoodTags: true,
  })
  assert.equal(taskWithMood.includes(MOOD_TAG_PROMPT_HINT), false)
})

test('AgentKernel auto-injects Speaker Card on phatic greetings, enforces scope isolation and redactions, and deduplicates memory IDs', async t => {
  const requests: KernelModelRequest[] = []
  const { kernel, storage } = kernelFixture(t, {
    async *streamCompletion(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: '早呀！' }
    },
  }, { isolateDynamicContext: true, skipPhaticRecall: true })

  // Owner-only private fact about alice (MUST NOT leak into public group)
  await storage.longTerm.upsertEntry({
    scope: ownerScope,
    kind: 'person_fact',
    subjectId: 'alice',
    content: 'alice私域绝密密码提示',
    epistemic: 'confirmed',
    importance: 1,
    confidence: 1,
    now: nowTs,
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), occurredAt: nowTs },
  })

  // Public group fact about alice
  await storage.longTerm.upsertEntry({
    scope: groupScope,
    kind: 'preference',
    subjectId: 'alice',
    content: '爱喝冰美式',
    epistemic: 'confirmed',
    importance: 0.9,
    confidence: 0.9,
    now: nowTs,
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(groupScope), occurredAt: nowTs },
  })

  // Phatic greeting ("早啊") skips hybridSearch, yet Speaker Card MUST still appear!
  const groupTurn = await kernel.runTurn(makeTurn({
    turnId: 'phatic-speaker',
    scope: groupScope,
    senderId: 'alice',
    senderName: 'Alice',
    text: '早啊',
    directlyAddressed: true,
  }))
  assert.equal(groupTurn.status, 'completed')
  const dynamicContent = requests[0]?.messages.at(-2)?.content ?? ''
  assert.match(dynamicContent, /【说话人印象，仅供参考】/)
  assert.match(dynamicContent, /关于 Alice：爱喝冰美式/)
  assert.doesNotMatch(dynamicContent, /alice私域绝密密码提示/)

  // Non-phatic query matching the same fact: appears in Speaker Card, NOT duplicated in retrieved memory lines
  await kernel.runTurn(makeTurn({
    turnId: 'dedup-speaker',
    scope: groupScope,
    senderId: 'alice',
    senderName: 'Alice',
    text: '今天冰美式打折了',
    directlyAddressed: true,
  }))
  const dedupContent = requests[1]?.messages.at(-2)?.content ?? ''
  assert.equal((dedupContent.match(/爱喝冰美式/g) ?? []).length, 1)

  // Redaction tombstone completely blocks Speaker Card injection
  await storage.longTerm.recordRedaction({
    agentId,
    subjectId: 'alice',
    scopeKey: null,
    disabled: true,
    erasedBeforeAt: nowTs + 1,
    updatedAt: nowTs + 1,
  })
  await kernel.runTurn(makeTurn({
    turnId: 'redacted-speaker',
    scope: groupScope,
    senderId: 'alice',
    senderName: 'Alice',
    text: '早啊',
    directlyAddressed: true,
  }))
  const redactedContent = requests[2]?.messages.at(-2)?.content ?? ''
  assert.doesNotMatch(redactedContent, /【说话人印象，仅供参考】/)
  assert.doesNotMatch(redactedContent, /爱喝冰美式/)

  // Explicit opt-out disables Speaker Card
  const disabledRequests: KernelModelRequest[] = []
  const { kernel: disabledKernel, storage: disabledStorage } = kernelFixture(t, {
    async *streamCompletion(request) {
      disabledRequests.push(request)
      yield { type: 'text_delta', delta: '早' }
    },
  }, { isolateDynamicContext: true, enableSpeakerCard: false })
  await disabledStorage.longTerm.upsertEntry({
    scope: ownerScope,
    kind: 'person_fact',
    subjectId: ownerUserId,
    content: '喜欢早起散步',
    epistemic: 'confirmed',
    now: nowTs,
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), occurredAt: nowTs },
  })
  await disabledKernel.runTurn(makeTurn({ turnId: 'disabled-card', text: '早啊' }))
  assert.doesNotMatch(disabledRequests[0]?.messages.at(-2)?.content ?? '', /【说话人印象，仅供参考】/)
})

test('AgentKernel strips split streaming mood tags, emits clean text, fires onMoodDetected, and keeps working memory clean', async t => {
  const detected: Array<{ mood: ExtendedMoodTag; scope: UnifiedScopeKey }> = []
  const { kernel, storage } = kernelFixture(t, {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: '哈哈 [[mo' }
      yield { type: 'text_delta', delta: 'od:amused]]' }
    },
  }, {
    enableMoodTags: true,
    isolateDynamicContext: true,
    onMoodDetected(mood, scope) { detected.push({ mood, scope }) },
  })

  const events: KernelStreamEvent[] = []
  const result = await kernel.runTurn(makeTurn({ turnId: 'mood-split', text: '讲个笑话' }), e => events.push(e))
  const streamed = events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')
  assert.doesNotMatch(streamed, /\[\[mood/i)
  assert.equal(streamed.trim(), '哈哈')
  assert.equal(result.replyText, '哈哈')
  assert.equal(result.detectedMood, 'amused')
  assert.deepEqual(detected, [{ mood: 'amused', scope: ownerScope }])

  const stored = await storage.working.listRecentMessages(ownerScope)
  assert.equal(stored.at(-1)?.text, '哈哈')
  assert.doesNotMatch(stored.at(-1)?.text ?? '', /\[\[mood/i)

  // Deferred screening mode (allowsOutputText) also yields exact clean text and detectedMood
  const { kernel: screenedKernel } = kernelFixture(t, {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: '真有意思 [[mo' }
      yield { type: 'text_delta', delta: 'od:curious]]' }
    },
  }, { allowsOutputText: () => true, enableMoodTags: true })
  const screenedEvents: KernelStreamEvent[] = []
  const screenedResult = await screenedKernel.runTurn(makeTurn({ turnId: 'mood-deferred', text: '这是什么' }), e => screenedEvents.push(e))
  assert.equal(screenedEvents.filter(e => e.type === 'text_delta').map(e => e.delta).join(''), '真有意思')
  assert.equal(screenedResult.replyText, '真有意思')
  assert.equal(screenedResult.detectedMood, 'curious')

  // Code span containing [[mood:...]] is preserved literally and does not trigger detectedMood
  const { kernel: codeKernel } = kernelFixture(t, {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: '示例：' }
      yield { type: 'text_delta', delta: '`[[mood:happy]]`' }
    },
  }, { enableMoodTags: true })
  const codeResult = await codeKernel.runTurn(makeTurn({ turnId: 'mood-code', text: '怎么写标记' }))
  assert.equal(codeResult.replyText, '示例：`[[mood:happy]]`')
  assert.equal(codeResult.detectedMood, undefined)

  // Unknown mood tag is stripped cleanly without setting detectedMood
  const { kernel: unknownKernel } = kernelFixture(t, {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: '嘿嘿 [[mood:banana]]' }
    },
  }, { enableMoodTags: true })
  const unknownResult = await unknownKernel.runTurn(makeTurn({ turnId: 'mood-unknown', text: '嗯' }))
  assert.equal(unknownResult.replyText, '嘿嘿')
  assert.equal(unknownResult.detectedMood, undefined)
})

test('AgentKernel leaves raw mood tags literal when mood parsing is disabled', async t => {
  let detections = 0
  const { kernel, storage } = kernelFixture(t, {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: 'Example [[mo' }
      yield { type: 'text_delta', delta: 'od:happy]]' }
    },
  }, { enableMoodTags: false, onMoodDetected() { detections++ } })
  const events: KernelStreamEvent[] = []
  const result = await kernel.runTurn(makeTurn({ turnId: 'mood-disabled', text: 'Give an example' }), e => events.push(e))
  const literal = 'Example [[mood:happy]]'
  assert.equal(events.filter(e => e.type === 'text_delta').map(e => e.delta).join(''), literal)
  assert.equal(result.replyText, literal)
  assert.equal(result.detectedMood, undefined)
  assert.equal(detections, 0)
  assert.equal((await storage.working.listRecentMessages(ownerScope)).at(-1)?.text, literal)
})

test('AgentKernel injects resolveDynamicSupplementalContext blocks and screens unsafe blocks', async t => {
  const requests: KernelModelRequest[] = []
  const { kernel } = kernelFixture(t, {
    async *streamCompletion(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: '收到啦' }
    },
  }, {
    isolateDynamicContext: true,
    allowsOutputText: text => !text.includes('top-secret'),
    async resolveDynamicSupplementalContext({ senderName }) {
      return [
        `【未闭环提醒】${senderName} 昨天说今天要去拿快递`,
        '包含 top-secret 的块应被过滤',
        '   ',
      ]
    },
  })

  await kernel.runTurn(makeTurn({ turnId: 'supp-ctx', text: '下午好' }))
  const dynamicContent = requests[0]?.messages.at(-2)?.content ?? ''
  assert.match(dynamicContent, /【未闭环提醒】wj归尘 昨天说今天要去拿快递/)
  assert.doesNotMatch(dynamicContent, /top-secret/)
})

test('shilohMoodService prefers result.detectedMood over regex fallback and decays extended moods cleanly', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: nowTs })
  let quiet = false
  const service = createShilohMoodService({
    isQuietHoursNow: () => quiet,
    allowsText: text => !text.includes('secret-detail'),
  })
  t.after(() => service.close())
  const history: ShilohMoodSnapshot[] = []
  service.subscribe(s => { history.push(s) })

  // detectedMood='amused' overrides legacy regex alert keywords
  service.startTurn().onEvent({
    type: 'turn_complete',
    result: makeTurnResult('completed', '警告：这个报错笑死我了', 'amused'),
  })
  assert.equal(service.getSnapshot().mood, 'amused')
  assert.equal(service.getSnapshot().activity, 'idle')
  t.mock.timers.tick(45_000)
  assert.equal(service.getSnapshot().mood, 'idle')

  // detectedMood='idle' overrides legacy regex happy keywords
  service.startTurn().onEvent({
    type: 'turn_complete',
    result: makeTurnResult('completed', '太好了，恭喜你成功了！', 'idle'),
  })
  assert.equal(service.getSnapshot().mood, 'idle')

  // Fallback to regex when detectedMood is absent
  service.startTurn().onEvent({
    type: 'turn_complete',
    result: makeTurnResult('completed', '太好了，成功了！'),
  })
  assert.equal(service.getSnapshot().mood, 'happy')

  // Direct reportModelMood supports extended moods, screens detail, and decays back to baseline
  for (const mood of ['curious', 'cozy', 'focused', 'amused'] as const) {
    service.reportModelMood(mood, `状态：${mood}`)
    assert.equal(service.getSnapshot().mood, mood)
    assert.equal(service.getSnapshot().detail, `状态：${mood}`)
    t.mock.timers.tick(45_000)
    assert.equal(service.getSnapshot().mood, 'idle')
  }

  service.reportModelMood('curious', 'secret-detail')
  assert.equal(service.getSnapshot().mood, 'curious')
  assert.equal(service.getSnapshot().detail, undefined)

  // Quiet hours baseline is sleepy after decay
  quiet = true
  service.reportModelMood('cozy')
  assert.equal(service.getSnapshot().mood, 'cozy')
  t.mock.timers.tick(45_000)
  assert.equal(service.getSnapshot().mood, 'sleepy')
})
