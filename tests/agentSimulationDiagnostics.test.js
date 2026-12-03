import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createCharacterSharedSelf } from '../dist/backend/modules/simulation/infrastructure/characterSharedSelf.js'
import { createCharacterWorkspace } from '../dist/backend/modules/simulation/infrastructure/characterWorkspace.js'
import test from 'node:test'
import { createAgentDiagnostics } from '../dist/backend/modules/runtime/infrastructure/agentDiagnostics.js'
import { createAgentFailureAlerts } from '../dist/backend/modules/runtime/infrastructure/agentFailureAlerts.js'
import { formatQqOwnerAlerts } from '../dist/backend/bootstrap/standaloneQqAlerts.js'
import { createAgentSimulationWakeGate } from '../dist/backend/modules/simulation/infrastructure/agentSimulationModels.js'
import { createSimulationRuntime } from '../dist/backend/modules/simulation/infrastructure/simulationRuntime.js'
import { createCommitmentRuntime } from '../dist/backend/modules/commitments/infrastructure/commitmentTool.js'
import { createDefaultSimSession } from '../dist/backend/modules/simulation/domain/simConfig.js'
import { CHARACTER_MIN_WAKE_MS, addCharacterMemory, beginCharacterGoalAttempt, characterKey, createCharacterGoal, createEmptyCharacterState, deleteCharacterMemory } from '../dist/backend/modules/simulation/domain/characterState.js'
import { simulationAddressKey } from '../dist/backend/modules/simulation/infrastructure/simulationAddress.js'
import { SIMULATION_KNOWN_GROUPS_KEY, simulationRhythmKey } from '../dist/backend/modules/simulation/infrastructure/simSessionStore.js'
import { agentBindingToken, agentConversationKey, createAgentBindingDirectory } from '../dist/backend/modules/runtime/domain/agentBindings.js'
import { decodeQqIncomingMessage } from '../dist/backend/adapters/qqMessage.js'
import { commitmentRedis } from './helpers/commitmentRedis.js'
import { modelExecutor } from './helpers/modelExecutor.js'

const BOT = '3094088525'
const GROUP = '80186'
const OTHER_GROUP = '10087'
const BASE_AT = 1_790_000_000_000
const sessionKey = groupId => `shiloh:sim:g:${groupId}`
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let callSequence = 0
let incomingMessageId = 0
const toolCall = (name, args) => ({ id: `test-call-${++callSequence}`, type: 'function', function: { name, arguments: JSON.stringify(name === 'simSendMessage' ? { continuation: 'chat', ...args } : args) } })
const tools = (...calls) => ({ role: 'assistant', content: '', tool_calls: calls })
const quiet = () => ({ role: 'assistant', content: '' })
const finalText = content => ({ role: 'assistant', content })

async function waitFor(check, description, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(25)
  }
  assert.fail(`等待超时：${description}`)
}

function seedSession(kv, groupId, botId, clock) {
  const state = createDefaultSimSession(clock.value)
  state.bootstrapSent = true
  state.botId = botId
  state.wakeConfig.triggers.probability = 0
  state.nextProactiveCheckAt = 0
  kv.set(sessionKey(groupId), JSON.stringify(state))
}

/** No model, network or QQ adapters: only the compiled production runtime is exercised. */
function fixture({
  kv = new Map(), clock = { value: BASE_AT }, botId = BOT,
  identity = { id: 'shiloh', name: '希洛', systemContent: '喜欢独立游戏' },
  groups = [GROUP], script = () => quiet(), execute, writeFault, onSave, send, review, recordTokens,
  proactiveProbability = 0, seed = true, maxToolRounds = 8, maxSendsPerTurn, consistencyEnabled, rhythm = { enabled: false },
  runCharacterWorker, recordToolResult, judgeSocialPermission, getPersona, loadDelegatedMemories,
  getStyleDigest, readSemanticMemory, getSemanticRecall, readConversationMemory, readGroupMemory, wakeGateJudge, recalledMessageIds,
  recordGroupReply, recordEpisode,
  getSelf, handlesTarget, messageActions, getTodaySpendCny, durableIngress, isAccountReady, readFault, getBoundTools,
  describeImages, fetchImageBase64, getForwardContent, allowsToolInput, isToolEnabled, diagnostics, rawModel, failureNoticeFallback, ephemeralTools = false, withDiagnosticScope, logger,
} = {}) {
  if (seed) for (const groupId of groups) if (!kv.has(sessionKey(groupId))) seedSession(kv, groupId, botId, clock)
  const calls = []
  const events = []
  const sent = []
  const errors = []
  const writes = []
  const groupReplyRecords = [], episodeRecords = []
  const toolDefinitions = ['searchInformationTool', 'ownerAdminTool', 'simDangerTool'].map(name => ({
    name, description: `测试隔离工具 ${name}`, ...(ephemeralTools ? { agentDataPolicy: 'ephemeral' } : {}),
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(args, event) {
      events.push({ name, args, event })
      return execute ? await execute(name, args, event) : { ok: true, result: '公开搜索结果' }
    },
  }))
  const redis = {
    async get(key) { if (readFault) await readFault(key); return kv.has(key) ? kv.get(key) : null },
    async set(key, value) {
      if (writeFault) await writeFault(key, value)
      writes.push({ key, value })
      kv.set(key, value)
      if (onSave) await onSave(key, value)
      return 'OK'
    },
    async del(...keys) { let count = 0; for (const key of keys) if (kv.delete(key)) count += 1; return count },
  }
  const runtime = createSimulationRuntime({
    redis, now: () => clock.value, random: () => 0.99,
    ...(diagnostics ? { diagnostics } : {}), ...(failureNoticeFallback ? { failureNoticeFallback } : {}), ...(withDiagnosticScope ? { withDiagnosticScope } : {}),
    logger: logger ?? { info() {}, warn(...args) { errors.push(args.join(' ')) }, error(...args) { errors.push(args.map(String).join(' ')) } },
    getSelf: getSelf ?? (() => ({ id: botId, name: identity.name })),
    getPersona: getPersona ?? (() => ({ personaId: identity.id, persona: { name: identity.name }, systemContent: identity.systemContent })),
    getSection: () => ({
      enabled: true, allGroups: false, groups,
      ...(consistencyEnabled === undefined ? {} : { consistency: { enabled: typeof consistencyEnabled === 'function' ? consistencyEnabled() : consistencyEnabled } }),
      extraTools: toolDefinitions.map(tool => tool.name), toolPolicy: { mode: 'legacy' },
      wake: { probability: 0, batchWindowMs: 1000, maxWakePerMinute: 100, maxWakePerHour: 100, proactiveProbability, proactiveIdleMs: 60_000 },
      turn: { maxToolRounds, minSendGapMs: 0, maxTurnsPerDay: 100, ...(maxSendsPerTurn === undefined ? {} : { maxSendsPerTurn }) },
      rhythm, mood: { enabled: false }, wakeGate: { enabled: Boolean(wakeGateJudge) }, userStyle: { enabled: false },
    }),
    getExecutionConfig: () => ({ useTools: true }),
    async recordGroupReply(...args) { groupReplyRecords.push(args); await recordGroupReply?.(...args) },
    async recordEpisode(input) { episodeRecords.push(input); await recordEpisode?.(input) },
    ...(durableIngress ? { durableIngress } : {}),
    ...(isAccountReady ? { isAccountReady } : {}),
    ...(review ? { reviewCharacter: review } : {}),
    ...(recordTokens ? { recordTokens } : {}),
    ...(getTodaySpendCny ? { getTodaySpendCny } : {}),
    ...(handlesTarget ? { handlesTarget } : {}),
    ...(getBoundTools ? { getBoundTools } : {}),
    ...(messageActions ? { messageActions } : {}),
    ...(runCharacterWorker ? { runCharacterWorker } : {}),
    ...(recordToolResult ? { recordToolResult } : {}),
    ...(judgeSocialPermission ? { judgeSocialPermission } : {}),
    ...(loadDelegatedMemories ? { loadDelegatedMemories } : {}),
    ...(getStyleDigest ? { getStyleDigest } : {}),
    ...(readSemanticMemory ? { readSemanticMemory } : {}),
    ...(getSemanticRecall ? { getSemanticRecall } : {}),
    ...(readConversationMemory ? { readConversationMemory } : {}),
    ...(readGroupMemory ? { readGroupMemory } : {}),
    ...(wakeGateJudge ? { wakeGateJudge } : {}),
    ...(recalledMessageIds ? { recalledMessageIds } : {}),
    ...(describeImages ? { describeImages } : {}),
    ...(fetchImageBase64 ? { fetchImageBase64 } : {}),
    ...(getForwardContent ? { getForwardContent } : {}),
    ...(allowsToolInput ? { allowsToolInput } : {}),
    ...(isToolEnabled ? { isToolEnabled } : {}),
    getExtraTools: names => toolDefinitions.filter(tool => names.includes(tool.name)),
    async YTapi(request, _config, ...guard) {
      calls.push(structuredClone(request))
      if (rawModel) return await rawModel(request, calls.length - 1, ...guard)
      const message = await script(request, calls.length - 1)
      return { choices: [{ message, finish_reason: message.tool_calls?.length ? 'tool_calls' : 'stop' }], usage: { total_tokens: 10 }, model: 'offline-test' }
    },
    async sendGroupMessage(groupId, segments) {
      const receipt = send ? await send(groupId, segments) : { ok: true, messageId: `sent-${sent.length + 1}` }
      if (receipt.ok) sent.push({ groupId, segments })
      return receipt
    },
  })
  return {
    runtime, kv, clock, identity, botId, calls, events, sent, errors, writes, groupReplyRecords, episodeRecords,
    scope: (groupId = GROUP) => ({ botId, personaId: identity.id, groupId }),
    async ingest(text = '看看这个游戏', userId = '40000', { at = true, groupId = GROUP, source, name = `群友${userId}` } = {}) {
      const incoming = decodeQqIncomingMessage({ group_id: groupId, self_id: botId, user_id: userId, message_id: `test-${groupId}-${++incomingMessageId}`, message_type: 'group', msg: text,
        atBot: at, message: at ? [{ type: 'at', data: { qq: botId } }, { type: 'text', data: { text } }] : [], sender: { nickname: name }, ...(source ? { source } : {}) }, {now: clock.value})
      assert.ok(incoming)
      return runtime.ingest(incoming)
    },
  }
}

const notice = '这次没能取得结果，当前请求还没有完成。'
const failedResponse = { error: { message: 'sk-private-should-never-leave' } }
const reply = content => ({ choices: [{ message: { role: 'assistant', content } }], usage: { total_tokens: 7 } })
const spy = () => { const events = []; return { events, emit(event) { const { error, ...safe } = event; events.push({ ...safe, ...(error ? { errorKind: error instanceof Error ? 'Error' : 'Unknown' } : {}) }) }, traceId: () => 'fixture-trace' } }

test('session read failures, invalid stored state and health findings produce distinct redacted QQ alerts', async t => {
  const rows = [], terminal = [], batches = []
  const alerts = createAgentFailureAlerts({
    channel: 'qq', logger: { error() {} },
    async deliver(batch) { batches.push(batch); return { state: 'confirmed' } },
  })
  t.after(() => alerts.close())
  const diagnostics = createAgentDiagnostics({
    sink: { async append(row) { rows.push(row); return true } },
    logger: { info() {}, warn() {}, error(line) { terminal.push(line) } }, onFailure: alerts.report,
  })
  let failRead = true
  const h = fixture({ diagnostics, logger: diagnostics.logger, readFault(key) {
    if (failRead && key === sessionKey(GROUP)) throw new TypeError('private-redis-error sk-test-placeholder')
  } })
  t.after(() => h.runtime.stop())
  const valid = h.kv.get(sessionKey(GROUP))
  await h.runtime.describeGroup(GROUP)
  failRead = false
  h.kv.set(sessionKey(GROUP), '{private-corrupted-state')
  await h.runtime.describeGroup(GROUP)
  h.kv.set(sessionKey(GROUP), valid)
  h.kv.set(SIMULATION_KNOWN_GROUPS_KEY, JSON.stringify([GROUP]))
  h.kv.set('bl-chat:commitment:faillog', JSON.stringify([{ id: 'private-task-id', intent: 'private-task-text', group_id: GROUP }]))
  await h.runtime.sweepOnce()
  await waitFor(() => rows.some(row => row.code === 'commitment_terminal_failure'), 'health classification is written')
  await diagnostics.flush()
  await alerts.close()

  const read = rows.findLast(row => row.code === 'session_read_failed')
  const decode = rows.find(row => row.code === 'session_decode_failed')
  assert.equal(read.operation, 'simulation_session_load')
  assert.equal(read.errorKind, 'TypeError')
  assert.equal(decode.operation, read.operation)
  assert.equal(decode.errorKind, 'SyntaxError')
  assert.ok(terminal.some(line => line.includes(`session_read_failed trace=${read.traceId} errorKind=TypeError`)))
  const text = batches.map(formatQqOwnerAlerts).join('\n')
  assert.match(text, /读取群聊会话失败.*\n持久化的会话状态暂时无法读取/u)
  assert.match(text, /读取群聊会话失败.*\n已保存的会话状态格式损坏/u)
  assert.match(text, /后台健康检查失败.*\n托付账本中存在未完成或结果待确认的记录/u)
  assert.ok(text.includes(`追踪编号 ${read.traceId}`))
  assert.doesNotMatch(JSON.stringify({ rows, terminal, batches, text }),
    /runtime_warning|private-redis-error|sk-test-placeholder|private-corrupted-state|private-task-(text|id)/u)
  assert.doesNotMatch(text, new RegExp(`(?<![0-9A-Za-z-])${GROUP}(?![0-9A-Za-z-])`, 'u'))
})

async function settled(h, minCalls = 1) {
  await waitFor(async () => h.calls.length >= minCalls && !(await h.runtime.describeGroup(GROUP)).running,
    `simulation settles: ${h.errors.join(' | ')}`)
}

test('human model throw, returned error, empty and malformed replies each receive one tool-free explanation through persisted finish', async t => {
  for (const mode of ['throw', 'returned', 'empty', 'malformed']) {
    const diagnostics = spy(), h = fixture({ diagnostics, rawModel(request, index) {
      if (index === 0) {
        if (mode === 'throw') throw Error('https://secret.invalid/private?key=sk-private')
        return mode === 'returned' ? failedResponse : mode === 'empty' ? reply('') : { choices: [{ message: { content: '正文不能掩盖坏工具', tool_calls: [{ function: { arguments: '{}' } }] } }] }
      }
      assert.deepEqual(request.tools, []); assert.equal(request.tool_choice, 'none')
      assert.doesNotMatch(JSON.stringify(request), /sk-private|secret.invalid|request body text/)
      return reply(notice)
    } })
    t.after(() => h.runtime.stop()); await h.ingest('request body text'); await settled(h, 2)
    assert.equal(h.calls.length, 2, mode); assert.equal(h.sent.length, 1, mode)
    assert.ok(JSON.stringify(h.sent[0]).includes(notice))
    const session = JSON.parse(h.kv.get(sessionKey(GROUP)))
    assert.deepEqual(session.agentHistory, []); assert.equal(session.lastConfirmedChat, undefined)
    assert.equal(h.groupReplyRecords.length, 0); assert.equal(h.episodeRecords.length, 0)
    const character = JSON.parse(h.kv.get(characterKey(h.scope())))
    assert.ok(character.receipts.some(row => row.toolName === 'simFinishTurn' && row.status === 'succeeded'))
    assert.ok(diagnostics.events.some(row => row.stage === 'model' && row.outcome === 'failed'))
    assert.ok(diagnostics.events.some(row => row.operation === 'simulation_failure_notice'))
    assert.doesNotMatch(JSON.stringify(diagnostics.events), /sk-private|secret.invalid|request body text|正文不能/)
  }
})

test('unavailable explanation stays silent unless a trusted fallback was configured, and does not retry main tools', async t => {
  for (const fallback of [undefined, '这次服务暂不可用，请稍后再试。']) {
    const diagnostics = spy(), h = fixture({ diagnostics, failureNoticeFallback: fallback, rawModel: () => failedResponse })
    t.after(() => h.runtime.stop()); await h.ingest(); await settled(h, 2)
    assert.equal(h.calls.length, 2); assert.equal(h.sent.length, fallback ? 1 : 0)
    if (fallback) assert.ok(JSON.stringify(h.sent).includes(fallback))
    const session = JSON.parse(h.kv.get(sessionKey(GROUP)))
    assert.deepEqual(session.agentHistory, []); assert.equal(session.lastConfirmedChat, undefined)
    assert.equal(h.groupReplyRecords.length, 0); assert.equal(h.episodeRecords.length, 0)
    assert.equal(h.events.length, 0)
  }
})

test('automatic proactive failure is logged without requesting or sending an explanation', async t => {
  const diagnostics = spy(), h = fixture({ diagnostics, proactiveProbability: 1, rawModel: () => failedResponse })
  t.after(() => h.runtime.stop()); await h.ingest('普通群聊背景', '40000', { at: false })
  h.clock.value += 2 * 60 * 60_000; await h.runtime.sweepOnce(); await settled(h)
  assert.equal((await h.runtime.describeGroup(GROUP)).lastWakeReason, 'proactiveCheck')
  assert.equal(h.calls.length, 1); assert.equal(h.sent.length, 0)
  assert.ok(diagnostics.events.some(row => row.stage === 'model' && row.outcome === 'failed'))
})

test('optional wake and memory read failures preserve one normal turn with fixed diagnostics and empty fallbacks', async t => {
  for (const semanticReader of ['current', 'legacy']) {
    const diagnostics = spy(), reads = []
    const unavailable = name => async () => { reads.push(name); throw Error(`private-read-body-${name}`) }
    const h = fixture({ diagnostics, proactiveProbability: 1,
      wakeGateJudge: semanticReader === 'current' ? unavailable('wake') : async () => { reads.push('wake'); return null },
      loadDelegatedMemories: unavailable('delegated'), getStyleDigest: unavailable('style'),
      ...(semanticReader === 'current' ? { readSemanticMemory: unavailable('semantic') } : { getSemanticRecall: unavailable('semantic') }),
      readConversationMemory: unavailable('narrative'), readGroupMemory: unavailable('group'),
      script: () => tools(toolCall('simFinishTurn', { choice: 'silent', reason: '本轮无需发言' })),
    })
    t.after(() => h.runtime.stop()); await h.ingest('普通群聊背景', '40000', { at: false })
    h.clock.value += 10 * 60_000; await h.runtime.sweepOnce(); await settled(h)
    assert.equal(h.calls.length, 1, semanticReader); assert.equal(h.sent.length, 0, semanticReader)
    assert.deepEqual(reads.slice().sort(), ['wake', 'delegated', 'style', 'semantic', 'narrative', 'group'].sort())
    for (const [operation, code] of [
      ['simulation_wake_gate', 'wake_gate_unavailable'],
      ['simulation_delegated_memory_read', 'delegated_memory_unavailable'],
      ['simulation_style_digest_read', 'style_digest_unavailable'],
      ['simulation_semantic_memory_read', 'semantic_recall_unavailable'],
      ['simulation_narrative_memory_read', 'narrative_memory_unavailable'],
      ['simulation_group_memory_read', 'group_memory_unavailable'],
    ]) assert.equal(diagnostics.events.filter(row => row.operation === operation && row.code === code && row.outcome === 'failed').length, 1)
    assert.equal(diagnostics.events.some(row => row.operation === 'simulation_failure_notice'), false)
    assert.doesNotMatch(JSON.stringify(diagnostics.events), /private-read-body/)
    assert.doesNotMatch(JSON.stringify(h.calls), /private-read-body/)
    const character = JSON.parse(h.kv.get(characterKey(h.scope())))
    assert.equal(character.decision.kind, 'silent')
    assert.equal(character.decision.reason, '本轮无需发言')
  }
})

test('a direct mention queries semantic memory with only the anchored request', async t => {
  const question = '还记得上周群里定的活动地点吗？'
  const recalled = '活动地点定在社区图书馆。'
  const reply = '上周定的是社区图书馆。'
  const queries = []
  let aggregateReads = 0
  const h = fixture({
    async readSemanticMemory(target, query, isCurrent, _signal, excludeMessageIds) {
      queries.push({ target, query, current: isCurrent(), excludeMessageIds })
      return { text: recalled, isCurrent: async () => true }
    },
    async readConversationMemory() { aggregateReads++; return { digest: '群聊摘要标记', episodes: '近期情节标记' } },
    script: () => tools(toolCall('simFinishTurn', { choice: 'chat', messages: [reply] })),
  })
  t.after(() => h.runtime.stop())
  await h.ingest('旁人的新话题', '40001', { at: false })
  await h.ingest(question)
  await settled(h)
  const state = JSON.parse(h.kv.get(sessionKey(GROUP)))
  const source = state.recent.find(message => message.text === question)
  assert.deepEqual(queries, [{ target: { kind: 'group', id: GROUP, account: { platform: 'qq', namespace: 'global', id: BOT } },
    query: question, current: true, excludeMessageIds: [String(source.messageId)] }])
  assert.equal(aggregateReads, 0)
  const messages = JSON.stringify(h.calls[0].messages)
  assert.ok(messages.includes(recalled))
  assert.doesNotMatch(messages, /群聊摘要标记|近期情节标记|旁人的新话题/u)
  assert.match(JSON.stringify(h.sent), /上周定的是社区图书馆/u)
  assert.doesNotMatch(JSON.stringify(state.agentHistory), /社区图书馆/u)
  assert.equal(state.lastConfirmedChat, undefined)
  assert.deepEqual(h.groupReplyRecords, [])
  assert.deepEqual(h.episodeRecords, [])
})

test('a recalled direct mention cannot be used as a semantic query', async t => {
  let sourceChecks = 0, queries = 0
  const h = fixture({
    async recalledMessageIds(_target, ids) { sourceChecks++; return new Set(ids) },
    async readSemanticMemory() { queries++ },
  })
  t.after(() => h.runtime.stop())
  await h.ingest('还记得上周群里定的活动地点吗？')
  await waitFor(() => sourceChecks > 0, 'semantic query source check')
  await settled(h, 0)
  assert.equal(queries, 0)
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.sent, [])
})

test('a stored overnight rhythm applies after the simulation runtime restarts', async t => {
  const rhythm = { enabled: true, sleepFrom: 1, sleepTo: 8 }
  const first = fixture({ rhythm, clock: { value: Date.parse('2026-11-27T22:00:00+08:00') },
    script: (_request, round) => round === 0
      ? tools(toolCall('simSetRhythm', { sleepFrom: 23, sleepTo: 7 }))
      : tools(toolCall('simFinishTurn', { choice: 'silent' })),
  })
  t.after(() => first.runtime.stop())
  await first.ingest('把你的作息设为晚上十一点到早上七点。')
  await settled(first, 2)
  const saved = JSON.parse(first.kv.get(simulationRhythmKey(first.scope())))
  assert.equal(saved.sleepFrom, 23)
  assert.equal(saved.sleepTo, 7)
  first.runtime.stop()
  await first.runtime.drain()

  const later = fixture({ kv: first.kv, rhythm, clock: { value: Date.parse('2026-11-28T00:30:00+08:00') } })
  t.after(() => later.runtime.stop())
  await later.ingest('请帮我整理一下今天的安排。')
  await settled(later)
  const messages = JSON.stringify(later.calls[0].messages)
  assert.match(messages, /睡眠时间（23:00-7:00）/u)
  assert.match(messages, /遇到明确的问题、请求或任务，照常清楚回答、可靠处理/u)
})

test('the daily cost limit sends neutral wording for a direct mention', async t => {
  const h = fixture({ getTodaySpendCny: () => 100 })
  t.after(() => h.runtime.stop())
  await h.ingest()
  await waitFor(() => h.sent.length === 1, 'budget limit notice')
  assert.match(JSON.stringify(h.sent[0]), /（今日消耗额度已达上限，调用已限额，明天自动恢复）/u)
  assert.equal(h.calls.length, 0)
})

test('stopping during wake screening records cancellation and never starts the main model', { timeout: 10000 }, async t => {
  const diagnostics = spy(), started = Promise.withResolvers(), verdict = Promise.withResolvers()
  const h = fixture({ diagnostics, proactiveProbability: 1,
    wakeGateJudge: () => { started.resolve(); return verdict.promise },
  })
  t.after(() => { h.runtime.stop(); verdict.resolve(null) })
  await h.ingest('普通群聊背景', '40000', { at: false })
  h.clock.value += 10 * 60_000
  await h.runtime.sweepOnce()
  await started.promise
  h.runtime.stop()
  await h.runtime.drain()
  assert.equal(h.calls.length, 0)
  assert.deepEqual(diagnostics.events.filter(row => row.operation === 'simulation_wake_gate')
    .map(row => [row.outcome, row.code]), [['cancelled', 'wake_gate_cancelled']])
})

test('the wake provider and injected judges each recheck sources once before and once after the request', async t => {
  for (const mode of ['provider', 'injected']) await t.test(mode, async t => {
    const events = [], diagnostics = spy()
    const binding = { source: 'configured', id: 'wake-test', revision: 'wake-test-rev', agentId: 'shiloh', personaId: 'shiloh', connectionId: 'qq-fixture',
      target: { account: { platform: 'qq', namespace: 'global', id: BOT }, kind: 'group', id: GROUP } }
    const wakeGateJudge = mode === 'provider' ? createAgentSimulationWakeGate({
      baseUrl: 'https://wake-fixture.example/v1', name: 'wake-fixture', apiKey: 'fixture-key', throwOnFailure: true,
      async fetchImpl() {
        events.push('request')
        return Response.json({ choices: [{ message: { content: '{"engage":false}' } }] })
      },
    }) : async () => { events.push('request'); return { engage: false } }
    const h = fixture({ diagnostics, proactiveProbability: 1, wakeGateJudge,
      getPersona: () => ({ binding, personaId: 'shiloh', persona: { name: '希洛' }, systemContent: '喜欢独立游戏' }),
      async recalledMessageIds() { events.push('source'); return new Set() },
    })
    t.after(() => h.runtime.stop())
    await h.ingest('普通群聊背景', '40000', { at: false })
    h.clock.value += 10 * 60_000
    await h.runtime.sweepOnce()
    await waitFor(() => diagnostics.events.some(row => row.operation === 'simulation_wake_gate' && row.outcome === 'succeeded'), 'wake verdict')
    await settled(h, 0)
    assert.deepEqual(events, ['source', 'request', 'source'])
    assert.equal(h.calls.length, 0)
  })
})

test('unread that waited past the freshness window is closed at turn start and never reaches the model', async t => {
  const h = fixture({ proactiveProbability: 1, script: () => tools(toolCall('simFinishTurn', { choice: 'silent', reason: '没有要接的话' })) })
  t.after(() => h.runtime.stop())
  await h.ingest('STALE-BACKGROUND 两小时前的普通聊天', '40000', { at: false })
  h.clock.value += 110 * 60_000
  await h.ingest('FRESH-BACKGROUND 十分钟前的普通聊天', '40001', { at: false })
  h.clock.value += 10 * 60_000
  await h.runtime.sweepOnce()
  await settled(h)
  assert.ok(h.calls.length >= 1)
  for (const call of h.calls) assert.ok(!JSON.stringify(call).includes('STALE-BACKGROUND'), 'a stale message is not handed to the model')
  assert.ok(h.calls.some(call => JSON.stringify(call).includes('FRESH-BACKGROUND')), 'the recent message is still context')
  const state = JSON.parse(h.kv.get(sessionKey(GROUP)))
  assert.equal(state.unread.length, 1)
  assert.ok(state.unread[0].text.startsWith('FRESH-BACKGROUND'))
  assert.ok(state.recent.some(message => message.text.startsWith('STALE-BACKGROUND')), 'history keeps it for explicit lookups')
  assert.equal(state.lastReadThroughSeq, 1) // the cursor crossed the closed message and stopped before the fresh one
  assert.equal(h.sent.length, 0)
})

test('a wake gate is not asked about messages that waited past the freshness window', async t => {
  const judged = []
  const h = fixture({ proactiveProbability: 1, wakeGateJudge: (...args) => { judged.push(args); return { engage: false } },
    script: () => tools(toolCall('simFinishTurn', { choice: 'silent', reason: '没有要接的话' })) })
  t.after(() => h.runtime.stop())
  await h.ingest('STALE-BACKGROUND 两小时前的普通聊天', '40000', { at: false })
  h.clock.value += 2 * 60 * 60_000
  await h.runtime.sweepOnce()
  await settled(h)
  assert.equal(judged.length, 0)
  assert.ok(!JSON.stringify(h.calls).includes('STALE-BACKGROUND'))
  const state = JSON.parse(h.kv.get(sessionKey(GROUP)))
  assert.equal(state.unread.length, 0)
  assert.equal(state.lastReadThroughSeq, 1)
})

test('reply and episode record failures keep confirmed delivery without another model or send', async t => {
  const diagnostics = spy(), h = fixture({ diagnostics,
    recordGroupReply: async () => { throw Error('private-group-reply-body') },
    recordEpisode: async () => { throw Error('private-episode-body') },
    script: () => tools(toolCall('simFinishTurn', { choice: 'chat', reason: '普通聊天', messages: ['已确认发送的正常回复'] })),
  })
  t.after(() => h.runtime.stop()); await h.ingest(); await settled(h)
  assert.equal(h.calls.length, 1); assert.equal(h.sent.length, 1)
  assert.equal(h.groupReplyRecords.length, 1); assert.equal(h.episodeRecords.length, 1)
  assert.equal(diagnostics.events.filter(row => row.operation === 'simulation_group_reply_record' && row.code === 'group_reply_not_recorded' && row.outcome === 'failed').length, 1)
  assert.equal(diagnostics.events.filter(row => row.operation === 'simulation_episode_record' && row.code === 'episode_not_recorded' && row.outcome === 'failed').length, 1)
  assert.equal(diagnostics.events.some(row => row.operation === 'simulation_failure_notice'), false)
  assert.doesNotMatch(JSON.stringify(diagnostics.events), /private-group-reply-body|private-episode-body/)
  const session = JSON.parse(h.kv.get(sessionKey(GROUP)))
  assert.equal(session.lastConfirmedChat.text, '已确认发送的正常回复')
  const character = JSON.parse(h.kv.get(characterKey(h.scope())))
  assert.ok(character.receipts.some(row => row.toolName === 'simFinishTurn' && row.status === 'succeeded'))
})

test('binding loss between main failure and explanation suppresses all later model and send work', async t => {
  const base = { platform: 'qq', namespace: 'global', id: BOT }, address = { account: base, kind: 'group', id: GROUP }
  let revision = 'one'
  const binding = () => createAgentBindingDirectory({ version: 1, agents: [{ id: 'role', personaId: 'default' }],
    connections: [{ id: 'connection', platform: 'qq', namespace: 'global', accountId: BOT }],
    bindings: [{ connectionId: 'connection', kind: 'group', conversationId: GROUP, agentId: 'role' }] }, revision).resolve(address)
  const diagnostics = spy(), h = fixture({ diagnostics, getPersona: () => ({ personaId: 'agent:role', persona: { name: '希洛' }, systemContent: '', binding: binding() }),
    rawModel() { revision = 'two'; return failedResponse } })
  t.after(() => h.runtime.stop()); await h.ingest(); await settled(h)
  assert.equal(h.calls.length, 1); assert.equal(h.sent.length, 0)
})

test('unknown delivery followed by a model failure stays frozen without an explanatory model or duplicate send', async t => {
  let attempts = 0
  const diagnostics = spy(), h = fixture({ diagnostics, rawModel(_request, index) {
    return index === 0 ? { choices: [{ message: tools(toolCall('simSendMessage', { messages: ['一次发送'] })) }] } : failedResponse
  }, send() { attempts++; return { ok: false, unknown: true } } })
  t.after(() => h.runtime.stop()); await h.ingest(); await settled(h, 2)
  assert.equal(h.calls.length, 2); assert.equal(attempts, 1); assert.equal(h.sent.length, 0)
  assert.ok(diagnostics.events.some(row => row.stage === 'model' && row.outcome === 'failed'))
})

test('failed host tools remain one execution and return to the main model before its final failure notice', async t => {
  let executions = 0
  const diagnostics = spy(), h = fixture({ diagnostics, execute() { executions++; return { kind: 'tool_outcome', status: 'error', content: 'not-completed-private-tool-body' } },
    rawModel(request, index) {
      if (index === 0) return { choices: [{ message: tools(toolCall('searchInformationTool', {})) }] }
      if (index === 1) { assert.ok(request.messages.some(row => row.role === 'tool')); return failedResponse }
      assert.deepEqual(request.tools, []); return reply(notice)
    } })
  t.after(() => h.runtime.stop()); await h.ingest(); await settled(h, 3)
  assert.equal(executions, 1); assert.equal(h.calls.length, 3); assert.equal(h.sent.length, 1)
  assert.ok(diagnostics.events.some(row => row.operation === 'searchInformationTool' && row.outcome === 'failed'))
  assert.doesNotMatch(JSON.stringify(diagnostics.events), /not-completed-private-tool-body/)
})

function longActivityNotice(end) {
  return ['活动说明\n来源：https://example.com/agenda',
    '现场登记流程及公开议程请看附件。'.repeat(450), '签到地点：北门签到台。',
    '场地和交通安排请参考本页附录。'.repeat(2000), end].join('\n')
}

test('a group correction survives long tools and provider overflow, then reconciles one 20:50 reminder', async t => {
  const account = { platform: 'qq', namespace: 'global', id: BOT }, target = { account, kind: 'group', id: GROUP }
  const binding = createAgentBindingDirectory({ version: 1, agents: [{ id: 'role', personaId: 'default' }],
    connections: [{ id: 'connection', platform: 'qq', namespace: 'global', accountId: BOT }],
    bindings: [{ connectionId: 'connection', kind: 'group', conversationId: GROUP, agentId: 'role' }] }, 'one').resolve(target)
  const clock = { value: Date.parse('2026-11-27T19:00:00+08:00') }
  const redis = commitmentRedis(new Map(), () => clock.value), attempts = [], rows = []
  const diagnostics = createAgentDiagnostics({ sink: { async append(row) { rows.push(row); return true } }, logger: { info() {}, warn() {}, error() {} } })
  const toolsPort = {
    redis, now: () => clock.value, logger: { info() {}, warn() {}, error() {} },
    getBot: () => null, loadConfig: () => ({}), isSimulationGroup: () => true, wakeSim: () => assert.fail('expected static reminder'),
    resolveBinding: () => binding, authorizeOwnedSource: (_binding, source, current) => source.authorId === '40000' && current(),
    messageActions: { async send(action, guard) {
      assert.deepEqual(action.target, target)
      await guard.ensureCurrent()
      assert.equal(await guard.beforeDispatch(), true)
      attempts.push({ text: action.parts[0].text, at: clock.value, id: '870003001' })
      return { state: 'unknown' }
    } },
    async verifyGroupDelivery(_binding, proof) {
      const [attempt] = attempts
      assert.equal(proof.sha256, createHash('sha256').update(attempt.text).digest('hex'))
      assert.ok(proof.from <= attempt.at && attempt.at < proof.until)
      return attempt.id
    },
  }
  const service = createCommitmentRuntime(toolsPort)
  const lastLine = '补充公告：最终按本群调整后的 21:00 集合。'
  const notice = longActivityNotice(lastLine), requestText = '按我们最后定的时间，提前十分钟在群里喊我们，顺便看一下活动的签到地点。'
  let providerCalls = 0, rejected = false
  const outbound = []
  const response = (request, round) => {
      let message
      if (round === 0) message = tools(toolCall('simGetRecentMessages', { limit: 6 }), toolCall('searchInformationTool', { query: '活动的签到地点' }))
      else if (round === 1) {
        const history = JSON.parse(request.messages.find(row => row.name === 'simGetRecentMessages').content)
        const reading = request.messages.find(row => row.name === 'searchInformationTool').content
        assert.ok(history.messages.some(row => /小满.*转发.*22:00/u.test(row)))
        assert.ok(history.messages.some(row => /阿岚.*20:00/u.test(row)))
        assert.ok(history.messages.some(row => /阿岚.*改到 20:30/u.test(row)))
        const correction = history.messages.find(row => /阿岚.*我们改到 \d\d:00/u.test(row))
        const hour = /我们改到 (\d\d):00/u.exec(correction)[1]
        assert.match(reading, /来源：https:\/\/example\.com\/agenda/u)
        assert.match(reading, /签到地点：北门签到台/u)
        assert.ok(reading.includes(lastLine))
        assert.match(reading, /【运行时行动回执】.*"status":"succeeded"/u)
        assert.ok(reading.length <= 3200)
        const schedule = new Date(Date.parse(`2026-11-27T${hour}:00:00+08:00`) - 10 * 60_000).toISOString()
        message = tools(toolCall('commitmentTool', { action: 'create', intent: requestText, schedule_kind: 'once',
          schedule_time: schedule, deliver: 'static', static_message: '还有十分钟集合，签到在北门签到台。', mention_creator: false }))
      } else message = tools(toolCall('simFinishTurn', { choice: 'silent', markRead: true }))
      return { choices: [{ message }], usage: { prompt_tokens: 12000 + round, total_tokens: 13000 + round }, model: 'offline-test' }
  }
  const model = modelExecutor(async (_url, options) => {
    const request = JSON.parse(options.body)
    const hasCommitment = request.messages.some(row => row.role === 'tool' && row.name === 'commitmentTool')
    const hasSearch = request.messages.some(row => row.role === 'tool' && row.name === 'searchInformationTool')
    outbound.push({ bytes: Buffer.byteLength(options.body), request })
    providerCalls++
    if (hasCommitment && !rejected) {
      rejected = true
      return new Response(JSON.stringify({ error: { code: 'context_length_exceeded' } }), { status: 400 })
    }
    return new Response(JSON.stringify(response(request, hasCommitment ? 2 : hasSearch ? 1 : 0)))
  })
  const h = fixture({ clock, diagnostics, getPersona: () => ({ personaId: 'agent:role', persona: { name: '希洛' }, systemContent: '', binding }),
    getBoundTools: () => [new service.CommitmentTool()], execute: () => ({ ok: true, result: notice }),
    rawModel(request, _round, signal, isCurrent, ensureCurrent) {
      return model.YTapi(request, { providers: 'oneapi', useTools: true,
        chatAiConfig: { chatApiModel: 'fixture', chatApiUrl: 'https://models.invalid/v1', chatApiKey: 'fixture' },
        toolsAiConfig: { toolsAiModel: 'fixture', toolsAiUrl: 'https://models.invalid/v1', toolsAiApikey: 'fixture' },
      }, undefined, undefined, { signal, isCurrent, ensureCurrent })
    },
  })
  t.after(() => h.runtime.stop())
  await h.ingest('本群活动原定周五 20:00 集合。', '40000', { at: false, name: '阿岚' })
  await h.ingest('我们先改到 20:30 集合。', '40000', { at: false, name: '阿岚' })
  await h.ingest('我转发的是另一个群的公告，他们 22:00 集合。', '40001', { at: false, name: '小满' })
  await h.ingest('我们改到 21:00 集合。', '40000', { at: false, name: '阿岚' })
  await h.ingest(requestText, '40000', { name: '阿岚' })
  await settled(h, 3)
  await diagnostics.flush()
  assert.equal(h.calls.length, 3)
  assert.equal(providerCalls, 4)
  assert.ok(outbound[3].bytes < outbound[2].bytes)
  assert.equal(outbound[3].request.messages.find(row => row.name === 'commitmentTool').content,
    outbound[2].request.messages.find(row => row.name === 'commitmentTool').content)
  assert.equal(h.events.length, 1)
  const measured = rows.find(row => row.operation === 'simulation_main' && row.details?.inputTokens === 12001)
  assert.equal(measured.details.requestBytes, Buffer.byteLength(JSON.stringify(h.calls[1])))
  assert.equal(measured.details.estimatedInputTokens, Math.ceil(measured.details.requestBytes / 3))
  assert.doesNotMatch(JSON.stringify(rows), /阿岚|签到台|example\.com/u)
  const active = await service.store.listActiveCommitments()
  assert.equal(active.length, 1)
  const [registered] = active
  assert.equal(registered.next_run_at, Date.parse('2026-11-27T20:50:00+08:00'))
  assert.deepEqual(registered.scope.target, target)
  assert.equal(registered.groupSource.authorId, '40000')
  assert.equal(attempts.length, 0)

  clock.value = registered.next_run_at
  await service.commitmentTick(account)
  const uncertain = await service.store.getCommitment(registered.id)
  assert.equal(uncertain.status, 'unknown')
  clock.value = uncertain.groupDispatch.nextCheckAt + 1
  const restarted = createCommitmentRuntime(toolsPort)
  await restarted.commitmentTick(account)
  await restarted.groupReminderReceiptTick(account)
  assert.equal((await restarted.store.getCommitment(registered.id)).status, 'completed')
  assert.equal(attempts.length, 1)
})

test('large temporary search results get a bounded excerpt and stay out of persisted history', async t => {
  const notice = longActivityNotice('最后一条公开补充：南入口关闭。')
  const result = { kind: 'tool_outcome', status: 'success', content: notice }
  const diagnostics = spy(), h = fixture({ diagnostics, ephemeralTools: true, execute: () => result,
    script: (_request, index) => index === 0 ? tools(toolCall('searchInformationTool', { query: '入口' })) : tools(toolCall('simFinishTurn', { choice: 'silent' })) })
  t.after(() => h.runtime.stop())
  await h.ingest('这次活动从哪个入口进？')
  await settled(h, 2)
  const request = h.calls[1]
  const reading = request.messages.find(row => row.role === 'tool' && row.name === 'searchInformationTool')
  assert.match(reading.content, /其余资料已省略，不能视为已查全/u)
  assert.match(reading.content, /南入口关闭/u)
  assert.doesNotMatch(reading.content, /【运行时行动回执】/u)
  const previous = { ...request, messages: request.messages.map(row => row === reading ? { ...row, content: JSON.stringify(result).slice(0, 32000) } : row) }
  assert.ok(Buffer.byteLength(JSON.stringify(request)) < Buffer.byteLength(JSON.stringify(previous)) / 2)
  const state = JSON.parse(h.kv.get(sessionKey(GROUP)))
  assert.doesNotMatch(JSON.stringify(state.agentHistory), /南入口关闭/u)
})

test('multiple searches compact older successful results while keeping evidence, receipts and the latest batch intact', async t => {
  const facts = ['北门需出示纸质票', '南门只收电子票', '东门时间待核实', '西门只供工作人员通行', '临时入口开放到十点', '无障碍通道在南侧', '补充说明以当天消息为准']
  for (const ephemeralTools of [false, true]) await t.test(ephemeralTools ? 'temporary reads' : 'reads with durable receipts', async t => {
    const batches = [[0], [1], [2], [3], [4], [5, 6]].map(batch => batch.map(index => toolCall('searchInformationTool', { query: `入口资料 ${index}` })))
    const callIds = batches.flat().map(call => call.id)
    const rows = [], unknownAt = ephemeralTools ? 2 : 6
    const diagnostics = createAgentDiagnostics({ sink: { async append(row) { rows.push(row); return true } }, logger: { info() {}, warn() {}, error() {} } })
    const url = index => `https://example.com/doors/${index}`
    const h = fixture({ diagnostics, ephemeralTools, maxToolRounds: 10, execute(_name, args) {
      const index = Number(args.query.at(-1))
      const body = `来源：${url(index)}\n${index === 3 ? '出处：https://example.com/other\n' : ''}` +
        '到场前请查阅公开活动通行指南。'.repeat(850) + `\n最终更新：${facts[index]}。`
      return { kind: 'tool_outcome', status: index === unknownAt ? 'unknown' : 'success', content: body }
    }, script: (_request, index) => batches[index] ? tools(...batches[index]) : tools(toolCall('simFinishTurn', { choice: 'silent' })) })
    t.after(() => h.runtime.stop())
    await h.ingest('比较这些入口，然后再决定走哪边。')
    await settled(h, batches.length + 1)
    await diagnostics.flush()
    const final = h.calls.at(-1)
    const original = new Map(callIds.map(id => [id, h.calls.flatMap(request => request.messages).find(message => message.tool_call_id === id).content]))
    const toolMessages = final.messages.filter(row => row.role === 'tool')
    assert.deepEqual(toolMessages.map(row => row.tool_call_id), callIds)
    assert.deepEqual(final.messages.flatMap(row => row.tool_calls ?? []).map(row => row.id), callIds)
    assert.deepEqual(h.events.map(event => event.args.query), facts.map((_fact, index) => `入口资料 ${index}`))
    for (let index = 0; index < facts.length; index++) {
      const { content, tool_call_id } = toolMessages[index]
      const initial = original.get(tool_call_id)
      if (ephemeralTools) assert.doesNotMatch(content, /【运行时行动回执】/u)
      else assert.ok(content.includes(initial.match(/【运行时行动回执】[^\r\n]+/u)[0]))
      assert.ok(content.includes(facts[index]))
      assert.ok(content.includes(url(index)))
      if ([unknownAt, 3, 5, 6].includes(index)) assert.equal(content, initial)
    }
    assert.match(toolMessages[unknownAt].content, /工具结果状态：unknown/u)
    const compacted = toolMessages.filter(row => row.content.startsWith('【较早工具资料，仅供参考】'))
    assert.ok(compacted.length >= 2)
    assert.ok(compacted.every(row => row.content.length <= 1024))
    const previous = { ...final, messages: final.messages.map(row => row.role === 'tool' ? { ...row, content: original.get(row.tool_call_id) } : row) }
    const saved = Buffer.byteLength(JSON.stringify(previous)) - Buffer.byteLength(JSON.stringify(final))
    assert.ok(saved > 4_000)
    t.diagnostic('final request bytes, original and compacted: ' + Buffer.byteLength(JSON.stringify(previous)) + ', ' + Buffer.byteLength(JSON.stringify(final)))
    const lastMeasurement = rows.filter(row => row.operation === 'simulation_main' && row.outcome === 'succeeded').at(-1)
    assert.equal(lastMeasurement.details.savedToolResultBytes, saved)
    assert.equal(lastMeasurement.details.compactedToolResults, compacted.length)
    assert.doesNotMatch(JSON.stringify(rows), /example\.com|纸质票/u)
  })
})


test('routine closing can omit its reason and confirmed read payloads succeed', async t => {
  const diagnostics = spy()
  const h = fixture({ diagnostics, script: (_request, index) => index === 0 ? tools(toolCall('simGetUnreadMessages', {}))
    : tools(toolCall('simFinishTurn', { choice: 'chat', messages: ['正常收尾'], markRead: false })) })
  t.after(() => h.runtime.stop())
  await h.ingest()
  await settled(h, 2)
  assert.equal(h.sent.length, 1)
  for (const operation of ['simGetUnreadMessages', 'simFinishTurn']) {
    assert.deepEqual(diagnostics.events.filter(row => row.operation === operation).map(row => row.outcome), ['started', 'succeeded'])
  }
  const finish = h.calls[1].tools.find(tool => tool.function.name === 'simFinishTurn').function.parameters
  assert.equal(finish.properties.markRead.type, 'boolean')
  assert.equal(Object.hasOwn(finish.properties, 'throughSeq'), false)
  assert.equal(JSON.parse(h.kv.get(sessionKey(GROUP))).lastReadThroughSeq, 0)
})

test('direct greetings send and finish in one compact request while composite tasks keep their tools', async t => {
  const recallQueries = []
  const h = fixture({ readSemanticMemory: async (_target, query) => { recallQueries.push(query) },
    script: (_request, round) => tools(toolCall('simFinishTurn', round === 0
    ? { choice: 'chat', messages: ['你好呀！'], markRead: true } : { choice: 'silent' })) })
  t.after(() => h.runtime.stop())
  await h.ingest('你好！')
  await settled(h, 1)
  assert.deepEqual(recallQueries, [])
  h.clock.value += 60_000
  await h.ingest('按我们最后定的时间，帮我查清楚，然后提前十分钟提醒。')
  await settled(h, 2)
  const [hello, action] = h.calls
  assert.deepEqual(hello.tools.map(tool => tool.function.name), ['simFinishTurn'])
  const parameters = hello.tools[0].function.parameters
  assert.deepEqual(parameters.properties.choice.enum, ['chat', 'silent'])
  assert.equal(parameters.properties.memories, undefined)
  assert.equal(parameters.properties.goal, undefined)
  assert.equal(h.sent.length, 1)
  assert.match(JSON.stringify(h.sent[0]), /你好呀！/u)
  assert.ok(action.tools.some(tool => tool.function.name === 'searchInformationTool'))
  assert.ok(action.tools.some(tool => tool.function.name === 'simGetRecentMessages'))
  assert.ok(Buffer.byteLength(JSON.stringify(hello)) < 4_500)
  assert.match(JSON.stringify(hello.messages), /你好！/u)
  assert.doesNotMatch(JSON.stringify(hello.messages), /simRemember|simWaitForMessages/u)
  t.diagnostic('greeting and tool task first request bytes: ' + Buffer.byteLength(JSON.stringify(hello)) + ', ' + Buffer.byteLength(JSON.stringify(action)))
})

test('compact closing rejects an undisclosed argument before sending or marking messages read', async t => {
  const diagnostics = spy()
  const h = fixture({ diagnostics, script(request, round) {
    if (round === 0) return tools(toolCall('simFinishTurn', { choice: 'chat', messages: ['这条不应投递'], throughSeq: 1 }))
    assert.equal(request.tool_choice, 'required')
    assert.equal(request.tools[0].function.parameters.properties.throughSeq, undefined)
    return tools(toolCall('simFinishTurn', { choice: 'silent' }))
  } })
  t.after(() => h.runtime.stop())
  await h.ingest('你好！')
  await settled(h, 2)
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.sent, [])
  assert.equal(JSON.parse(h.kv.get(sessionKey(GROUP))).lastReadThroughSeq, 0)
  assert.ok(diagnostics.events.some(row => row.code === 'tool_schema_invalid' && row.details?.rule === 'additionalProperties'))
})

test('direct conversation can expand the authorized surface once and cannot execute an unoffered tool', async t => {
  const diagnostics = spy()
  const h = fixture({ diagnostics, isToolEnabled: name => name !== 'simDangerTool',
    script(request, round) {
      const names = request.tools.map(tool => tool.function.name)
      if (round === 0) {
        assert.deepEqual(names, ['simExpandTools', 'simFinishTurn'])
        assert.ok(Buffer.byteLength(JSON.stringify(request)) < 8_000)
        return tools(toolCall('ownerAdminTool', {}))
      }
      if (round === 1) return tools(toolCall('simExpandTools', {}))
      assert.ok(names.includes('simRemember'))
      assert.ok(names.includes('ownerAdminTool'))
      assert.ok(!names.includes('simDangerTool'))
      assert.ok(!names.includes('simExpandTools'))
      return tools(toolCall('simFinishTurn', { choice: 'chat', messages: ['我喜欢这种玩法。'] }))
    },
  })
  t.after(() => h.runtime.stop())
  await h.ingest('你觉得这款游戏好玩吗？')
  await settled(h, 3)
  assert.equal(h.calls.length, 3)
  assert.deepEqual(h.events, [])
  assert.equal(h.sent.length, 1)
  assert.ok(diagnostics.events.some(row => row.code === 'tool_not_offered'))
})

test('lookup keeps a narrow read surface and submits independent queries before the only reply', async t => {
  const batches = [[0, 1, 2], [3, 4, 5], [6]]
  const calls = batches.flatMap(batch => batch.map(index => toolCall('searchInformationTool', { query: '入口资料 ' + index })))
  const diagnostics = spy()
  const h = fixture({ diagnostics, maxToolRounds: 10, execute(_name, args) {
    const index = Number(args.query.at(-1))
    return { ok: true, result: '来源：https://example.com/entrance-' + index + '\n' +
      '公开活动通行说明，请以当天公布信息为准。'.repeat(850) + '\n最终更新：入口 ' + index + ' 需要现场签到。' }
  }, script(request, round) {
    const names = request.tools.map(tool => tool.function.name)
    assert.ok(names.includes('searchInformationTool'))
    assert.ok(names.includes('simFinishTurn'))
    assert.ok(!names.some(name => ['simSendMessage', 'simRemember', 'simGoal', 'ownerAdminTool'].includes(name)))
    assert.match(String(request.messages[0].content), /互不依赖.*一起提交/u)
    assert.doesNotMatch(String(request.messages[0].content), /【性格沉淀】/u)
    if (round < batches.length) return tools(...calls.slice(round * 3, round * 3 + batches[round].length))
    const evidence = request.messages.filter(row => row.role === 'tool')
    assert.deepEqual(evidence.map(row => row.tool_call_id), calls.map(call => call.id))
    for (const [index, row] of evidence.entries()) {
      assert.ok(row.content.includes('entrance-' + index))
      assert.ok(row.content.includes('入口 ' + index + ' 需要现场签到。'))
      assert.match(row.content, /【运行时行动回执】/u)
    }
    return tools(toolCall('simFinishTurn', { choice: 'chat', messages: ['七份公告都要求到场签到。'] }))
  } })
  t.after(() => h.runtime.stop())
  await h.ingest('比较这些入口，然后再决定走哪边。')
  await settled(h, 4)
  assert.equal(h.calls.length, 4)
  assert.equal(h.events.length, 7)
  assert.equal(h.sent.length, 1)
  assert.match(JSON.stringify(h.sent[0]), /七份公告都要求到场签到/u)
  const total = h.calls.reduce((bytes, request) => bytes + Buffer.byteLength(JSON.stringify(request)), 0)
  t.diagnostic('seven queries, four model requests, cumulative bytes: ' + total)
  assert.ok(total < 120_000)
})

test('lookup waits for the current batch and cannot open other tools after a temporary read', async t => {
  const diagnostics = spy()
  const h = fixture({ diagnostics, ephemeralTools: true, execute: () => ({ ok: true, result: '北门签到。' }),
    script(request, round) {
      if (round === 0) return tools(toolCall('simFinishTurn', { choice: 'chat', messages: ['尚未核实的地点。'] }),
        toolCall('searchInformationTool', { query: '入口公告' }))
      assert.ok(!request.tools.some(tool => tool.function.name === 'simExpandTools'))
      assert.ok(request.messages.some(row => row.role === 'tool' && row.content.includes('北门签到')))
      return tools(toolCall('simFinishTurn', { choice: 'chat', messages: ['请在北门签到。'] }))
    },
  })
  t.after(() => h.runtime.stop())
  await h.ingest('联网查一下入口公告。')
  await settled(h, 2)
  assert.equal(h.events.length, 1)
  assert.equal(h.sent.length, 1)
  assert.match(JSON.stringify(h.sent[0]), /请在北门签到/u)
  assert.ok(diagnostics.events.some(row => row.code === 'finish_read_batch_pending'))
})

test('a failed follow-up request leaves newly retrieved unread rows outside the modeled watermark', async t => {
  const h = fixture({ rawModel(_request, round) {
    if (round === 0) return { choices: [{ message: tools(toolCall('simGetUnreadMessages', { limit: 5 })) }] }
    return { error: 'provider rejected the request', failure_kind: 'context_length_exceeded' }
  } })
  t.after(() => h.runtime.stop())
  await h.ingest('还未展示的前一条', '50000', { at: false })
  await h.ingest('这条是新的请求。', '40000')
  await settled(h, 2)
  const state = JSON.parse(h.kv.get(sessionKey(GROUP)))
  assert.ok(h.calls[1].messages.some(row => row.role === 'tool' && row.content.includes('还未展示的前一条')))
  assert.equal(state.modelSeenSeqs.includes(state.unread.find(message => message.text === '还未展示的前一条').seq), false)
  assert.equal(state.lastReadThroughSeq, 0)
})

test('identical successful page evidence keeps a single body and both original action receipts', async t => {
  const result = { ok: true, result: '来源：https://example.com/same\n' + '资料原文。'.repeat(140) }
  const h = fixture({ maxToolRounds: 9, execute: () => result, script: (_request, round) => round < 2
    ? tools(toolCall('searchInformationTool', { query: '同一份公告' })) : tools(toolCall('simFinishTurn', { choice: 'silent' })) })
  t.after(() => h.runtime.stop())
  await h.ingest('复查两次这份公告。')
  await settled(h, 3)
  const [older, latest] = h.calls[2].messages.filter(row => row.role === 'tool')
  assert.match(older.content, /相同正文见本轮较新的工具结果/u)
  assert.ok(older.content.includes(latest.tool_call_id))
  assert.equal(older.content.includes('资料原文。'), false)
  assert.match(latest.content, /资料原文。/u)
  assert.notEqual(older.content.match(/receipt:[\w-]+/u)[0], latest.content.match(/receipt:[\w-]+/u)[0])
  assert.equal(h.events.length, 2)
})

test('a refused finish call is explained to the model, corrected quietly and described without its content', async t => {
  const params = { choice: 'chat', reason: '群聊收尾', messages: ['修改后成功发送'] }
  const invalidJson = toolCall('simFinishTurn', params)
  invalidJson.function.arguments = '{"reason":'
  const cases = [
    { code: 'tool_arguments_invalid', cause: /有效 JSON 对象/u, message: tools(invalidJson) },
    { code: 'tool_schema_invalid', cause: /choice 缺少必填项/u, field: 'choice', rule: 'required',
      message: tools(toolCall('simFinishTurn', { markRead: true })) },
    { code: 'tool_schema_invalid', cause: /要求 字符串，收到 对象/u, field: 'messages.items', rule: 'type',
      message: tools(toolCall('simFinishTurn', { ...params, messages: [{ text: 'PRIVATE-SHAPE-CONTENT' }] })) },
    { code: 'tool_schema_invalid', cause: /要求 数组，收到 null/u, field: 'messages', rule: 'type',
      message: tools(toolCall('simFinishTurn', { ...params, messages: null })) },
    { code: 'tool_schema_invalid', cause: /reason 字符数不足/u, field: 'reason', rule: 'minLength', message: tools(toolCall('simFinishTurn', { ...params, reason: '' })) },
    { code: 'tool_schema_invalid', cause: /replyToSeq 只能与本次 messages 一起使用/u, field: 'replyToSeq', rule: 'requires_messages',
      message: tools(toolCall('simFinishTurn', { choice: 'chat', replyToSeq: 1 })) },
    { code: 'tool_content_blocked', cause: /触发了宿主出站内容检查/u, message: tools(toolCall('simFinishTurn', { ...params, reason: 'fixture-private-value' })) },
    { code: 'finish_read_range_invalid', cause: /throughSeq 超出本轮已读范围/u, field: 'throughSeq', rule: 'read_through',
      message: tools(toolCall('simFinishTurn', { ...params, throughSeq: 999 })) },
    { code: 'finish_reply_reference_invalid', cause: /replyToSeq 不在本轮可引用的序号内/u, field: 'replyToSeq', rule: 'visible_sequence',
      message: tools(toolCall('simFinishTurn', { ...params, replyToSeq: 999 })) },
    { code: 'finish_messages_missing', cause: /需要把正文放进 messages/u,
      message: { ...tools(toolCall('simFinishTurn', { choice: 'chat', reason: '群聊收尾' })), content: '这一段正文在工具参数外。' } },
  ]
  for (const { code, cause, field, rule, message } of cases) {
    await t.test(code, async t => {
      const rows = [], batches = []
      const alerts = createAgentFailureAlerts({ channel: 'qq', logger: { error() {} },
        async deliver(batch) { batches.push(batch); return { state: 'confirmed' } },
      })
      const diagnostics = createAgentDiagnostics({
        sink: { async append(row) { rows.push(row); return true } },
        logger: { info() {}, warn() {}, error() {} }, onFailure: alerts.report,
      })
      const h = fixture({ diagnostics, logger: diagnostics.logger, allowsToolInput: value => !value.includes('fixture-private-value'),
        script: (_request, index) => index === 0 ? message : tools(toolCall('simFinishTurn', params)) })
      t.after(async () => { h.runtime.stop(); await diagnostics.flush(); await alerts.close() })
      if (code === 'finish_read_range_invalid') await h.ingest('更早一条未展示的背景消息', '50000', { at: false })
      await h.ingest()
      await settled(h, 2)
      await diagnostics.flush()
      await alerts.close()
      assert.equal(h.calls.length, 2)
      if (field === 'choice') {
        assert.match(h.calls[1].messages.find(row => row.role === 'tool').content, /"choice":"silent","markRead":true/u)
      }
      if (field?.startsWith('messages')) {
        assert.match(h.calls[1].messages.find(row => row.role === 'tool').content, /"choice":"chat","messages":\["实际回复"\]/u)
      }
      assert.equal(h.sent.length, 1)
      assert.ok(JSON.stringify(h.sent[0]).includes(params.messages[0]))
      const finishRows = rows.filter(row => row.operation === 'simFinishTurn')
      assert.deepEqual(finishRows.map(row => [row.outcome, row.code]), [['failed', code], ['started', undefined], ['succeeded', 'completed']])
      const refusal = finishRows[0]
      if (field) assert.deepEqual([refusal.details.field, refusal.details.rule], [field, rule])
      if (code === 'finish_read_range_invalid') assert.equal(refusal.details.limit, 0)
      // A message written as an object leaves its key names only.
      assert.equal(refusal.details.actualShape, field === 'messages.items' ? 'text' : undefined)
      const text = batches.map(formatQqOwnerAlerts).join('\n')
      if (code === 'tool_content_blocked') {
        // Host-forbidden content is reported at once: the model must not try to send it again.
        assert.equal(refusal.details.result, 'not_dispatched')
        assert.match(text, cause)
        assert.ok(text.includes(`错误码 ${code}`))
        assert.ok(text.includes(`追踪编号 ${refusal.traceId}`))
      } else {
        // The model was told why and corrected the call, so the QQ owner is not told.
        assert.equal(refusal.details.result, 'retry_scheduled')
        assert.equal(refusal.details.attempt, 1); assert.ok(refusal.details.maxAttempts > 1)
        assert.deepEqual(batches, [])
      }
      assert.doesNotMatch(JSON.stringify({ rows, batches, text }), /fixture-private-value|PRIVATE-SHAPE-CONTENT|这一段正文在工具参数外|修改后成功发送/u)
    })
  }
})

test('a refusal the model never corrects is reported once when the turn ends', async t => {
  const rows = [], batches = []
  const alerts = createAgentFailureAlerts({ channel: 'qq', logger: { error() {} },
    async deliver(batch) { batches.push(batch); return { state: 'confirmed' } } })
  const diagnostics = createAgentDiagnostics({ sink: { async append(row) { rows.push(row); return true } },
    logger: { info() {}, warn() {}, error() {} }, onFailure: alerts.report })
  const h = fixture({ diagnostics, logger: diagnostics.logger,
    script: (_request, index) => index === 0
      ? tools(toolCall('simFinishTurn', { choice: 'chat', reason: '群聊收尾', messages: [{ text: 'PRIVATE-SHAPE-CONTENT' }] })) : quiet() })
  t.after(async () => { h.runtime.stop(); await diagnostics.flush(); await alerts.close() })
  await h.ingest()
  await settled(h, 2)
  await diagnostics.flush()
  await alerts.close()
  assert.equal(h.sent.length, 0)
  const refusals = rows.filter(row => row.operation === 'simFinishTurn' && row.outcome === 'failed')
  assert.deepEqual(refusals.map(row => [row.code, row.details.field, row.details.actualShape, row.details.result]), [
    ['tool_schema_invalid', 'messages.items', 'text', 'retry_scheduled'],
    ['tool_schema_invalid', 'messages.items', 'text', 'retry_exhausted']])
  assert.deepEqual([refusals[1].details.attempt, refusals[1].details.maxAttempts], [2, 8])
  const text = batches.map(formatQqOwnerAlerts).join('\n')
  assert.match(text, /要求 字符串，收到 对象/u)
  assert.ok(text.includes('错误码 tool_schema_invalid'))
  assert.ok(text.includes(`追踪编号 ${refusals[1].traceId}`))
  assert.doesNotMatch(JSON.stringify({ rows, batches, text }), /PRIVATE-SHAPE-CONTENT|群聊收尾/u)
})

test('finish accepts the serialized string array on the first call and sends only its text', async t => {
  const diagnostics = spy()
  const h = fixture({ diagnostics, script: () => tools(toolCall('simFinishTurn', {
    choice: 'chat', messages: JSON.stringify(['直接完成收尾']),
  })) })
  t.after(() => h.runtime.stop())
  await h.ingest()
  await settled(h, 1)
  assert.equal(h.calls.length, 1)
  assert.equal(h.sent.length, 1)
  assert.match(JSON.stringify(h.sent[0]), /直接完成收尾/u)
  assert.doesNotMatch(JSON.stringify(h.sent[0]), /\[\\"直接完成收尾/u)
  assert.deepEqual(diagnostics.events.filter(row => row.operation === 'simFinishTurn').map(row => row.outcome), ['started', 'succeeded'])
})

test('a full continuation send window is shown before tool selection and yields one QQ alert tied to the finish receipt', async t => {
  for (const at of [false, true]) await t.test(at ? 'direct mention' : 'continuation', async t => {
    const rows = [], batches = []
    const alerts = createAgentFailureAlerts({ channel: 'qq', logger: { error() {} },
      async deliver(batch) { batches.push(batch); return { state: 'confirmed' } } })
    const diagnostics = createAgentDiagnostics({ sink: { async append(row) { rows.push(row); return true } },
      logger: { info() {}, warn() {}, error() {} }, onFailure: alerts.report })
    let dispatches = 0
    const h = fixture({ diagnostics, withDiagnosticScope: (scope, operation, run) => diagnostics.run(scope, operation, run),
      send() { dispatches++; return { ok: true, messageId: 'confirmed' } },
      script: () => tools(toolCall('simFinishTurn', { choice: 'chat', messages: ['这条测试正文只能在额度允许时发送'] })) })
    t.after(async () => { h.runtime.stop(); await diagnostics.flush(); await alerts.close() })
    const state = JSON.parse(h.kv.get(sessionKey(GROUP)))
    state.conversation = { activeUntil: BASE_AT + 300_000, interlocutorIds: ['40000'] }
    state.lastAiSendAt = BASE_AT - 61_000
    state.sendTimes = Array(10).fill(state.lastAiSendAt)
    h.kv.set(sessionKey(GROUP), JSON.stringify(state))
    await h.ingest('接着刚才的游戏聊', '40000', { at })
    await settled(h)
    await diagnostics.flush()
    await alerts.close()
    const turnContext = h.calls[0].messages.at(-1).content
    const receipt = JSON.parse(h.kv.get(characterKey(h.scope()))).receipts.find(item => item.toolName === 'simFinishTurn')
    const failures = rows.filter(row => row.outcome === 'failed' || row.outcome === 'unknown')
    if (at) {
      assert.doesNotMatch(turnContext, /当前发送额度为 0/u)
      assert.equal(dispatches, 1)
      assert.equal(receipt.status, 'succeeded')
      assert.deepEqual(failures, [])
      assert.deepEqual(batches, [])
      return
    }
    assert.match(turnContext, /当前发送额度为 0.*省略 messages.*延后查询/u)
    assert.equal(dispatches, 0)
    assert.equal(receipt.status, 'failed')
    assert.deepEqual(failures.map(row => [row.operation, row.code]), [['simSendMessage', 'sim_send_hour_limit'], ['simFinishTurn', 'finish_send_failed']])
    const [send, finish] = failures
    assert.deepEqual(send.details, { step: 'send_budget', limit: 10, dispatched: false, result: 'not_dispatched' })
    assert.equal(finish.details.causeEventId, send.id)
    assert.equal(finish.traceId, send.traceId)
    assert.equal(batches.flatMap(batch => batch.alerts).length, 1)
    assert.match(batches.map(formatQqOwnerAlerts).join('\n'), /普通续聊已达到过去一小时的发送条数上限/u)
    assert.doesNotMatch(JSON.stringify([rows, batches]), /这条测试正文/u)
  })
})

test('a single nested string array works for both send and finish', async t => {
  for (const name of ['simSendMessage', 'simFinishTurn']) await t.test(name, async t => {
    const diagnostics = spy(), message = '双层数组中的正文'
    const h = fixture({ diagnostics, script: (_request, index) => index > 0
      ? tools(toolCall('simFinishTurn', { choice: 'silent' }))
      : tools(toolCall(name, { ...(name === 'simSendMessage' ? { continuation: 'chat' } : { choice: 'chat' }), messages: [[message]] })) })
    t.after(() => h.runtime.stop())
    await h.ingest()
    const calls = name === 'simSendMessage' ? 2 : 1
    await settled(h, calls)
    assert.equal(h.calls.length, calls)
    assert.equal(h.sent.length, 1)
    assert.match(JSON.stringify(h.sent[0]), /双层数组中的正文/u)
    assert.ok(!diagnostics.events.some(row => row.operation === name && row.code === 'tool_schema_invalid'))
  })
})

test('simSendMessage reports unsupported objects and can unwrap a plain text message', async t => {
  const diagnostics = spy()
  const h = fixture({ diagnostics, script(_request, index) {
    if (index === 0) return tools(toolCall('simSendMessage', { messages: [{ text: 'PRIVATE-TOOL-VALUE', atUserIds: ['1234'] }] }))
    if (index === 1) return tools(toolCall('simSendMessage', { messages: [{ text: '已通过纯文本对象发送' }] }))
    return tools(toolCall('simFinishTurn', { choice: 'silent', reason: '发送完成' }))
  } })
  t.after(() => h.runtime.stop())
  await h.ingest()
  await settled(h, 3)
  const failed = diagnostics.events.find(row => row.operation === 'simSendMessage' && row.code === 'tool_schema_invalid')
  assert.deepEqual(failed.details, { field: 'messages.items', rule: 'type', expectedType: 'string', actualType: 'object', actualShape: 'atUserIds.text',
    result: 'retry_scheduled', attempt: 1, maxAttempts: 8 })
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE-TOOL-VALUE/u)
  assert.match(h.calls[1].messages.find(row => row.role === 'tool').content, /"messages":\["你好"\]/u)
  assert.equal(h.sent.length, 1)
  assert.match(JSON.stringify(h.sent[0]), /已通过纯文本对象发送/u)
})

test('simFinishTurn lifts a single message/reply/mention object cleanly while keeping routing checks and rejecting conflicts', async t => {
  const diagnostics = spy()
  const h = fixture({ diagnostics, script(_request, index) {
    if (index === 0) return tools(toolCall('simFinishTurn', {
      choice: 'chat',
      messages: [{ message: '引用回复的正文', replyToSeq: 1, atUserIds: ['40000'] }],
    }))
    return quiet()
  } })
  t.after(() => h.runtime.stop())
  await h.ingest()
  await settled(h, 1)
  assert.equal(h.calls.length, 1)
  assert.equal(h.sent.length, 1)
  assert.match(JSON.stringify(h.sent[0]), /引用回复的正文/u)
  assert.ok(!diagnostics.events.some(row => row.operation === 'simFinishTurn' && row.code === 'tool_schema_invalid'))

  // A conflict with an existing top-level field still fails schema validation with actualShape.
  const diagnostics2 = spy()
  const h2 = fixture({ diagnostics: diagnostics2, script(_request, index) {
    if (index === 0) return tools(toolCall('simFinishTurn', {
      choice: 'chat',
      replyToSeq: 1,
      messages: [{ message: 'PRIVATE-CONFLICT', replyToSeq: 1 }],
    }))
    if (index === 1) return tools(toolCall('simFinishTurn', { choice: 'chat', messages: ['改正后的正文'] }))
    return quiet()
  } })
  t.after(() => h2.runtime.stop())
  await h2.ingest()
  await settled(h2, 2)
  const failed = diagnostics2.events.find(row => row.operation === 'simFinishTurn' && row.code === 'tool_schema_invalid')
  assert.equal(failed.details.actualShape, 'message.replyToSeq')
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE-CONFLICT/u)
  assert.equal(h2.sent.length, 1)
  assert.match(JSON.stringify(h2.sent[0]), /改正后的正文/u)
})

test('a quote left over after a confirmed send is removed from a finish-only call', async t => {
  const diagnostics = spy()
  const h = fixture({ diagnostics, script(request, index) {
    if (index === 0) return tools(toolCall('simSendMessage', { messages: ['群里只会收到这一句话'], replyToSeq: 1 }))
    assert.match(request.messages.at(-1).content, /本轮已有消息确认发送/u)
    return tools(toolCall('simFinishTurn', { choice: 'silent', markRead: true, replyToSeq: 1 }))
  } })
  t.after(() => h.runtime.stop())
  await h.ingest()
  await settled(h, 2)
  assert.equal(h.calls.length, 2)
  assert.equal(h.sent.length, 1)
  assert.equal(JSON.parse(h.kv.get(sessionKey(GROUP))).lastReadThroughSeq, 1)
  assert.deepEqual(diagnostics.events.filter(row => row.operation === 'simFinishTurn').map(row => [row.outcome, row.code]), [
    ['succeeded', 'finish_unused_reply_reference_removed'], ['started', undefined], ['succeeded', 'completed'],
  ])
})

test('markRead can finish a directed reply with an earlier unread gap', async t => {
  for (const readInSameBatch of [false, true]) await t.test(readInSameBatch ? 'with a read in the same batch' : 'with only the directed message shown', async t => {
    const diagnostics = spy(), h = fixture({ diagnostics, script(request) {
      const wake = request.messages.find(message => message.role === 'user' && typeof message.content === 'string' && message.content.includes('本轮可引用的消息证据'))
      assert.match(wake.content, /本轮可引用的消息证据：message:2866$/u)
      const finish = toolCall('simFinishTurn', { choice: 'chat', messages: ['接着点名的话题'], markRead: true })
      return readInSameBatch ? tools(toolCall('simGetUnreadMessages', {}), finish) : tools(finish)
    } })
    t.after(() => h.runtime.stop())
    const stored = JSON.parse(h.kv.get(sessionKey(GROUP)))
    h.kv.set(sessionKey(GROUP), JSON.stringify({ ...stored, seq: 2861, lastReadThroughSeq: 2861 }))
    for (let n = 0; n < 4; n++) await h.ingest('背景消息', '50000', { at: false })
    await h.ingest('被点名的话题')
    await settled(h, 1)
    assert.equal(h.calls.length, 1); assert.equal(h.sent.length, 1)
    const state = JSON.parse(h.kv.get(sessionKey(GROUP)))
    assert.equal(state.lastReadThroughSeq, 2861)
    assert.deepEqual(state.unread.map(message => message.seq), [2862, 2863, 2864, 2865, 2866])
    const result = JSON.parse(state.agentHistory.find(message => message.role === 'tool' && message.name === 'simFinishTurn').content)
    assert.equal(result.readStatus, 'succeeded'); assert.equal(result.readThroughSeq, 2861)
    if (readInSameBatch) {
      const read = JSON.parse(state.agentHistory.find(message => message.role === 'tool' && message.name === 'simGetUnreadMessages').content)
      assert.equal(read.readThroughSeq, 2866)
    }
    assert.deepEqual(diagnostics.events.filter(row => row.operation === 'simFinishTurn').map(row => row.outcome), ['started', 'succeeded'])
  })
})

test('failed closing validation or review cannot be bypassed by a later failure explanation', async t => {
  for (const mode of ['parameters', 'review']) {
    const diagnostics = spy(), h = fixture({ diagnostics, consistencyEnabled: mode === 'review',
      review: async () => { throw Error('private-review-provider-body') },
      rawModel(_request, index) {
        return index === 0 ? { choices: [{ message: tools(toolCall('simFinishTurn', {
          choice: 'chat', reason: mode === 'parameters' ? '' : '普通回复', messages: ['原始待审核回复'],
        })) }] } : failedResponse
      } })
    t.after(() => h.runtime.stop()); await h.ingest(); await settled(h, 2)
    assert.equal(h.calls.length, 2, mode); assert.equal(h.sent.length, 0, mode)
    assert.ok(diagnostics.events.some(row => row.operation === 'simulation_failure_notice' && row.code === 'notice_not_authorized'))
    // A refused closing that is never corrected is recorded as a scheduled retry and once more as the final report.
    const refused = diagnostics.events.filter(row => row.stage === 'tool' && row.operation === 'simFinishTurn' && row.outcome === 'failed')
    assert.deepEqual(refused.map(row => row.details?.result), mode === 'parameters' ? ['retry_scheduled', 'retry_exhausted'] : [undefined])
  }
})

test('ephemeral tool reads stay inside the original model chain without an additional failure explanation', async t => {
  const diagnostics = spy(), h = fixture({ diagnostics, ephemeralTools: true,
    execute: () => ({ ok: true, result: 'private-ephemeral-body' }),
    rawModel(_request, index) {
      return index === 0 ? { choices: [{ message: tools(toolCall('searchInformationTool', {})) }] } : failedResponse
    } })
  t.after(() => h.runtime.stop()); await h.ingest(); await settled(h, 2)
  assert.equal(h.calls.length, 2); assert.equal(h.events.length, 1); assert.equal(h.sent.length, 0)
  assert.ok(diagnostics.events.some(row => row.code === 'notice_not_authorized'))
  assert.doesNotMatch(JSON.stringify(diagnostics.events), /private-ephemeral-body/)
})

test('tool round exhaustion records a terminal diagnostic and attempts one tool-free persisted explanation', async t => {
  const diagnostics = spy(), h = fixture({ diagnostics, maxToolRounds: 4,
    rawModel(request, index) {
      if (index < 4) return { choices: [{ message: tools(toolCall('privateToolIdentifier123', {})) }] }
      assert.deepEqual(request.tools, []); assert.equal(request.tool_choice, 'none'); return reply(notice)
    } })
  t.after(() => h.runtime.stop()); await h.ingest(); await settled(h, 5)
  assert.equal(h.calls.length, 5); assert.equal(h.events.length, 0); assert.equal(h.sent.length, 1)
  assert.ok(diagnostics.events.some(row => row.operation === 'simulation_tool' && row.outcome === 'failed' && row.code === 'tool_not_available'))
  assert.doesNotMatch(JSON.stringify(diagnostics.events), /privateToolIdentifier123/u)
  assert.ok(diagnostics.events.some(row => row.operation === 'simulation_turn' && row.code === 'tool_budget_exhausted' && row.outcome === 'failed'))
})


test('model explanations and unavailable-model fallbacks preserve earlier chat and do not reinforce long-term meme memory', async t => {
  for (const fallbackOnly of [false, true]) {
    const explanatoryText = '回声提示：这次没能取得结果。'
    const memoryKey = `${sessionKey(GROUP)}:memories`
    const clock = { value: BASE_AT }, kv = new Map(), diagnostics = spy()
    const originalMeme = [{ id: 'meme-existing', kind: 'meme', content: '回声提示', count: 4, done: false,
      createdAt: BASE_AT - 1000, updatedAt: BASE_AT - 1000, source: 'admin' }]
    kv.set(memoryKey, JSON.stringify(originalMeme))
    const h = fixture({ kv, clock, diagnostics, ...(fallbackOnly ? { failureNoticeFallback: explanatoryText } : {}),
      rawModel(_request, index) {
        if (index === 0) return { choices: [{ message: tools(toolCall('simFinishTurn', {
          choice: 'chat', reason: '普通聊天', messages: ['前一轮确认过的正常回复'],
        })) }] }
        return index === 1 || fallbackOnly ? failedResponse : reply(explanatoryText)
      } })
    t.after(() => h.runtime.stop()); await h.ingest('第一轮正常聊天'); await settled(h)
    const before = JSON.parse(h.kv.get(sessionKey(GROUP)))
    assert.equal(h.sent.length, 1); assert.equal(h.groupReplyRecords.length, 1); assert.equal(h.episodeRecords.length, 1)
    const firstWrite = h.writes.length
    h.clock.value += CHARACTER_MIN_WAKE_MS + 1000
    await h.ingest('第二轮失败请求'); await settled(h, 3)
    assert.equal(h.calls.length, 3); assert.equal(h.sent.length, 2)
    assert.ok(JSON.stringify(h.sent[1]).includes(explanatoryText))
    const after = JSON.parse(h.kv.get(sessionKey(GROUP)))
    assert.deepEqual(after.agentHistory, before.agentHistory)
    assert.deepEqual(after.lastConfirmedChat, before.lastConfirmedChat)
    assert.equal(h.groupReplyRecords.length, 1); assert.equal(h.episodeRecords.length, 1)
    assert.deepEqual(JSON.parse(h.kv.get(memoryKey)), originalMeme)
    assert.equal(h.writes.slice(firstWrite).some(row => row.key === memoryKey), false)
    assert.doesNotMatch(JSON.stringify(after.agentHistory), /回声提示|第二轮失败请求/)
  }
})

test('a scheduled simulation turn establishes diagnostics from its resolved binding and actual trigger message', async t => {
  const account = { platform: 'qq', namespace: 'global', id: BOT }, target = { account, kind: 'group', id: GROUP }
  const binding = createAgentBindingDirectory({ version: 1, agents: [{ id: 'role', personaId: 'default' }],
    connections: [{ id: 'connection', platform: 'qq', namespace: 'global', accountId: BOT }],
    bindings: [{ connectionId: 'connection', kind: 'group', conversationId: GROUP, agentId: 'role' }] }, 'one').resolve(target)
  const rows = [], diagnostics = createAgentDiagnostics({ sink: { async append(row) { rows.push(row); return true } } })
  const scopes = [], h = fixture({ diagnostics,
    getPersona: () => ({ personaId: 'agent:role', persona: { name: '希洛' }, systemContent: '', binding }),
    withDiagnosticScope(scope, operation, run) { scopes.push(scope); return diagnostics.run(scope, operation, run) },
    rawModel(_request, index) { return index === 0 ? failedResponse : reply(notice) } })
  t.after(() => h.runtime.stop()); await h.ingest(); await settled(h, 2); await diagnostics.flush()
  assert.equal(scopes.length, 1); assert.equal(scopes[0].kind, 'conversation')
  assert.equal(scopes[0].binding.id, binding.id); assert.match(scopes[0].messageId, /^test-/)
  const operations = rows.filter(row => row.stage === 'model' || row.stage === 'tool')
  assert.ok(operations.length > 0)
  assert.ok(operations.every(row => row.scope.kind === 'conversation' && row.scope.binding.id === binding.id && row.scope.messageId === scopes[0].messageId))
  assert.equal(new Set(operations.map(row => row.traceId)).size, 1)
})
