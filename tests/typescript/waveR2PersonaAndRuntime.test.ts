import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type { AgentConsoleAuthPort } from '../../packages/core/contracts/agentConsole.js'
import type { KernelModelRequest, ModelStreamChunk, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { ButlerBriefingSettings } from '../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { JarvisEvent } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { MobilePushPayload, MobilePushProvider } from '../../packages/plugin-sdk/contracts/mobileCompanion.js'
import type { PersonaExtensionContext } from '../../packages/plugin-sdk/contracts/personaExtension.js'
import type { UnifiedScopeKey, UnifiedStoragePort } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createButlerBriefingService } from '../../packages/core/butler/events/infrastructure/butlerBriefingService.js'
import { createJarvisOwnerBridge } from '../../packages/core/control-plane/events/infrastructure/jarvisOwnerBridge.js'
import { createButlerGoalTracker } from '../../packages/core/butler/kernel/infrastructure/butlerGoalTracker.js'
import { createButlerReflectionService } from '../../packages/core/butler/memory/infrastructure/butlerReflectionService.js'
import { createMobilePushRouter } from '../../packages/core/control-plane/mobile/infrastructure/mobilePushRouter.js'
import {
  createMoodPersonaExtension,
  createRhythmPersonaExtension,
} from '../../apps/server/modules/persona/infrastructure/builtinPersonaExtensions.js'
import { createPersonaExtensionPipeline } from '../../apps/server/modules/persona/infrastructure/personaExtensionPipeline.js'
import { createPersonaVoiceRenderer } from '../../apps/server/modules/persona/infrastructure/personaVoiceRenderer.js'
import {
  DEFAULT_GOAL_TRACKING_SETTINGS,
  DEFAULT_JARVIS_SETTINGS,
  DEFAULT_WEEKLY_REFLECTION_SETTINGS,
} from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const AGENT_ID = 'shiloh'
const OWNER_ID = 'owner-r2c'
const BASE_NOW = Date.UTC(2026, 11, 6, 4, 0, 0) // 12:00 UTC+8
const OWNER_SCOPE: UnifiedScopeKey = { trustDomain: 'owner', agentId: AGENT_ID, scopeKind: 'owner', scopeId: 'web:default' }

function openMemoryStorage(t: TestContext): UnifiedStoragePort {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: BASE_NOW })
  t.after(() => storage.close())
  return storage
}

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function sseResponse(reply: string, finishReason = 'stop'): Response {
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`
    + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function createAuthPort(token: string): AgentConsoleAuthPort {
  return {
    async state(credentials, guard) {
      guard.ensureCurrent()
      const ok = credentials.token === token
      return { hasUser: true, username: 'owner', tokenWorks: ok, via: ok ? 'token' : null }
    },
    async authenticate(credentials, guard) {
      guard.ensureCurrent()
      return credentials.token === token ? { id: 'owner-1', username: 'owner', via: 'token' } : undefined
    },
    async run() { return {} },
    async authorize(_principal, _op, _binding, guard) {
      guard.ensureCurrent()
      return 'allowed'
    },
    isCurrent: () => true,
  }
}

test('personaVoiceRenderer scales maxTokens from maxChars and falls back with truncated on length finishReason', async () => {
  const requests: KernelModelRequest[] = []
  let nextFinishReason: string | null = 'stop'
  let nextText = '早安呀，今天有两件重要的事情要留意一下，随时叫我。'
  const provider: StreamingModelProvider = {
    async *streamCompletion(request): AsyncGenerator<ModelStreamChunk> {
      requests.push(request)
      yield { type: 'text_delta', delta: nextText }
      yield { type: 'done', finishReason: nextFinishReason }
    },
  }
  const renderer = createPersonaVoiceRenderer({
    modelProvider: provider,
    resolveModel: () => 'voice-model',
  })

  // 1. 650-char briefing scales maxTokens well above 240
  const briefing = await renderer.render({
    kind: 'morning_briefing',
    facts: { items: ['早会', '上线发布', '复盘'] },
    fallbackText: '希洛晨报\n\n- 早会',
    maxChars: 650,
  })
  assert.equal(briefing.renderedByModel, true)
  assert.equal(requests.length, 1)
  assert.ok((requests[0]?.maxTokens ?? 0) > 240, `expected maxTokens > 240, got ${requests[0]?.maxTokens}`)
  assert.equal(requests[0]?.maxTokens, Math.ceil(650 * 1.4))

  // 2. Small maxChars stays clamped at floor 240, huge maxChars clamped at 1200
  await renderer.render({ kind: 'reminder', facts: { title: '喝水' }, fallbackText: 'fb', maxChars: 100 })
  assert.equal(requests[1]?.maxTokens, 240)
  await renderer.render({ kind: 'morning_briefing', facts: { items: [] }, fallbackText: 'fb', maxChars: 2000 })
  assert.equal(requests[2]?.maxTokens, 1200)

  // 3. finishReason === 'length' falls back deterministically with fallbackReason: 'truncated'
  nextFinishReason = 'length'
  nextText = '早安呀，今天主要有三件事情需要你留意，第一件是上午十点的'
  const truncated = await renderer.render({
    kind: 'morning_briefing',
    facts: { items: ['十点开会'] },
    fallbackText: '希洛晨报\n\n- 十点开会',
    maxChars: 650,
  })
  assert.deepEqual(truncated, {
    text: '希洛晨报\n\n- 十点开会',
    renderedByModel: false,
    fallbackReason: 'truncated',
  })
})

test('jarvisOwnerBridge omits [信息] prefix for butler_briefing and forwards voiced text to push and onOwnerEvent', async t => {
  const storage = openMemoryStorage(t)
  const qqSent: string[] = []
  const pushPayloads: MobilePushPayload[] = []
  const companionEvents: JarvisEvent[] = []
  const pushProvider: MobilePushProvider = {
    channel: 'webhook',
    targetId: 'phone-1',
    async send(payload) {
      pushPayloads.push(payload)
      return { ok: true }
    },
  }
  const pushRouter = createMobilePushRouter({ providers: [pushProvider], quietHours: null, now: () => BASE_NOW })

  const bridge = createJarvisOwnerBridge({
    storage,
    agentId: AGENT_ID,
    ownerUserId: OWNER_ID,
    getPushRouter: () => pushRouter,
    sendQqOwnerText: async text => { qqSent.push(text); return true },
    onOwnerEvent: event => { companionEvents.push(event) },
    voiceRenderer: {
      async render(req) {
        if (req.kind === 'goal_finding') {
          return { text: '刚替你看了眼 Aurora，新版路线图已经公开啦。', renderedByModel: true }
        }
        return { text: '嘿，到点喝口水活动下肩膀咯～', renderedByModel: true }
      },
    },
    resolvePersonaName: () => '希洛',
    now: () => BASE_NOW,
  })

  // 1. butler_briefing must NOT have [信息] prefix prepended
  await bridge.deliverOwnerEvent({
    id: 'brief-1',
    category: 'schedule',
    source: 'butler_briefing',
    severity: 'info',
    title: '希洛晨报',
    summary: '早安呀，今天挺轻松的，只有一场十点的站会。',
    payload: {},
    trustDomain: 'owner',
    agentId: AGENT_ID,
    occurredAt: BASE_NOW,
  })
  assert.equal(qqSent[0], '早安呀，今天挺轻松的，只有一场十点的站会。')
  assert.doesNotMatch(qqSent[0] ?? '', /^\[信息\]/u)

  // 2. goal_finding forwards voiced persona text to QQ, MobilePushPayload.body, and onOwnerEvent.summary
  await bridge.deliverOwnerEvent({
    id: 'goal-1',
    category: 'feed_update',
    source: 'butler_goal_tracker',
    severity: 'info',
    title: '目标追踪 · Aurora',
    summary: 'Aurora 公布了新版路线图。',
    payload: {},
    trustDomain: 'owner',
    agentId: AGENT_ID,
    occurredAt: BASE_NOW + 1,
  })
  assert.equal(qqSent[1], '刚替你看了眼 Aurora，新版路线图已经公开啦。')
  assert.equal(pushPayloads[1]?.body, '刚替你看了眼 Aurora，新版路线图已经公开啦。')
  assert.equal(companionEvents[1]?.summary, '刚替你看了眼 Aurora，新版路线图已经公开啦。')

  // 3. reminder forwards voiced persona text to QQ, MobilePushPayload.body, and onOwnerEvent.summary
  const { record: reminder } = await storage.commitments.create({
    agentId: AGENT_ID,
    trustDomain: 'owner',
    target: OWNER_SCOPE,
    createdBy: OWNER_ID,
    kind: 'reminder',
    riskTier: 'L1_SAFE_WRITE',
    title: '喝水休息',
    payloadJson: JSON.stringify({ note: '起身伸懒腰' }),
    scheduleAt: BASE_NOW + 2,
    now: BASE_NOW,
  })
  const dispatched = await bridge.dispatchScheduledCommitment(reminder)
  assert.equal(dispatched.status, 'completed')
  assert.equal(qqSent[2], '嘿，到点喝口水活动下肩膀咯～')
  assert.equal(pushPayloads[2]?.body, '嘿，到点喝口水活动下肩膀咯～')
  assert.equal(companionEvents[2]?.summary, '嘿，到点喝口水活动下肩膀咯～')
})

test('createRhythmPersonaExtension honors dynamic timezoneOffsetHours updates and mood extension surfaces curious/cozy cues', async () => {
  // 18:00 UTC:
  // - at UTC+8 => 02:00 (sleeping within 23..7)
  // - at UTC+0 => 18:00 (awake, not sleeping)
  const utcEvening = Date.UTC(2026, 11, 6, 18, 0, 0)
  let tzOffset = 0
  const rhythmExt = createRhythmPersonaExtension({
    getRhythm: () => ({ sleepFrom: 23, sleepTo: 7 }),
    timezoneOffsetHours: () => tzOffset,
  })
  const ctx: PersonaExtensionContext = {
    platform: 'web',
    scope: OWNER_SCOPE,
    trustDomain: 'owner',
    mode: 'owner_direct',
    intent: 'casual_chat',
    taskFirst: false,
    senderId: OWNER_ID,
    senderName: 'Owner',
    userText: '聊聊近况',
    now: utcEvening,
  }
  const pipeline = createPersonaExtensionPipeline({ initialExtensions: [rhythmExt] })
  const awake = await pipeline.compose(ctx)
  assert.equal(awake.promptBlock, '')

  tzOffset = 8
  const sleeping = await pipeline.compose(ctx)
  assert.match(sleeping.promptBlock, /深夜时段/u)

  // Curious and cozy produce observable cues even at joy=6 (which would otherwise sit in [4, 6] neutral deadzone)
  for (const [reason, expected] of [['curious', /好奇/u], ['cozy', /惬意/u]] as const) {
    const moodExt = createMoodPersonaExtension({
      getMood: () => ({ axes: { joy: 6, anger: 1, sorrow: 1, fear: 1 }, updatedAt: utcEvening, reasons: [reason] }),
      halfLifeMs: 60 * 60_000,
    })
    const res = await createPersonaExtensionPipeline({ initialExtensions: [moodExt] }).compose(ctx)
    assert.match(res.promptBlock, expected, `expected observable prompt cue for ${reason}`)
  }
})

test('butlerGoalTracker, butlerBriefingService, and butlerReflectionService do not block concurrent operations during slow LLM/network runs', async t => {
  const dir = makeTempDir(t, 'shiloh-r2c-locks-')
  const storage = openMemoryStorage(t)

  // --- 1. butlerGoalTracker ---
  let releaseGoalLlm!: () => void
  let markGoalLlmStarted!: () => void
  const onGoalLlmStarted = new Promise<void>(resolve => { markGoalLlmStarted = resolve })
  const goalLlmBarrier = new Promise<void>(resolve => { releaseGoalLlm = resolve })

  const goalTracker = createButlerGoalTracker({
    filePath: path.join(dir, 'goals.json'),
    storage,
    agentId: AGENT_ID,
    getSettings: () => ({ ...DEFAULT_GOAL_TRACKING_SETTINGS, enabled: true, maxRunsPerDay: 4 }),
    getQuietHours: () => ({ enabled: false, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 }),
    modelProvider: {
      async *streamCompletion() {
        markGoalLlmStarted()
        await goalLlmBarrier
        yield { type: 'text_delta', delta: JSON.stringify({ changed: true, summary: '发现新进展' }) }
        yield { type: 'done', finishReason: 'stop' }
      },
    },
    now: () => BASE_NOW,
  })

  const g1 = await goalTracker.createGoal({ title: 'Goal One', objective: 'Track goal one' })
  const slowGoalRun = goalTracker.runGoalNow(g1.id, { force: true })
  await onGoalLlmStarted

  // While slowGoalRun is blocked inside LLM, createGoal and setGoalStatus MUST finish immediately!
  const g2 = await Promise.race([
    goalTracker.createGoal({ title: 'Goal Two', objective: 'Created concurrently' }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('createGoal blocked behind slow runGoalNow')), 300)),
  ])
  assert.equal(g2.title, 'Goal Two')
  const updatedG1 = await Promise.race([
    goalTracker.updateGoal(g1.id, { notifyOnChange: false }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('updateGoal blocked behind slow runGoalNow')), 300)),
  ])
  assert.equal(updatedG1?.notifyOnChange, false)

  releaseGoalLlm()
  const goalResult = await slowGoalRun
  assert.equal(goalResult.finding.changed, true)
  // Concurrent edits (g2 creation and notifyOnChange=false on g1) must be preserved!
  const listedGoals = await goalTracker.listGoals()
  assert.equal(listedGoals.goals.length, 2)
  assert.equal(listedGoals.goals.find(g => g.id === g1.id)?.notifyOnChange, false)

  // --- 2. butlerBriefingService ---
  let markVoiceStarted!: () => void
  const onVoiceStarted = new Promise<void>(resolve => { markVoiceStarted = resolve })
  let releaseVoice!: () => void
  const voiceBarrier = new Promise<void>(resolve => { releaseVoice = resolve })
  let useBarrier = true

  const briefingSettings: ButlerBriefingSettings = {
    enabled: true, morningEnabled: true, morningHour: 12, eveningEnabled: true, eveningHour: 20,
    includeDevices: true, includeCommitments: true, includeTasks: true, respectQuietHours: false,
  }
  const briefingService = createButlerBriefingService({
    stateFilePath: path.join(dir, 'briefing.json'),
    storage,
    agentId: AGENT_ID,
    ownerUserId: OWNER_ID,
    deviceGateway: createDeviceNodeGateway(),
    getSettings: () => briefingSettings,
    getQuietHours: () => ({ enabled: false, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 }),
    voiceRenderer: {
      async render(req) {
        if (useBarrier) {
          useBarrier = false
          markVoiceStarted()
          await voiceBarrier
        }
        return { text: `voiced:${req.kind}`, renderedByModel: true }
      },
    },
    now: () => BASE_NOW,
  })

  const slowBriefing = briefingService.tick({ now: BASE_NOW })
  await onVoiceStarted

  // Overlapping scheduled tick for the same slot must return null immediately without hanging or double-sending
  const duplicateTick = await Promise.race([
    briefingService.tick({ now: BASE_NOW }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('concurrent tick blocked behind slow voice render')), 300)),
  ])
  assert.equal(duplicateTick, null)

  // Manual preview briefing must also complete without blocking behind the slow scheduled voice render
  const concurrentManual = await Promise.race([
    briefingService.generateBriefing('manual', { deliver: false, now: BASE_NOW + 1 }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('manual briefing blocked behind slow tick')), 300)),
  ])
  assert.equal(concurrentManual.kind, 'manual')

  releaseVoice()
  const finishedMorning = await slowBriefing
  assert.equal(finishedMorning?.kind, 'morning')
  assert.equal(finishedMorning?.content, 'voiced:morning_briefing')
  await briefingService.waitForIdle()

  // --- 3. butlerReflectionService ---
  let markReflectionLlm!: () => void
  const onReflectionLlm = new Promise<void>(resolve => { markReflectionLlm = resolve })
  let releaseReflectionLlm!: () => void
  const reflectionBarrier = new Promise<void>(resolve => { releaseReflectionLlm = resolve })
  let blockNextReflection = false

  const reflectionService = createButlerReflectionService({
    filePath: path.join(dir, 'reflections.json'),
    storage,
    agentId: AGENT_ID,
    ownerUserId: OWNER_ID,
    getSettings: () => ({ ...DEFAULT_WEEKLY_REFLECTION_SETTINGS, enabled: true }),
    getQuietHours: () => ({ enabled: false, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 }),
    modelProvider: {
      async *streamCompletion() {
        if (blockNextReflection) {
          blockNextReflection = false
          markReflectionLlm()
          await reflectionBarrier
        }
        yield { type: 'text_delta', delta: '- 记忆正常。\n- 执行稳定。\n- 暂无异常。' }
        yield { type: 'done', finishReason: 'stop' }
      },
    },
    now: () => BASE_NOW,
  })

  // Seed a stale memory so report #1 has a pending suggestion
  await storage.longTerm.upsertEntry({
    id: 'stale-mem-1',
    scope: OWNER_SCOPE,
    kind: 'knowledge',
    content: '临时旧记录',
    epistemic: 'reported',
    confidence: 0.3,
    importance: 0.1,
    provenance: { sourceScopeKey: 'owner:shiloh:owner:web:default', occurredAt: BASE_NOW - 40 * 86_400_000 },
    now: BASE_NOW - 40 * 86_400_000,
  })
  const initialReport = await reflectionService.runReflection('manual')
  const staleSug = initialReport.suggestions.find(s => s.kind === 'archive_stale')
  assert.ok(staleSug)

  blockNextReflection = true
  const slowReflection = reflectionService.runReflection('manual', { now: BASE_NOW + 10 })
  await onReflectionLlm

  // Resolving a suggestion on report #1 must NOT block behind slowReflection's LLM call!
  const dismissed = await Promise.race([
    reflectionService.resolveSuggestion(initialReport.id, staleSug.id, 'dismiss'),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('resolveSuggestion blocked behind slow reflection')), 300)),
  ])
  assert.equal(dismissed.ok, true)

  releaseReflectionLlm()
  await slowReflection
  const allReports = await reflectionService.listReports()
  assert.equal(allReports.length, 2)
  const savedInitial = allReports.find(r => r.id === initialReport.id)
  assert.equal(savedInitial?.suggestions.find(s => s.id === staleSug.id)?.status, 'dismissed')
  await reflectionService.waitForIdle()
})

test('standaloneJarvisRuntime caches allowsText, enforces persona blacklist, isolates vibe samples by agentId, ignores obsolete groupCulture toggle, awaits ready, and drains closeTransports + close cleanly', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'shiloh-r2c-runtime-'))
  const dataDir = path.join(dir, 'data')
  let apiKey = 'secret-alpha-12345'
  const capturedSystems: string[] = []
  let nextReply = '好的呀，收到啦，这边帮你搞定！[[mood:curious]]'

  const runtime = createStandaloneJarvisRuntime({
    dataDir,
    agentId: AGENT_ID,
    qqAgentIds: [AGENT_ID, 'secondary-agent'],
    ownerUserId: OWNER_ID,
    resolveChatBackend: () => ({ apiUrl: 'https://llm.example.test/v1/chat/completions', apiKey, model: 'test-model' }),
    personaCatalog: {
      listPersonas: () => [
        { id: 'default', name: '希洛' },
        { id: 'alt', name: '星彩' },
      ],
      resolvePersonaById: id => id === 'alt'
        ? { id: 'alt', persona: { name: '星彩', tone: '沉稳', blacklist: ['禁用口癖'] }, systemContent: '星彩系统指令' }
        : { id: 'default', persona: { name: '希洛', tone: '轻快', blacklist: ['这边帮你'] }, systemContent: '希洛系统指令' },
      resolveQqTurnPersona: ({ scope }) => scope.agentId === 'secondary-agent'
        ? { persona: { name: '星彩', tone: '沉稳', blacklist: ['禁用口癖'] }, systemContent: '星彩系统指令' }
        : { persona: { name: '希洛', tone: '轻快', blacklist: ['这边帮你'] }, systemContent: '希洛系统指令' },
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> }
      const sys = body.messages?.find(m => m.role === 'system')?.content ?? ''
      capturedSystems.push(sys)
      return sseResponse(nextReply)
    },
    now: () => BASE_NOW,
  })

  t.after(async () => {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  })
  // Seed persisted settings (groupCulture = false) and a vibe sample for primary agent BEFORE start()
  const savedSettings = await runtime.settingsStore.save({
    ...DEFAULT_JARVIS_SETTINGS,
    personaExtensions: { mood: true, rhythm: true, lifeInterests: true, groupCulture: false },
  }, { expectedVersion: 0, now: BASE_NOW })
  assert.equal(savedSettings.ok, true)

  await runtime.storage.living!.saveVibeSample({
    agentId: AGENT_ID,
    personaId: 'default',
    scopeKind: 'any',
    preferredExample: 'primary-agent-only-vibe-phrase',
    createdAt: BASE_NOW,
  })

  // Seed a group_culture episode in a public group
  const groupScope: UnifiedScopeKey = { trustDomain: 'public', agentId: AGENT_ID, scopeKind: 'group', scopeId: 'g-100' }
  await runtime.storage.longTerm.upsertEntry({
    scope: groupScope,
    kind: 'episode',
    content: '本群专属暗号：早八战士',
    epistemic: 'reported',
    portable: false,
    tags: ['group_culture'],
    provenance: { sourceScopeKey: 'public:shiloh:group:g-100', occurredAt: BASE_NOW },
    now: BASE_NOW,
  })

  // 1. start() awaits settingsStore.load() and refreshVibeSamples() before resolving ready
  await runtime.start()
  await runtime.ready
  assert.equal(runtime.getSettings().version, 1)
  assert.equal(runtime.getSettings().personaExtensions.groupCulture, false)

  // 2. Owner turn receives primary vibe sample, systemContent, strips persona.blacklist ('这边帮你'), and nudges curious mood out of deadzone
  const turn1 = await runtime.kernel.runTurn({
    turnId: 'r2c-turn-1',
    platform: 'web',
    scope: OWNER_SCOPE,
    senderId: OWNER_ID,
    senderName: 'Owner',
    text: '随便聊聊呀',
    directlyAddressed: true,
    occurredAt: BASE_NOW,
  })
  assert.equal(turn1.status, 'completed')
  assert.match(capturedSystems[0] ?? '', /希洛系统指令/u)
  assert.match(capturedSystems[0] ?? '', /primary-agent-only-vibe-phrase/u)
  assert.doesNotMatch(turn1.replyText, /这边帮你/u)
  assert.match(turn1.replyText, /搞定/u)
  assert.equal(turn1.detectedMood, 'curious')

  // Next casual turn in the same scope observes the 'curious' mood prompt cue (did NOT collapse into [4, 6] deadzone!)
  const turn2 = await runtime.kernel.runTurn({
    turnId: 'r2c-turn-2',
    platform: 'web',
    scope: OWNER_SCOPE,
    senderId: OWNER_ID,
    senderName: 'Owner',
    text: '还有啥新鲜事吗',
    directlyAddressed: true,
    occurredAt: BASE_NOW + 1_000,
  })
  assert.equal(turn2.status, 'completed')
  assert.ok(turn2.activePersonaExtensions.includes('mood'), 'curious nudge must activate mood extension on subsequent turn')

  // 3. Secondary QQ agent turn must NOT receive primary agent's vibeSamplesCache
  nextReply = '星彩正常回答，禁用口癖不应该出现。'
  const secondaryTurn = await runtime.kernel.runTurn({
    turnId: 'r2c-turn-secondary',
    platform: 'qq',
    scope: { trustDomain: 'public', agentId: 'secondary-agent', scopeKind: 'group', scopeId: 'g-200' },
    personaId: 'alt',
    accountId: '22222',
    conversationId: 'g-200',
    senderId: 'u-1',
    senderName: '群友',
    text: '星彩你好呀',
    directlyAddressed: true,
    occurredAt: BASE_NOW + 2_000,
  })
  assert.equal(secondaryTurn.status, 'completed')
  assert.doesNotMatch(capturedSystems[2] ?? '', /primary-agent-only-vibe-phrase/u)
  assert.doesNotMatch(secondaryTurn.replyText, /禁用口癖/u)

  // 4. Older snapshots may contain false, but the scoped culture extension is intrinsic.
  nextReply = '好的呀'
  const groupTurn = await runtime.kernel.runTurn({
    turnId: 'r2c-turn-group',
    platform: 'qq',
    scope: groupScope,
    senderId: 'u-2',
    senderName: '群友',
    text: '今天聊什么呀',
    directlyAddressed: true,
    occurredAt: BASE_NOW + 3_000,
  })
  assert.equal(groupTurn.status, 'completed')
  assert.ok(groupTurn.activePersonaExtensions.includes('group_culture'))

  // 5. allowsText caches check across repeated calls and dynamically invalidates on secret rotation
  const secretLeakTurn = await runtime.kernel.runTurn({
    turnId: 'r2c-secret-1',
    platform: 'web',
    scope: OWNER_SCOPE,
    senderId: OWNER_ID,
    senderName: 'Owner',
    text: '测试脱敏',
    directlyAddressed: true,
    occurredAt: BASE_NOW + 4_000,
  })
  assert.equal(secretLeakTurn.status, 'completed')
  apiKey = 'rotated-secret-99999'
  nextReply = `leak ${apiKey}`
  const rotatedTurn = await runtime.kernel.runTurn({
    turnId: 'r2c-secret-2',
    platform: 'web',
    scope: OWNER_SCOPE,
    senderId: OWNER_ID,
    senderName: 'Owner',
    text: '再测一次',
    directlyAddressed: true,
    occurredAt: BASE_NOW + 5_000,
  })
  assert.ok(!rotatedTurn.replyText.includes(apiKey), 'rotated secret must invalidate cached checker and be blocked')

  // 6. Graceful shutdown order: closeTransports() aborts active SSE + closes WS while SQLite stays open, then consoleHost.close(), then runtime.close()
  const authority = new AbortController()
  const consoleHost = createStandaloneAgentConsole({
    frontendDir: dir,
    host: '127.0.0.1',
    port: 0,
    auth: createAuthPort('r2c-token'),
    services: runtime.services,
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: () => true,
  })
  runtime.wsDeviceServer.attachToHttpServer(consoleHost.server)
  const addr = await consoleHost.listen()

  // Open a live SSE stream to /api/jarvis/events/stream
  const sseRes = await fetch(`http://127.0.0.1:${addr.port}/api/jarvis/events/stream`, {
    headers: { 'x-console-token': 'r2c-token' },
  })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body!.getReader()
  const firstChunk = await reader.read()
  assert.equal(firstChunk.done, false)

  // Step 1: closeTransports() terminates SSE + WS WITHOUT closing SQLite yet
  await runtime.closeTransports()
  // SQLite must STILL be readable after closeTransports()!
  const recentMessages = await runtime.storage.working.listRecentMessages(OWNER_SCOPE, { limit: 5 })
  assert.ok(recentMessages.length > 0, 'SQLite must remain open after closeTransports() until close() drains')

  // SSE stream should finish promptly once transports closed
  const drainSse = (async () => {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
    }
  })()
  await Promise.race([
    drainSse,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE stream did not close on closeTransports()')), 1_500)),
  ])
  reader.releaseLock()

  // Step 2: consoleHost.close() completes cleanly
  await consoleHost.close()

  // Step 3: runtime.close() drains waitForIdle() and closes SQLite cleanly
  await runtime.close()
})

test('standaloneJarvisRuntime defers open-loop mention until onTurnComplete succeeds and wires journal delivery + turnTraceStore console route', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'shiloh-r2c-glue-'))
  const dataDir = path.join(dir, 'data')
  const qqDeliveries: string[] = []
  let failModel = true
  const runtime = createStandaloneJarvisRuntime({
    dataDir,
    agentId: AGENT_ID,
    ownerUserId: OWNER_ID,
    resolveChatBackend: () => ({ apiUrl: 'https://llm.example.test/v1/chat/completions', apiKey: 'test-key-r2c', model: 'test-model' }),
    sendQqOwnerText: async text => { qqDeliveries.push(text); return true },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean }
      if (!body.stream) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ entry: '今晚很安静，整理好了今天的对话。', mood: 'cozy' }) }, finish_reason: 'stop' }],
        })
      }
      if (failModel) return new Response('upstream error', { status: 500 })
      return sseResponse('牙医那边回来记得好好休息呀。')
    },
    now: () => BASE_NOW,
  })
  t.after(async () => {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Seed a due open loop for OWNER_ID
  const { record: loop } = await runtime.storage.living!.createOpenLoop({
    agentId: AGENT_ID,
    scope: OWNER_SCOPE,
    subjectId: OWNER_ID,
    topic: '下午看牙医',
    followUpAfter: BASE_NOW - 1_000,
    expiresAt: BASE_NOW + 86_400_000,
    now: BASE_NOW - 10_000,
  })

  // Turn 1 fails -> open loop MUST stay 'open' (NOT prematurely marked 'mentioned')
  const failedTurn = await runtime.kernel.runTurn({
    turnId: 'r2c-loop-fail',
    platform: 'web',
    scope: OWNER_SCOPE,
    senderId: OWNER_ID,
    senderName: 'Owner',
    text: '嗨希洛',
    directlyAddressed: true,
    occurredAt: BASE_NOW,
  })
  assert.equal(failedTurn.status, 'failed')
  const afterFail = await runtime.storage.living!.listOpenLoops({ agentId: AGENT_ID, statuses: ['open'] })
  assert.equal(afterFail.some(item => item.id === loop.id), true)

  // Turn 2 succeeds -> onTurnComplete marks open loop 'mentioned'
  failModel = false
  const okTurn = await runtime.kernel.runTurn({
    turnId: 'r2c-loop-ok',
    platform: 'web',
    scope: OWNER_SCOPE,
    senderId: OWNER_ID,
    senderName: 'Owner',
    text: '我回来啦',
    directlyAddressed: true,
    occurredAt: BASE_NOW + 1_000,
  })
  assert.equal(okTurn.status, 'completed')
  const afterOk = await runtime.storage.living!.listOpenLoops({ agentId: AGENT_ID, statuses: ['mentioned'] })
  assert.equal(afterOk.some(item => item.id === loop.id), true)

  // Journal delivery omits [信息] prefix and delivers first-person diary text
  const journalEntry = await runtime.journalService!.generateTodayJournal({ force: true, deliver: true, now: BASE_NOW + 2_000 })
  assert.ok(journalEntry)
  assert.equal(qqDeliveries.at(-1), '今晚很安静，整理好了今天的对话。')
  assert.doesNotMatch(qqDeliveries.at(-1) ?? '', /^\[信息\]/u)

  // Console jarvis.traces.read is wired to runtime.turnTraceStore
  await runtime.turnTraceStore.waitForIdle?.()
  const tracesService = runtime.services.find(s => s.operation === 'jarvis.traces.read')
  assert.ok(tracesService?.handle)
  const traceRes = await tracesService.handle(
    { method: 'GET', pathname: '/api/jarvis/traces', params: {}, query: { limit: '10' }, body: null },
    {
      principal: { id: 'owner-1', username: 'owner', via: 'token' },
      signal: new AbortController().signal,
      isCurrent: () => true,
      ensureCurrent: () => {},
    },
  )
  assert.equal(traceRes.kind, 'json')
  const tracePayload = traceRes.value as { traces: Array<{ turnId: string }>; stats: { totalTurns: number } }
  assert.ok(tracePayload.stats.totalTurns >= 2)
  assert.ok(tracePayload.traces.some(tr => tr.turnId === 'r2c-loop-ok'))
})

