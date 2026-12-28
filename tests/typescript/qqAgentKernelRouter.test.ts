import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { createStandaloneJarvisConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsoleJarvis.js'
import type { AgentKernel, KernelModelRequest, KernelToolDefinition, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { JarvisEvent } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { QqIncomingTurnInput, QqKernelSettings } from '../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import type { UnifiedScopeKey, UnifiedStoragePort } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { createAgentKernel, type AgentKernelOptions } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createJarvisBuiltinTools } from '../../apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.js'
import { classifyKernelTurn } from '../../packages/plugin-sdk/modules/kernel/domain/turnClassifier.js'
import {
  DEFAULT_QQ_KERNEL_SETTINGS,
  evaluateQqParticipation,
  isHostAdminCommand,
  parseQqApprovalCommand,
  resolveGroupPolicy,
} from '../../plugins/channel-qq/modules/qqChannel/domain/qqParticipationPolicy.js'
import { createQqAgentKernelRouter } from '../../apps/server/modules/qqChannel/infrastructure/qqAgentKernelRouter.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'shiloh-test'
const ownerUserId = 'qq-owner'
const timestamp = 1_700_000_000_000
const ownerScope = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
const groupScope = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'group-1' } satisfies UnifiedScopeKey
const group = { conversationKind: 'group', conversationId: groupScope.scopeId } as const
const defaults = { ...DEFAULT_QQ_KERNEL_SETTINGS, defaultGroupParticipation: 'addressed_only' } satisfies QqKernelSettings
const naturalSettings = DEFAULT_QQ_KERNEL_SETTINGS

function evaluate(overrides: Partial<Parameters<typeof evaluateQqParticipation>[0]> = {}) {
  return evaluateQqParticipation({
    ...group, senderId: ownerUserId, ownerUserId, text: '请问会议几点开始？', settings: defaults, now: timestamp,
    ...overrides,
  })
}

function fixture(t: TestContext, options: {
  settings?: QqKernelSettings
  ownerSessionId?: string
  toolResolver?: AgentKernelOptions['toolResolver']
  addressPreCheck?: AgentKernelOptions['participationPreCheck']
  streamCompletion?: StreamingModelProvider['streamCompletion']
} = {}) {
  let clock = timestamp
  const now = () => clock
  const storage = createSqliteUnifiedStorage({ now: now() })
  t.after(() => storage.close())
  const eventBus = createJarvisEventBus({ now })
  const requests: KernelModelRequest[] = []
  let replyId = 0
  const kernel = createAgentKernel({
    storage, defaultModel: 'test-model', baseSystemPrompt: 'You are Shiloh.', now,
    ...(options.toolResolver === undefined ? {} : { toolResolver: options.toolResolver }),
    modelProvider: {
      async *streamCompletion(request, callOptions) {
        requests.push(request)
        if (options.streamCompletion) yield* options.streamCompletion(request, callOptions)
        else yield { type: 'text_delta', delta: '收到。' }
      },
    },
  })
  const router = createQqAgentKernelRouter({
    agentId, ownerUserId, kernel, storage, eventBus, now, getSettings: () => options.settings ?? defaults,
    naturalDelayEnabled: false,
    ...(options.addressPreCheck ? { addressPreCheck: options.addressPreCheck } : {}),
    ...(options.ownerSessionId === undefined ? {} : { ownerSessionId: options.ownerSessionId }),
  })

  async function receive(text: string, overrides: Partial<QqIncomingTurnInput> = {}) {
    const replies: string[] = []
    const outcome = await router.handleIncomingMessage({
      conversationKind: 'private', conversationId: 'qq-conversation', senderId: ownerUserId, senderName: 'QQ Owner',
      text, occurredAt: now(), async sendReply(reply) { replies.push(reply); return { state: 'sent', messageId: `reply-${++replyId}` } },
      ...overrides,
    })
    return { outcome, replies }
  }

  async function sendWeb(text: string, sessionId?: string) {
    const chat = createStandaloneJarvisConsoleServices({ agentId, ownerUserId, kernel, storage, now })
      .find(service => service.operation === 'jarvis.chat.stream')
    assert.ok(chat?.handle)
    const response = await chat.handle({
      method: 'POST', pathname: chat.path, params: {}, query: {}, body: { text, ...(sessionId === undefined ? {} : { sessionId }) },
    }, {
      principal: { id: 'web-owner', username: 'Web Owner', via: 'token' }, signal: new AbortController().signal,
      isCurrent: () => true, ensureCurrent: () => {},
    })
    assert.ok('kind' in response && response.kind === 'sse')
    const events: Array<string | undefined> = []
    for await (const event of response.stream) events.push(event.event)
    assert.deepEqual(events, ['turn_classified', 'text_delta', 'turn_complete'])
  }

  return { storage, eventBus, router, requests, receive, sendWeb, advanceTime(ms: number) { clock += ms } }
}

function createPending(storage: UnifiedStoragePort, id: string, target: UnifiedScopeKey = ownerScope) {
  return storage.commitments.create({
    id, agentId: target.agentId, trustDomain: target.trustDomain, target, createdBy: ownerUserId,
    kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED', title: '测试操作', payloadJson: '{}',
    scheduleAt: timestamp, now: timestamp,
  })
}

test('casual QQ replies wait before sending and a recall cancels the pending reply', async t => {
  const storage = createSqliteUnifiedStorage({ now: timestamp })
  t.after(() => storage.close())
  let beginSleep!: (delay: number) => void
  const started = new Promise<number>(resolve => { beginSleep = resolve })
  const never = new Promise<void>(() => {})
  const reply = '想起上次那只猫趴在窗边晒太阳。它睡得一动不动，尾巴却一直晃。'
  const kernel = stubReplyKernel(reply)
  const router = createQqAgentKernelRouter({
    agentId, ownerUserId, kernel, storage, now: () => timestamp, getSettings: () => defaults,
    async sleep(ms) { beginSleep(ms); return never },
  })
  t.after(() => router.close?.())
  let sends = 0
  const outcome = router.handleIncomingMessage({
    ...group, senderId: 'member', senderName: 'Member', text: '那只猫好可爱', mentionedBot: true,
    platformMessageId: 'recall-while-typing', occurredAt: timestamp,
    async sendReply() { sends++; return { state: 'sent', messageId: 'unexpected' } },
  })
  const delay = await started
  assert.ok(delay >= 1_200 && delay <= 4_800)
  assert.equal(sends, 0)
  await router.handleRecall?.({ ...group, messageId: 'recall-while-typing', recalledAt: timestamp + 1 })
  assert.equal((await outcome).delivery?.state, 'failed')
  assert.equal(sends, 0)
})

function stubReplyKernel(replyText: string, useTool = false): AgentKernel {
  return {
    async runTurn(input) {
      return {
        turnId: input.turnId, classification: classifyKernelTurn(input), status: 'completed', replyText,
        rounds: useTool ? 2 : 1, toolCallsExecuted: useTool ? 1 : 0, pendingApprovals: [],
        suppressedPersonaExtensions: [], activePersonaExtensions: [],
      }
    },
    async *streamTurn() { throw new Error('Unexpected streamed turn') },
    async approvePendingAction() { throw new Error('Unexpected approval execution') },
  }
}

test('QQ task, tool and approval replies skip pacing and true owner ingress resets unanswered outreach', async t => {
  const storage = createSqliteUnifiedStorage({ now: timestamp })
  t.after(() => storage.close())
  const reply = '现在已经找到对应的条目。\n\n第二段正常解释具体结果。'
  const task = '翻译这句话'
  const cases = [
    { text: task, useTool: false },
    { text: '今天天气怎样？', useTool: true },
    { text: '/approvals', useTool: false },
  ]
  for (const [index, { text, useTool }] of cases.entries()) {
    const kernel = stubReplyKernel(reply, useTool)
    const router = createQqAgentKernelRouter({
      agentId, ownerUserId, kernel, storage, now: () => timestamp, getSettings: () => defaults,
      ...(text === task ? { coalesce: { enabled: true, normalWindowMs: 15_000 } } : {}),
      multiBeat: { delayEnabled: true },
      async sleep() { assert.fail('Immediate turns must not invoke artificial pacing') },
    })
    await storage.living!.updateInnerState(agentId, timestamp, state => ({ ...state, consecutiveUnansweredOutreach: 2 }))
    let sends = 0
    try {
      const result = await router.handleIncomingMessage({
        conversationKind: 'private', conversationId: ownerUserId, senderId: ownerUserId, senderName: 'Owner',
        text, occurredAt: timestamp, platformMessageId: `immediate-${index}`,
        async sendReply() { sends++; return { state: 'sent', messageId: `immediate-reply-${index}` } },
      })
      assert.equal(result.replied, true)
      assert.equal(sends, 1)
      assert.equal((await storage.living!.getInnerState(agentId))?.consecutiveUnansweredOutreach, 0)
    } finally {
      router.close?.()
    }
  }
})

test('parses whole-message approval lists and approval commands', () => {
  for (const command of ['待审批', '审批列表', '/approvals']) {
    assert.deepEqual(parseQqApprovalCommand(`  ${command}\n`), { kind: 'list' })
  }
  const fullId = 'action:abc123.some_id-01'
  assert.deepEqual(parseQqApprovalCommand(`批准 ${fullId}`), { kind: 'approve', commitmentId: fullId })
  assert.deepEqual(parseQqApprovalCommand('同意 abc123'), { kind: 'approve', commitmentId: 'abc123' })
  assert.deepEqual(parseQqApprovalCommand('通过'), { kind: 'approve' })
  assert.deepEqual(parseQqApprovalCommand('/approve a'), { kind: 'approve', commitmentId: 'a' })
  assert.deepEqual(parseQqApprovalCommand(`/approve ${'x'.repeat(128)}`), { kind: 'approve', commitmentId: 'x'.repeat(128) })
})

test('parses rejection with a full ID, prefix, or omitted ID and supports a reason', () => {
  assert.deepEqual(parseQqApprovalCommand('拒绝 action-abc123 不再需要执行'), {
    kind: 'reject', commitmentId: 'action-abc123', reason: '不再需要执行',
  })
  assert.deepEqual(parseQqApprovalCommand('驳回 abc123'), {
    kind: 'reject', commitmentId: 'abc123', reason: 'rejected_by_owner_in_qq',
  })
  assert.deepEqual(parseQqApprovalCommand('/reject'), { kind: 'reject', reason: 'rejected_by_owner_in_qq' })
  assert.deepEqual(parseQqApprovalCommand('拒绝：安排已取消'), { kind: 'reject', reason: '安排已取消' })
})

test('ordinary sentences and malformed approval messages stay in chat', () => {
  for (const text of [
    '我同意', '通过以后告诉我', '批准这个方案吧', '同意 这个方案', '拒绝 这个提案', '拒绝合作',
    '看看待审批操作', '审批列表 请发一下', '批准！', '/approve action now', '批准\naction-id',
    `批准 ${'x'.repeat(129)}`, '拒绝 abc123\n请重新讨论', '批准 bad/id', ' /approvals extra',
  ]) assert.equal(parseQqApprovalCommand(text), null, text)
})

test('private participation uses sender identity and honors the Owner and channel settings', () => {
  assert.deepEqual(evaluate({ conversationKind: 'private' }), {
    participate: true, directlyAddressed: true, reason: 'owner_private_direct', trustDomain: 'owner',
  })
  const settings = { ...defaults, ownerPrivateEnabled: false }
  assert.deepEqual(evaluate({ conversationKind: 'private', senderId: 'visitor', settings }), {
    participate: true, directlyAddressed: true, reason: 'public_private_direct', trustDomain: 'public',
  })
  assert.deepEqual(evaluate({ conversationKind: 'private', settings }), {
    participate: false, directlyAddressed: false, reason: 'owner_private_disabled', trustDomain: 'owner',
  })
  assert.deepEqual(evaluate({ settings: { ...defaults, enabled: false } }), {
    participate: false, directlyAddressed: false, reason: 'qq_kernel_disabled', trustDomain: 'public',
  })
})

test('addressed-only groups accept mentions, replies, and wake aliases', () => {
  const ambient = { participate: false, directlyAddressed: false, reason: 'group_addressed_only_ambient', trustDomain: 'public' }
  assert.deepEqual(evaluate(), ambient)
  assert.deepEqual(evaluate({ text: 'shilohfan 有人见过吗？' }), ambient)
  for (const input of [
    { mentionedBot: true }, { repliedToBot: true }, { text: ' 希洛，帮我查一下 ' },
    { text: '希洛帮我查一下' }, { text: 'SHILOH please help' }, { text: '@Shiloh: 请帮忙' },
  ]) {
    assert.deepEqual(evaluate(input), {
      participate: true, directlyAddressed: true, reason: 'group_addressed', trustDomain: 'public',
    })
  }
})

test('in-message aliases are candidates, with boundaries for Latin names and no links', () => {
  const settings = { ...defaults, wakeAliases: ['', ' 小云 ', 'Shiloh'] }
  for (const text of ['抱抱小云', '在吗，小云？', '大家说小云最近很忙']) {
    assert.equal(evaluate({ text, settings }).candidateAlias, '小云')
  }
  for (const text of ['hey SHILOH!', 'myshiloh，shiloh你来看看']) {
    assert.equal(evaluate({ text, settings }).candidateAlias, 'Shiloh')
  }
  for (const text of ['咬咬希洛', 'myshiloh', 'ask shiloh2', 'a_shiloh', 'see https://example.org/Shiloh']) {
    assert.equal(evaluate({ text, settings }).reason, 'group_addressed_only_ambient')
  }
  assert.equal(evaluate({ text: 'Shiloh，找小云', settings }).directlyAddressed, true)
})

test('address check runs once per claim in the public group, even during ambient cooldown', async t => {
  const checks: Parameters<NonNullable<AgentKernelOptions['participationPreCheck']>>[0][] = []
  const { receive, requests, storage } = fixture(t, { settings: naturalSettings, async addressPreCheck(input) {
    checks.push(input)
    return { shouldRespond: true, reason: 'interaction' }
  } })
  await receive('另一个群', { ...group, conversationId: 'other' })
  await receive('希洛，在吗', group)
  const incoming = { ...group, platformMessageId: 'bite' }
  const [first, duplicate] = await Promise.all([receive('咬咬希洛', incoming), receive('咬咬希洛', incoming)])
  assert.equal(first.outcome.reason, 'group_alias_addressed')
  assert.equal(first.outcome.replied, true)
  assert.equal(first.outcome.trustDomain, 'public')
  assert.equal(duplicate.outcome.reason, 'duplicate_message')
  assert.equal(checks.length, 1)
  assert.equal(checks[0]?.candidateAlias, '希洛')
  assert.deepEqual(checks[0]?.recentMessages.map(line => line.text), ['希洛，在吗', '收到。'])
  assert.equal(requests.length, 2)
  const history = await storage.working.listRecentMessages(groupScope, { now: timestamp })
  assert.equal(history.filter(line => line.text === '咬咬希洛').length, 1)
  assert.equal(history.at(-1)?.replyToMessageId, 'bite')
})

test('address check skips explicit calls and rejects reports without falling through to ambient chat', async t => {
  let checks = 0
  const settings = { ...naturalSettings, groupCooldownMs: 0 }
  const { receive, requests } = fixture(t, { settings, async addressPreCheck() {
    if (++checks > 1) throw new Error('unavailable')
    return { shouldRespond: false, reason: 'model text stays private' }
  } })
  const text = '有人知道为什么他说要咬咬希洛吗？'
  for (const overrides of [{ ...group, mentionedBot: true }, { ...group, repliedToBot: true }, {}]) {
    assert.equal((await receive(text, overrides)).outcome.replied, true)
  }
  assert.equal((await receive('#状态 希洛', group)).outcome.reason, 'host_admin_command')
  assert.equal(checks, 0)
  assert.equal((await receive(text, group)).outcome.reason, 'group_alias_not_addressed')
  assert.equal((await receive(text, group)).outcome.reason, 'group_alias_unavailable')
  settings.groupChatEnabled = false
  assert.equal((await receive(text, group)).outcome.reason, 'group_disabled')
  assert.equal(checks, 2)
  assert.equal(requests.length, 3)
})

test('late address verdicts cannot start turns after recall or a live policy change', async t => {
  for (const change of ['recall', 'disable', 'alias', 'sharing']) {
    const policy = { groupId: group.conversationId, participationMode: 'addressed_only' as const, enabled: true, shareHistoryAcrossAccounts: false }
    const settings = { ...defaults, wakeAliases: ['希洛'], groupPolicies: [policy] }
    const controller = new AbortController()
    const { receive, requests, router } = fixture(t, { settings, async addressPreCheck() {
      if (change === 'recall') controller.abort()
      if (change === 'disable') policy.enabled = false
      if (change === 'alias') settings.wakeAliases = ['小云']
      if (change === 'sharing') policy.shareHistoryAcrossAccounts = true
      return { shouldRespond: true, reason: 'interaction' }
    } })
    const { outcome } = await receive('你怎么看，希洛', { ...group, signal: controller.signal, platformMessageId: change,
      accountId: 'bot', binding: { agentId, personaId: 'shiloh' } })
    assert.equal(outcome.reason, 'group_alias_cancelled', change)
    assert.equal(router.getStats().ambientRecorded, 0)
    assert.equal(requests.length, 0)
  }
})

test('group policy overrides and the global group switch govern natural participation', () => {
  assert.deepEqual(resolveGroupPolicy(defaults, 'unknown-group'), {
    groupId: 'unknown-group', enabled: true, participationMode: 'addressed_only', cooldownMs: 45_000,
    enabledExtensions: ['qq-media-relay', 'qq-dice'], disabledExtensions: [],
  })
  const groupPolicy = {
    groupId: groupScope.scopeId, enabled: true, participationMode: 'lightweight_natural', cooldownMs: 500,
    enabledExtensions: ['qq-dice'], disabledExtensions: ['qq-media-relay'],
  } as const
  const settings = { ...defaults, groupPolicies: [groupPolicy] }
  assert.deepEqual(resolveGroupPolicy(settings, groupScope.scopeId), groupPolicy)
  assert.deepEqual(evaluate({ settings, lastGroupReplyAt: timestamp - 500 }), {
    participate: true, directlyAddressed: false, reason: 'group_ambient_relevant', trustDomain: 'public',
  })
  assert.equal(evaluate({ settings, lastGroupReplyAt: timestamp - 499 }).reason, 'group_cooldown')
  assert.equal(evaluate({ settings: { ...settings, groupChatEnabled: false }, mentionedBot: true }).reason, 'group_disabled')
  assert.equal(evaluate({ settings: { ...settings, groupPolicies: [{ ...groupPolicy, enabled: false }] } }).reason, 'group_disabled')
})

test('natural participation checks cooldown and meaningful requests before joining', () => {
  const settings = naturalSettings
  const lastGroupReplyAt = timestamp - 1
  assert.equal(evaluate({ settings, lastGroupReplyAt }).reason, 'group_cooldown')
  assert.equal(evaluate({ settings, lastGroupReplyAt, mentionedBot: true }).reason, 'group_addressed')
  assert.equal(evaluate({ settings, lastGroupReplyAt: timestamp - defaults.groupCooldownMs }).participate, true)
  assert.equal(evaluate({ settings, text: '明天帮我查一下天气' }).participate, true)
  assert.equal(evaluate({ settings, text: '几点可以见面？' }).participate, true)
  for (const text of ['在吗？', '   ？？？？ ', '大家今天到得很早']) {
    assert.equal(evaluate({ settings, text }).reason, 'group_ambient_not_relevant')
  }
})

test('explicit host commands bypass even when the QQ kernel is disabled', () => {
  for (const command of ['#观测日志 20', '#观测日志状态', '#检查', '#更新', '#状态', '#帮助', '#mcp 状态']) {
    assert.equal(isHostAdminCommand(` ${command}`), true, command)
  }
  for (const text of ['观测日志', '说一下 #观测日志', '#观测日志相关讨论', '#旅行日记', '#']) {
    assert.equal(isHostAdminCommand(text), false, text)
  }
  assert.deepEqual(evaluate({ text: '#观测日志', settings: { ...defaults, enabled: false }, mentionedBot: true }), {
    participate: false, directlyAddressed: false, bypassToHostAdmin: true, reason: 'host_admin_command', trustDomain: 'public',
  })
})

test('Owner Web and QQ share the default scope and working history in both directions', async t => {
  const f = fixture(t)
  await f.sendWeb('这是网页会话中的第一条消息。')
  const attachments = [{ kind: 'image', mime: 'image/png' }] as const
  const inline = [{ ...attachments[0], base64: 'YQ==' }] as const
  const { outcome, replies } = await f.receive('这是 QQ 私聊中的第二条消息。', {
    platformMessageId: 'qq-owner-1', attachments, async loadTurnImages() { return inline },
  })
  await f.sendWeb('请继续网页会话。')

  assert.deepEqual(outcome, { handled: true, replied: true, reason: 'owner_private_direct', trustDomain: 'owner',
    delivery: { state: 'sent', messageId: 'reply-1' } })
  assert.deepEqual(replies, ['收到。'])
  assert.ok(f.requests[1]?.messages.some(message => message.content === '这是网页会话中的第一条消息。'))
  assert.deepEqual(f.requests[1]?.messages.at(-1)?.attachments, inline)
  assert.deepEqual(f.requests[2]?.messages.find(message => message.content === '这是 QQ 私聊中的第二条消息。')?.attachments, attachments)
  const records = await f.storage.working.listRecentMessages(ownerScope)
  assert.deepEqual(records.filter(record => record.role === 'user').map(({ scope, senderName, platformMessageId, attachmentsJson }) =>
    ({ scope, senderName, platformMessageId, attachmentsJson })), [
    { scope: ownerScope, senderName: 'Web Owner', platformMessageId: null, attachmentsJson: null },
    { scope: ownerScope, senderName: 'QQ Owner', platformMessageId: 'qq-owner-1', attachmentsJson: JSON.stringify(attachments) },
    { scope: ownerScope, senderName: 'Web Owner', platformMessageId: null, attachmentsJson: null },
  ])
  assert.equal(f.router.getStats().ownerTurns, 1)
})

test('Owner QQ uses the configured Web session when provided', async t => {
  const f = fixture(t, { ownerSessionId: 'planning' })
  await f.sendWeb('这条网页消息保存在项目会话。', 'planning')
  await f.receive('接着讨论这个项目。')
  assert.ok(f.requests[1]?.messages.some(message => message.content === '这条网页消息保存在项目会话。'))
  assert.equal(await f.storage.working.getSession(ownerScope), null)
  assert.equal((await f.storage.working.getSession({ ...ownerScope, scopeId: 'web:planning' }))?.lastSeq, 4)
})

test('Owner QQ approval executes an L2 tool once, emits updates, and can reject a later action', async t => {
  let executions = 0
  const tool: KernelToolDefinition = {
    name: 'confirm_fixture', description: 'Test a confirmation.', parameters: { type: 'object' },
    riskTier: 'L2_CONFIRM_REQUIRED',
    async execute(_arguments, context) {
      assert.equal(context.senderId, `qq:${ownerUserId}`)
      assert.equal(context.platform, 'qq')
      assert.deepEqual(context.scope, ownerScope)
      executions++
      return { status: 'succeeded', content: `测试执行完成${'🙂'.repeat(600)}尾部内容` }
    },
  }
  const f = fixture(t, {
    toolResolver: () => [tool],
    async *streamCompletion(request) {
      if (request.tools?.length) {
        yield { type: 'tool_call_delta', index: 0, id: 'test-call', name: tool.name, argumentsDelta: '{}' }
      } else {
        yield { type: 'text_delta', delta: '操作正在' }
        yield { type: 'text_delta', delta: '等待确认。' }
      }
    },
  })
  const events: JarvisEvent[] = []
  t.after(f.eventBus.subscribe(event => { events.push(event) }))

  async function requestApproval() {
    const { replies } = await f.receive('执行一次测试操作。')
    const [pending] = await f.storage.commitments.list({ agentId, statuses: ['awaiting_approval'] })
    assert.ok(pending)
    assert.deepEqual(replies, [
      `操作正在等待确认。\n\n[待确认操作 ${pending.id}] ${tool.name}\n回复「批准 ${pending.id}」或「拒绝 ${pending.id}」`,
    ])
    return pending.id
  }

  const firstId = await requestApproval()
  assert.equal(executions, 0)
  const listed = await f.receive('待审批')
  assert.deepEqual(listed.outcome, { handled: true, replied: true, reason: 'approval_list', trustDomain: 'owner', approvalAction: 'list',
    delivery: { state: 'sent', messageId: 'reply-2' } })
  assert.ok(listed.replies[0]?.includes(`${firstId} ${tool.name}`))
  const [approved, repeated] = await Promise.all([f.receive(`批准 ${firstId}`), f.receive(`批准 ${firstId}`)])
  assert.equal(approved.outcome.approvalAction, 'approve')
  assert.deepEqual(approved.replies, [`已批准并执行（${firstId}）。\n测试执行完成${'🙂'.repeat(493)}…`])
  assert.deepEqual(repeated.replies, ['当前没有待审批操作。'])
  assert.equal((await f.storage.commitments.get(firstId))?.status, 'completed')
  assert.equal(executions, 1)

  const secondId = await requestApproval()
  const rejected = await f.receive('拒绝')
  assert.equal(rejected.outcome.approvalAction, 'reject')
  assert.deepEqual(rejected.replies, [`已拒绝操作 ${secondId}。`])
  const cancelled = await f.storage.commitments.get(secondId)
  assert.equal(cancelled?.status, 'cancelled')
  assert.equal(cancelled?.failureReason, 'rejected_by_owner_in_qq')
  assert.deepEqual((await f.receive('/approvals')).replies, ['当前没有待审批操作。'])
  assert.deepEqual(events.map(({ category, source, trustDomain, scope, payload }) => ({ category, source, trustDomain, scope, payload })), [
    { category: 'approval_update', source: 'qq', trustDomain: 'owner', scope: ownerScope, payload: { id: firstId, status: 'executed' } },
    { category: 'approval_update', source: 'qq', trustDomain: 'owner', scope: ownerScope, payload: { id: secondId, status: 'cancelled' } },
  ])
  assert.equal(executions, 1)
  assert.equal(f.requests.length, 4)
  assert.equal(f.router.getStats().approvalsHandled, 5)
})

test('approval resolution favors exact IDs and asks for an ID when several actions match', async t => {
  const f = fixture(t)
  const exact = 'a1b2c3'
  const first = `${exact}-first`
  const second = `${exact}-second`
  const foreign = `${exact}-foreign`
  for (const id of [exact, first, second]) await createPending(f.storage, id)
  await createPending(f.storage, foreign, { ...ownerScope, agentId: 'other-agent' })

  const list = (await f.receive('审批列表')).replies[0] ?? ''
  assert.match(list, /待审批操作（3 项）/u)
  assert.ok(!list.includes(foreign))
  assert.match((await f.receive('批准')).replies[0] ?? '', /操作编号/u)
  assert.match((await f.receive('拒绝 a1b2c')).replies[0] ?? '', /未找到/u)
  assert.deepEqual((await f.receive(`拒绝 ${exact}`)).replies, [`已拒绝操作 ${exact}。`])
  assert.match((await f.receive(`拒绝 ${exact}`)).replies[0] ?? '', /多项/u)
  assert.deepEqual((await f.receive(`拒绝 ${exact}-f 不再需要`)).replies, [`已拒绝操作 ${first}。`])
  assert.equal((await f.storage.commitments.get(first))?.failureReason, '不再需要')
  assert.match((await f.receive(`拒绝 ${foreign}`)).replies[0] ?? '', /未找到/u)
  assert.equal((await f.storage.commitments.get(foreign))?.status, 'awaiting_approval')
  assert.equal((await f.storage.commitments.get(second))?.status, 'awaiting_approval')
  assert.equal(f.requests.length, 0)
})

test('ambient group messages are recorded once in public memory without a model call', async t => {
  const f = fixture(t)
  const attachments = [{ kind: 'file', name: 'agenda.txt' }] as const
  const input = { ...group, platformMessageId: 'qq-group-ambient-1', attachments }
  const text = '会议安排在下午三点。'
  const deliveries = await Promise.all([f.receive(text, input), f.receive(text, input)])
  assert.deepEqual(deliveries.map(({ outcome }) => outcome.reason), ['group_addressed_only_ambient', 'duplicate_message'])
  assert.ok(deliveries.every(({ outcome, replies }) => outcome.handled && !outcome.replied && replies.length === 0))
  const messages = await f.storage.working.listRecentMessages(groupScope)
  assert.deepEqual(messages.map(({ role, scope, text, platformMessageId, attachmentsJson, createdAt }) => ({
    role, scope, text, platformMessageId, attachmentsJson, createdAt,
  })), [{ role: 'user', scope: groupScope, text, platformMessageId: input.platformMessageId, attachmentsJson: JSON.stringify(attachments), createdAt: timestamp }])
  assert.equal(await f.storage.working.getSession(ownerScope), null)
  assert.equal(f.requests.length, 0)
  assert.equal(f.router.getStats().ambientRecorded, 1)

  await f.receive('希洛，会议几点开始？', group)
  assert.ok(f.requests[0]?.messages.some(message => message.content === text))
})

test('addressed group prompts and tools stay within the public trust domain', async t => {
  const device: KernelToolDefinition = {
    name: 'fixture_device_status', description: 'Read device status.', parameters: { type: 'object' },
    riskTier: 'L0_READ', deviceTool: true, readOnly: true,
    async execute() { assert.fail('No tool call is expected') },
  }
  const f = fixture(t, { toolResolver: ({ scope }) => scope.trustDomain === 'owner' ? [device] : [] })
  await f.storage.longTerm.upsertEntry({
    scope: ownerScope, kind: 'preference', content: 'projectledger owner-long-term-note', epistemic: 'confirmed',
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), occurredAt: timestamp }, now: timestamp,
  })
  await f.sendWeb('projectledger 网页私聊内容')
  assert.ok(f.requests[0]?.messages.some(message => message.content?.includes('owner-long-term-note')))
  assert.deepEqual(f.requests[0]?.tools?.map(tool => tool.function.name), [device.name])

  const { outcome, replies } = await f.receive('希洛，projectledger 是什么？', group)
  assert.deepEqual(outcome, { handled: true, replied: true, reason: 'group_addressed', trustDomain: 'public',
    delivery: { state: 'sent', messageId: 'reply-1' } })
  assert.deepEqual(replies, ['收到。'])
  const request = f.requests[1]
  assert.ok(request)
  assert.equal(request.tools, undefined)
  assert.ok(request.messages.every(message => !/owner-long-term-note|网页私聊内容/u.test(message.content ?? '')))
  assert.deepEqual((await f.storage.working.listRecentMessages(groupScope)).map(record => record.scope), [groupScope, groupScope])
  assert.equal(f.router.getStats().groupTurns, 1)
})

test('approval commands require an Owner private message', async t => {
  const f = fixture(t)
  const id = 'test-pending-action'
  await createPending(f.storage, id)
  const visitor = { trustDomain: 'public', agentId, scopeKind: 'private', scopeId: 'visitor' } satisfies UnifiedScopeKey
  const privateChat = await f.receive(`拒绝 ${id}`, { senderId: visitor.scopeId })
  assert.deepEqual(privateChat.outcome, { handled: true, replied: true, reason: 'public_private_direct', trustDomain: 'public',
    delivery: { state: 'sent', messageId: 'reply-1' } })
  const groupChat = await f.receive(`批准 ${id}`, { ...group, mentionedBot: true })
  assert.deepEqual(groupChat.outcome, { handled: true, replied: true, reason: 'group_addressed', trustDomain: 'public',
    delivery: { state: 'sent', messageId: 'reply-2' } })
  assert.equal((await f.storage.commitments.get(id))?.status, 'awaiting_approval')
  assert.equal((await f.storage.working.getSession(visitor))?.lastSeq, 2)
  assert.equal(await f.storage.working.getSession(ownerScope), null)
  assert.equal(f.router.getStats().approvalsHandled, 0)
  assert.equal(f.requests.length, 2)
})

test('queued natural turns observe the previous reply cooldown per group', async t => {
  const f = fixture(t, { settings: naturalSettings })
  const [first, second, otherGroup] = await Promise.all([
    f.receive('请问会议几点开始？', group),
    f.receive('怎么报名参加这个会议？', group),
    f.receive('为什么改到周五开会？', { ...group, conversationId: 'group-2' }),
  ])
  assert.equal(first.outcome.replied, true)
  assert.equal(otherGroup.outcome.replied, true)
  assert.deepEqual(second.outcome, { handled: true, replied: false, reason: 'group_cooldown', trustDomain: 'public' })
  assert.equal((await f.storage.working.listRecentMessages(groupScope)).at(-1)?.text, '怎么报名参加这个会议？')
  assert.equal(f.requests.length, 2)
  f.advanceTime(defaults.groupCooldownMs)
  assert.equal((await f.receive('请问可以线上参加吗？', group)).outcome.replied, true)
  assert.equal(f.requests.length, 3)
})

test('a failed reply leaves the next turn on the same scope runnable', async t => {
  const f = fixture(t, { settings: naturalSettings })
  const failure = new Error('QQ reply failed')
  const first = f.receive('请问会议已经开始了吗？', { ...group, async sendReply() { throw failure } })
  const second = f.receive('请问会议安排在哪里？', group)
  assert.deepEqual((await first).outcome.delivery, { state: 'unknown' })
  assert.equal((await second).outcome.replied, true)
  assert.equal(f.requests.length, 2)
})

test('QQ reminder requests execute once across live routers, replays, and SQLite reopen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'shiloh-qq-replay-'))
  const filename = join(dir, 'unified.sqlite')
  const accountId = '12345'
  const calls: KernelModelRequest[] = []
  const sent: string[] = []
  function gate() {
    let resolve!: () => void
    const promise = new Promise<void>(complete => { resolve = complete })
    return { promise, resolve }
  }
  const entered = gate()
  const release = gate()
  const stores: UnifiedStoragePort[] = []
  t.after(async () => {
    release.resolve()
    for (const storage of stores) await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open(holdFirstCall = false) {
    const storage = createSqliteUnifiedStorage({ filename })
    stores.push(storage)
    const tools = createJarvisBuiltinTools({ storage, agentId, ownerUserId, now: () => timestamp })
    const kernel = createAgentKernel({ storage, defaultModel: 'fixture', baseSystemPrompt: '', now: () => timestamp,
      toolResolver: () => tools,
      modelProvider: { async *streamCompletion(request) {
        calls.push(request)
        if (holdFirstCall && calls.length === 1) {
          entered.resolve()
          await release.promise
        }
        const toolReplies = request.messages.filter(message => message.role === 'tool').length
        if (toolReplies < 2) yield { type: 'tool_call_delta', index: 0, id: `reminder-${toolReplies}`,
          name: 'jarvis_reminder_create', argumentsDelta: '{"title":"交周报","delaySeconds":3600}' }
        else yield { type: 'text_delta', delta: '提醒已经登记。' }
      } },
    })
    return { storage, router: createQqAgentKernelRouter({ agentId, ownerUserId, kernel, storage, naturalDelayEnabled: false, getSettings: () => defaults }) }
  }
  function input(platformMessageId: string): QqIncomingTurnInput {
    return { accountId, conversationKind: 'private', conversationId: ownerUserId, binding: { agentId, personaId: 'default' },
      senderId: ownerUserId, senderName: 'Owner', platformMessageId, occurredAt: timestamp, text: '一小时后提醒我交周报',
      async sendReply(reply) { sent.push(reply); return { state: 'sent', messageId: `sent-${sent.length}` } } }
  }

  const first = open(true)
  const concurrent = open()
  const firstTurn = first.router.handleIncomingMessage(input('one'))
  await entered.promise
  const whileRunning = await concurrent.router.handleIncomingMessage(input('one'))
  assert.equal(whileRunning.reason, 'duplicate_message')
  assert.deepEqual(whileRunning.previousProcessing, { state: 'processing' })
  release.resolve()
  assert.equal((await firstTurn).replied, true)
  assert.equal((await first.router.handleIncomingMessage(input('one'))).reason, 'duplicate_message')
  assert.equal((await first.storage.commitments.list({ agentId })).length, 1)
  await first.storage.close()
  await concurrent.storage.close()

  const restarted = open()
  const afterRestart = await restarted.router.handleIncomingMessage(input('one'))
  assert.equal(afterRestart.reason, 'duplicate_message')
  assert.deepEqual(afterRestart.previousProcessing, { state: 'sent', messageId: 'sent-1' })
  assert.equal(calls.length, 3)
  assert.equal((await restarted.router.handleIncomingMessage(input('two'))).replied, true)
  assert.equal(calls.length, 6)
  assert.equal(sent.length, 2)
  assert.equal((await restarted.storage.commitments.list({ agentId })).length, 2)
})

test('a failed QQ turn discards partial text, keeps the failure receipt and starts no cooldown', async t => {
  let calls = 0
  const f = fixture(t, { settings: naturalSettings, async *streamCompletion() {
    if (++calls === 1) {
      yield { type: 'text_delta', delta: '现在开始查询，' }
      throw new Error('upstream connection lost')
    }
    yield { type: 'text_delta', delta: '查询完成。' }
  } })
  const input = { ...group, platformMessageId: 'interrupted' }
  const failed = await f.receive('请问今天的安排是什么？', input)
  assert.deepEqual(failed.replies, [])
  assert.equal(failed.outcome.replied, false)
  assert.equal(failed.outcome.reason, 'kernel_turn_failed')
  assert.equal(failed.outcome.delivery, undefined)
  assert.deepEqual((await f.receive('请问今天的安排是什么？', input)).outcome.previousProcessing, { state: 'failed' })
  assert.equal(calls, 1)
  const next = await f.receive('请问明天的安排是什么？', { ...group, platformMessageId: 'next' })
  assert.deepEqual(next.replies, ['查询完成。'])
  assert.deepEqual((await f.storage.working.listRecentMessages(groupScope)).map(message => message.text),
    ['请问今天的安排是什么？', '请问明天的安排是什么？', '查询完成。'])
})

test('QQ still delivers a pending approval when its model explanation is interrupted', async t => {
  const tool: KernelToolDefinition = {
    name: 'confirm_fixture', description: 'Test a confirmation.', parameters: { type: 'object' },
    riskTier: 'L2_CONFIRM_REQUIRED', execute: async () => assert.fail('must await approval'),
  }
  const f = fixture(t, {
    toolResolver: () => [tool],
    async *streamCompletion(request) {
      if (request.tools?.length) yield { type: 'tool_call_delta', index: 0, id: 'call', name: tool.name, argumentsDelta: '{}' }
      else {
        yield { type: 'text_delta', delta: '操作已经' }
        throw new Error('upstream connection lost')
      }
    },
  })
  const { replies } = await f.receive('执行测试操作')
  const [pending] = await f.storage.commitments.list({ agentId, statuses: ['awaiting_approval'] })
  assert.ok(pending)
  assert.deepEqual(replies, [`[待确认操作 ${pending.id}] ${tool.name}\n回复「批准 ${pending.id}」或「拒绝 ${pending.id}」`])
})

test('QQ delivery receipts govern history, later prompts, cooldown and replay', async t => {
  let round = 0
  const f = fixture(t, { settings: naturalSettings, async *streamCompletion() {
    yield { type: 'text_delta', delta: `模型答复 ${++round}` }
  } })
  const failed = await f.receive('请问第一场会议几点？', { ...group, platformMessageId: 'input-1',
    async sendReply() { return { state: 'failed', code: '1400' } } })
  const unknown = await f.receive('请问第二场会议几点？', { ...group, platformMessageId: 'input-2',
    async sendReply() { return { state: 'unknown' } } })
  assert.equal(failed.outcome.replied, false)
  assert.deepEqual(failed.outcome.delivery, { state: 'failed', code: '1400' })
  assert.equal(unknown.outcome.replied, false)
  assert.deepEqual(unknown.outcome.delivery, { state: 'unknown' })
  assert.deepEqual((await f.receive('请问第二场会议几点？', { ...group, platformMessageId: 'input-2' })).outcome.previousProcessing,
    { state: 'unknown' })
  const sent = await f.receive('请问第三场会议几点？', { ...group, platformMessageId: 'input-3',
    async sendReply() { return { state: 'sent', messageId: 'reply-1', deliveredText: '经出站规则处理后的答复' } } })
  assert.equal(sent.outcome.replied, true)
  assert.deepEqual(sent.outcome.delivery, { state: 'sent', messageId: 'reply-1' })
  assert.equal((await f.receive('请问第四场会议几点？', { ...group, platformMessageId: 'input-4' })).outcome.reason, 'group_cooldown')
  assert.equal(f.requests.length, 3)
  assert.ok(f.requests.slice(1).every(request => !request.messages.some(message => message.role === 'assistant')))
  assert.deepEqual((await f.storage.working.listRecentMessages(groupScope, { roles: ['assistant'] }))
    .map(record => [record.text, record.platformMessageId, record.replyToMessageId]), [['经出站规则处理后的答复', 'reply-1', 'input-3']])
})

test('QQ groups isolate account and role history and cool down independently when sharing is explicit', async t => {
  const settings = { ...naturalSettings, groupPolicies: [{ groupId: group.conversationId,
    enabled: true, participationMode: 'lightweight_natural', shareHistoryAcrossAccounts: true } as const] }
  const f = fixture(t, { settings })
  const input = (accountId: string, role: string) => ({ ...group, accountId,
    binding: { agentId: role, personaId: 'default' }, platformMessageId: 'equal-native-id' })
  assert.equal((await f.receive('请问小组第一条怎么处理？', input('12345', 'role-one'))).outcome.replied, true)
  assert.equal((await f.receive('请问小组第二条怎么处理？', input('23456', 'role-two'))).outcome.replied, true)
  assert.ok(!f.requests[1]?.messages.some(message => message.content?.includes('小组第一条')))
  assert.equal((await f.receive('请问小组第三条怎么处理？', input('34567', 'role-one'))).outcome.replied, true)
  assert.ok(f.requests[2]?.messages.some(message => message.content?.includes('小组第一条')))
  assert.ok(!f.requests[2]?.messages.some(message => message.content?.includes('小组第二条')))
  const scope = { ...groupScope, agentId: 'role-one', scopeId: `qq:shared:${group.conversationId}` }
  const records = await f.storage.working.listRecentMessages(scope)
  assert.deepEqual(records.filter(record => record.role === 'user').map(record => record.platformMessageId),
    ['qq:12345:equal-native-id', 'qq:34567:equal-native-id'])
})

test('the router leaves host commands unhandled and acknowledges the disabled channel', async t => {
  const f = fixture(t, { settings: { ...defaults, enabled: false } })
  const { outcome, replies } = await f.receive('#观测日志')
  assert.deepEqual(outcome, { handled: false, replied: false, reason: 'host_admin_command', trustDomain: 'owner' })
  assert.deepEqual(replies, [])
  assert.deepEqual((await f.receive('希洛，今天好。', group)).outcome, { handled: false, replied: false, reason: 'qq_kernel_disabled' })
  assert.equal(f.router.getStats().bypassedAdminCommands, 1)
  assert.equal(f.requests.length, 0)
  assert.equal((await f.storage.health()).workingMessages, 0)
})

test('autonomous group replies recheck exact account scope, conversation freshness, cooldown and two unanswered posts', async t => {
  const f = fixture(t, { settings: naturalSettings })
  const accountId = '100001'
  const groupId = group.conversationId
  const scope = { ...groupScope, scopeId: 'qq:account:' + accountId + ':' + groupId }
  const append = (at: number) => f.storage.working.appendMessage({ scope, senderId: 'friend', senderName: 'friend',
    role: 'user', text: '来聊几句', createdAt: at })
  let sent = 0
  const publish = (fresh = true, account = accountId) => f.router.sendAmbientGroupText!({
    scope, accountId: account, groupId, personaId: 'default', text: '刚好路过', isCurrent: () => true,
    verify: async () => fresh, async send() { return { state: 'sent', messageId: 'ambient-' + (++sent) } },
  })
  await append(timestamp)
  assert.equal(await publish(true, '100002'), false)
  assert.equal(await publish(false), false)
  assert.equal(await publish(), true)
  f.advanceTime(1000)
  await append(timestamp + 1000)
  assert.equal(await publish(), false)
  f.advanceTime(45_000)
  assert.equal(await publish(), true)
  f.advanceTime(46_000)
  await append(timestamp + 92_000)
  assert.equal(await publish(), false)
  assert.equal(sent, 2)
})
