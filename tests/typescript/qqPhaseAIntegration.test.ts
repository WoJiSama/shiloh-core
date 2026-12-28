import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type {
  KernelModelRequest,
  KernelToolDefinition,
  ParticipationPreCheckInput,
  ParticipationPreCheckResult,
} from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { QqIncomingTurnInput, QqKernelSettings, QqReplyDeliveryReceipt } from '../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { categorizeLegacyQqTool } from '../../apps/server/modules/extensions/infrastructure/qqExtensionBridge.js'
import { createAgentKernel, type AgentKernelOptions } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createQqMicroInteractionPolicy } from '../../plugins/channel-qq/modules/qqChannel/domain/qqMicroInteractionPolicy.js'
import {
  DEFAULT_QQ_KERNEL_SETTINGS,
  evaluateQqParticipation,
  parseNaturalQqApproval,
} from '../../plugins/channel-qq/modules/qqChannel/domain/qqParticipationPolicy.js'
import { createQqAgentKernelRouter, type QqAgentKernelRouterOptions, type QqAmbientDecisionEvent } from '../../apps/server/modules/qqChannel/infrastructure/qqAgentKernelRouter.js'
import { createLightweightParticipationPreCheck } from '../../apps/server/modules/qqChannel/infrastructure/qqParticipationPreCheck.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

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
  ambientGlance?: QqAgentKernelRouterOptions['ambientGlance']
  onAmbientDecision?: QqAgentKernelRouterOptions['onAmbientDecision']
  multiBeat?: QqAgentKernelRouterOptions['multiBeat']
  sleep?: QqAgentKernelRouterOptions['sleep']
  microInteractionPolicy?: QqAgentKernelRouterOptions['microInteractionPolicy']
  onGroupHighlight?: QqAgentKernelRouterOptions['onGroupHighlight']
  maxAmbientRepliesPerHour?: QqAgentKernelRouterOptions['maxAmbientRepliesPerHour']
  maxConsecutiveUnansweredAmbient?: QqAgentKernelRouterOptions['maxConsecutiveUnansweredAmbient']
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
    naturalDelayEnabled: false,
    agentId,
    ownerUserId,
    kernel,
    storage,
    now,
    getSettings: () => options.settings ?? naturalSettings,
    ...(options.addressPreCheck ? { addressPreCheck: options.addressPreCheck } : {}),
    ...(options.coalesce ? { coalesce: options.coalesce } : {}),
    ...(options.ambientGlance ? { ambientGlance: options.ambientGlance } : {}),
    ...(options.onAmbientDecision ? { onAmbientDecision: options.onAmbientDecision } : {}),
    ...(options.multiBeat ? { multiBeat: options.multiBeat } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.microInteractionPolicy ? { microInteractionPolicy: options.microInteractionPolicy } : {}),
    ...(options.onGroupHighlight ? { onGroupHighlight: options.onGroupHighlight } : {}),
    ...(options.maxAmbientRepliesPerHour !== undefined ? { maxAmbientRepliesPerHour: options.maxAmbientRepliesPerHour } : {}),
    ...(options.maxConsecutiveUnansweredAmbient !== undefined ? { maxConsecutiveUnansweredAmbient: options.maxConsecutiveUnansweredAmbient } : {}),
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

test('multi-party pre-check uses categorical gating without confidence thresholds, supports persona hint, and preserves legacy fallback', async () => {
  const scope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: groupId }
  const requests: KernelModelRequest[] = []
  const responses: string[] = [
    // other_human -> forced silent even if shouldRespond is true
    JSON.stringify({ shouldRespond: true, action: 'reply', addressee: 'other_human', reason: 'human' }),
    // unclear -> forced silent
    JSON.stringify({ shouldRespond: true, action: 'reply', addressee: 'unclear', reason: 'unsure' }),
    // floor_followup targeting group_open instead of bot -> forced silent
    JSON.stringify({ action: 'reply', addressee: 'group_open', reason: 'not bot' }),
    // floor_followup targeting bot with no confidence / shouldRespond -> allowed
    JSON.stringify({ action: 'reply', addressee: 'bot', reason: 'clear followup' }),
    // ambient react invalid emoji cue -> forced silent
    JSON.stringify({ action: 'react', addressee: 'group_open', emojiCue: 'unknown_xyz', reason: 'bad emoji' }),
    // ambient react valid emoji cue without confidence -> allowed
    JSON.stringify({ action: 'react', addressee: 'group_open', emojiCue: 'laugh', reason: 'funny' }),
    // ambient reply with DeepSeek-style 0.72 confidence -> allowed (no hardcoded 0.80 gate)
    JSON.stringify({ shouldRespond: true, action: 'reply', addressee: 'group_open', confidence: 0.72, reason: 'chair rec' }),
    // ambient reply pure categorical without confidence or shouldRespond -> allowed
    JSON.stringify({ action: 'reply', addressee: 'group_open', reason: 'natural banter' }),
    // explicit shouldRespond: false still forces silent
    JSON.stringify({ shouldRespond: false, action: 'reply', addressee: 'group_open', reason: 'explicit no' }),
    // legacy plain JSON fallback works cleanly
    JSON.stringify({ shouldRespond: true, reason: 'legacy mock' }),
  ]
  let idx = 0
  let personaHint: string | undefined = '希洛：爱聊游戏、数码和日常趣事，不爱说教。'
  const check = createLightweightParticipationPreCheck({
    resolveModel: () => 'precheck-model',
    resolvePersonaHint: () => personaHint,
    allowsText: text => !text.includes('secret-token'),
    modelProvider: {
      async *streamCompletion(request) {
        requests.push(request)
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
  assert.match(requests[0]?.messages[0]?.content ?? '', /爱聊游戏、数码和日常趣事/u)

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
  assert.equal(r7.shouldRespond, true)
  assert.equal(r7.action, 'reply')
  assert.equal(r7.addressee, 'group_open')

  personaHint = '含 secret-token 的内容'
  const r8 = await check({ ...baseInput, mode: 'ambient', ambientTrigger: 'glance' })
  assert.equal(r8.shouldRespond, true)
  assert.equal(r8.action, 'reply')
  assert.doesNotMatch(requests[7]?.messages[0]?.content ?? '', /secret-token/u)

  const r9 = await check({ ...baseInput, mode: 'ambient' })
  assert.equal(r9.shouldRespond, false)
  assert.equal(r9.action, 'silent')

  const r10 = await check({ ...baseInput, mode: 'ambient' })
  assert.deepEqual(r10, { shouldRespond: true, reason: 'legacy mock' })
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

test('natural-language L2 approval requires explicit wording or quoted reply, enforces scope/recency/0-intervening turns', async t => {
  assert.equal(parseNaturalQqApproval('行', { pendingIds: [] }), null)
  // Ambiguous short words MUST NOT approve/reject without quoting the approval prompt
  assert.equal(parseNaturalQqApproval('行', { pendingIds: ['id-1'] }), null)
  assert.equal(parseNaturalQqApproval('好的', { pendingIds: ['id-1'] }), null)
  assert.equal(parseNaturalQqApproval('算了', { pendingIds: ['id-1'] }), null)
  // Explicit natural phrases work for a single pending item
  assert.deepEqual(parseNaturalQqApproval('同意吧', { pendingIds: ['id-1'] }), { kind: 'approve', commitmentId: 'id-1' })
  assert.deepEqual(parseNaturalQqApproval('别做了', { pendingIds: ['id-1'] }), {
    kind: 'reject', commitmentId: 'id-1', reason: 'rejected_by_owner_in_qq',
  })
  // Quoted short replies approve/reject the quoted commitment even with multiple pending items
  assert.deepEqual(parseNaturalQqApproval('行', { pendingIds: ['id-1'], repliedToApprovalId: 'id-1' }), { kind: 'approve', commitmentId: 'id-1' })
  assert.deepEqual(parseNaturalQqApproval('算了', { pendingIds: ['id-1'], repliedToApprovalId: 'id-1' }), {
    kind: 'reject', commitmentId: 'id-1', reason: 'rejected_by_owner_in_qq',
  })
  assert.equal(parseNaturalQqApproval('同意吧', { pendingIds: ['id-1', 'id-2'] }), null)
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

  // Single pending approval -> unquoted "好的" does NOT execute; explicit "同意吧" executes
  const prompt1 = await f.sendOwner('帮我执行测试动作')
  const [firstPending] = await f.storage.commitments.list({ agentId, statuses: ['awaiting_approval'] })
  assert.ok(firstPending)
  const prompt1ReplyId = prompt1.outcome.delivery?.state === 'sent' ? prompt1.outcome.delivery.messageId : undefined
  assert.ok(prompt1ReplyId)

  // Quoted "好的" approves the quoted approval prompt
  const quotedApproved = await f.sendOwner('好的', { replyToMessageId: prompt1ReplyId })
  assert.equal(quotedApproved.outcome.approvalAction, 'approve')
  assert.equal(executions, 1)
  assert.ok(quotedApproved.sent[0]?.text.includes(firstPending.id))

  // Single pending approval -> explicit natural "别做了" rejects
  await f.sendOwner('再执行一次测试动作')
  const [secondPending] = await f.storage.commitments.list({ agentId, statuses: ['awaiting_approval'] })
  assert.ok(secondPending)
  const rejected = await f.sendOwner('别做了')
  assert.equal(rejected.outcome.approvalAction, 'reject')
  assert.equal(executions, 1)
  assert.equal((await f.storage.commitments.get(secondPending.id))?.status, 'cancelled')

  // Cross-scope pending approval (created in another Web session) MUST NOT be approved by unquoted natural phrase
  const otherWebScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:other-session' }
  await f.storage.commitments.create({
    id: 'other-scope-1', agentId, trustDomain: 'owner', target: otherWebScope, createdBy: ownerUserId,
    kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED', title: '跨会话操作', payloadJson: '{}',
    scheduleAt: f.now(), now: f.now(),
  })
  const crossScopeAttempt = await f.sendOwner('同意吧')
  assert.equal(crossScopeAttempt.outcome.approvalAction, undefined)
  assert.equal((await f.storage.commitments.get('other-scope-1'))?.status, 'awaiting_approval')
  for (const lingering of await f.storage.commitments.list({ agentId, statuses: ['awaiting_approval'] })) {
    await f.storage.commitments.reject(lingering.id, 'cleanup', f.now())
  }

  // Multiple pending approvals -> "同意吧" MUST NOT approve either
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
  const ambiguous = await f.sendOwner('同意吧')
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

test('ambient self-pacing forwards ambientRhythm, caps unanswered text replies, keeps reactions alive, and resets on direct @', async t => {
  const preCheckCalls: ParticipationPreCheckInput[] = []
  let nextAction: 'reply' | 'react' = 'reply'
  const f = createFixture(t, {
    settings: naturalSettings,
    maxAmbientRepliesPerHour: 10,
    maxConsecutiveUnansweredAmbient: 2,
    microInteractionPolicy: createQqMicroInteractionPolicy({ reactionGroupCooldownMs: 0 }),
    async addressPreCheck(input): Promise<ParticipationPreCheckResult> {
      preCheckCalls.push(input)
      if (nextAction === 'react') {
        return { shouldRespond: true, action: 'react', addressee: 'group_open', confidence: 0.9, emojiCue: 'thumbsup', reason: 'react only' }
      }
      return { shouldRespond: true, action: 'reply', addressee: 'group_open', confidence: 0.9, reason: 'helpful' }
    },
  })

  // Ambient #1: unanswered=0, inLastHour=0 -> replies
  const a1 = await f.sendGroup('alice', 'Alice', '这个脚本报错了怎么办', { platformMessageId: 'amb-1' })
  assert.equal(a1.outcome.replied, true)
  assert.equal(f.modelRequests.length, 1)
  assert.deepEqual(preCheckCalls[0]?.ambientRhythm, {
    consecutiveUnansweredAmbient: 0,
    ambientRepliesInLastHour: 0,
    hourlyAmbientLimit: 10,
  })

  // Ambient #2: unanswered=1, inLastHour=1, 30s elapsed -> replies
  f.advance(30_000)
  const a2 = await f.sendGroup('bob', 'Bob', '谁知道怎么配置这个插件', { platformMessageId: 'amb-2' })
  assert.equal(a2.outcome.replied, true)
  assert.equal(f.modelRequests.length, 2)
  assert.deepEqual(preCheckCalls[1]?.ambientRhythm, {
    secondsSinceLastAmbientReply: 30,
    consecutiveUnansweredAmbient: 1,
    ambientRepliesInLastHour: 1,
    hourlyAmbientLimit: 10,
  })

  // Ambient #3: unanswered=2 -> even if preCheck says reply, router deterministically self-paces (0 main LLM call)
  f.advance(30_000)
  const a3 = await f.sendGroup('carol', 'Carol', '有人知道怎么排查报错吗', { platformMessageId: 'amb-3' })
  assert.equal(a3.outcome.replied, false)
  assert.equal(a3.outcome.reason, 'group_ambient_self_paced')
  assert.equal(f.modelRequests.length, 2)
  assert.deepEqual(preCheckCalls[2]?.ambientRhythm, {
    secondsSinceLastAmbientReply: 30,
    consecutiveUnansweredAmbient: 2,
    ambientRepliesInLastHour: 2,
    hourlyAmbientLimit: 10,
  })

  // Quiet reaction still works while text reply is self-paced
  nextAction = 'react'
  f.advance(5_000)
  const reacted = await f.sendGroup('dave', 'Dave', '哈哈哈哈笑死我了', { platformMessageId: 'amb-react' })
  assert.equal(reacted.outcome.replied, false)
  assert.equal(reacted.outcome.reactionSent, true)
  assert.equal(reacted.outcome.reason, 'group_ambient_reacted')
  assert.equal(f.modelRequests.length, 2)

  // Direct @ resets consecutiveUnansweredAmbient and is never throttled
  nextAction = 'reply'
  f.advance(5_000)
  const direct = await f.sendGroup('alice', 'Alice', '帮我看下', { platformMessageId: 'dir-1', mentionedBot: true })
  assert.equal(direct.outcome.replied, true)
  assert.equal(f.modelRequests.length, 3)

  // Ambient #4 after direct @: unanswered reset to 0 -> text reply resumes
  f.advance(5_000)
  const a4 = await f.sendGroup('alice', 'Alice', '另外这个报错怎么解决', { platformMessageId: 'amb-4' })
  assert.equal(a4.outcome.replied, true)
  assert.equal(f.modelRequests.length, 4)
  assert.equal(preCheckCalls.at(-1)?.ambientRhythm?.consecutiveUnansweredAmbient, 0)
  assert.equal(preCheckCalls.at(-1)?.ambientRhythm?.ambientRepliesInLastHour, 2)
})

test('hourly ambient cap blocks extra ambient text replies without blocking direct @ turns', async t => {
  const f = createFixture(t, {
    settings: naturalSettings,
    maxAmbientRepliesPerHour: 2,
    maxConsecutiveUnansweredAmbient: 10,
  })

  const a1 = await f.sendGroup('alice', 'Alice', '这个配置报错了怎么弄', { platformMessageId: 'cap-1' })
  assert.equal(a1.outcome.replied, true)
  assert.equal(f.modelRequests.length, 1)

  f.advance(10_000)
  const a2 = await f.sendGroup('bob', 'Bob', '谁知道怎么安装依赖', { platformMessageId: 'cap-2' })
  assert.equal(a2.outcome.replied, true)
  assert.equal(f.modelRequests.length, 2)

  // 3rd ambient reply within the hour hits hourly cap deterministically (no addressPreCheck configured either)
  f.advance(10_000)
  const a3 = await f.sendGroup('carol', 'Carol', '请问这个报错怎么解决', { platformMessageId: 'cap-3' })
  assert.equal(a3.outcome.replied, false)
  assert.equal(a3.outcome.reason, 'group_ambient_hourly_cap')
  assert.equal(f.modelRequests.length, 2)

  // Direct @ message is NEVER blocked by ambient hourly cap
  f.advance(5_000)
  const direct = await f.sendGroup('carol', 'Carol', '帮我看看这个', { platformMessageId: 'cap-direct', mentionedBot: true })
  assert.equal(direct.outcome.replied, true)
  assert.equal(direct.outcome.reason, 'group_addressed')
  assert.equal(f.modelRequests.length, 3)

  // Once the 60-minute sliding window expires, ambient replies resume
  f.advance(60 * 60_000)
  const a4 = await f.sendGroup('alice', 'Alice', '现在报错怎么解决', { platformMessageId: 'cap-4' })
  assert.equal(a4.outcome.replied, true)
  assert.equal(f.modelRequests.length, 4)
})

test('qqParticipationPreCheck preserves legacy payload without structured fields and sanitizes ambientRhythm in structured mode', async () => {
  const scope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: groupId }
  const requests: KernelModelRequest[] = []
  const check = createLightweightParticipationPreCheck({
    resolveModel: () => 'precheck-model',
    modelProvider: {
      async *streamCompletion(request) {
        requests.push(request)
        if (requests.length === 1) {
          yield { type: 'text_delta', delta: JSON.stringify({ shouldRespond: false, reason: 'legacy quiet' }) }
        } else {
          yield { type: 'text_delta', delta: JSON.stringify({ shouldRespond: false, action: 'silent', addressee: 'group_open', confidence: 0.9, reason: 'paced' }) }
        }
      },
    },
  })

  // Legacy non-structured call: exact shape & maxTokens: 120
  const legacyRes = await check({
    scope,
    senderId: 'alice',
    senderName: 'Alice',
    text: '报错了',
    recentMessages: [{ senderName: 'Bob', role: 'user', text: ' hi ' }],
  })
  assert.deepEqual(legacyRes, { shouldRespond: false, reason: 'legacy quiet' })
  assert.equal(requests[0]?.maxTokens, 120)
  assert.deepEqual(JSON.parse(requests[0]?.messages[1]?.content ?? '{}'), {
    senderName: 'Alice',
    text: '报错了',
    recentMessages: [{ senderName: 'Bob', role: 'user', text: ' hi ' }],
  })

  // Structured ambient call with ambientRhythm: maxTokens: 160, sanitized numbers, pacing instructions in system prompt
  const pacedRes = await check({
    scope,
    mode: 'ambient',
    senderId: 'alice',
    senderName: 'Alice',
    text: '谁知道报错咋办',
    ambientRhythm: {
      secondsSinceLastAmbientReply: 42.9,
      consecutiveUnansweredAmbient: 2.7,
      ambientRepliesInLastHour: -1,
      hourlyAmbientLimit: 8.2,
    },
    recentMessages: [],
  })
  assert.equal(pacedRes.shouldRespond, false)
  assert.equal(pacedRes.action, 'silent')
  assert.equal(requests[1]?.maxTokens, 160)
  assert.match(requests[1]?.messages[0]?.content ?? '', /ambientRhythm/)
  assert.deepEqual(JSON.parse(requests[1]?.messages[1]?.content ?? '{}').ambientRhythm, {
    secondsSinceLastAmbientReply: 42,
    consecutiveUnansweredAmbient: 2,
    ambientRepliesInLastHour: 0,
    hourlyAmbientLimit: 8,
  })
})

test('Wave R1-A: replyToBot hydration, explicit empty quote options, intervening ingress quote, single ambient precheck, cooldown floor followup, @other alias downgrade, and recall cleanup', async t => {
  let kernelPreChecks = 0
  let routerPreChecks = 0
  const replyOptionPresence: Array<{ defined: boolean; replyToMessageId: string | undefined }> = []
  let releaseFirstTurn!: () => void
  const firstTurnGate = new Promise<void>(resolve => { releaseFirstTurn = resolve })
  let turnNumber = 0
  let clock = baseTime
  const now = () => clock
  const storage = createSqliteUnifiedStorage({ now: clock })
  t.after(() => storage.close())

  const kernel = createAgentKernel({
    storage,
    defaultModel: 'test-model',
    baseSystemPrompt: 'You are Shiloh.',
    now,
    async participationPreCheck() {
      kernelPreChecks++
      return { shouldRespond: true, reason: 'kernel_precheck' }
    },
    modelProvider: {
      async *streamCompletion() {
        turnNumber++
        if (turnNumber === 3) {
          await firstTurnGate
        }
        yield { type: 'text_delta', delta: '收到啦。' }
      },
    },
  })

  const settings: QqKernelSettings = {
    ...DEFAULT_QQ_KERNEL_SETTINGS,
    defaultGroupParticipation: 'lightweight_natural',
    groupCooldownMs: 45_000,
  }
  const router = createQqAgentKernelRouter({
    naturalDelayEnabled: false,
    agentId,
    ownerUserId,
    kernel,
    storage,
    now,
    getSettings: () => settings,
    async addressPreCheck(input) {
      routerPreChecks++
      if (input.mode === 'floor_followup') {
        return { shouldRespond: true, action: 'reply', addressee: 'bot', confidence: 0.9, reason: 'followup' }
      }
      if (input.mode === 'ambient') {
        return { shouldRespond: true, action: 'reply', addressee: 'group_open', confidence: 0.9, reason: 'help' }
      }
      return { shouldRespond: false, action: 'silent', addressee: 'other_human', confidence: 0.9, reason: 'other' }
    },
  })
  t.after(() => router.close?.())

  let seq = 0
  const sendGroup = (senderId: string, senderName: string, text: string, overrides: Partial<QqIncomingTurnInput> = {}) =>
    router.handleIncomingMessage({
      conversationKind: 'group',
      conversationId: groupId,
      accountId: botAccountId,
      senderId,
      senderName,
      text,
      occurredAt: now(),
      async sendReply(_reply, replyOptions): Promise<QqReplyDeliveryReceipt> {
        replyOptionPresence.push({
          defined: replyOptions !== undefined,
          replyToMessageId: replyOptions?.replyToMessageId,
        })
        return { state: 'sent', messageId: `bot-r1-${++seq}` }
      },
      async sendReaction() { return true },
      ...overrides,
    })

  // 1. P1-QQ1: ambient help turn runs structured pre-check once and skips kernel's duplicate pre-check
  const amb = await sendGroup('alice', 'Alice', '请问这个报错怎么解决？', { platformMessageId: 'r1-amb-1' })
  assert.equal(amb.replied, true)
  assert.equal(routerPreChecks, 1)
  assert.equal(kernelPreChecks, 0)
  // P0-QQ4: explicit empty options object passed when unquoted
  assert.deepEqual(replyOptionPresence[0], { defined: true, replyToMessageId: undefined })

  // 2. P1-QQ2: within 45s cooldown, active interlocutor follow-up STILL gets promoted via active floor
  clock += 5_000
  const followup = await sendGroup('alice', 'Alice', '那具体要改哪一行', { platformMessageId: 'r1-f1' })
  assert.equal(followup.replied, true)
  assert.equal(followup.reason, 'group_floor_followup')

  // 3. P0-QQ2: reply to bot's recent message with repliedToBot=false (as OneBot sends) is hydrated & addressed,
  //    and P0-QQ4: an intervening message arriving mid-turn triggers quoting on the reply!
  clock += 2_000
  const pSlowReply = sendGroup('bob', 'Bob', '这里再确认下', {
    platformMessageId: 'r1-qbot',
    replyToMessageId: 'bot-r1-2',
    repliedToBot: false,
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  const pIntervening = sendGroup('charlie', 'Charlie', '路过插一句', { platformMessageId: 'r1-intervene' })
  await new Promise(resolve => setTimeout(resolve, 15))
  releaseFirstTurn()
  const [slowReply] = await Promise.all([pSlowReply, pIntervening])
  assert.equal(slowReply.replied, true)
  assert.equal(slowReply.reason, 'group_addressed')
  assert.deepEqual(replyOptionPresence[2], { defined: true, replyToMessageId: 'r1-qbot' })

  // 4. P1-QQ3: @other + leading alias is downgraded to candidateAlias instead of immediate group_addressed
  const aliasWithOtherAt = evaluateQqParticipation({
    conversationKind: 'group',
    conversationId: groupId,
    senderId: 'bob',
    ownerUserId,
    botAccountId,
    mentionedBot: false,
    mentionedUserIds: ['charlie'],
    text: '希洛昨天发的链接呢',
    settings,
    now: clock,
  })
  assert.equal(aliasWithOtherAt.participate, false)
  assert.equal(aliasWithOtherAt.reason, 'group_alias_pending')
  assert.equal(aliasWithOtherAt.candidateAlias, '希洛')

  // 5. P0-CORE2: handleRecall marks the working message recalled
  await router.handleRecall!({
    conversationKind: 'group',
    conversationId: groupId,
    accountId: botAccountId,
    messageId: 'r1-intervene',
    recalledAt: clock + 1000,
  })
  const groupScope: UnifiedScopeKey = {
    trustDomain: 'public',
    agentId,
    scopeKind: 'group',
    scopeId: `qq:account:${botAccountId}:${groupId}`,
  }
  const visibleMessages = await storage.working.listRecentMessages(groupScope, { now: clock + 1000 })
  assert.equal(visibleMessages.some(m => m.platformMessageId === 'r1-intervene'), false)
})

test('ambientGlance aggregates keyword-free bursts on pause, applies unanswered backoff and hourly decay, handles recall/direct/@other/close, and emits safe telemetry', async t => {
  const preCheckCalls: ParticipationPreCheckInput[] = []
  const ambientEvents: QqAmbientDecisionEvent[] = []
  let nextVerdict: ParticipationPreCheckResult = {
    shouldRespond: true,
    action: 'reply',
    addressee: 'group_open',
    reason: '下雪话题很有意思',
  }
  const f = createFixture(t, {
    settings: { ...naturalSettings, groupCooldownMs: 45_000 },
    ambientGlance: { enabled: true, debounceMs: 40, maxDebounceMs: 120, intervalMs: 4 * 60_000 },
    onAmbientDecision: (_input, event) => { ambientEvents.push(event) },
    async addressPreCheck(input) {
      preCheckCalls.push(input)
      return nextVerdict
    },
  })

  // 1. Three rapid casual messages WITHOUT any keywords -> coalesced into ONE glance after pause
  const p1 = f.sendGroup('alice', 'Alice', '卧槽', { platformMessageId: 'g-1' })
  await new Promise(resolve => setTimeout(resolve, 10))
  const p2 = f.sendGroup('bob', 'Bob', '刚出门', { platformMessageId: 'g-2' })
  await new Promise(resolve => setTimeout(resolve, 10))
  const p3 = f.sendGroup('alice', 'Alice', '外面居然下雪了', { platformMessageId: 'g-3' })
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])

  assert.equal(r1.outcome.replied, false)
  assert.equal(r1.outcome.reason, 'group_ambient_coalesced')
  assert.equal(r2.outcome.replied, false)
  assert.equal(r2.outcome.reason, 'group_ambient_coalesced')
  assert.equal(r3.outcome.replied, true)
  assert.equal(r3.outcome.reason, 'group_ambient_glance')
  assert.equal(preCheckCalls.length, 1)
  assert.equal(preCheckCalls[0]?.ambientTrigger, 'glance')
  assert.deepEqual(preCheckCalls[0]?.recentMessages.map(m => m.text), ['卧槽', '刚出门'])
  assert.equal(preCheckCalls[0]?.text, '外面居然下雪了')
  assert.equal(f.modelRequests.length, 1)

  // Privacy-safe ambient telemetry contains zero chat text
  assert.deepEqual(ambientEvents, [{
    trigger: 'glance',
    action: 'reply',
    addressee: 'group_open',
    outcome: 'reply',
    reason: 'group_ambient_glance',
  }])
  assert.doesNotMatch(JSON.stringify(ambientEvents), /下雪|卧槽|刚出门/u)

  // Working memory keeps exact chronological order with zero duplicate rows
  const groupScope: UnifiedScopeKey = {
    trustDomain: 'public',
    agentId,
    scopeKind: 'group',
    scopeId: `qq:account:${botAccountId}:${groupId}`,
  }
  const history = await f.storage.working.listRecentMessages(groupScope, { now: f.now() + 1_000 })
  assert.deepEqual(history.map(m => `${m.role}:${m.text}`), [
    'user:卧槽',
    'user:刚出门',
    'user:外面居然下雪了',
    'assistant:好的，收到。',
  ])

  // 2. Unanswered ambient reply triggers 3x backoff (4m -> 12m): message at +5m stays in glance cooldown
  f.advance(5 * 60_000)
  const cooled = await f.sendGroup('bob', 'Bob', '今晚准备吃点热的', { platformMessageId: 'g-4' })
  assert.equal(cooled.outcome.replied, false)
  assert.equal(cooled.outcome.reason, 'group_ambient_glance_cooldown')
  assert.equal(preCheckCalls.length, 1)

  // 3. Past 12m backoff (+8m more -> 13m total): glances again; silent verdict resets glance timer without calling main LLM
  f.advance(8 * 60_000)
  nextVerdict = { shouldRespond: false, action: 'silent', addressee: 'group_open', reason: '平淡' }
  const quietGlance = await f.sendGroup('bob', 'Bob', '顺便买杯热奶茶', { platformMessageId: 'g-5' })
  assert.equal(quietGlance.outcome.replied, false)
  assert.equal(preCheckCalls.length, 2)
  assert.equal(preCheckCalls[1]?.ambientRhythm?.consecutiveUnansweredAmbient, 1)
  assert.equal(f.modelRequests.length, 1)

  // 4. After 61 minutes without ambient replies, consecutiveUnansweredAmbient decays naturally back to 0
  f.advance(61 * 60_000)
  nextVerdict = { shouldRespond: false, action: 'silent', addressee: 'group_open', reason: '潜水' }
  await f.sendGroup('alice', 'Alice', '周末打算去爬山', { platformMessageId: 'g-6' })
  assert.equal(preCheckCalls.length, 3)
  assert.equal(preCheckCalls[2]?.ambientRhythm?.consecutiveUnansweredAmbient, 0)

  // 5. Explicit @other NEVER triggers a glance
  f.advance(5 * 60_000)
  const otherTarget = await f.sendGroup('alice', 'Alice', '你晚上来打本吗', {
    platformMessageId: 'g-7',
    mentionedUserIds: ['bob'],
    mentionedBot: false,
  })
  assert.equal(otherTarget.outcome.reason, 'group_directed_elsewhere')
  assert.equal(preCheckCalls.length, 3)

  // 6. Recall during debounce aborts pending glance cleanly with 0 LLM calls
  const pRecall = f.sendGroup('alice', 'Alice', '发错群了马上撤回', { platformMessageId: 'g-recall' })
  await new Promise(resolve => setTimeout(resolve, 10))
  await f.router.handleRecall!({
    conversationKind: 'group',
    conversationId: groupId,
    accountId: botAccountId,
    messageId: 'g-recall',
    recalledAt: f.now() + 10,
  })
  const recalledOutcome = await pRecall
  assert.equal(recalledOutcome.outcome.replied, false)
  assert.equal(recalledOutcome.outcome.reason, 'group_ambient_cancelled')
  assert.equal(preCheckCalls.length, 3)

  // 7. Direct @ arriving during debounce flushes earlier casual msg chronologically and cancels ambient glance
  const pCasual = f.sendGroup('alice', 'Alice', '刚刚显卡风扇转得好响', { platformMessageId: 'g-before-direct' })
  await new Promise(resolve => setTimeout(resolve, 10))
  const direct = await f.sendGroup('bob', 'Bob', '帮我看看这个报错', {
    platformMessageId: 'g-direct',
    mentionedBot: true,
  })
  const casualAfterDirect = await pCasual
  assert.equal(direct.outcome.replied, true)
  assert.equal(casualAfterDirect.outcome.reason, 'group_ambient_coalesced')
  assert.equal(preCheckCalls.length, 3)
  assert.equal(f.modelRequests.length, 2)
  assert.ok(f.modelRequests[1]?.messages.some(m => typeof m.content === 'string' && m.content.includes('刚刚显卡风扇转得好响')))

  // 8. router.close() resolves pending glance immediately without hanging
  f.advance(5 * 60_000)
  const pClosing = f.sendGroup('alice', 'Alice', '睡前随便聊聊', { platformMessageId: 'g-close' })
  await new Promise(resolve => setTimeout(resolve, 10))
  f.router.close?.()
  const closedRes = await pClosing
  assert.equal(closedRes.outcome.replied, false)
  assert.equal(closedRes.outcome.reason, 'group_ambient_cancelled')
})
