import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import { routeStandaloneQqMessage, routeStandaloneQqNudge } from '../../apps/server/bootstrap/standaloneQqMessageIngress.js'
import type { AgentConsoleAuthPort, AgentConsolePrincipal } from '../../packages/core/contracts/agentConsole.js'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { OpenLoopRecord, ShilohJournalEntry, VibeFeedbackSample } from '../../packages/plugin-sdk/contracts/livingMemory.js'
import type { QqKernelRouterPort } from '../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { DEFAULT_QQ_KERNEL_SETTINGS } from '../../plugins/channel-qq/modules/qqChannel/domain/qqParticipationPolicy.js'
import {
  DEFAULT_BUTLER_BRIEFING_SETTINGS, DEFAULT_GOAL_TRACKING_SETTINGS, DEFAULT_WEEKLY_REFLECTION_SETTINGS,
} from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'

const agentId = 'shiloh-w3'
const ownerUserId = 'owner-w3'
const ownerToken = 'w3-console-token'
const baseNow = Date.UTC(2026, 11, 24, 4, 0, 0)
const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' }
const publicScope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'group-w3' }

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shiloh-w3-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function ownerAuth(): AgentConsoleAuthPort {
  const principal: AgentConsolePrincipal = { id: ownerUserId, username: 'owner', via: 'token' }
  return {
    async state() { return { hasUser: true, username: 'owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials) { return credentials.token === ownerToken ? principal : undefined },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent: () => true,
  }
}

function sseReply(text: string): Response {
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`
    + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

test('onMoodDetected updates both moodService and persona mood extension; open loops surface once', async t => {
  const dir = await tempDir(t)
  const capturedPrompts: string[] = []
  let callIndex = 0
  const runtime = createStandaloneJarvisRuntime({
    dataDir: dir,
    agentId,
    ownerUserId,
    now: () => baseNow,
    resolveChatBackend: () => ({ apiUrl: 'https://llm.example/v1', apiKey: 'test-key', model: 'test-model' }),
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> }
      const combined = body.messages?.map(m => m.content ?? '').join('\n') ?? ''
      capturedPrompts.push(combined)
      callIndex++
      if (callIndex === 1) return sseReply('听起来超棒！[[mood:happy]]')
      return sseReply('后来怎么样啦？')
    },
  })
  try {
    assert.ok(runtime.storage.living, 'SQLite v6 should expose living memory store')
    const { record: loop } = await runtime.storage.living.createOpenLoop({
      agentId,
      scope: ownerScope,
      subjectId: ownerUserId,
      topic: '牙医复诊',
      contextExcerpt: '约了周三下午去检查',
      followUpAfter: baseNow - 60_000,
      expiresAt: baseNow + 86_400_000,
      now: baseNow - 120_000,
    })

    // Turn 1: emits [[mood:happy]] and surfaces the due open loop once.
    const first = await runtime.kernel.runTurn({
      turnId: 'w3-turn-1',
      platform: 'web',
      scope: ownerScope,
      senderId: ownerUserId,
      senderName: 'Owner',
      text: '今天心情不错',
      directlyAddressed: true,
      occurredAt: baseNow,
    })
    assert.equal(first.status, 'completed')
    assert.equal(first.detectedMood, 'happy')
    assert.equal(first.replyText, '听起来超棒！')
    assert.match(capturedPrompts[0] ?? '', /【轻挂念，仅供参考】/)
    assert.match(capturedPrompts[0] ?? '', /牙医复诊/)

    // Allow fire-and-forget onMoodDetected hook to flush.
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(runtime.getMoodSnapshot().mood, 'happy')

    const updatedLoop = (await runtime.storage.living.listOpenLoops({ agentId, subjectId: ownerUserId }))
      .find(item => item.id === loop.id)
    assert.equal(updatedLoop?.status, 'mentioned')

    // Turn 2: mood persona extension is now active, and the mentioned open loop does NOT repeat.
    const second = await runtime.kernel.runTurn({
      turnId: 'w3-turn-2',
      platform: 'web',
      scope: ownerScope,
      senderId: ownerUserId,
      senderName: 'Owner',
      text: '继续聊聊今天吧',
      directlyAddressed: true,
      occurredAt: baseNow + 1_000,
    })
    assert.equal(second.status, 'completed')
    assert.ok(second.activePersonaExtensions.includes('mood'), `expected mood extension in ${second.activePersonaExtensions.join(',')}`)
    assert.doesNotMatch(capturedPrompts[1] ?? '', /牙医复诊/)
  } finally {
    await runtime.close()
  }
})

test('persona-free owner chat leaves the mood and living dialogue state untouched', async t => {
  const prompts: string[] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await tempDir(t), agentId, ownerUserId, personaLiving: false, enablePersonaVoice: true, now: () => baseNow,
    resolveChatBackend: () => ({ apiUrl: 'https://llm.example/v1', apiKey: 'test-key', model: 'test-model' }),
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: { content: string }[] }
      prompts.push(body.messages.map(item => item.content).join('\n'))
      return sseReply('Hello [[mood:happy]]')
    },
  })
  try {
    const livingMemory = runtime.storage.living
    assert.ok(livingMemory)
    for (const method of ['listVibeSamples', 'getInnerState', 'updateInnerState', 'listDueOpenLoops', 'recordOwnerReplied'] as const) {
      const spy = t.mock.method(livingMemory, method)
      t.after(() => assert.equal(spy.mock.callCount(), 0, method))
    }
    await runtime.start()
    const result = await runtime.kernel.runTurn({
      turnId: 'persona-off', platform: 'web', scope: ownerScope, senderId: ownerUserId, senderName: 'Owner',
      text: 'Hello', directlyAddressed: true, occurredAt: baseNow,
    })
    assert.equal(result.replyText, 'Hello [[mood:happy]]')
    assert.equal(result.detectedMood, undefined)
    assert.deepEqual(result.activePersonaExtensions, [])
    assert.equal(runtime.getMoodSnapshot().mood, 'idle')
    assert.equal(prompts.length, 1)
    assert.doesNotMatch(prompts[0] ?? '', /\[\[mood:/u)
  } finally {
    await runtime.close()
  }
})

for (const personaLiving of [false, true]) {
  test(`standalone butler runs each enabled schedule with personaLiving=${personaLiving}`, async t => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let at = baseNow - 3_600_000
    const runtimeDir = await tempDir(t)
    const runtime = createStandaloneJarvisRuntime({
      dataDir: runtimeDir, agentId, ownerUserId, personaLiving, now: () => at,
      resolveChatBackend: () => ({}),
      async fetch() { throw new Error('No model should be called') },
    })
    try {
      assert.equal(Boolean(runtime.innerLife), personaLiving)
      assert.equal(Boolean(runtime.journalService), personaLiving)
      const { schema, version, updatedAt, ...settings } = await runtime.settingsStore.load()
      const saved = await runtime.settingsStore.save({
        ...settings,
        quietHours: { enabled: true, sleepFrom: 11, sleepTo: 13, timezoneOffsetHours: 8 },
        briefing: { ...DEFAULT_BUTLER_BRIEFING_SETTINGS, enabled: true, morningHour: 12, respectQuietHours: false },
        goalTracking: { ...DEFAULT_GOAL_TRACKING_SETTINGS, enabled: true, respectQuietHours: false },
        weeklyReflection: { ...DEFAULT_WEEKLY_REFLECTION_SETTINGS, enabled: true, respectQuietHours: false, dayOfWeek: 4, hour: 12 },
      }, { expectedVersion: version })
      assert.ok(saved.ok)
      const goal = await runtime.goalTracker.createGoal({ title: 'Track releases', objective: 'Check release notes', intervalHours: 1 })
      at = baseNow
      await Promise.all([runtime.start(), runtime.start()])
      t.mock.timers.tick(60_000)
      await promiseWithTimeout(async () =>
        (await runtime.goalTracker.listGoals()).goals[0]?.runCount === 1 &&
        runtime.briefingService.getLastReport()?.delivered === true &&
        (await runtime.reflectionService.listReports())[0]?.delivered === true)
      t.mock.timers.tick(60_000)
      await runtime.closeTransports()
      const goals = await runtime.goalTracker.listGoals()
      assert.equal(goals.goals.find(item => item.id === goal.id)?.runCount, 1)
      assert.equal((await runtime.reflectionService.listReports()).length, 1)
      assert.equal((await runtime.storage.working.listRecentMessages(ownerScope)).length, 2)
    } finally {
      await runtime.close()
    }
  })
}

async function promiseWithTimeout(check: () => Promise<boolean>): Promise<void> {
  // SQLite and file-backed schedules can be delayed by other workers in the full portable suite.
  for (let attempt = 0; attempt < 500; attempt++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('Scheduled goal, briefing and weekly review did not complete')
}

test('companion_presence Flow Guard defers non-critical bubbles and flushes one merged summary on return to normal', async t => {
  const dir = await tempDir(t)
  const runtime = createStandaloneJarvisRuntime({
    dataDir: dir,
    agentId,
    ownerUserId,
    now: () => baseNow,
    resolveChatBackend: () => ({ apiUrl: 'https://llm.example/v1', apiKey: 'test-key', model: 'test-model' }),
    fetch: async () => sseReply('ok'),
  })
  const sentFrames: DeviceGatewayFrame[] = []
  try {
    const ticket = runtime.deviceGateway.issuePairingTicket({
      deviceId: 'desk-w3',
      name: 'Desktop Pet',
      platform: 'windows_pc',
      ownerUserId,
      now: baseNow,
    })
    const auth = await runtime.deviceGateway.authenticateConnection({
      type: 'auth_hello',
      deviceId: 'desk-w3',
      token: ticket.token,
      version: '1.0.0',
      capabilities: [],
    }, {
      send(frame) { sentFrames.push(frame) },
      close() {},
    }, baseNow)
    assert.equal(auth.ok, true)

    // Enter fullscreen_game focus state.
    runtime.deviceGateway.handleDeviceFrame('desk-w3', {
      type: 'companion_presence',
      focusState: 'fullscreen_game',
      ts: baseNow,
    }, baseNow)
    await new Promise(resolve => setTimeout(resolve, 10))

    // Non-critical scheduled bubbles must be deferred via ownerBridge.deliverOwnerEvent.
    await runtime.ownerBridge.deliverOwnerEvent({
      id: 'evt-briefing-1',
      category: 'schedule',
      source: 'butler_briefing',
      severity: 'info',
      title: '晚间简报',
      summary: '今天已完成 2 项任务',
      payload: {},
      trustDomain: 'owner',
      agentId,
      occurredAt: baseNow + 1_000,
    })
    await runtime.ownerBridge.deliverOwnerEvent({
      id: 'evt-goal-1',
      category: 'schedule',
      source: 'goal_tracker',
      severity: 'info',
      title: '目标进展',
      summary: 'Aurora 发布了新版本',
      payload: {},
      trustDomain: 'owner',
      agentId,
      occurredAt: baseNow + 2_000,
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(sentFrames.filter(f => f.type === 'companion_bubble').length, 0)

    // Critical / approval bubbles bypass Flow Guard immediately.
    await runtime.eventBus.publish({
      category: 'approval_update',
      source: 'kernel',
      severity: 'critical',
      title: '紧急审批',
      summary: '请确认重启操作',
      payload: { status: 'awaiting_approval', commitmentId: 'c-1' },
      trustDomain: 'owner',
      agentId,
      occurredAt: baseNow + 3_000,
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    const immediateBubbles = sentFrames.filter(
      (f): f is Extract<DeviceGatewayFrame, { type: 'companion_bubble' }> => f.type === 'companion_bubble',
    )
    assert.equal(immediateBubbles.length, 1)
    assert.equal(immediateBubbles[0]?.title, '紧急审批')

    // Return to normal -> flush 1 merged bubble containing both deferred notifications.
    runtime.deviceGateway.handleDeviceFrame('desk-w3', {
      type: 'companion_presence',
      focusState: 'normal',
      ts: baseNow + 10_000,
    }, baseNow + 10_000)
    await new Promise(resolve => setTimeout(resolve, 20))

    const allBubbles = sentFrames.filter(
      (f): f is Extract<DeviceGatewayFrame, { type: 'companion_bubble' }> => f.type === 'companion_bubble',
    )
    assert.equal(allBubbles.length, 2)
    assert.match(allBubbles[1]?.title ?? '', /2 条消息/)
    assert.match(allBubbles[1]?.message ?? '', /晚间简报/)
    assert.match(allBubbles[1]?.message ?? '', /目标进展/)
  } finally {
    await runtime.close()
  }
})

test('Phase 9 console routes handle journal, vibe samples (flowing into persona prompt), open loops, and exclude shiloh_* tools in public', async t => {
  const dir = await tempDir(t)
  const frontendDir = join(dir, 'frontend')
  await mkdir(frontendDir)
  await writeFile(join(frontendDir, 'index.html'), '<!doctype html><title>Shiloh</title>')
  const capturedSystems: string[] = []
  const exposedPublicTools: string[][] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir: dir,
    agentId,
    ownerUserId,
    now: () => baseNow,
    personaCatalog: {
      listPersonas: () => [{ id: 'default', name: '希洛' }],
      resolvePersonaById: id => id === 'default'
        ? { id: 'default', persona: { name: '希洛', identity: '贴心可爱的希洛' } }
        : null,
    },
    resolveChatBackend: () => ({ apiUrl: 'https://llm.example/v1', apiKey: 'test-key', model: 'test-model' }),
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        stream?: boolean
        messages?: Array<{ role: string; content: string }>
        tools?: Array<{ function: { name: string } }>
      }
      if (!body.stream) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ entry: '今天聊得很开心，记下了好几件事。', mood: 'warm' }) }, finish_reason: 'stop' }],
        })
      }
      const sys = body.messages?.filter(m => m.role === 'system').map(m => m.content).join('\n') ?? ''
      capturedSystems.push(sys)
      exposedPublicTools.push((body.tools ?? []).map(tool => tool.function.name))
      return sseReply('收到啦！')
    },
  })
  const authority = new AbortController()
  const server = createStandaloneAgentConsole({
    frontendDir,
    port: 0,
    services: runtime.services,
    auth: ownerAuth(),
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    bindings: { list: () => [], resolve: () => undefined },
    allowsResponse: () => true,
  })
  try {
    const addr = await server.listen()
    const base = `http://${addr.address}:${addr.port}/api/jarvis`
    const api = async <T = unknown>(method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, {
        method,
        headers: {
          'x-console-token': ownerToken,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return { status: res.status, value: await res.json() as T }
    }

    // Seed message evidence + open loop for journal & openLoops routes.
    await runtime.storage.working.appendMessage({
      scope: ownerScope, senderId: ownerUserId, senderName: 'Owner', role: 'user', text: '今天把第三期联调跑通啦', createdAt: baseNow,
    })
    await runtime.storage.living!.createOpenLoop({
      agentId, scope: ownerScope, subjectId: ownerUserId, topic: '部署检查',
      followUpAfter: baseNow + 3_600_000, expiresAt: baseNow + 86_400_000, now: baseNow,
    })

    // Journal generate & read
    const generated = await api<{ ok: boolean; entry: ShilohJournalEntry }>('POST', '/journal/generate', { force: true })
    assert.equal(generated.status, 200)
    assert.equal(generated.value.ok, true)
    assert.match(generated.value.entry.entryText, /今天聊得很开心/)
    const journalList = await api<{ entries: ShilohJournalEntry[] }>('GET', '/journal?limit=5')
    assert.equal(journalList.status, 200)
    assert.equal(journalList.value.entries.length, 1)

    // Open loops read
    const loopsRes = await api<{ openLoops: OpenLoopRecord[] }>('GET', '/open-loops?status=open&limit=10')
    assert.equal(loopsRes.status, 200)
    assert.equal(loopsRes.value.openLoops[0]?.topic, '部署检查')

    // Vibe sample save -> flows immediately into persona prompt!
    const savedVibe = await api<{ ok: boolean; sample: VibeFeedbackSample }>('POST', '/vibe-samples', {
      personaId: 'default',
      scopeKind: 'any',
      scenarioTag: '打招呼',
      badExample: '您好，请问有什么可以帮您？',
      preferredExample: '嗨，刚忙完呀，找我有啥事？',
    })
    assert.equal(savedVibe.status, 200)
    assert.equal(savedVibe.value.ok, true)

    const vibeList = await api<{ samples: VibeFeedbackSample[] }>('GET', '/vibe-samples?enabledOnly=true')
    assert.equal(vibeList.status, 200)
    assert.equal(vibeList.value.samples.length, 1)

    await runtime.kernel.runTurn({
      turnId: 'w3-vibe-turn',
      platform: 'web',
      scope: ownerScope,
      senderId: ownerUserId,
      senderName: 'Owner',
      text: '在吗',
      directlyAddressed: true,
      occurredAt: baseNow + 10_000,
    })
    assert.match(capturedSystems[0] ?? '', /嗨，刚忙完呀，找我有啥事？/)

    // Delete vibe sample
    const deleted = await api<{ ok: boolean }>('DELETE', `/vibe-samples/${savedVibe.value.sample.id}`)
    assert.equal(deleted.status, 200)
    const afterDelete = await api<{ samples: VibeFeedbackSample[] }>('GET', '/vibe-samples')
    assert.equal(afterDelete.value.samples.length, 0)

    // Public trust domain NEVER receives any shiloh_* owner tools!
    exposedPublicTools.length = 0
    await runtime.kernel.runTurn({
      turnId: 'w3-public-tools',
      platform: 'qq',
      scope: publicScope,
      senderId: 'stranger-1',
      senderName: 'Stranger',
      text: '查一下群摘要和日记',
      directlyAddressed: true,
      occurredAt: baseNow + 20_000,
    })
    assert.ok(exposedPublicTools.length > 0)
    for (const tools of exposedPublicTools) {
      assert.ok(tools.every(name => !name.startsWith('shiloh_')), `public turn leaked shiloh_* tool: ${tools.join(',')}`)
    }
  } finally {
    authority.abort()
    await runtime.close()
    await server.close()
  }
})

test('QQ ingress forwards reply options, micro-interactions, and routes nudges cleanly', async () => {
  const seen: string[] = []
  const router: QqKernelRouterPort = {
    async handleIncomingMessage(input) {
      await input.sendReply('hi', {})
      await input.sendReaction?.('m-1', '128516')
      await input.sendPoke?.('u-1')
      await input.sendSticker?.('开心')
      return { handled: true, replied: true, reason: 'ok' }
    },
    async handleIncomingNudge(input) {
      await input.sendReply('别戳啦~')
      await input.sendPoke?.(input.senderId)
      return { handled: true, replied: true, pokedBack: true, reason: 'nudge_ok' }
    },
    getStats: () => ({ ownerTurns: 0, groupTurns: 0, ambientRecorded: 0, approvalsHandled: 0, bypassedAdminCommands: 0 }),
  }
  const adapter = { id: 'qq-1', account: { platform: 'qq', namespace: 'global', id: 'bot-1' } } as const
  const signal = new AbortController().signal

  await routeStandaloneQqMessage({
    kind: 'message',
    message: {
      version: 1,
      conversation: { account: adapter.account, kind: 'group', id: 'g-1' },
      sender: { platform: 'qq', namespace: 'global', id: 'u-1' },
      senderName: 'Alice',
      messageId: 'm-1',
      occurredAt: baseNow,
      text: 'hi',
      parts: [{ kind: 'text', text: 'hi' }],
      mentions: [],
      directedToAccount: true,
    },
  }, {
    adapter,
    settings: DEFAULT_QQ_KERNEL_SETTINGS,
    ownerId: ownerUserId,
    router,
    signal,
    accept: async () => {},
    isExclusiveDeterministicCommand: () => false,
    allowsKernelIncoming: () => true,
    handleGovernance: async () => false,
    allowsSecretText: () => true,
    sendReply: async (_text, _sig, opts) => { seen.push(`reply:${String(opts?.replyToMessageId)}`) },
    sendReaction: async (id, emoji) => { seen.push(`react:${id}:${emoji}`); return true },
    sendPoke: async uid => { seen.push(`poke:${uid}`); return true },
    sendSticker: async cue => { seen.push(`sticker:${cue}`); return true },
    mirrorOwnerMessage: () => {},
  })

  const handledNudge = await routeStandaloneQqNudge({
    kind: 'nudge',
    target: { account: adapter.account, kind: 'group', id: 'g-1' },
    sender: { platform: 'qq', namespace: 'global', id: 'u-2' },
    senderName: 'Bob',
    occurredAt: baseNow,
  }, {
    adapter,
    settings: DEFAULT_QQ_KERNEL_SETTINGS,
    ownerId: ownerUserId,
    router,
    signal,
    allowsKernelNudge: () => true,
    sendReply: async text => { seen.push(`nudge-reply:${text}`) },
    sendPoke: async uid => { seen.push(`nudge-poke:${uid}`); return true },
  })

  assert.equal(handledNudge, true)
  assert.deepEqual(seen, [
    'reply:undefined',
    'react:m-1:128516',
    'poke:u-1',
    'sticker:开心',
    'nudge-reply:别戳啦~',
    'nudge-poke:u-2',
  ])
})
