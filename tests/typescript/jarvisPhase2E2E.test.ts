import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildDeviceKernelToolName,
  createAgentKernel,
  createCapabilityExtensionRegistry,
  createDefaultActionRiskPolicy,
  createDeviceNodeGateway,
  createGroupCulturePersonaExtension,
  createLifeInterestsPersonaExtension,
  createMoodPersonaExtension,
  createPersonaExtensionPipeline,
  createQzonePersonaExtension,
  createRhythmPersonaExtension,
  mountQqVerticalExtensions,
  normalizeGenericLifeInterests,
  type DeviceGatewayFrame,
  type KernelModelRequest,
  type KernelStreamEvent,
  type ModelStreamChunk,
  type StreamingModelProvider,
  type UnifiedScopeKey,
} from '../../apps/server/core/index.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'shiloh-jarvis'
const ownerUserId = 'owner-001'
const ownerWebScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web-session' }
const publicGroupScope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'qq-group-88' }

test('Phase 2 E2E: Owner Task-First suppresses all persona extensions, runs L0 NAS read auto, gates L2 restart without touching other due jobs, and isolates Public QQ casual chat', async t => {
  let nowMs = 1_700_000_000_000 // UTC 22:13 -> UTC+8 06:13 (inside 23:00-07:00 sleep window)
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: nowMs })
  t.after(async () => { await storage.close() })

  // Seed Owner private memory + Public group memory
  await storage.longTerm.upsertEntry({
    id: 'owner-secret',
    scope: ownerWebScope,
    kind: 'preference',
    subjectId: ownerUserId,
    content: '主人 NAS 备份密码提示：放在书房保险箱',
    epistemic: 'confirmed',
    portable: true,
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerWebScope), occurredAt: nowMs },
    now: nowMs,
  })
  await storage.longTerm.upsertEntry({
    id: 'public-group-fact',
    scope: publicGroupScope,
    kind: 'knowledge',
    content: '本群每周五晚上一起联机打游戏',
    epistemic: 'reported',
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(publicGroupScope), occurredAt: nowMs },
    now: nowMs,
  })

  // Seed an UNRELATED earlier due commitment to prove approvePendingAction never touches its attempts!
  await storage.commitments.create({
    id: 'unrelated-earlier-job',
    agentId,
    trustDomain: 'owner',
    target: ownerWebScope,
    createdBy: ownerUserId,
    kind: 'reminder',
    riskTier: 'L1_SAFE_WRITE',
    title: '早间日程提醒',
    payloadJson: '{"text":"开晨会"}',
    scheduleAt: nowMs - 10_000,
    now: nowMs - 10_000,
  })

  // 1. Mount all 5 Persona Extensions (active high mood, sleep window, generic life interests, group memes, QQ Qzone)
  const interests = normalizeGenericLifeInterests([
    { id: 'gh-1', kind: 'github', title: 'shiloh-core', sourceId: 'shiloh-core', sourceUrl: 'https://github.com/example/shiloh-core', notes: ['刚完成 Phase 2 流式内核'] },
  ])
  const personaPipeline = createPersonaExtensionPipeline({
    initialExtensions: [
      createMoodPersonaExtension({ getMood: () => ({ axes: { joy: 9, anger: 1, sorrow: 1, fear: 1 }, updatedAt: nowMs }) }),
      createRhythmPersonaExtension({ getRhythm: () => ({ sleepFrom: 23, sleepTo: 7 }), timezoneOffsetHours: 8 }),
      createLifeInterestsPersonaExtension({ getInterests: () => interests }),
      createGroupCulturePersonaExtension({ getGroupMemes: () => ['草生', '启动！'] }),
      createQzonePersonaExtension({ getSocialSummary: () => '刚发了一条空间动态：夜宵吃了烤串' }),
    ],
  })

  // 2. Mount QQ Vertical Extensions cleanly outside Core
  const registry = createCapabilityExtensionRegistry()
  mountQqVerticalExtensions(registry, {
    'qq-dice': [{
      name: 'roll_dice',
      description: 'Roll RPG dice',
      parameters: { type: 'object', properties: { expr: { type: 'string' } } },
      riskTier: 'L1_SAFE_WRITE',
      execute: async () => ({ status: 'succeeded', content: '1d100 = 42' }),
    }],
    'qq-group-admin': [{
      name: 'mute_member',
      description: 'Mute QQ group member',
      parameters: { type: 'object', properties: { userId: { type: 'string' } } },
      riskTier: 'L2_CONFIRM_REQUIRED',
      execute: async () => ({ status: 'succeeded', content: 'muted' }),
    }],
  })

  // 3. Pair and connect an Owner NAS device node over DeviceNodeGateway
  const riskPolicy = createDefaultActionRiskPolicy()
  const gateway = createDeviceNodeGateway({ riskPolicy, now: () => nowMs })
  const ticket = gateway.issuePairingTicket({
    deviceId: 'nas-home',
    name: 'Home NAS',
    platform: 'nas',
    ownerUserId,
    now: nowMs,
  })
  const deviceInvocations: { toolName: string; args: string }[] = []
  const nasTransport = {
    send(frame: DeviceGatewayFrame) {
      if (frame.type === 'invoke_tool') {
        deviceInvocations.push({ toolName: frame.toolName, args: frame.argumentsJson })
        const content = frame.toolName === 'disk_usage' ? 'Disk /data: 62% used (3.1TB free)' : 'Container jellyfin restarted'
        gateway.handleDeviceFrame('nas-home', {
          type: 'tool_result',
          requestId: frame.requestId,
          status: 'succeeded',
          content,
        }, nowMs)
      }
    },
    close() {},
  }
  const auth = await gateway.authenticateConnection({
    type: 'auth_hello',
    deviceId: 'nas-home',
    token: ticket.token,
    version: '1.0.0',
    capabilities: [
      {
        name: 'disk_usage',
        description: 'Check NAS disk space',
        parameters: { type: 'object', properties: {} },
        declaredRiskTier: 'L0_READ',
        readOnly: true,
      },
      {
        name: 'restart_docker',
        description: 'Restart a Docker container on NAS',
        parameters: { type: 'object', properties: { container: { type: 'string' } } },
        declaredRiskTier: 'L2_CONFIRM_REQUIRED',
      },
    ],
  }, nasTransport, nowMs)
  assert.equal(auth.ok, true)

  const diskToolName = buildDeviceKernelToolName('nas-home', 'disk_usage')
  const restartToolName = buildDeviceKernelToolName('nas-home', 'restart_docker')

  // 4. Scripted streaming model provider recording every prompt & tool surface seen
  const recordedRequests: KernelModelRequest[] = []
  const scriptedTurns: (() => AsyncIterable<ModelStreamChunk>)[] = [
    // Turn 1 Round 1: Owner asks disk usage -> model calls L0 disk_usage
    async function* () {
      yield { type: 'tool_call_delta', index: 0, id: 'call-disk', name: diskToolName, argumentsDelta: '{}' }
      yield { type: 'done', finishReason: 'tool_calls' }
    },
    // Turn 1 Round 2: Model streams final answer using NAS tool output
    async function* () {
      yield { type: 'text_delta', delta: 'NAS 磁盘目前使用 62%，剩余 3.1TB。' }
      yield { type: 'done', finishReason: 'stop' }
    },
    // Turn 2 Round 1: Owner asks to restart jellyfin -> model calls L2 restart_docker
    async function* () {
      yield { type: 'tool_call_delta', index: 0, id: 'call-restart', name: restartToolName, argumentsDelta: '{"container":"jellyfin"}' }
      yield { type: 'done', finishReason: 'tool_calls' }
    },
    // Turn 2 Round 2: Model informs Owner approval is needed
    async function* () {
      yield { type: 'text_delta', delta: '重启 jellyfin 容器属于高危操作，请确认批准后我再执行。' }
      yield { type: 'done', finishReason: 'stop' }
    },
    // Turn 3 Round 1: Public QQ casual chat
    async function* () {
      yield { type: 'text_delta', delta: '今晚也挺热闹的呀～' }
      yield { type: 'done', finishReason: 'stop' }
    },
  ]

  const modelProvider: StreamingModelProvider = {
    streamCompletion(request) {
      recordedRequests.push(request)
      const next = scriptedTurns.shift()
      assert.ok(next, 'Unexpected extra model call')
      return next()
    },
  }

  const kernel = createAgentKernel({
    storage,
    modelProvider,
    defaultModel: 'test-jarvis-model',
    baseSystemPrompt: '你是Hespera。',
    personaPipeline,
    riskPolicy,
    now: () => nowMs,
    toolResolver({ platform, scope }) {
      const extTools = registry.resolveTools({ platform, scope }).tools
      const deviceTools = scope.trustDomain === 'owner'
        ? gateway.projectKernelTools({ ownerUserId, now: () => nowMs })
        : []
      return [...extTools, ...deviceTools]
    },
  })

  // === Scenario A: Owner Web Device Query (L0 auto-exec + Task-First suppresses all 5 persona extensions + zero QQ tools) ===
  const events1: KernelStreamEvent[] = []
  const res1 = await kernel.runTurn({
    turnId: 'turn-owner-disk',
    platform: 'web',
    scope: ownerWebScope,
    senderId: ownerUserId,
    senderName: 'Owner',
    text: '查一下 NAS 磁盘空间',
    directlyAddressed: true,
    occurredAt: nowMs,
  }, e => events1.push(e))

  assert.equal(res1.status, 'completed')
  assert.equal(res1.classification.mode, 'owner_direct')
  assert.equal(res1.classification.taskFirst, true)
  assert.deepEqual(res1.activePersonaExtensions, [])
  assert.equal(res1.suppressedPersonaExtensions.length, 5)
  assert.equal(res1.toolCallsExecuted, 1)
  assert.equal(res1.replyText, 'NAS 磁盘目前使用 62%，剩余 3.1TB。')
  assert.equal(deviceInvocations.length, 1)
  assert.equal(deviceInvocations[0]?.toolName, 'disk_usage')
  // Web Owner turn MUST NOT expose QQ dice/group-admin tools!
  const webToolNames = (recordedRequests[0]?.tools ?? []).map(t => t.function.name)
  assert.ok(webToolNames.includes(diskToolName))
  assert.ok(webToolNames.includes(restartToolName))
  assert.ok(!webToolNames.includes('roll_dice'))
  assert.ok(!webToolNames.includes('mute_member'))

  // === Scenario B: Owner L2 Device Control gated -> Approve executes ONLY that commitment ===
  nowMs += 1_000
  const res2 = await kernel.runTurn({
    turnId: 'turn-owner-restart',
    platform: 'web',
    scope: ownerWebScope,
    senderId: ownerUserId,
    senderName: 'Owner',
    text: '重启容器 jellyfin',
    directlyAddressed: true,
    occurredAt: nowMs,
  })
  assert.equal(res2.status, 'awaiting_approval')
  assert.equal(res2.pendingApprovals.length, 1)
  assert.equal(deviceInvocations.length, 1) // NOT executed before approval!

  const commitmentId = res2.pendingApprovals[0]!.commitmentId
  nowMs += 1_000
  const approved = await kernel.approvePendingAction(commitmentId, { approvedBy: ownerUserId, now: nowMs })
  assert.equal(approved.status, 'executed')
  assert.equal(approved.output, 'Container jellyfin restarted')
  assert.equal(deviceInvocations.length, 2)
  assert.equal(deviceInvocations[1]?.toolName, 'restart_docker')
  // Verify unrelated earlier due commitment was NEVER touched!
  const earlierJob = await storage.commitments.get('unrelated-earlier-job')
  assert.equal(earlierJob?.status, 'pending')
  assert.equal(earlierJob?.attempts, 0)

  // === Scenario C: Public QQ Casual Chat preserves full soul AND quarantines Owner secrets & NAS device tools ===
  nowMs += 1_000
  const res3 = await kernel.runTurn({
    turnId: 'turn-public-casual',
    platform: 'qq',
    scope: publicGroupScope,
    senderId: 'member-7',
    senderName: 'Bob',
    text: 'Hespera晚上好呀，今天群里挺热闹',
    directlyAddressed: true,
    occurredAt: nowMs,
  })
  assert.equal(res3.status, 'completed')
  assert.equal(res3.classification.mode, 'public_addressed')
  assert.equal(res3.classification.taskFirst, false)
  assert.deepEqual(res3.activePersonaExtensions, ['mood', 'rhythm', 'life_interests', 'group_culture', 'qzone'])
  assert.deepEqual(res3.suppressedPersonaExtensions, [])

  const publicRequest = recordedRequests[4]!
  const publicSystemPrompt = publicRequest.messages[0]?.content ?? ''
  const publicToolNames = (publicRequest.tools ?? []).map(t => t.function.name)
  // Full soul present on casual QQ chat:
  assert.match(publicSystemPrompt, /心情轻快/u)
  assert.match(publicSystemPrompt, /深夜时段/u)
  assert.match(publicSystemPrompt, /shiloh-core/u)
  assert.match(publicSystemPrompt, /草生/u)
  assert.match(publicSystemPrompt, /QQ 空间近况/u)
  // Strict Owner quarantine:
  assert.doesNotMatch(publicSystemPrompt, /书房保险箱/u)
  assert.ok(publicToolNames.includes('roll_dice'))
  assert.ok(!publicToolNames.includes('mute_member')) // opt-in disabled by default
  assert.ok(!publicToolNames.includes(diskToolName)) // ZERO device tools in Public!
  assert.ok(!publicToolNames.includes(restartToolName))
})
