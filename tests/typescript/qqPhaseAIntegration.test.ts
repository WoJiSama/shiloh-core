import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type {
  KernelModelRequest,
  KernelToolDefinition,
  ParticipationPreCheckInput,
  ParticipationPreCheckResult,
} from '../../src/contracts/agentKernel.js'
import type { QqIncomingTurnInput, QqKernelSettings, QqReplyDeliveryReceipt } from '../../src/contracts/qqKernelChannel.js'
import type { UnifiedScopeKey } from '../../src/contracts/unifiedStorage.js'
import { categorizeLegacyQqTool } from '../../src/modules/extensions/infrastructure/qqExtensionBridge.js'
import { createAgentKernel, type AgentKernelOptions } from '../../src/modules/kernel/infrastructure/agentKernel.js'
import { createQqMicroInteractionPolicy } from '../../src/modules/qqChannel/domain/qqMicroInteractionPolicy.js'
import {
  DEFAULT_QQ_KERNEL_SETTINGS,
  evaluateQqParticipation,
  parseNaturalQqApproval,
} from '../../src/modules/qqChannel/domain/qqParticipationPolicy.js'
import { createQqAgentKernelRouter, type QqAgentKernelRouterOptions } from '../../src/modules/qqChannel/infrastructure/qqAgentKernelRouter.js'
import { createLightweightParticipationPreCheck } from '../../src/modules/qqChannel/infrastructure/qqParticipationPreCheck.js'
import { createSqliteUnifiedStorage } from '../../src/modules/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'phase-a-agent'
const ownerUserId = 'owner-1'
const botAccountId = 'bot-999'
const groupId = 'group-phase-a'
const baseTime = 1_750_000_000_000

const naturalSettings: QqKernelSettings = {
  ...DEFAULT_QQ_KERNEL_SETTINGS,
  defaultGroupParticipation: 'lightweight_natural',
  groupCooldownMs: 0,
}

const addressedOnlySettings: QqKernelSettings = {
  ...DEFAULT_QQ_KERNEL_SETTINGS,
  defaultGroupParticipation: 'addressed_only',
  groupCooldownMs: 0,
}

function createFixture(t: TestContext, options: {
  settings?: QqKernelSettings
  addressPreCheck?: QqAgentKernelRouterOptions['addressPreCheck']
  toolResolver?: AgentKernelOptions['toolResolver']
  streamReply?: (request: KernelModelRequest) => string
  streamToolFirst?: KernelToolDefinition
  coalesce?: QqAgentKernelRouterOptions['coalesce']
  multiBeat?: QqAgentKernelRouterOptions['multiBeat']
  sleep?: QqAgentKernelRouterOptions['sleep']
  microInteractionPolicy?: QqAgentKernelRouterOptions['microInteractionPolicy']
  onGroupHighlight?: QqAgentKernelRouterOptions['onGroupHighlight']
} = {}) {
  let clock = baseTime
  const now = () => clock
  const storage = createSqliteUnifiedStorage({ now: clock })
  t.after(() => storage.close())
  const modelRequests: KernelModelRequest[] = []
  let replySeq = 0

  const kernel = createAgentKernel({
    storage,
    defaultModel: 'test-model',
    baseSystemPrompt: 'You are Shiloh.',
    now,
    ...(options.toolResolver ? { toolResolver: options.toolResolver } : {}),
    modelProvider: {
      async *streamCompletion(request) {
        modelRequests.push(request)
        if (options.streamToolFirst && request.tools?.length) {
          yield {
            type: 'tool_call_delta',
            index: 0,
            id: `call-${modelRequests.length}`,
            name: options.streamToolFirst.name,
            argumentsDelta: '{}',
          }
          return
        }
        const text = options.streamReply ? options.streamReply(request) : '好的，收到。'
        yield { type: 'text_delta', delta: text }
      },
    },
  })

  const router = createQqAgentKernelRouter({
    agentId,
    ownerUserId,
    kernel,
    storage,
    now,
    getSettings: () => options.settings ?? naturalSettings,
    ...(options.addressPreCheck ? { addressPreCheck: options.addressPreCheck } : {}),
    ...(options.coalesce ? { coalesce: options.coalesce } : {}),
    ...(options.multiBeat ? { multiBeat: options.multiBeat } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.microInteractionPolicy ? { microInteractionPolicy: options.microInteractionPolicy } : {}),
    ...(options.onGroupHighlight ? { onGroupHighlight: options.onGroupHighlight } : {}),
  })
  t.after(() => router.close?.())

  async function sendGroup(
    senderId: string,
    senderName: string,
    text: string,
    overrides: Partial<QqIncomingTurnInput> = {},
  ) {
    const sent: Array<{ text: string; options?: { readonly replyToMessageId?: string } }> = []
    const reactions: Array<{ messageId: string; emojiId: string }> = []
    const stickers: string[] = []
    const outcome = await router.handleIncomingMessage({
      conversationKind: 'group',
      conversationId: groupId,
      accountId: botAccountId,
      senderId,
      senderName,
      text,
      occurredAt: now(),
      async sendReply(reply, replyOptions): Promise<QqReplyDeliveryReceipt> {
        sent.push(replyOptions ? { text: reply, options: replyOptions } : { text: reply })
        return { state: 'sent', messageId: `bot-msg-${++replySeq}` }
      },
      async sendReaction(messageId, emojiId) {
        reactions.push({ messageId, emojiId })
        return true
      },
      async sendSticker(cue) {
        stickers.push(cue)
        return true
      },
      ...overrides,
    })
    return { outcome, sent, reactions, stickers }
  }

  async function sendOwner(text: string, overrides: Partial<QqIncomingTurnInput> = {}) {
    const sent: Array<{ text: string; options?: { readonly replyToMessageId?: string } }> = []
    const outcome = await router.handleIncomingMessage({
      conversationKind: 'private',
      conversationId: ownerUserId,
      senderId: ownerUserId,
      senderName: 'Owner',
      text,
      occurredAt: now(),
      async sendReply(reply, replyOptions): Promise<QqReplyDeliveryReceipt> {
        sent.push(replyOptions ? { text: reply, options: replyOptions } : { text: reply })
        return { state: 'sent', messageId: `owner-reply-${++replySeq}` }
      },
      ...overrides,
    })
    return { outcome, sent }
  }

  return {
    storage,
    router,
    modelRequests,
    sendGroup,
    sendOwner,
    advance(ms: number) { clock += ms },
    now,
  }
}

test('5-person group chatter enforces addressee disambiguation and active floor boundaries', async t => {
  const preCheckCalls: ParticipationPreCheckInput[] = []
  const f = createFixture(t, {
    settings: naturalSettings,
    async addressPreCheck(input): Promise<ParticipationPreCheckResult> {
      preCheckCalls.push(input)
      if (input.mode === 'floor_followup') {
        return { shouldRespond: true, action: 'reply', addressee: 'bot', confidence: 0.9, reason: 'alice followup' }
      }
      return { shouldRespond: false, action: 'silent', addressee: 'other_human', confidence: 0.9, reason: 'ignore' }
    },
  })

  // Register 老王 as a recent speaker in the group
  const laowang = await f.sendGroup('laowang', '老王', '今天好累')
  assert.equal(laowang.outcome.replied, false)
  assert.equal(f.modelRequests.length, 0)
  assert.equal(preCheckCalls.length, 0)

  // 1. Alice talks directly to Shiloh -> Shiloh replies and opens active floor
  f.advance(2_000)
  const alice1 = await f.sendGroup('alice', 'Alice', '希洛，今晚吃什么好？', { platformMessageId: 'm-a1' })
  assert.equal(alice1.outcome.replied, true)
  assert.equal(f.modelRequests.length, 1)

  // 2. Alice follows up without @ -> active floor promotes turn via pre-check
  f.advance(5_000)
  const alice2 = await f.sendGroup('alice', 'Alice', '最好不要太辣', { platformMessageId: 'm-a2' })
  assert.equal(alice2.outcome.replied, true)
  assert.equal(alice2.outcome.reason, 'group_floor_followup')
  assert.equal(preCheckCalls.length, 1)
  assert.equal(preCheckCalls[0]?.mode, 'floor_followup')
  assert.equal(preCheckCalls[0]?.activeFloor?.lastInterlocutorId, 'alice')
  assert.equal(f.modelRequests.length, 2)

  // 3. Bob @Charlie -> 0 LLM calls, 0 pre-check calls, directed elsewhere
  f.advance(2_000)
  const bob = await f.sendGroup('bob', 'Bob', '你晚上打游戏吗', {
    platformMessageId: 'm-b1',
    mentionedUserIds: ['charlie'],
    mentionedBot: false,
  })
  assert.equal(bob.outcome.replied, false)
  assert.equal(bob.outcome.reason, 'group_directed_elsewhere')
  assert.equal(preCheckCalls.length, 1)
  assert.equal(f.modelRequests.length, 2)

  // 4. Charlie replies directly to Bob -> 0 LLM calls, 0 pre-check calls
  f.advance(2_000)
  const charlie = await f.sendGroup('charlie', 'Charlie', '打啊十点上线', {
    platformMessageId: 'm-c1',
    replyToMessageId: 'm-b1',
    repliedToBot: false,
  })
  assert.equal(charlie.outcome.replied, false)
  assert.equal(charlie.outcome.reason, 'group_directed_elsewhere')
  assert.equal(preCheckCalls.length, 1)
  assert.equal(f.modelRequests.length, 2)

  // 5. Dave addresses 老王 by name -> 0 LLM calls, 0 pre-check calls
  f.advance(2_000)
  const dave = await f.sendGroup('dave', 'Dave', '老王，你电脑咋了', { platformMessageId: 'm-d1' })
  assert.equal(dave.outcome.replied, false)
  assert.equal(dave.outcome.reason, 'group_directed_elsewhere')
  assert.equal(preCheckCalls.length, 1)
  assert.equal(f.modelRequests.length, 2)

  // 6. Now floor has 3 intervening other-speaker messages (bob, charlie, dave) -> floor interrupted!
  f.advance(2_000)
  const alice3 = await f.sendGroup('alice', 'Alice', '那明天也吃这个', { platformMessageId: 'm-a3' })
  assert.equal(alice3.outcome.replied, false)
  assert.equal(preCheckCalls.length, 1) // Rejected before even calling pre-check
  assert.equal(f.modelRequests.length, 2)
})

test('multi-party pre-check fails closed on other_human, unclear, low confidence, and resolves valid react cue', async () => {
  const scope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: groupId }
  const responses: string[] = [
    // other_human -> forced silent even if shouldRespond is true
    JSON.stringify({ shouldRespond: true, action: 'reply', addressee: 'other_human', confidence: 0.99, reason: 'human' }),
    // unclear -> forced silent
    JSON.stringify({ shouldRespond: true, action: 'reply', addressee: 'unclear', confidence: 0.99, reason: 'unsure' }),
    // floor_followup low confidence (< 0.75) -> forced silent
    JSON.stringify({ shouldRespond: true, action: 'reply', addressee: 'bot', confidence: 0.7, reason: 'weak' }),
    // floor_followup valid (>= 0.75)
    JSON.stringify({ shouldRespond: true, action: 'reply', addressee: 'bot', confidence: 0.85, reason: 'clear' }),
    // ambient react invalid emoji cue -> forced silent
    JSON.stringify({ shouldRespond: true, action: 'react', addressee: 'group_open', confidence: 0.9, emojiCue: 'unknown_xyz', reason: 'bad emoji' }),
    // ambient react valid emoji cue -> allowed
    JSON.stringify({ shouldRespond: true, action: 'react', addressee: 'group_open', confidence: 0.8, emojiCue: 'laugh', reason: 'funny' }),
    // ambient reply too low confidence (< 0.80) -> forced silent
    JSON.stringify({ shouldRespond: true, action: 'reply', addressee: 'group_open', confidence: 0.78, reason: 'weak help' }),
    // legacy plain JSON fallback works cleanly
    JSON.stringify({ shouldRespond: true, reason: 'legacy mock' }),
  ]
  let idx = 0
  const check = createLightweightParticipationPreCheck({
    resolveModel: () => 'precheck-model',
    modelProvider: {
      async *streamCompletion() {
        yield { type: 'text_delta', delta: responses[idx++]! }
      },
    },
  })

  const baseInput: ParticipationPreCheckInput = {
    scope,
    senderId: 'alice',
    senderName: 'Alice',
    text: '哈哈哈太离谱了',
    recentMessages: [],
  }

  const r1 = await check({ ...baseInput, mode: 'floor_followup' })
  assert.equal(r1.shouldRespond, false)
  assert.equal(r1.action, 'silent')

  const r2 = await check({ ...baseInput, mode: 'floor_followup' })
  assert.equal(r2.shouldRespond, false)
  assert.equal(r2.action, 'silent')

  const r3 = await check({ ...baseInput, mode: 'floor_followup' })
  assert.equal(r3.shouldRespond, false)
  assert.equal(r3.action, 'silent')

  const r4 = await check({ ...baseInput, mode: 'floor_followup' })
  assert.equal(r4.shouldRespond, true)
  assert.equal(r4.action, 'reply')
  assert.equal(r4.addressee, 'bot')

  const r5 = await check({ ...baseInput, mode: 'ambient' })
  assert.equal(r5.shouldRespond, false)
  assert.equal(r5.action, 'silent')

  const r6 = await check({ ...baseInput, mode: 'ambient' })
  assert.equal(r6.shouldRespond, true)
  assert.equal(r6.action, 'react')
  assert.equal(r6.emojiCue, 'laugh')

  const r7 = await check({ ...baseInput, mode: 'ambient' })
  assert.equal(r7.shouldRespond, false)
  assert.equal(r7.action, 'silent')

  const r8 = await check({ ...baseInput, mode: 'ambient' })
  assert.deepEqual(r8, { shouldRespond: true, reason: 'legacy mock' })
})

test('coalescer merges wake setup, follow-up text, and image into one kernel turn', async t => {
  const f = createFixture(t, {
    settings: addressedOnlySettings,
    coalesce: { enabled: true, wakeWindowMs: 80, normalWindowMs: 50 },
  })

  const p1 = f.sendGroup('alice', 'Alice', '希洛', { platformMessageId: 'c1' })
  const p2 = f.sendGroup('alice', 'Alice', '帮我看下', { platformMessageId: 'c2' })
  const p3 = f.sendGroup('alice', 'Alice', '', {
    platformMessageId: 'c3',
    attachments: [{ kind: 'image', mime: 'image/png', base64: 'YWJj' }],
  })

  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(f.modelRequests.length, 1)
  assert.equal(r1.outcome.replied, true)
  assert.equal(r1.outcome.mergedCount, 3)
  assert.equal(r2.outcome.mergedCount, 3)
  assert.equal(r3.outcome.mergedCount, 3)

  const lastUserMsg = f.modelRequests[0]?.messages.at(-1)
  assert.equal(lastUserMsg?.content, '希洛\n帮我看下')
  assert.equal(lastUserMsg?.attachments?.length, 1)
  assert.equal(lastUserMsg?.attachments?.[0]?.kind, 'image')

  // Earlier merged IDs are recorded so replay is deduplicated
  const replay = await f.sendGroup('alice', 'Alice', '希洛', { platformMessageId: 'c1' })
  assert.equal(replay.outcome.reason, 'duplicate_message')
  assert.equal(f.modelRequests.length, 1)
})

test('multi-beat delivery splits casual paragraphs and applies smart conditional quoting', async t => {
  const delays: number[] = []
  let f!: ReturnType<typeof createFixture>
  f = createFixture(t, {
    settings: naturalSettings,
    multiBeat: { enabled: true, maxBeats: 3, delayEnabled: true },
    async sleep(ms) {
      delays.push(ms)
    },
    streamReply: () => '哈哈这个真有意思。\n\n你后来怎么处理的呀？',
  })

  // Case 1: 0 intervening messages -> NO quote on beat 0 or beat 1
  const quiet = await f.sendGroup('alice', 'Alice', '希洛，我刚刚差点把咖啡洒了', { platformMessageId: 'q1' })
  assert.equal(quiet.outcome.replied, true)
  assert.equal(quiet.outcome.beatsSent, 2)
  assert.equal(quiet.sent.length, 2)
  assert.equal(quiet.sent[0]?.options?.replyToMessageId, undefined)
  assert.equal(quiet.sent[1]?.options?.replyToMessageId, undefined)
  assert.equal(delays.length, 1)
  assert.ok(delays[0]! > 0)

  // Case 2: Intervening message arrives while elapsed exceeds unquoted window -> beat 0 quotes trigger
  const elapsedFixture = createFixture(t, {
    settings: naturalSettings,
    multiBeat: { enabled: true, maxBeats: 3, delayEnabled: false },
    streamReply: () => '第一句先说结论。\n\n第二句补充一下细节。',
  })
  const delayedReply = await elapsedFixture.sendGroup('alice', 'Alice', '希洛，我刚刚看到一个好玩的帖子', {
    platformMessageId: 'q2',
    occurredAt: elapsedFixture.now() - 30_000,
  })
  assert.equal(delayedReply.outcome.replied, true)
  assert.equal(delayedReply.outcome.beatsSent, 2)
  assert.equal(delayedReply.sent[0]?.options?.replyToMessageId, 'q2')
  assert.equal(delayedReply.sent[1]?.options?.replyToMessageId, undefined)

  // Single combined assistant message stored in working memory
  const groupScope: UnifiedScopeKey = {
    trustDomain: 'public',
    agentId,
    scopeKind: 'group',
    scopeId: `qq:account:${botAccountId}:${groupId}`,
  }
  const assistantMessages = await elapsedFixture.storage.working.listRecentMessages(groupScope, { roles: ['assistant'] })
  assert.equal(assistantMessages.length, 1)
  assert.equal(assistantMessages[0]?.text, '第一句先说结论。\n\n第二句补充一下细节。')
})

test('ambient React-Only micro-presence avoids main LLM and respects reaction cooldown', async t => {
  let preChecks = 0
  const f = createFixture(t, {
    settings: naturalSettings,
    microInteractionPolicy: createQqMicroInteractionPolicy({ reactionGroupCooldownMs: 60_000 }),
    async addressPreCheck(input) {
      preChecks++
      assert.equal(input.mode, 'ambient')
      return { shouldRespond: true, action: 'react', addressee: 'group_open', confidence: 0.9, emojiCue: 'laugh', reason: 'funny moment' }
    },
  })

  // First social moment triggers reaction (ID 182 for laugh) with 0 main LLM calls
  const first = await f.sendGroup('bob', 'Bob', '哈哈哈哈笑死我了', { platformMessageId: 'soc-1' })
  assert.equal(first.outcome.replied, false)
  assert.equal(first.outcome.reactionSent, true)
  assert.equal(first.outcome.reason, 'group_ambient_reacted')
  assert.deepEqual(first.reactions, [{ messageId: 'soc-1', emojiId: '182' }])
  assert.equal(first.sent.length, 0)
  assert.equal(preChecks, 1)
  assert.equal(f.modelRequests.length, 0)

  // Second social moment within cooldown does NOT react or spam
  f.advance(10_000)
  const second = await f.sendGroup('charlie', 'Charlie', '哈哈哈哈太离谱了', { platformMessageId: 'soc-2' })
  assert.equal(second.outcome.replied, false)
  assert.equal(second.outcome.reactionSent, undefined)
  assert.deepEqual(second.reactions, [])
  assert.equal(f.modelRequests.length, 0)

  // After cooldown expires, reaction is allowed again
  f.advance(60_000)
  const third = await f.sendGroup('dave', 'Dave', '笑死我了真的绝了', { platformMessageId: 'soc-3' })
  assert.equal(third.outcome.reactionSent, true)
  assert.deepEqual(third.reactions, [{ messageId: 'soc-3', emojiId: '182' }])
  assert.equal(f.modelRequests.length, 0)
})

test('incoming nudge replies via casual_chat, optionally pokes back, and obeys cooldowns', async t => {
  const f = createFixture(t, {
    settings: naturalSettings,
    microInteractionPolicy: createQqMicroInteractionPolicy({
      nudgeGroupCooldownMs: 30_000,
      nudgeUserCooldownMs: 60_000,
      pokeBackGroupCooldownMs: 120_000,
    }),
    streamReply: () => '干嘛戳我呀',
  })

  const pokes: string[] = []
  const replies: string[] = []
  const nudge = (senderId: string, senderName: string) =>
    f.router.handleIncomingNudge!({
      conversationKind: 'group',
      conversationId: groupId,
      senderId,
      senderName,
      occurredAt: f.now(),
      async sendReply(text) {
        replies.push(text)
        return { state: 'sent', messageId: `nudge-reply-${replies.length}` }
      },
      async sendPoke(userId) {
        pokes.push(userId)
        return true
      },
    })

  const first = await nudge('alice', 'Alice')
  assert.equal(first.handled, true)
  assert.equal(first.replied, true)
  assert.equal(first.pokedBack, true)
  assert.equal(first.reason, 'nudge_replied')
  assert.deepEqual(replies, ['干嘛戳我呀'])
  assert.deepEqual(pokes, ['alice'])

  // Same group within 30s -> group_cooldown
  f.advance(10_000)
  const second = await nudge('bob', 'Bob')
  assert.equal(second.replied, false)
  assert.equal(second.reason, 'nudge_group_cooldown')

  // After 30s, same user (alice) still in 60s user_cooldown
  f.advance(25_000)
  const third = await nudge('alice', 'Alice')
  assert.equal(third.replied, false)
  assert.equal(third.reason, 'nudge_user_cooldown')

  // Bob after group cooldown expires -> allowed, but pokeBack is still in 120s cooldown
  const fourth = await nudge('bob', 'Bob')
  assert.equal(fourth.replied, true)
  assert.equal(fourth.pokedBack, undefined)
  assert.deepEqual(pokes, ['alice'])
})

test('natural-language L2 approval handles single pending items and refuses ambiguous multi-pending replies', async t => {
  assert.equal(parseNaturalQqApproval('行', { pendingIds: [] }), null)
  assert.deepEqual(parseNaturalQqApproval('行', { pendingIds: ['id-1'] }), { kind: 'approve', commitmentId: 'id-1' })
  assert.deepEqual(parseNaturalQqApproval('算了', { pendingIds: ['id-1'] }), {
    kind: 'reject', commitmentId: 'id-1', reason: 'rejected_by_owner_in_qq',
  })
  assert.equal(parseNaturalQqApproval('行', { pendingIds: ['id-1', 'id-2'] }), null)
  assert.deepEqual(parseNaturalQqApproval('批准 2', { pendingIds: ['id-1', 'id-2'] }), { kind: 'approve', commitmentId: 'id-2' })
  assert.deepEqual(parseNaturalQqApproval('拒绝 1 太危险', { pendingIds: ['id-1', 'id-2'] }), {
    kind: 'reject', commitmentId: 'id-1', reason: '太危险',
  })
  assert.deepEqual(parseNaturalQqApproval('好呀', { pendingIds: ['id-1', 'id-2'], repliedToApprovalId: 'id-1' }), {
    kind: 'approve', commitmentId: 'id-1',
  })

  let executions = 0
  const l2Tool: KernelToolDefinition = {
    name: 'phase_a_action',
    description: 'L2 action fixture',
    parameters: { type: 'object' },
    riskTier: 'L2_CONFIRM_REQUIRED',
    async execute() {
      executions++
      return { status: 'succeeded', content: '执行好了' }
    },
  }
  const f = createFixture(t, {
    toolResolver: () => [l2Tool],
    streamToolFirst: l2Tool,
    streamReply: () => '等待你确认操作',
  })

  // Single pending approval -> natural "行" approves and executes
  await f.sendOwner('帮我执行测试动作')
  const [firstPending] = await f.storage.commitments.list({ agentId, statuses: ['awaiting_approval'] })
  assert.ok(firstPending)
  const approved = await f.sendOwner('行')
  assert.equal(approved.outcome.approvalAction, 'approve')
  assert.equal(executions, 1)
  assert.ok(approved.sent[0]?.text.includes(firstPending.id))

  // Single pending approval -> natural "算了" rejects
  await f.sendOwner('再执行一次测试动作')
  const [secondPending] = await f.storage.commitments.list({ agentId, statuses: ['awaiting_approval'] })
  assert.ok(secondPending)
  const rejected = await f.sendOwner('算了')
  assert.equal(rejected.outcome.approvalAction, 'reject')
  assert.equal(executions, 1)
  assert.equal((await f.storage.commitments.get(secondPending.id))?.status, 'cancelled')

  // Multiple pending approvals -> "行" MUST NOT approve either
  const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' }
  await f.storage.commitments.create({
    id: 'multi-1', agentId, trustDomain: 'owner', target: ownerScope, createdBy: ownerUserId,
    kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED', title: '操作一', payloadJson: '{}',
    scheduleAt: f.now(), now: f.now(),
  })
  await f.storage.commitments.create({
    id: 'multi-2', agentId, trustDomain: 'owner', target: ownerScope, createdBy: ownerUserId,
    kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED', title: '操作二', payloadJson: '{}',
    scheduleAt: f.now(), now: f.now(),
  })
  const ambiguous = await f.sendOwner('行')
  assert.equal(ambiguous.outcome.approvalAction, undefined)
  assert.equal((await f.storage.commitments.get('multi-1'))?.status, 'awaiting_approval')
  assert.equal((await f.storage.commitments.get('multi-2'))?.status, 'awaiting_approval')
  assert.equal(executions, 1)
})

test('evaluateQqParticipation stays backwards-compatible and detects social moments & explicit other targets', () => {
  const social = evaluateQqParticipation({
    conversationKind: 'group',
    conversationId: groupId,
    senderId: 'alice',
    ownerUserId,
    text: '哈哈哈笑死我了',
    settings: naturalSettings,
    now: baseTime,
  })
  assert.deepEqual(social, {
    participate: true,
    directlyAddressed: false,
    reason: 'group_ambient_social',
    ambientSignal: 'social_moment',
    trustDomain: 'public',
  })

  const directedElsewhere = evaluateQqParticipation({
    conversationKind: 'group',
    conversationId: groupId,
    senderId: 'dave',
    ownerUserId,
    text: '老王，你电脑咋了',
    recentSpeakers: [{ senderId: 'laowang', senderName: '老王' }],
    botAccountId,
    settings: naturalSettings,
    now: baseTime,
  })
  assert.deepEqual(directedElsewhere, {
    participate: false,
    directlyAddressed: false,
    reason: 'group_directed_elsewhere',
    trustDomain: 'public',
  })

  // qqExtensionBridge categorizes reaction and emojiLike tools under qq-social-qzone
  assert.equal(categorizeLegacyQqTool('sendReactionTool'), 'qq-social-qzone')
  assert.equal(categorizeLegacyQqTool('emojiLikeTool'), 'qq-social-qzone')
  assert.equal(categorizeLegacyQqTool('emojiSearchTool'), 'qq-media-relay')
})
