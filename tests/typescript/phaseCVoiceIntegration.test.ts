import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type { KernelModelRequest, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { GroupGovernanceRule, GroupGovernanceSettings } from '../../packages/plugin-sdk/contracts/butlerAutonomy.js'
import type { JarvisEventInput } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { UnifiedScopeKey, UnifiedStoragePort } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { createJarvisOwnerBridge } from '../../packages/core/control-plane/events/infrastructure/jarvisOwnerBridge.js'
import {
  createPersonaVoiceRenderer,
  type PersonaVoiceRenderer,
  type VoiceRenderRequest,
} from '../../apps/server/modules/persona/infrastructure/personaVoiceRenderer.js'
import { createQqGroupGovernanceEngine } from '../../plugins/channel-qq/qqGroupGovernanceEngine.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'shiloh'
const ownerUserId = 'owner-1'
const at = Date.UTC(2026, 11, 4, 1) // 09:00 UTC+8
const hour = 3_600_000
const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: ownerUserId }
const webScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' }
const qqScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'private', scopeId: `qq:${ownerUserId}` }

const baseGovernanceRule: GroupGovernanceRule = {
  groupId: '10001',
  enabled: true,
  dryRun: false,
  joinVerificationEnabled: true,
  joinTimeoutSeconds: 30,
  burstEnabled: true,
  burstMaxMessages: 3,
  burstWindowSeconds: 5,
  adGuardEnabled: true,
  adKeywords: ['promo'],
  actionMode: 'warn',
  muteDurationSeconds: 600,
}

function openStorage(t: TestContext): UnifiedStoragePort {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: at })
  t.after(() => storage.close())
  return storage
}

function staticProvider(output: string): StreamingModelProvider {
  return {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: output }
    },
  }
}

function failingProvider(message = 'upstream down'): StreamingModelProvider {
  return {
    async *streamCompletion() {
      throw new Error(message)
    },
  }
}

function recordingRenderer(handler: (request: VoiceRenderRequest) => string | Promise<string>): {
  readonly renderer: PersonaVoiceRenderer
  readonly requests: VoiceRenderRequest[]
} {
  const requests: VoiceRenderRequest[] = []
  const renderer: PersonaVoiceRenderer = {
    async render(request) {
      requests.push(request)
      const text = await handler(request)
      return { text, renderedByModel: true }
    },
  }
  return { renderer, requests }
}

test('owner bridge voices reminders, keeps alerts crisp, and resolves persona name', async t => {
  const storage = openStorage(t)
  const qqTexts: string[] = []
  const voiced = recordingRenderer(req => (
    req.kind === 'reminder' ? '对了，差不多该喝口水休息一下啦。' : '刚替你瞄了一眼目标进展，周报素材已经整理好喽。'
  ))
  let personaName = '希洛'
  const bridge = createJarvisOwnerBridge({
    storage,
    agentId,
    ownerUserId,
    now: () => at,
    voiceRenderer: voiced.renderer,
    resolvePersonaName: () => personaName,
    async sendQqOwnerText(text) {
      qqTexts.push(text)
      return true
    },
  })

  const { record: reminder } = await storage.commitments.create({
    agentId,
    trustDomain: 'owner',
    target: webScope,
    createdBy: ownerUserId,
    kind: 'reminder',
    riskTier: 'L1_SAFE_WRITE',
    title: '记得按时起来喝水并且活动肩颈五分钟',
    payloadJson: JSON.stringify({ note: '保持水分' }),
    scheduleAt: at,
    now: at,
  })
  const reminderOutcome = await bridge.dispatchScheduledCommitment(reminder)
  assert.equal(reminderOutcome.status, 'completed')
  assert.equal(qqTexts[0], '对了，差不多该喝口水休息一下啦。')
  assert.equal(voiced.requests[0]?.kind, 'reminder')
  assert.equal(voiced.requests[0]?.requiredTokens, undefined)
  assert.equal(voiced.requests[0]?.maxChars, 420)

  const bus = createJarvisEventBus({ now: () => at })
  const infoGoal: JarvisEventInput = {
    id: 'goal-1',
    category: 'feed_update',
    severity: 'info',
    source: 'goal_tracker',
    title: '周报目标跟进',
    summary: '已收集本周 3 项关键提交。',
    trustDomain: 'owner',
    agentId,
  }
  const butlerGoal: JarvisEventInput = {
    ...infoGoal,
    id: 'goal-2',
    source: 'butler_goal_tracker',
  }
  const briefingEvent: JarvisEventInput = {
    id: 'brief-1',
    category: 'schedule',
    severity: 'info',
    source: 'butler_briefing',
    title: '希洛晨报',
    summary: '早安，已经排好啦。',
    trustDomain: 'owner',
    agentId,
  }
  const warnGoal: JarvisEventInput = {
    ...infoGoal,
    id: 'goal-warn',
    severity: 'warn',
    title: '目标任务异常',
    summary: '拉取接口返回 503。',
  }
  const criticalAlert: JarvisEventInput = {
    id: 'crit-1',
    category: 'ops_metric',
    severity: 'critical',
    source: 'server-ops',
    title: '磁盘已满',
    summary: '/var/log 使用率 100%。',
    trustDomain: 'owner',
    agentId,
  }

  for (const input of [criticalAlert]) {
    const { event } = await bus.publish(input)
    await bridge.deliverOwnerEvent(event)
  }

  assert.equal(voiced.requests.length, 1)
  assert.deepEqual(qqTexts.slice(1), [
    '[紧急] 磁盘已满\n/var/log 使用率 100%。',
  ])

  const timeline = await storage.working.listRecentMessages(webScope)
  assert.ok(timeline.every(entry => entry.senderName === '希洛'))

  personaName = '   '
  await bridge.mirrorQqOwnerMessage({ role: 'assistant', text: '收到啦', platformMessageId: 'qq-p1' })
  const qqHistory = await storage.working.listRecentMessages(qqScope)
  assert.equal(qqHistory[0]?.senderName, 'Hespera')

  // Default senderName remains 'Hespera' when resolvePersonaName is omitted.
  const defaultBridge = createJarvisOwnerBridge({ storage, agentId, ownerUserId, now: () => at })
  await defaultBridge.mirrorQqOwnerMessage({ role: 'assistant', text: 'legacy reply', platformMessageId: 'qq-legacy' })
  const qqHistoryAfter = await storage.working.listRecentMessages(qqScope)
  assert.equal(qqHistoryAfter[1]?.senderName, 'Hespera')

  // Failing voiceRenderer falls back to default reminder template.
  const fallbackBridge = createJarvisOwnerBridge({
    storage,
    agentId,
    ownerUserId,
    now: () => at,
    voiceRenderer: createPersonaVoiceRenderer({
      modelProvider: failingProvider(),
      resolveModel: () => 'test-model',
    }),
  })
  const fallbackReminder = await storage.commitments.create({
    agentId,
    trustDomain: 'owner',
    target: webScope,
    createdBy: ownerUserId,
    kind: 'reminder',
    riskTier: 'L1_SAFE_WRITE',
    title: '备份数据库',
    payloadJson: JSON.stringify({ note: '确认校验和' }),
    scheduleAt: at + 1,
    now: at,
  })
  await fallbackBridge.dispatchScheduledCommitment(fallbackReminder.record)
  const latest = (await storage.working.listRecentMessages(webScope)).at(-1)
  assert.equal(latest?.text, '【日程提醒】备份数据库\n确认校验和')
})

test('group governance voices welcome with mandatory code preservation and falls back if code is dropped', async t => {
  const settings: GroupGovernanceSettings = { enabled: true, rules: [baseGovernanceRule] }
  const sent: string[] = []
  const seenRequests: KernelModelRequest[] = []

  // Case 1: Model preserves exact code '4821'.
  const okRenderer = createPersonaVoiceRenderer({
    modelProvider: {
      async *streamCompletion(request) {
        seenRequests.push(request)
        yield { type: 'text_delta', delta: '欢迎新朋友进来坐呀～记得 30 秒内回复 4821 打个卡哦！' }
      },
    },
    resolveModel: () => 'test-model',
  })
  const okEngine = createQqGroupGovernanceEngine({
    agentId,
    ownerUserId,
    eventBus: createJarvisEventBus(),
    getSettings: () => settings,
    generateCode: () => 4821,
    voiceRenderer: okRenderer,
  })
  t.after(() => okEngine.close())
  const okJoin = await okEngine.handleMemberJoin({
    groupId: '10001',
    userId: 'newbie-1',
    userName: '小明',
    occurredAt: at,
    async sendGroupText(text) { sent.push(text) },
  })
  assert.deepEqual(okJoin, { handled: true, dryRun: false, code: '4821' })
  assert.equal(sent[0], '欢迎新朋友进来坐呀～记得 30 秒内回复 4821 打个卡哦！')
  assert.equal(seenRequests.length, 1)

  // Case 2: Broken model omits '4821' -> automatic fallback preserves exact verification prompt.
  const brokenSent: string[] = []
  const brokenRenderer = createPersonaVoiceRenderer({
    modelProvider: staticProvider('欢迎入群呀！快回复验证码完成验证吧～'),
    resolveModel: () => 'test-model',
  })
  const brokenEngine = createQqGroupGovernanceEngine({
    agentId,
    ownerUserId,
    eventBus: createJarvisEventBus(),
    getSettings: () => settings,
    generateCode: () => 4821,
    voiceRenderer: brokenRenderer,
  })
  t.after(() => brokenEngine.close())
  await brokenEngine.handleMemberJoin({
    groupId: '10001',
    userId: 'newbie-2',
    occurredAt: at,
    async sendGroupText(text) { brokenSent.push(text) },
  })
  assert.equal(brokenSent[0], '欢迎入群！请在 30 秒内回复验证码 4821 完成入群验证。')

  // Case 3: Even a misbehaving custom renderer omitting '4821' triggers engine defense-in-depth fallback.
  const unsafeSent: string[] = []
  const unsafeEngine = createQqGroupGovernanceEngine({
    agentId,
    ownerUserId,
    eventBus: createJarvisEventBus(),
    getSettings: () => settings,
    generateCode: () => 4821,
    voiceRenderer: recordingRenderer(() => '欢迎来玩，请先验证一下哦。').renderer,
  })
  t.after(() => unsafeEngine.close())
  await unsafeEngine.handleMemberJoin({
    groupId: '10001',
    userId: 'newbie-3',
    occurredAt: at,
    async sendGroupText(text) { unsafeSent.push(text) },
  })
  assert.equal(unsafeSent[0], '欢迎入群！请在 30 秒内回复验证码 4821 完成入群验证。')
})

test('group governance voices warnings in warn mode and falls back on renderer failure', async t => {
  const settings: GroupGovernanceSettings = { enabled: true, rules: [baseGovernanceRule] }
  const sent: string[] = []
  const voiced = recordingRenderer(req => (
    req.facts.trigger === 'burst_flood' ? '慢一点点说啦，消息刷太快大家看不过来咯。' : '群里先别发广告呀，大家聊点轻松的。'
  ))
  const engine = createQqGroupGovernanceEngine({
    agentId,
    ownerUserId,
    eventBus: createJarvisEventBus(),
    getSettings: () => settings,
    voiceRenderer: voiced.renderer,
  })
  t.after(() => engine.close())

  // Ad violation triggers governance_warn.
  const adResult = await engine.handleGroupMessage({
    groupId: '10001',
    senderId: 'user-ad',
    occurredAt: at,
    isOwner: false,
    text: 'free promo today',
    async sendGroupText(text) { sent.push(text) },
  })
  assert.equal(adResult.outcome, 'warned')
  assert.equal(sent[0], '群里先别发广告呀，大家聊点轻松的。')
  assert.equal(voiced.requests[0]?.kind, 'governance_warn')
  assert.equal(voiced.requests[0]?.maxChars, 200)
  assert.equal(voiced.requests[0]?.fallbackText, '请勿在群内发送广告。')

  // Burst flood violation triggers governance_warn with burst thresholds.
  for (let i = 0; i < 3; i++) {
    await engine.handleGroupMessage({
      groupId: '10001',
      senderId: 'user-flood',
      occurredAt: at + i,
      isOwner: false,
      text: `hi ${i}`,
      async sendGroupText(text) { sent.push(text) },
    })
  }
  assert.equal(sent[1], '慢一点点说啦，消息刷太快大家看不过来咯。')
  assert.equal(voiced.requests[1]?.facts.trigger, 'burst_flood')
  assert.equal(voiced.requests[1]?.fallbackText, '请放慢发言速度，避免刷屏。')

  // Renderer error falls back to deterministic warning text.
  const fallbackSent: string[] = []
  const fallbackEngine = createQqGroupGovernanceEngine({
    agentId,
    ownerUserId,
    eventBus: createJarvisEventBus(),
    getSettings: () => settings,
    voiceRenderer: { async render() { throw new Error('offline') } },
  })
  t.after(() => fallbackEngine.close())
  await fallbackEngine.handleGroupMessage({
    groupId: '10001',
    senderId: 'user-ad-2',
    occurredAt: at,
    isOwner: false,
    text: 'promo link',
    async sendGroupText(text) { fallbackSent.push(text) },
  })
  assert.equal(fallbackSent[0], '请勿在群内发送广告。')
})
