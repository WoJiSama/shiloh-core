import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type {
  KernelModelRequest, KernelToolDefinition, KernelTurnFailure, KernelTurnInput, KernelTurnTrace, ModelStreamChunk,
} from '../../packages/plugin-sdk/contracts/agentKernel.js'
import { createKernelTurnTraceStore } from '../../apps/server/core/index.js'
import { sanitizeFinalReplyText } from '../../packages/plugin-sdk/modules/conversation/domain/replySanitizer.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { runV2AgentEvaluation } from '../../apps/server/modules/kernel/infrastructure/v2AgentEvaluation.js'
import { createAgentSecretTextCheck } from '../../plugins/channel-qq/modules/messaging/infrastructure/agentSecretText.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'wp6'
const ownerUserId = 'wp6-owner'
const ownerScope = { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:default' } as const
const groupScope = { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'wp6-group' } as const
const ownerScopeKey = serializeUnifiedScopeKey(ownerScope)
const groupScopeKey = serializeUnifiedScopeKey(groupScope)
const at = Date.UTC(2026, 11, 6, 12)
const hostCredential = 'fixture%private/credential'
const shapedCredential = 'sk-ExampleCredential0123456789'
const allowsText = createAgentSecretTextCheck([hostCredential])

function ownerTurn(turnId: string, text = 'Check the orchard irrigation'): KernelTurnInput {
  return { turnId, text, platform: 'web', scope: ownerScope, senderId: ownerUserId, senderName: 'Owner',
    directlyAddressed: true, occurredAt: at, forcedIntent: 'explicit_task' }
}

function toolCall(name: string, index: number): ModelStreamChunk {
  return { type: 'tool_call_delta', index, id: `call-${index}`, name, argumentsDelta: '{"input":"private tool arguments"}' }
}

async function fixtureDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'shiloh-wp6-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('kernel traces capture sanitized recall, usage, approval IDs and measured tool outcomes', async t => {
  const storage = createSqliteUnifiedStorage({ now: at })
  t.after(() => storage.close())
  const memory = 'Orchard irrigation is scheduled for Saturday.'
  const privateOutput = 'Full inspection details must stay out of traces.'
  const input = ownerTurn('structured-trace')
  await storage.longTerm.upsertEntry({ id: 'irrigation', scope: ownerScope, content: memory, kind: 'knowledge', epistemic: 'reported',
    now: at - 1, provenance: { sourceScopeKey: ownerScopeKey, occurredAt: at - 1 },
    embedding: [1, 0], embeddingModel: 'fixture-embedding' })
  const hits = await storage.longTerm.hybridSearch({ viewerScope: ownerScope, queryText: input.text, queryEmbedding: [1, 0],
    embeddingModel: 'fixture-embedding', now: at, touchAccess: false })
  assert.equal(hits.length, 1)
  assert.ok(hits[0]!.bm25Score > 0 && hits[0]!.rrfScore > 0)

  let clock = at
  let modelRounds = 0
  let actionExecutions = 0
  const tools: KernelToolDefinition[] = [
    {
      name: 'read_inspection', description: 'Read inspection', parameters: {}, riskTier: 'L0_READ', readOnly: true,
      async execute() { clock += 7; return { status: 'succeeded', content: privateOutput } },
    },
    {
      name: 'mark_inspection', description: 'Mark inspection', parameters: {}, riskTier: 'L1_SAFE_WRITE',
      async execute() { clock += 9; return { status: 'unknown', content: 'Acknowledgement was lost. '.repeat(12) } },
    },
    {
      name: 'read_unavailable', description: 'Read the unavailable service', parameters: {}, riskTier: 'L0_READ', readOnly: true,
      async execute() { clock += 4; throw new Error(`Unexpected response ${encodeURIComponent(hostCredential)}`) },
    },
    {
      name: 'approve_inspection', description: 'Apply inspection', parameters: {}, riskTier: 'L2_CONFIRM_REQUIRED',
      async execute() { actionExecutions++; return { status: 'succeeded', content: 'Applied' } },
    },
  ]
  const traces: KernelTurnTrace[] = []
  const failures: KernelTurnFailure[] = []
  const kernel = createAgentKernel({ storage, now: () => clock, defaultModel: 'offline-model', baseSystemPrompt: 'Shiloh',
    allowsOutputText: allowsText, sanitizeOutput: sanitizeFinalReplyText, toolResolver: () => tools,
    embeddingPort: { configured: true, async embed() { return { vector: [1, 0], model: 'fixture-embedding' } } },
    personaPipeline: {
      register() {}, unregister: () => false, listExtensions: () => [],
      async compose() {
        return { applied: [{ extensionId: 'identity', kind: 'custom', content: 'Stable persona', priority: 100 }],
          suppressedIds: ['rhythm'], promptBlock: 'Persona', audit: [] }
      },
    },
    async onTurnTrace(trace) { traces.push(trace); throw new Error('Observer rejected after receiving trace') },
    onTurnFailure(failure) { failures.push(failure) },
    modelProvider: {
      async *streamCompletion() {
        if (++modelRounds === 1) {
          clock += 6
          yield { type: 'usage', usage: { inputTokens: 120, cachedTokens: 45, outputTokens: 10 } }
          yield* tools.map(({ name }, index) => toolCall(name, index))
        } else {
          clock += 13
          yield { type: 'usage', usage: { inputTokens: 80, cachedTokens: 35, outputTokens: 5 } }
          yield { type: 'text_delta', delta: 'Waiting for approval.' }
        }
      },
    },
  })

  const result = await kernel.runTurn(input)
  assert.equal(result.status, 'awaiting_approval')
  assert.equal(actionExecutions, 0)
  assert.equal(traces.length, 1)
  const [trace] = traces
  assert.ok(trace)
  assert.deepEqual(trace.recalledMemories, hits.map(({ entry, rrfScore, vectorScore, bm25Score }) => ({
    id: entry.id, rrfScore, vectorScore, bm25Score,
  })))
  assert.deepEqual(trace.toolCalls.map(({ name, riskTier, status, durationMs }) => ({ name, riskTier, status, durationMs })), [
    { name: 'read_inspection', riskTier: 'L0_READ', status: 'succeeded', durationMs: 7 },
    { name: 'mark_inspection', riskTier: 'L1_SAFE_WRITE', status: 'unknown', durationMs: 9 },
    { name: 'read_unavailable', riskTier: 'L0_READ', status: 'failed', durationMs: 4 },
    { name: 'approve_inspection', riskTier: 'L2_CONFIRM_REQUIRED', status: 'awaiting_approval', durationMs: 0 },
  ])
  assert.equal(trace.toolCalls[0]?.errorSummary, undefined)
  const unknownSummary = trace.toolCalls[1]?.errorSummary
  assert.ok(unknownSummary && unknownSummary.startsWith('Acknowledgement was lost.'))
  assert.ok(unknownSummary.length <= 160)
  assert.equal(trace.toolCalls[2]?.errorSummary, '[内容包含敏感凭据，已拦截]')
  assert.deepEqual(trace.pendingApprovalIds, result.pendingApprovals.map(({ commitmentId }) => commitmentId))
  assert.deepEqual(trace.usage, { inputTokens: 200, cachedTokens: 80, outputTokens: 15 })
  assert.deepEqual(trace.activePersonaExtensions, ['identity'])
  assert.deepEqual(trace.suppressedPersonaExtensions, ['rhythm'])
  assert.equal(trace.startedAt, at)
  assert.equal(trace.completedAt, at + 39)
  assert.equal(trace.durationMs, 39)
  assert.equal(trace.scopeKey, ownerScopeKey)
  assert.equal(trace.mode, 'owner_direct')
  assert.equal(trace.intent, 'explicit_task')
  assert.equal(trace.taskFirst, true)
  assert.equal(trace.status, result.status)
  assert.equal(trace.rounds, 2)
  assert.equal(trace.toolCallsExecuted, 3)
  assert.deepEqual(failures[0]?.failedTools, ['mark_inspection', 'read_unavailable'])
  const raw = JSON.stringify(trace)
  assert.ok(![memory, privateOutput, 'private tool arguments', hostCredential, encodeURIComponent(hostCredential)].some(value => raw.includes(value)))
})

test('kernel traces screen skip and failure reasons and report cancellation', async t => {
  const storage = createSqliteUnifiedStorage({ now: at })
  t.after(() => storage.close())
  const traces: KernelTurnTrace[] = []
  const kernel = createAgentKernel({ storage, now: () => at, defaultModel: 'offline-model', baseSystemPrompt: 'Shiloh',
    async participationPreCheck() { return { shouldRespond: false, reason: `Skip ${hostCredential}` } },
    modelProvider: { async *streamCompletion() { throw new Error(`Backend unavailable. API key: ${shapedCredential}`) } },
    allowsOutputText: allowsText,
    onTurnTrace(trace) { traces.push(trace); throw new Error('Synchronous observer failure') },
  })
  const skipped = await kernel.runTurn({ ...ownerTurn('skip'), scope: groupScope, platform: 'qq', directlyAddressed: false })
  assert.equal(skipped.status, 'skipped')
  assert.equal(traces[0]?.skipReason, '[内容包含敏感凭据，已拦截]')
  assert.equal(traces[0]?.rounds, 0)

  assert.equal((await kernel.runTurn(ownerTurn('failure'))).status, 'failed')
  assert.equal(traces[1]?.errorCode, 'turn_failed')
  assert.ok(traces[1]?.errorSummary && !traces[1].errorSummary.includes(shapedCredential))

  const aborted = await kernel.runTurn({ ...ownerTurn('aborted'), signal: AbortSignal.abort() })
  assert.equal(aborted.status, 'aborted')
  assert.equal(traces[2]?.status, 'aborted')
  assert.equal(traces[2]?.rounds, 0)
  assert.equal(traces.length, 3)
})

function makeTrace(turnId: string, completedAt: number, durationMs: number, fields: Partial<KernelTurnTrace> = {}): KernelTurnTrace {
  return { turnId, agentId, completedAt, durationMs, startedAt: completedAt - durationMs,
    scopeKey: ownerScopeKey, trustDomain: 'owner', mode: 'owner_direct', intent: 'explicit_task', platform: 'web',
    taskFirst: true, status: 'completed', rounds: 1, toolCallsExecuted: 0,
    recalledMemories: [], toolCalls: [], pendingApprovalIds: [], activePersonaExtensions: [], suppressedPersonaExtensions: [], ...fields }
}

test('atomic trace store retains newest turns, screens fields and aggregates persisted metrics', async t => {
  const filePath = join(await fixtureDirectory(t), 'kernel-turn-traces.json')
  const options = { filePath, maxEntries: 4, allowsText, now: () => at }
  const store = createKernelTurnTraceStore(options)
  const writer = createKernelTurnTraceStore(options)
  const firstTool = { name: 'lookup', riskTier: 'L0_READ', status: 'unknown', durationMs: 7,
    errorSummary: `API key: ${shapedCredential}`, argumentsJson: 'private persisted arguments', output: 'private persisted output' } as const
  const recalled = { id: 'memory-one', rrfScore: 0.02, vectorScore: 0.9, bm25Score: 0.1, content: 'private persisted memory' }

  // Two writers share a per-path queue. Entries can arrive in a different order from their completion times.
  const pending = [
    store.record(makeTrace('latest', at + 50, 40, { status: 'awaiting_approval', usage: { inputTokens: 80, cachedTokens: 60 },
      toolCalls: [{ name: 'lookup', riskTier: 'L2_CONFIRM_REQUIRED', status: 'awaiting_approval', durationMs: 0 }] })),
    writer.record(makeTrace('old', at + 10, 5, { status: 'aborted' })),
    store.record(makeTrace('tool-failures', at + 20, 10, { usage: { inputTokens: 20, cachedTokens: 10 }, recalledMemories: [recalled],
      toolCalls: [firstTool, { ...firstTool, status: 'failed', errorSummary: hostCredential },
        { name: 'ping', riskTier: 'L0_READ', status: 'failed', durationMs: 1 }] })),
    writer.record(makeTrace('model-failure', at + 30, 20, { agentId: 'other', scopeKey: 'other-scope', platform: 'qq',
      status: 'failed', errorCode: 'turn_failed', errorSummary: `Backend failed ${hostCredential}`, usage: { inputTokens: 40 } })),
    store.record(makeTrace('skip', at + 40, 30, { platform: 'qq', scopeKey: groupScopeKey, trustDomain: 'public', mode: 'public_ambient',
      status: 'skipped', skipReason: `Declined due to ${hostCredential}`, usage: { inputTokens: 60, cachedTokens: 20 } })),
  ]
  await store.waitForIdle?.()
  const reopened = createKernelTurnTraceStore(options)
  assert.deepEqual((await reopened.listTraces()).map(({ turnId }) => turnId), ['latest', 'skip', 'model-failure', 'tool-failures'])
  await Promise.all(pending)

  assert.deepEqual((await reopened.listTraces({ scopeKey: ownerScopeKey })).map(({ turnId }) => turnId), ['latest', 'tool-failures'])
  assert.deepEqual((await reopened.listTraces({ platform: 'qq' })).map(({ turnId }) => turnId), ['skip', 'model-failure'])
  assert.deepEqual((await reopened.listTraces({ platform: 'qq', status: 'skipped', sinceMs: at + 40 })).map(({ turnId }) => turnId), ['skip'])
  assert.deepEqual((await reopened.listTraces({ agentId, sinceMs: at + 20, limit: 1 })).map(({ turnId }) => turnId), ['latest'])
  assert.deepEqual(await reopened.listTraces({ status: 'skipped', sinceMs: at + 41 }), [])
  assert.deepEqual(await reopened.listRecentTurnFailures(at + 20), [
    { turnId: 'model-failure', platform: 'qq', errorCode: 'turn_failed', failedTools: [], occurredAt: at + 30 },
    { turnId: 'tool-failures', platform: 'web', failedTools: ['lookup', 'ping'], occurredAt: at + 20 },
  ])
  assert.deepEqual((await reopened.listRecentTurnFailures(at + 20, { agentId, limit: 1 })).map(({ turnId }) => turnId), ['tool-failures'])
  assert.deepEqual(await reopened.summarizeStats(), {
    totalTurns: 4, byStatus: { completed: 1, skipped: 1, awaiting_approval: 1, aborted: 0, failed: 1 },
    avgDurationMs: 25, p50DurationMs: 20, p95DurationMs: 40,
    totalInputTokens: 200, totalCachedTokens: 90, cacheHitRatio: 0.45,
    topFailedTools: [{ name: 'lookup', count: 2 }, { name: 'ping', count: 1 }],
  })
  const recent = await reopened.summarizeStats({ agentId, sinceMs: at + 40 })
  assert.equal(recent.totalTurns, 2)
  assert.equal(recent.p50DurationMs, 30)
  assert.equal(recent.p95DurationMs, 40)
  assert.equal((await reopened.summarizeStats({ agentId: 'absent' })).cacheHitRatio, 0)
  const raw = await readFile(filePath, 'utf8')
  assert.equal(JSON.parse(raw).schema, 1)
  assert.ok(![hostCredential, shapedCredential, firstTool.argumentsJson, firstTool.output, recalled.content].some(value => raw.includes(value)))
})

test('standalone runtime drains traces on close and reflection reads persisted failures after restart', async t => {
  const dataDir = await fixtureDirectory(t)
  const sampled: KernelTurnFailure[][] = []
  const open = () => createStandaloneJarvisRuntime({ dataDir, agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => ({ apiUrl: 'https://model.example.test/v1', model: 'offline-fixture', apiKey: hostCredential }),
    async fetch(_url, options) {
      const request = JSON.parse(String(options?.body)) as KernelModelRequest
      if (!request.stream) {
        const evidence = JSON.parse(request.messages[1]!.content!) as { failureSamples: { turnFailures: KernelTurnFailure[] } }
        sampled.push(evidence.failureSamples.turnFailures)
        return Response.json({ choices: [{ message: { content: '- 检查工具。\n- 核对回执。\n- 复查记忆。' } }] })
      }
      if (request.messages.at(-1)?.role === 'tool') return Response.json({ choices: [{ message: { content: 'Tool check finished.' } }] })
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'fixture-call', type: 'function',
        function: { name: 'jarvis_memory_remember', arguments: '{}' } }] } }] })
    },
  })
  const runtime = open()
  try {
    for (const turnId of ['one', 'two']) {
      assert.equal((await runtime.kernel.runTurn(ownerTurn(turnId))).status, 'completed')
    }
    await runtime.kernel.runTurn({ ...ownerTurn('foreign'), scope: { ...ownerScope, agentId: 'other-agent' } })
  } finally {
    await runtime.close()
  }

  const reopened = open()
  try {
    assert.deepEqual((await reopened.turnTraceStore.listTraces()).map(({ turnId }) => turnId), ['two', 'one'])
    const report = await reopened.reflectionService.runReflection('manual')
    assert.deepEqual(sampled, [[
      { turnId: 'one', platform: 'web', failedTools: ['jarvis_memory_remember'], occurredAt: at },
      { turnId: 'two', platform: 'web', failedTools: ['jarvis_memory_remember'], occurredAt: at },
    ]])
    assert.ok(report.suggestions.some(({ kind, title }) => kind === 'workflow_tip' && title.includes('jarvis_memory_remember')))
  } finally {
    await reopened.close()
  }
})

test('offline v2 evaluation passes all eight scenarios', async () => {
  const report = await runV2AgentEvaluation({ now: at })
  assert.equal(report.total, 8)
  assert.equal(report.passed, 8, JSON.stringify(report.scenarios.filter(scenario => !scenario.passed)))
  assert.equal(report.score, 1)
  assert.deepEqual(report.scenarios.map(({ id }) => id), [
    'trust_domain_isolation', 'l2_approval_feedback_and_resume', 'hybrid_memory_retrieval_quality',
    'group_privacy_consolidation_redaction', 'react_loop_resilience_and_kv_cache', 'core_tools_devices_and_discovery',
    'ambient_participation_and_silence', 'butler_autonomy_and_turn_traces',
  ])
})
