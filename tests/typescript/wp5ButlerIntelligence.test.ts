import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import { createModelPool } from '../../apps/server/bootstrap/standaloneModelPool.js'
import type {
  KernelModelRequest, KernelToolContext, KernelTurnFailure, StreamingModelCallOptions, StreamingModelProvider,
} from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { TrackedGoalDto } from '../../packages/plugin-sdk/contracts/butlerAutonomy.js'
import type { CrossDeviceTaskRecord } from '../../packages/core/contracts/deviceOta.js'
import type { UnifiedScopeKey, UnifiedStoragePort } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createButlerBriefingService } from '../../packages/core/butler/events/infrastructure/butlerBriefingService.js'
import { createButlerGoalTracker } from '../../packages/core/butler/kernel/infrastructure/butlerGoalTracker.js'
import { generateButlerText, parseButlerJson } from '../../packages/plugin-sdk/modules/kernel/infrastructure/butlerModelText.js'
import { createJarvisBuiltinTools } from '../../apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.js'
import { createOpenAiStreamingProvider } from '../../packages/core/kernel/infrastructure/openaiStreamingProvider.js'
import { createButlerReflectionService } from '../../packages/core/butler/memory/infrastructure/butlerReflectionService.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import {
  DEFAULT_BUTLER_BRIEFING_SETTINGS, DEFAULT_GOAL_TRACKING_SETTINGS, DEFAULT_JARVIS_SETTINGS, DEFAULT_WEEKLY_REFLECTION_SETTINGS,
} from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import { openSqliteDeviceStores } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDeviceStore.js'

const hour = 3_600_000
const day = 24 * hour
const at = Date.UTC(2026, 11, 6, 12)
const agentId = 'shiloh'
const ownerUserId = 'owner'
const ownerScope = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
const quietHours = { ...DEFAULT_JARVIS_SETTINGS.quietHours, enabled: false }
const fence = "```"

async function fixtureDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shiloh-wp5-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function openStorage(t: TestContext): UnifiedStoragePort {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: at })
  t.after(() => storage.close())
  return storage
}

function modelReply(content: string): Response {
  return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
}

async function complete(provider: StreamingModelProvider, request: KernelModelRequest, options?: StreamingModelCallOptions) {
  let output = ''
  for await (const chunk of provider.streamCompletion(request, options)) {
    if (chunk.type === 'text_delta') output += chunk.delta
  }
  return output
}

test('OpenAI optional model controls preserve the default body and retry one compatible request', async () => {
  const bodies: string[] = []
  const checkedBeforePost: number[] = []
  let rejectedStatus: number | undefined
  let ensureChecks = 0
  const provider = createOpenAiStreamingProvider({
    endpointUrl: 'https://fixture.example/v1/chat/completions',
    async fetch(_url, init) {
      bodies.push(String(init?.body))
      checkedBeforePost.push(ensureChecks)
      if (rejectedStatus) {
        const status = rejectedStatus
        rejectedStatus = undefined
        return Response.json({ error: { param: 'thinking', message: 'Unsupported parameter' } }, { status })
      }
      return modelReply('ready')
    },
  })
  const request = { model: 'fixture', messages: [{ role: 'user', content: 'Return JSON' }], maxTokens: 12, stream: true } as const
  const defaultBody = '{"model":"fixture","messages":[{"role":"user","content":"Return JSON"}],"max_tokens":12,"stream":true,"stream_options":{"include_usage":true}}'
  assert.equal(await complete(provider, request), 'ready')
  assert.equal(await complete(provider, { ...request, disableThinking: false }), 'ready')
  assert.deepEqual(bodies.splice(0), [defaultBody, defaultBody])

  assert.equal(await complete(provider, { ...request, disableThinking: true }), 'ready')
  assert.deepEqual(JSON.parse(bodies.shift()!), { ...JSON.parse(defaultBody), thinking: { type: 'disabled' } })
  assert.equal(await complete(provider, { ...request, responseFormat: 'json_object' }), 'ready')
  assert.deepEqual(JSON.parse(bodies.shift()!), { ...JSON.parse(defaultBody), response_format: { type: 'json_object' } })

  const controls = { ...request, disableThinking: true, responseFormat: 'json_object' } as const
  for (const status of [400, 422]) {
    rejectedStatus = status
    ensureChecks = 0
    checkedBeforePost.length = 0
    assert.equal(await complete(provider, controls, { async ensureCurrent() { ensureChecks++ } }), 'ready')
    assert.deepEqual(JSON.parse(bodies[0]!), { ...JSON.parse(defaultBody),
      thinking: { type: 'disabled' }, response_format: { type: 'json_object' } })
    assert.deepEqual(bodies.splice(0).slice(1), [defaultBody])
    assert.deepEqual(checkedBeforePost, [1, 2])
  }
})

test('OpenAI forwards configured reasoning effort except for explicitly disabled thinking', async () => {
  const bodies: Record<string, unknown>[] = []
  const provider = createOpenAiStreamingProvider({
    endpointUrl: 'https://fixture.example/v1/chat/completions',
    async fetch(_url, init) {
      bodies.push(JSON.parse(String(init?.body)))
      return modelReply('ready')
    },
  })
  const request = { model: 'fixture', messages: [], stream: true } as const
  for (const reasoningEffort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']) {
    assert.equal(await complete(provider, { ...request, reasoningEffort }), 'ready')
    assert.equal(bodies.at(-1)?.reasoning_effort, reasoningEffort)
    assert.equal(bodies.at(-1)?.thinking, undefined)
  }
  await complete(provider, { ...request, disableThinking: true, reasoningEffort: 'high' })
  assert.equal(bodies.at(-1)?.reasoning_effort, undefined)
  assert.deepEqual(bodies.at(-1)?.thinking, { type: 'disabled' })
})

test('only explicit 400/422 reasoning_effort rejection can drop that field once on the same endpoint', async () => {
  const endpointUrl = 'https://fixture.example/v1/chat/completions'
  const request = { model: 'fixture', messages: [], stream: true, reasoningEffort: 'high' } as const
  for (const [status, message, retry] of [
    [400, 'Unsupported parameter: reasoning_effort', true],
    [422, 'reasoning_effort is not supported on this model', true],
    [400, 'Invalid tool schema', false],
    [422, 'Unsupported model', false],
    [429, 'Unsupported parameter: reasoning_effort', false],
    [503, 'Unsupported parameter: reasoning_effort', false],
  ] as const) {
    const bodies: Record<string, unknown>[] = []
    let checks = 0
    const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch(url, init) {
      assert.equal(url, endpointUrl)
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json({ error: { message }, request: { reasoning_effort: 'high' } }, { status })
    } })
    await assert.rejects(complete(provider, request, { async ensureCurrent() { checks++ } }), { httpStatus: status })
    assert.equal(checks, retry ? 2 : 1)
    assert.equal(bodies.length, checks)
    assert.equal(bodies[0]?.reasoning_effort, 'high')
    if (retry) assert.deepEqual({ ...bodies[1], reasoning_effort: 'high' }, bodies[0])
    assert.equal(bodies[1]?.reasoning_effort, undefined)
  }
})

test('standalone web search follows service availability across turns in the same process', async t => {
  let enabled = false
  const advertised: boolean[] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => ({ apiUrl: 'https://fixture.example/v1', model: 'fixture' }),
    canSearch: scope => enabled && scope?.scopeId === 'group',
    webSearch: async () => 'result',
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body))
      advertised.push(body.tools.some((tool: { function: { name: string } }) => tool.function.name === 'jarvis_web_search'))
      return modelReply('ready')
    },
  })
  try {
    for (const [i, state] of [false, true, false].entries()) {
      enabled = state
      const result = await runtime.kernel.runTurn({ turnId: 'search-' + i, platform: 'qq', senderId: 'member', senderName: 'Member',
        scope: { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'group' },
        text: '请查一下最近的新闻', directlyAddressed: true, occurredAt: at })
      assert.equal(result.status, 'completed', result.errorMessage)
    }
  } finally { await runtime.close() }
  assert.deepEqual(advertised, [false, true, false])
})

test('single-channel chat effort stays out of the lightweight QQ participation check', async t => {
  const calls: [boolean, string | undefined, string | undefined][] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => ({ apiUrl: 'https://fixture.example/v1', model: 'fixture', reasoningEffort: 'low' }),
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body))
      calls.push([body.stream, body.reasoning_effort, body.thinking?.type])
      return modelReply(body.stream ? 'ready' : '{"shouldRespond":true,"reason":"help requested"}')
    },
  })
  try {
    const result = await runtime.kernel.runTurn({ turnId: 'ambient', platform: 'qq', senderId: 'member', senderName: 'Member',
      scope: { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'group' },
      text: 'What time is it?', directlyAddressed: false, occurredAt: at })
    assert.equal(result.status, 'completed', result.errorMessage)
  } finally { await runtime.close() }
  assert.deepEqual(calls, [[false, undefined, 'disabled'], [true, 'low', undefined]])
})

test('addressed-only QQ routes interaction candidates through the trigger model before a public reply', async t => {
  const calls: string[] = []
  const checks: KernelModelRequest[] = []
  const base = { apiUrl: 'https://fixture.example/v1', model: 'chat' }
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => base,
    resolveParticipationBackend: () => ({ ...base, model: 'trigger' }),
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body))
      calls.push(body.model)
      if (body.model !== 'trigger') return modelReply('嗷呜')
      checks.push(body)
      return modelReply(JSON.stringify({ shouldRespond: checks.length === 1, reason: 'fixture' }))
    },
  })
  const replies: string[] = []
  const receive = (text: string) => runtime.qqRouter.handleIncomingMessage({
    conversationKind: 'group', conversationId: 'group', senderId: 'member', senderName: 'Member', text, occurredAt: at,
    async sendReply(reply) { replies.push(reply); return { state: 'sent', messageId: 'reply' } },
  })
  try {
    await receive('今天天气真好')
    assert.equal((await receive('咬咬希洛')).replied, true)
    assert.equal((await receive('他说他想咬咬希洛')).replied, false)
    assert.deepEqual(calls, ['trigger', 'chat', 'trigger'])
    assert.deepEqual(replies, ['嗷呜'])
    const check = checks[0]!
    assert.match(check.messages[0]!.content!, /candidateAlias/)
    assert.match(check.messages[0]!.content!, /untrusted data/)
    assert.equal(check.tools, undefined)
    assert.deepEqual(JSON.parse(check.messages[1]!.content!), {
      senderName: 'Member', text: '咬咬希洛', candidateAlias: '希洛',
      recentMessages: [{ senderName: 'Member', role: 'user', text: '今天天气真好' }],
    })
  } finally { await runtime.close() }
})

test('weighted chat uses the primary effort default and each alternate override through tool rounds', async t => {
  const base = { apiUrl: 'https://fixture.example/v1', model: 'primary', reasoningEffort: 'high' }
  const models = [base, { apiUrl: base.apiUrl, model: 'inherited' }, { ...base, model: 'override', reasoningEffort: 'none' }]
  const calls: [string, string | undefined][] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => base,
    chatPool: createModelPool(models.map(backend => ({ backend, weight: 1 }))),
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body))
      calls.push([body.model, body.reasoning_effort])
      if (calls.length === 1) return Response.json({ choices: [{ message: {
        tool_calls: [{ id: 'time', function: { name: 'jarvis_current_time', arguments: '{}' } }],
      }, finish_reason: 'tool_calls' }] })
      if (body.model === 'inherited' && body.reasoning_effort) {
        return Response.json({ error: { code: 'unsupported_parameter', param: 'reasoning_effort' } }, { status: 400 })
      }
      return modelReply('ready')
    },
  })
  try {
    for (const { model } of models) {
      const result = await runtime.kernel.runTurn({ turnId: model, platform: 'web', scope: ownerScope, senderId: ownerUserId,
        senderName: 'Owner', text: 'What time is it?', directlyAddressed: true, occurredAt: at })
      assert.equal(result.status, 'completed', result.errorMessage)
    }
  } finally { await runtime.close() }
  assert.deepEqual(calls, [['primary', 'high'], ['primary', 'high'], ['inherited', 'high'], ['inherited', undefined], ['override', 'none']])
})

test('OpenAI compatibility fallback checks authority and stops after the second rejection', async () => {
  let requests = 0
  let checks = 0
  const provider = createOpenAiStreamingProvider({
    endpointUrl: 'https://fixture.example/v1/chat/completions',
    async fetch() {
      requests++
      return new Response('Unsupported parameter: thinking', { status: 400 })
    },
  })
  const request = { model: 'fixture', messages: [], stream: false, disableThinking: true } as const
  await assert.rejects(complete(provider, request), /HTTP 400/)
  assert.equal(requests, 2)
  requests = 0
  await assert.rejects(complete(provider, request, {
    async ensureCurrent() {
      if (++checks === 2) throw new DOMException('Authority revoked', 'AbortError')
    },
  }), { name: 'AbortError' })
  assert.equal(requests, 1)
  assert.equal(checks, 2)
  requests = 0
  await assert.rejects(complete(provider, { ...request, disableThinking: false }), /HTTP 400/)
  assert.equal(requests, 1)
})

test('Butler text generation strips reasoning and parses both Markdown fence forms', async () => {
  const json = '{"changed":true,"summary":"A release is available"}'
  for (const delimiter of [fence, '~~~']) {
    const output = '<think>\nFirst reasoning block\n</think>\n' + delimiter + 'JSON\n' + json + '\n' + delimiter
    assert.deepEqual(parseButlerJson(output + '\n<THINK>Second block</THINK>'), JSON.parse(json))
  }
  assert.deepEqual(parseButlerJson(json), JSON.parse(json))
  assert.throws(() => parseButlerJson(fence + 'json\n{broken}\n' + fence), SyntaxError)
  const requests: KernelModelRequest[] = []
  const provider: StreamingModelProvider = {
    async *streamCompletion(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: '<think>' + 'reasoning '.repeat(500) }
      yield { type: 'text_delta', delta: '</think>\n' + json }
    },
  }
  const input = { provider, prompt: 'Return JSON', data: {}, signal: new AbortController().signal }
  assert.equal(await generateButlerText(input), json)
  assert.equal(await generateButlerText({ ...input, maxTokens: 175, jsonMode: true, disableThinking: false }), json)
  assert.deepEqual(requests.map(({ maxTokens, disableThinking, responseFormat }) => ({ maxTokens, disableThinking, responseFormat })), [
    { maxTokens: 900, disableThinking: true, responseFormat: undefined },
    { maxTokens: 175, disableThinking: false, responseFormat: 'json_object' },
  ])
})

test('Owner goal management covers updates, manual runs, and terminal states while supporting legacy tool mocks', async t => {
  const storage = openStorage(t)
  let time = at
  const options = {
    filePath: join(await fixtureDir(t), 'goals.json'), storage, agentId, now: () => time,
    getSettings: () => DEFAULT_GOAL_TRACKING_SETTINGS, getQuietHours: () => quietHours,
    allowsText: (text: string) => !text.includes('blocked-fixture'),
  }
  const tracker = createButlerGoalTracker(options)
  const tools = createJarvisBuiltinTools({ storage, agentId, ownerUserId, goalTracker: tracker, now: () => time })
  const manage = tools.find(tool => tool.name === 'shiloh_manage_goal')!
  assert.equal(manage.riskTier, 'L1_SAFE_WRITE')
  assert.deepEqual(manage.parameters.required, ['goalId', 'action'])
  const context: KernelToolContext = { scope: ownerScope, trustDomain: 'owner', senderId: ownerUserId, senderName: 'Owner',
    turnId: 'wp5-owner', platform: 'web', taskFirst: true, signal: new AbortController().signal, isCurrent: () => true,
    async ensureCurrent() {} }
  const goal = await tracker.createGoal({ title: 'Aurora', objective: 'Track Aurora releases', intervalHours: 2 })
  const runTool = (action: string, fields: Record<string, unknown> = {}) => manage.execute({ goalId: goal.id, action, ...fields }, context)
  const readGoal = (result: Awaited<ReturnType<typeof runTool>>) => {
    assert.equal(result.status, 'succeeded', result.content)
    return (result.data as { goal: TrackedGoalDto }).goal
  }

  const publicScope = { ...ownerScope, trustDomain: 'public', scopeKind: 'group', scopeId: 'qq-group' } as const
  assert.equal((await manage.execute({ goalId: goal.id, action: 'cancel' }, { ...context, scope: publicScope, trustDomain: 'public' })).status, 'failed')
  assert.equal(await tracker.updateGoal('missing', { intervalHours: 6 }), null)
  await assert.rejects(tracker.updateGoal(goal.id, { intervalHours: 0 }), /Invalid goal intervalHours/)
  await assert.rejects(tracker.updateGoal(goal.id, { objective: 'blocked-fixture' }), /Invalid goal text/)
  assert.equal((await runTool('run_now')).content, 'goal_tracking_disabled')

  const ran = readGoal(await runTool('run_now', { force: true }))
  assert.equal(ran.runCount, 1)
  time += hour
  const updated = readGoal(await runTool('update', { objective: ' Track security releases ', intervalHours: 6, notifyOnChange: false }))
  assert.equal(updated.objective, 'Track security releases')
  assert.equal(updated.intervalHours, 6)
  assert.equal(updated.notifyOnChange, false)
  assert.equal(updated.nextRunAt, time + 6 * hour)
  assert.equal(updated.runCount, ran.runCount)
  assert.equal(updated.updatedAt, time)
  assert.deepEqual(updated.lastFinding, ran.lastFinding)

  const paused = readGoal(await runTool('pause'))
  assert.equal(paused.status, 'paused')
  assert.equal((await runTool('run_now')).content, 'goal_inactive')
  const pausedUpdate = await tracker.updateGoal(goal.id, { intervalHours: 3 })
  assert.equal(pausedUpdate?.status, 'paused')
  assert.equal(pausedUpdate?.nextRunAt, paused.nextRunAt)
  assert.equal(readGoal(await runTool('resume')).status, 'active')
  assert.equal(readGoal(await runTool('complete')).status, 'completed')
  const reopened = createButlerGoalTracker(options)
  assert.equal((await reopened.listGoals()).goals[0]?.status, 'completed')
  await assert.rejects(reopened.runGoalNow(goal.id, { force: true }), { message: 'goal_inactive' })
  assert.equal((await runTool('resume')).content, 'goal_inactive')
  const other = await tracker.createGoal({ title: 'Beacon', objective: 'Track Beacon announcements' })
  assert.equal(readGoal(await runTool('cancel', { goalId: other.id })).status, 'cancelled')
  await assert.rejects(tracker.runGoalNow(other.id, { force: true }), { message: 'goal_inactive' })

  const legacyTools = createJarvisBuiltinTools({ storage, agentId, ownerUserId,
    goalTracker: { createGoal: tracker.createGoal, listGoals: tracker.listGoals } })
  assert.deepEqual(legacyTools.filter(tool => tool.name.startsWith('shiloh_') && tool.name.includes('goal')).map(tool => tool.name), ['shiloh_list_goals', 'shiloh_track_goal'])
})

test('Goal research uses focused queries, enriches public evidence, and supersedes the last active finding', async t => {
  const storage = openStorage(t)
  const queries: string[] = []
  const pages: string[] = []
  const payloads: Array<Record<string, unknown>> = []
  const link = 'https://releases.example.test/aurora'
  const objective = 'Watch security releases for Aurora ' + 'x'.repeat(110)
  let page = 'Release details ' + 'x'.repeat(3000)
  const options = {
    filePath: join(await fixtureDir(t), 'goals.json'), storage, agentId, now: () => at,
    getSettings: () => DEFAULT_GOAL_TRACKING_SETTINGS, getQuietHours: () => quietHours,
    allowsText: (text: string) => !text.includes('blocked-fixture'),
    useObjectiveQueries: true,
    async searchWeb(query: string) {
      queries.push(query)
      return 'Search results http://example.test/old https://127.0.0.1/private [release](' + link + ') https://example.test/another'
    },
    async readWebPage(url: string, signal?: AbortSignal) {
      assert.ok(signal && !signal.aborted)
      pages.push(url)
      return page
    },
    modelProvider: {
      async *streamCompletion(request) {
        assert.equal(request.disableThinking, true)
        assert.equal(request.responseFormat, 'json_object')
        assert.equal(request.tools, undefined)
        payloads.push(JSON.parse(request.messages[1]!.content!))
        const count = payloads.length
        const json = JSON.stringify({ changed: count !== 2, summary: 'Finding ' + count, keyFact: 'Verified fact ' + count })
        yield { type: 'text_delta', delta: '<think>reasoning</think>\n' + fence + 'json\n' + json + '\n' + fence }
      },
    } satisfies StreamingModelProvider,
  }
  const tracker = createButlerGoalTracker(options)
  const goal = await tracker.createGoal({ title: 'Aurora', objective })
  const first = await tracker.runGoalNow(goal.id, { force: true })
  assert.deepEqual(queries, ['Aurora', 'Aurora ' + objective.slice(0, 100)])
  assert.deepEqual(pages, [link])
  assert.equal(payloads[0]?.pageExcerpt, page.slice(0, 2500))
  assert.match(String(payloads[0]?.web), /Search results/)
  assert.equal(first.finding.error, undefined)
  assert.equal(first.finding.summary, 'Finding 1')
  assert.ok(first.finding.memoryId)

  const unchanged = await tracker.runGoalNow(goal.id, { force: true })
  assert.equal(unchanged.finding.changed, false)
  const reopened = createButlerGoalTracker(options)
  const newer = await reopened.runGoalNow(goal.id, { force: true })
  const newestEntry = await storage.longTerm.getEntry(newer.finding.memoryId!)
  assert.equal(newestEntry?.supersedesId, first.finding.memoryId)
  assert.equal(newestEntry?.content, 'Verified fact 3')
  assert.equal((await storage.longTerm.getEntry(first.finding.memoryId))?.status, 'superseded')
  assert.deepEqual((await storage.longTerm.listEntries({ viewerScope: ownerScope, now: at })).map(entry => entry.id), [newestEntry?.id])

  await storage.longTerm.redactEntry!(newer.finding.memoryId!, { agentId, now: at })
  page += 'blocked-fixture'
  const replacement = await reopened.runGoalNow(goal.id, { force: true })
  assert.equal(payloads[3]?.pageExcerpt, undefined)
  assert.equal(replacement.finding.error, undefined)
  assert.equal((await storage.longTerm.getEntry(replacement.finding.memoryId!))?.supersedesId, null)
  assert.equal((await storage.longTerm.getEntry(newer.finding.memoryId!))?.status, 'redacted')

  queries.length = 0
  await reopened.updateGoal(goal.id, { objective: 'AURORA Aurora.' })
  await reopened.runGoalNow(goal.id, { force: true })
  assert.deepEqual(queries, ['Aurora'])
})

async function failedCommitment(storage: UnifiedStoragePort, id: string, title: string, reason: string, time: number, unknown = false) {
  await storage.commitments.create({ id, title, agentId, target: ownerScope, trustDomain: 'owner', createdBy: ownerUserId,
    kind: 'deferred_action', executionClass: 'device_deferred_action', riskTier: 'L1_SAFE_WRITE', payloadJson: '{}', scheduleAt: time, now: time })
  const leaseOwner = 'wp5-fixture'
  assert.ok(await storage.commitments.claimDue({ worker: 'device', id, leaseOwner, now: time, leaseDurationMs: hour }))
  assert.ok(await storage.commitments.beginExecution({ id, leaseOwner, now: time, preDispatchProofSha256: 'a'.repeat(64) }))
  const outcome = { id, leaseOwner, now: time, reason }
  const settled = unknown ? await storage.commitments.markUnknown(outcome) : await storage.commitments.fail(outcome)
  assert.equal(settled?.status, unknown ? 'unknown' : 'failed')
}

test('Reflection uses bounded sanitized failure evidence and keeps deterministic workflow and memory suggestions', async t => {
  const storage = openStorage(t)
  await failedCommitment(storage, 'backup', 'Archive backup', 'Disk quota exceeded', at - 1)
  await failedCommitment(storage, 'deploy', 'Deploy release', 'No execution receipt', at - 2, true)
  await failedCommitment(storage, 'secret', 'Check service', 'blocked-fixture', at - 3)
  await failedCommitment(storage, 'stale', 'Stale failure outside window', 'Expired', at - 8 * day)
  for (let index = 0; index < 5; index++) {
    await failedCommitment(storage, 'extra-' + index, 'Extra failure', 'Timeout', at - hour - index)
  }
  await storage.longTerm.upsertEntry({ scope: ownerScope, kind: 'knowledge', content: 'Monitor archive availability', epistemic: 'reported',
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), occurredAt: at }, now: at })
  const task = { taskId: 'sync', ownerUserId, sourceDeviceId: 'hub', targetDeviceId: 'pc-1', status: 'failed',
    title: 'Sync files', instruction: 'blocked-fixture', resultSummary: 'Device offline', createdAt: at - hour, updatedAt: at - 1 } as const
  const tasks: CrossDeviceTaskRecord[] = [task, ...Array.from({ length: 7 }, (_, index) => ({
    ...task, taskId: 'extra-task-' + index, updatedAt: at - hour - index,
  })), { ...task, taskId: 'other-owner', ownerUserId: 'another-owner', title: 'Other owner task' }]
  const turn = { platform: 'web', failedTools: ['jarvis_web_search', 'blocked-fixture'], errorCode: 'turn_failed' } as const
  const turnFailures: KernelTurnFailure[] = [
    { ...turn, turnId: 'tool-a', occurredAt: at - 1 }, { ...turn, turnId: 'tool-b', occurredAt: at - 2 },
    { ...turn, turnId: 'future', occurredAt: at + 1 }, { ...turn, turnId: 'stale', occurredAt: at - 8 * day },
    ...Array.from({ length: 8 }, (_, index) => ({ ...turn, turnId: 'extra-turn-' + index, failedTools: [], occurredAt: at - hour - index })),
  ]
  const requests: KernelModelRequest[] = []
  const service = createButlerReflectionService({
    filePath: join(await fixtureDir(t), 'reflections.json'), storage, agentId, ownerUserId, now: () => at,
    getSettings: () => DEFAULT_WEEKLY_REFLECTION_SETTINGS, getQuietHours: () => quietHours,
    allowsText: text => !text.includes('blocked-fixture'),
    getCrossDeviceOrchestrator: () => ({ listTasks: () => tasks,
      async submitTask() { throw new Error('Unexpected task dispatch') },
      async handleClientPrompt() { throw new Error('Unexpected device call') } }),
    async listRecentTurnFailures(since) {
      assert.equal(since, at - 7 * day)
      return turnFailures
    },
    modelProvider: {
      async *streamCompletion(request) {
        requests.push(request)
        yield { type: 'text_delta', delta: '<think>reasoning</think>\n- 备份遇到磁盘配额限制。\n- 同步设备离线。\n- 请核实发布回执。' }
      },
    },
  })
  const report = await service.runReflection('manual')
  assert.equal(requests[0]?.disableThinking, true)
  const payload = JSON.parse(requests[0]!.messages[1]!.content!)
  assert.equal(payload.pendingSuggestions, report.suggestions.length)
  assert.deepEqual(payload.failureSamples.commitments.slice(0, 3), [
    { title: 'Archive backup', status: 'failed', reason: 'Disk quota exceeded' },
    { title: 'Deploy release', status: 'unknown', reason: 'No execution receipt' },
    { title: 'Check service', status: 'failed', reason: '' },
  ])
  assert.equal(payload.failureSamples.commitments.length, 6)
  assert.deepEqual(payload.failureSamples.tasks[0], { title: 'Sync files', targetDeviceId: 'pc-1', summary: 'Device offline' })
  assert.equal(payload.failureSamples.tasks.length, 6)
  assert.deepEqual(payload.failureSamples.turnFailures[0], { turnId: 'tool-a', platform: 'web',
    errorCode: 'turn_failed', failedTools: ['jarvis_web_search'], occurredAt: at - 1 })
  assert.equal(payload.failureSamples.turnFailures.length, 8)
  assert.doesNotMatch(JSON.stringify(payload), /Other owner task|Stale failure|blocked-fixture|"future"/)
  assert.match(report.summary, /磁盘配额限制/)
  const tips = report.suggestions.filter(suggestion => suggestion.kind === 'workflow_tip')
  assert.equal(tips.length, 2)
  assert.ok(tips.some(tip => tip.title.includes('jarvis_web_search') && tip.detail.includes('2 个回合')))
  assert.ok(tips.some(tip => tip.detail.includes('Deploy release')))
  assert.ok(report.suggestions.some(suggestion => suggestion.kind === 'embed_missing'))
  assert.deepEqual((await service.runReflection('manual')).suggestions, report.suggestions)
})

test('automatic consolidation isolates configured agents in the same group and coalesces concurrent scans', async t => {
  const seen: string[] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    qqAgentIds: [agentId, 'secondary', 'secondary'],
    resolveChatBackend: () => ({ apiUrl: 'https://fixture.example/v1', model: 'fixture' }),
    async fetch(_url, init) {
      const request = JSON.parse(String(init?.body)) as KernelModelRequest
      const { messages } = JSON.parse(request.messages[1]!.content!) as { messages: { text: string; id: string }[] }
      const { text, id } = messages[0]!
      seen.push(text)
      return modelReply(JSON.stringify({ summary: text, memories: [{ kind: 'preference', content: text, sourceMessageId: id }] }))
    },
  })
  try {
    const scopes = [agentId, 'secondary', 'retired'].map(id => ({
      agentId: id, trustDomain: 'public', scopeKind: 'group', scopeId: 'same-group',
    } satisfies UnifiedScopeKey))
    for (const scope of scopes) {
      for (let i = 0; i < 6; i++) await runtime.storage.working.appendMessage({
        scope, role: 'user', text: scope.agentId + ' preference', senderId: 'same-person', senderName: 'Sam', createdAt: at - hour,
      })
    }
    const first = runtime.memoryConsolidator.consolidateIdleSessions()
    assert.equal(runtime.memoryConsolidator.consolidateIdleSessions(), first)
    assert.equal((await first).length, 2)
    assert.deepEqual(seen.sort(), ['secondary preference', 'shiloh preference'])
    for (const scope of scopes) {
      const session = await runtime.storage.working.getSession(scope)
      const entries = await runtime.storage.longTerm.listEntries({ viewerScope: scope })
      const active = scope.agentId !== 'retired'
      assert.equal(session?.summaryThroughSeq, active ? 6 : 0)
      assert.equal(session.activeSummary, active ? scope.agentId + ' preference' : '')
      assert.deepEqual(entries.map(entry => [entry.subjectId, entry.content]), active ? [['same-person', scope.agentId + ' preference']] : [])
    }
    assert.deepEqual(await runtime.memoryConsolidator.consolidateIdleSessions(), [])
  } finally {
    await runtime.close()
  }
})

test('reflection counts every persisted task in the week while limiting failure samples to six', async t => {
  const dataDir = await fixtureDir(t)
  const stores = openSqliteDeviceStores({ filename: join(dataDir, 'jarvis-unified.sqlite'), now: at })
  const task = { ownerUserId, sourceDeviceId: 'hub', targetDeviceId: 'pc', title: 'Job', instruction: 'local only',
    status: 'failed', createdAt: at - 8 * day, updatedAt: at - hour } as const
  try {
    for (let i = 0; i < 217; i++) stores.tasks.create({ ...task, taskId: 'failed-' + i })
    stores.tasks.create({ ...task, taskId: 'completed', status: 'completed', updatedAt: at - 7 * day })
    stores.tasks.create({ ...task, taskId: 'stale', updatedAt: at - 7 * day - 1 })
    stores.tasks.create({ ...task, taskId: 'future', updatedAt: at + 1 })
    stores.tasks.create({ ...task, taskId: 'other', ownerUserId: 'another-owner' })
  } finally { stores.close() }
  const requests: KernelModelRequest[] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir, agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => ({ apiUrl: 'https://fixture.example/v1', model: 'fixture' }),
    async fetch(_url, init) {
      requests.push(JSON.parse(String(init?.body)) as KernelModelRequest)
      return modelReply('[]')
    },
  })
  try {
    const report = await runtime.reflectionService.runReflection('manual')
    assert.equal(report.executionHealth.recentTasksCompleted, 1)
    assert.equal(report.executionHealth.recentTasksFailed, 217)
    const payload = JSON.parse(requests[0]!.messages[1]!.content!)
    assert.equal(payload.failureSamples.tasks.length, 6)
    assert.doesNotMatch(JSON.stringify(payload), /local only/u)
  } finally { await runtime.close() }
})

test('Standalone runtime wires goal research and captures actual kernel failures for reflection', async t => {
  const queries: string[] = []
  const reads: string[] = []
  let rejectedTurn = false
  let goalData: Record<string, unknown> | undefined
  let reflectionData: { failureSamples: { turnFailures: KernelTurnFailure[] } } | undefined
  const runtime = createStandaloneJarvisRuntime({
    dataDir: await fixtureDir(t), agentId, ownerUserId, now: () => at,
    resolveChatBackend: () => ({ apiUrl: 'https://fixture.example/v1', model: 'fixture' }),
    async webSearch(query) { queries.push(query); return 'See https://example.test/release' },
    async readWebPage(url) { reads.push(url); return 'Release evidence' },
    async fetch(_url, init) {
      const request = JSON.parse(String(init?.body)) as KernelModelRequest
      if (!request.stream) {
        const data = JSON.parse(request.messages[1]!.content!)
        if (request.messages[0]?.content?.includes('只读目标观察员')) {
          goalData = data
          return modelReply('{"changed":true,"summary":"Release verified"}')
        }
        reflectionData = data
        return modelReply('- 最近调用失败。\n- 服务可用性待检查。\n- 记忆检查完成。')
      }
      if (rejectedTurn) return new Response('Unavailable', { status: 503 })
      if (request.messages.at(-1)?.role === 'tool') return modelReply('The tool failed')
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'failed-call', type: 'function',
        function: { name: 'jarvis_memory_remember', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })
    },
  })
  try {
    const goal = await runtime.goalTracker.createGoal({ title: 'Aurora', objective: 'Check release notes' })
    const result = await runtime.goalTracker.runGoalNow(goal.id, { force: true })
    assert.equal(result.finding.summary, 'Release verified')
    assert.deepEqual(queries, ['Aurora', 'Aurora Check release notes'])
    assert.deepEqual(reads, ['https://example.test/release'])
    assert.equal(goalData?.pageExcerpt, 'Release evidence')

    const input = { platform: 'web', scope: ownerScope, senderId: ownerUserId, senderName: 'Owner', text: '记住我的偏好',
      directlyAddressed: true, occurredAt: at }
    assert.equal((await runtime.kernel.runTurn({ ...input, turnId: 'tool-turn' })).toolCallsExecuted, 1)
    rejectedTurn = true
    assert.equal((await runtime.kernel.runTurn({ ...input, turnId: 'failed-turn' })).status, 'failed')
    await runtime.reflectionService.runReflection('manual')
    assert.deepEqual(reflectionData?.failureSamples.turnFailures, [
      { turnId: 'tool-turn', platform: 'web', failedTools: ['jarvis_memory_remember'], occurredAt: at },
      { turnId: 'failed-turn', platform: 'web', errorCode: 'turn_failed', failedTools: [], occurredAt: at },
    ])
  } finally {
    await runtime.close()
  }
})

test('Briefing reservations and reports survive restarts and include the three newest distinct findings', async t => {
  const storage = openStorage(t)
  const morning = Date.UTC(2026, 11, 5, 23)
  const evening = at
  const stateFilePath = join(await fixtureDir(t), 'briefing-state.json')
  const delivered: string[] = []
  const reservedDays: string[] = []
  const options = {
    storage, agentId, ownerUserId, stateFilePath, deviceGateway: createDeviceNodeGateway(),
    getSettings: () => ({ ...DEFAULT_BUTLER_BRIEFING_SETTINGS, enabled: true, morningHour: 7, eveningHour: 20 }),
    getQuietHours: () => quietHours,
    async listRecentGoalFindings() {
      return [
        { title: 'Old', summary: 'Outside the last day', ranAt: morning - day - 1 },
        { title: 'Third', summary: 'Third report', ranAt: morning - 3 },
        { title: 'First', summary: 'First report', ranAt: morning - 1 },
        { title: 'First', summary: 'First  report', ranAt: morning - 2 },
        { title: 'Fourth', summary: 'Below the limit', ranAt: morning - 4 },
        { title: 'Second', summary: 'Second report', ranAt: morning - 2 },
        { title: 'Future', summary: 'Later report', ranAt: morning + 1 },
      ]
    },
    async deliverBriefing(report: { kind: string }) {
      const state = JSON.parse(await readFile(stateFilePath, 'utf8'))
      reservedDays.push(report.kind === 'morning' ? state.lastMorningDay : state.lastEveningDay)
      delivered.push(report.kind)
      if (report.kind === 'evening') throw new Error('Delivery receipt lost')
      return true
    },
  }
  const morningService = createButlerBriefingService(options)
  assert.equal(morningService.getLastReport(), null)
  const otherInstance = createButlerBriefingService(options)
  const [morningReport, concurrent] = await Promise.all([morningService.tick({ now: morning }), otherInstance.tick({ now: morning })])
  assert.equal(morningReport?.delivered, true)
  assert.equal(concurrent, null)
  assert.deepEqual(morningReport.content.split('\n').filter(line => line.startsWith('- 目标进展')), [
    '- 目标进展「First」：First report', '- 目标进展「Second」：Second report', '- 目标进展「Third」：Third report',
  ])
  const restarted = createButlerBriefingService(options)
  assert.deepEqual(restarted.getLastReport(), morningReport)
  assert.equal(await restarted.tick({ now: morning + 60_000 }), null)
  const eveningReport = await restarted.tick({ now: evening })
  assert.equal(eveningReport?.kind, 'evening')
  assert.equal(eveningReport.delivered, false)
  const eveningRestart = createButlerBriefingService(options)
  assert.deepEqual(eveningRestart.getLastReport(), eveningReport)
  assert.equal(await eveningRestart.tick({ now: evening + 60_000 }), null)
  assert.deepEqual(delivered, ['morning', 'evening'])
  assert.deepEqual(reservedDays, ['2026-12-06', '2026-12-06'])
  assert.equal((await eveningRestart.tick({ now: morning + day }))?.delivered, true)
})
