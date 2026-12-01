import assert from 'node:assert/strict'
import test from 'node:test'
import { createSimulationRuntime } from '../dist/backend/modules/simulation/infrastructure/simulationRuntime.js'
import { createDefaultSimSession } from '../dist/backend/modules/simulation/domain/simConfig.js'
import { decodeQqIncomingMessage } from '../dist/backend/adapters/qqMessage.js'

// Prompt caching only pays off when a later request starts with exactly what was sent before.
// These tests hold the simulation turn to that: within one phase the tool definitions, the system
// prompt and the history are carried over byte-for-byte, a later round only appends its tool
// exchange, and the facts that change every round stay in the last message.
// Deliberate breaks outside this scope: entering the closing phase, withdrawing simExpandTools once
// temporary material was read, repeated-read compaction and budget trimming.

const BOT = '3094088525', GROUP = '80186', BASE_AT = 1_790_000_000_000
const sessionKey = groupId => `shiloh:sim:g:${groupId}`
const WAKE = '【当前时间】', TURN_CONTEXT = '【本轮执行检查】'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const bytes = value => JSON.stringify(value)
let callSequence = 0, incomingMessageId = 0
const toolCall = (name, args) => ({ id: `prefix-call-${++callSequence}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const toolCalls = (...items) => ({ role: 'assistant', content: '', tool_calls: items })
const finishSilent = () => toolCalls(toolCall('simFinishTurn', { choice: 'silent', reason: '本轮无需发言' }))
const search = query => toolCalls(toolCall('searchInformationTool', { query }))

async function waitFor(check, description, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(25)
  }
  assert.fail(`等待超时：${description}`)
}

/** No model, network or QQ adapters: only the compiled production runtime assembles the requests. */
function fixture(script) {
  const kv = new Map(), clock = { value: BASE_AT }, calls = [], errors = []
  const state = createDefaultSimSession(clock.value)
  state.bootstrapSent = true
  state.botId = BOT
  state.wakeConfig.triggers.probability = 0
  state.nextProactiveCheckAt = 0
  kv.set(sessionKey(GROUP), JSON.stringify(state))
  const definitions = ['searchInformationTool', 'ownerAdminTool', 'simDangerTool'].map(name => ({
    name, description: `测试隔离工具 ${name}`, parameters: { type: 'object', properties: {}, required: [] },
    async execute(args) { return { ok: true, result: `公开搜索结果 ${JSON.stringify(args)}` } },
  }))
  const runtime = createSimulationRuntime({
    redis: {
      async get(key) { return kv.has(key) ? kv.get(key) : null },
      async set(key, value) { kv.set(key, value); return 'OK' },
      async del(...keys) { let count = 0; for (const key of keys) if (kv.delete(key)) count += 1; return count },
    },
    now: () => clock.value, random: () => 0.99,
    logger: { info() {}, warn(...args) { errors.push(args.join(' ')) }, error(...args) { errors.push(args.map(String).join(' ')) } },
    getSelf: () => ({ id: BOT, name: '希洛' }),
    getPersona: () => ({ personaId: 'shiloh', persona: { name: '希洛' }, systemContent: '喜欢独立游戏' }),
    getSection: () => ({ enabled: true, allGroups: false, groups: [GROUP],
      extraTools: definitions.map(tool => tool.name), toolPolicy: { mode: 'legacy' },
      wake: { probability: 0, batchWindowMs: 1000, maxWakePerMinute: 100, maxWakePerHour: 100, proactiveProbability: 0, proactiveIdleMs: 60_000 },
      turn: { maxToolRounds: 8, minSendGapMs: 0, maxTurnsPerDay: 100 },
      rhythm: { enabled: false }, mood: { enabled: false }, userStyle: { enabled: false } }),
    getExecutionConfig: () => ({ useTools: true }),
    getExtraTools: names => definitions.filter(tool => names.includes(tool.name)),
    async YTapi(request) {
      calls.push(structuredClone(request))
      return { choices: [{ message: await script(request, calls.length - 1) }], usage: { total_tokens: 10 }, model: 'offline-test' }
    },
    async sendGroupMessage() { return { ok: true, messageId: 'sent' } },
  })
  return {
    runtime, clock, calls, errors,
    async ingest(text) {
      const incoming = decodeQqIncomingMessage({ group_id: GROUP, self_id: BOT, user_id: '40000', message_id: `prefix-${++incomingMessageId}`,
        message_type: 'group', msg: text, atBot: true, message: [{ type: 'at', data: { qq: BOT } }, { type: 'text', data: { text } }],
        sender: { nickname: '群友40000' } }, { now: clock.value })
      assert.ok(incoming)
      return runtime.ingest(incoming)
    },
  }
}

async function settled(h, minCalls) {
  await waitFor(async () => h.calls.length >= minCalls && !(await h.runtime.describeGroup(GROUP)).running,
    `simulation settles: ${h.errors.join(' | ')}`)
}

/** The per-round context closes the request; everything before it is what a provider may serve from cache. */
function stablePart(request) {
  const context = request.messages.at(-1)
  assert.equal(context?.role, 'user')
  assert.ok(context.content.startsWith(TURN_CONTEXT), 'the per-round context is the last message')
  return request.messages.slice(0, -1)
}

/** Asserts `next` starts with everything `previous` sent before its own per-round context and returns what was appended. */
function assertExtends(previous, next) {
  const stable = stablePart(previous)
  assert.equal(bytes(next.tools), bytes(previous.tools), 'tool definitions are unchanged')
  assert.equal(next.tool_choice, previous.tool_choice)
  assert.equal(bytes(stablePart(next).slice(0, stable.length)), bytes(stable), 'system prompt and history are carried over byte-for-byte')
  return stablePart(next).slice(stable.length)
}

function assertToolExchange(appended, name) {
  assert.equal(appended.length, 2, 'a round appends one assistant call and its tool reply')
  const [assistant, reply] = appended
  assert.deepEqual(assistant.tool_calls.map(call => call.function.name), [name])
  assert.deepEqual([reply.role, reply.tool_call_id, reply.name], ['tool', assistant.tool_calls[0].id, name])
}

const remainingRounds = request => JSON.parse(request.messages.at(-1).content.split('\n')[1]).remainingToolRounds

test('within one phase each later request extends the previous one: same tools and system prompt, history only appended, per-round facts last', async t => {
  const h = fixture((_request, index) => index === 0 ? search('独立游戏') : index === 1 ? search('新版本')
    : toolCalls(toolCall('simFinishTurn', { choice: 'chat', reason: '普通聊天', messages: ['已确认发送的正常回复'] })))
  t.after(() => h.runtime.stop())
  await h.ingest('看看这个游戏')
  await settled(h, 3)
  const [first, second, third] = h.calls
  assert.equal(h.calls.length, 3)
  assert.equal(first.messages[0].role, 'system')
  const names = first.tools.map(tool => tool.function.name)
  assert.ok(names.includes('simFinishTurn') && names.includes('searchInformationTool'))
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'en')), 'tool definitions keep a stable order')

  assertToolExchange(assertExtends(first, second), 'searchInformationTool')
  assertToolExchange(assertExtends(second, third), 'searchInformationTool')

  // The per-round context does change between rounds; carrying it in front would break the prefix.
  assert.notEqual(bytes(first.messages.at(-1)), bytes(second.messages.at(-1)))
  assert.ok(remainingRounds(first) > remainingRounds(second) && remainingRounds(second) > remainingRounds(third), 'remaining rounds count down in the tail')
  assert.equal(second.messages.filter(message => message.content.startsWith(TURN_CONTEXT)).length, 1, 'an earlier round context is not kept in the history')
})

test('a later turn in the same conversation starts from the previous turn: only the finish exchange, the new wake message and a new context are added', async t => {
  let step = 0
  const h = fixture(() => step++ === 0 ? search('独立游戏') : finishSilent())
  t.after(() => h.runtime.stop())
  await h.ingest('看看这个游戏')
  await settled(h, 2)
  const lastOfFirstTurn = h.calls[1]
  const firstWake = lastOfFirstTurn.messages[1]
  assert.ok(firstWake.content.startsWith(WAKE))

  h.clock.value += 5 * 60_000
  await h.ingest('这个游戏你觉得怎么样')
  await settled(h, 3)
  const appended = assertExtends(lastOfFirstTurn, h.calls[2])

  assert.deepEqual(appended.map(message => message.role), ['assistant', 'tool', 'user'])
  assert.equal(appended[0].tool_calls[0].function.name, 'simFinishTurn')
  assert.equal(appended[1].tool_call_id, appended[0].tool_calls[0].id)
  assert.ok(appended[2].content.startsWith(WAKE))
  assert.notEqual(appended[2].content.split('\n')[0], firstWake.content.split('\n')[0], 'the later time reaches the model through the new wake message only')
})
