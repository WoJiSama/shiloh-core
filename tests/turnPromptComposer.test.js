// 用假依赖验证回合提示词取数与拼装，
// 验证闲聊/任务两档裁剪、取数文本语义(记忆层不回退 args)、单层失败降级、
// 以及 report 观测输出的正确性。
import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { composeTurnPromptLayers } from "./helpers/runtime/turnPromptComposer.js"
import { CHAT_PROMPT_LAYERS, resolvePromptLayerProfile } from "../dist/backend/modules/conversation/domain/promptLayers.js"
import { clearPromptLayerCache } from "../dist/backend/modules/conversation/application/promptLayerCache.js"
import {buildTurnInteractionContext} from '../dist/backend/modules/conversation/domain/turnInteractionContext.js'
import {PersonaFeedbackManager} from './helpers/runtime/PersonaFeedbackManager.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 层缓存是模块级全局状态,测试间必须隔离
beforeEach(() => clearPromptLayerCache())

function buildDeps(overrides = {}) {
  const calls = { memory: [], workflow: [], knowledge: [] }
  const deps = {
    emotionManager: {
      getEmotionPromptForGroup: async () => "【情绪】E"
    },
    midtermSummaryManager: {
      getSummaryPrompt: async () => "【本群近期主线】S"
    },
    memoryManager: {
      getContextualMemoryPrompt: async (groupId, userId, text) => {
        calls.memory.push({ groupId, userId, text })
        return "【记忆】M"
      },
      getGroupWorkflowPrompt: async (groupId, text) => {
        calls.workflow.push({ groupId, text })
        return "【工作流】W"
      },
      getGroupKnowledgePrompt: async () => "【群知识】K"
    },
    knowledgeSearcher: {
      search: async text => {
        calls.knowledge.push(text)
        return { knowledgeContext: "KC" }
      }
    },
    personaFeedbackManager: {
      buildFeedbackPrompt: () => "【反馈】F"
    },
    calls,
    ...overrides
  }
  return deps
}

const CONFIG = {
  persona: { name: "希洛" },
  personaGuard: { enabled: true },
  emotionSystem: { enabled: true },
  memorySystem: { enabled: true },
  midtermMemory: { enabled: true }
}

const TURN = {
  groupId: "g1",
  userId: "u1",
  viewerSelfId: '99',
  event: { id: "evt" },
  messageText: "查一下这个",
  memoryText: "查一下这个",
  rawMessageText: "查一下这个",
  toneText: "查一下这个",
  cardText: "查一下这个",
  cardResponseKind: "chat",
  interactionContext: buildTurnInteractionContext({rawUserText: '查一下这个', botId: '99', speaker: {userId: '202'}})
}

const PRECOMPUTED = {
  identityBindings: "【身份绑定】I",
  workflowTeaching: "【工作流教学】WT",
  knowledgeTeaching: "【知识教学】KT",
  memberLookup: "【成员】ML",
  mergedTrigger: "【触发】T"
}

test("任务回合:指令与记忆资料分层拼装,report 统计正确", async () => {
  const deps = buildDeps()
  const profile = resolvePromptLayerProfile({ responseKind: "chat", modelIntent: "search" })
  const result = await composeTurnPromptLayers({
    config: CONFIG,
    profile,
    turn: TURN,
    precomputed: PRECOMPUTED,
    deps
  })

  for (const value of [
    ...Object.values(PRECOMPUTED), "【工作流】W", "【情绪】E", "【本轮互动】",
    "【希洛场景口吻】", "【反馈】F"
  ]) {
    assert.ok(result.prompt.includes(value), `缺少指令层: ${value}`)
  }
  for (const value of ["【记忆】M", "【本群近期主线】S", "【群知识】K", "【知识库参考】"]) {
    assert.ok(result.dataPrompt.includes(value), `缺少资料层: ${value}`)
    assert.ok(!result.prompt.includes(value), `资料进入了指令层: ${value}`)
  }
  assert.deepEqual(deps.calls.knowledge, [TURN.rawMessageText])
  assert.equal(result.report.profile, "task")
  assert.deepEqual(result.report.omitted, [])
  assert.deepEqual(result.report.included, Object.entries(result.layerValues)
    .filter(([, value]) => value)
    .map(([name, value]) => ({ name, chars: value.length })))
  assert.equal(result.report.totalChars, result.prompt.length + result.dataPrompt.length + 1)
})

test("闲聊回合只注入保底层并跳过知识库查询", async () => {
  const deps = buildDeps()
  const profile = resolvePromptLayerProfile({ responseKind: "chat", modelIntent: "" })
  const result = await composeTurnPromptLayers({
    config: CONFIG,
    profile,
    turn: { ...TURN, messageText: "哈哈", memoryText: "哈哈", rawMessageText: "哈哈", toneText: "哈哈", cardText: "哈哈", interactionContext: buildTurnInteractionContext({rawUserText: '哈哈', botId: '99'}) },
    precomputed: PRECOMPUTED,
    deps
  })

  assert.equal(result.report.profile, "chat")
  for (const name of CHAT_PROMPT_LAYERS) {
    assert.ok(result.layerValues[name], `闲聊保底层 ${name} 不应为空`)
  }
  assert.deepEqual(deps.calls.knowledge, [])
  assert.ok(!result.dataPrompt.includes("【知识库参考】"), "闲聊不应注入知识库层")
  assert.ok(result.prompt.includes('【本轮互动】'), '互动层应在闲聊与任务两档中保留')
  assert.ok(result.report.omitted.includes("workflow"))
  assert.ok(!result.prompt.includes("【工作流】W"))
  assert.equal(result.layerValues.workflow, "【工作流】W", "层值仍会取数,由画像裁剪决定是否注入")
})

test("记忆层取数使用 memoryText(不回退 args),工作流使用 messageText", async () => {
  const deps = buildDeps()
  const profile = resolvePromptLayerProfile({ responseKind: "chat", modelIntent: "search" })
  await composeTurnPromptLayers({
    config: CONFIG,
    profile,
    turn: { ...TURN, messageText: "e.msg || args", memoryText: "e.msg" },
    precomputed: PRECOMPUTED,
    deps
  })
  assert.deepEqual(deps.calls.memory, [{ groupId: "g1", userId: "u1", text: "e.msg" }])
  assert.deepEqual(deps.calls.workflow, [{ groupId: "g1", text: "e.msg || args" }])
})

test("单层失败降级为空,不拖垮其他层", async () => {
  const deps = buildDeps({
    emotionManager: {
      getEmotionPromptForGroup: async () => { throw new Error("boom") }
    }
  })
  const profile = resolvePromptLayerProfile({ responseKind: "chat", modelIntent: "search" })
  const result = await composeTurnPromptLayers({
    config: CONFIG,
    profile,
    turn: TURN,
    precomputed: PRECOMPUTED,
    deps
  })
  assert.equal(result.layerValues.emotion, "")
  assert.ok(result.dataPrompt.includes("【记忆】M"))
  assert.ok(!result.prompt.includes("【记忆】M"))
  assert.ok(result.prompt.includes("【工作流】W"))
})

test("系统开关关闭时对应层不取数", async () => {
  const deps = buildDeps()
  const profile = resolvePromptLayerProfile({ responseKind: "chat", modelIntent: "search" })
  const result = await composeTurnPromptLayers({
    config: {
      ...CONFIG,
      emotionSystem: { enabled: false },
      memorySystem: { enabled: false },
      midtermMemory: { enabled: false }
    },
    profile,
    turn: TURN,
    precomputed: PRECOMPUTED,
    deps
  })
  assert.equal(result.layerValues.emotion, "")
  assert.equal(result.layerValues.memory, "")
  assert.equal(result.layerValues.workflow, "")
  assert.equal(result.layerValues.groupKnowledge, "")
  assert.equal(result.layerValues.midtermMemory, "")
  assert.equal(deps.calls.memory.length, 0)
  assert.equal(deps.calls.workflow.length, 0)
})

function buildCountingDeps() {
  const counts = { emotion: 0, memory: 0, personaFeedback: 0 }
  return {
    counts,
    emotionManager: { getEmotionPromptForGroup: async () => { counts.emotion += 1; return "【情绪】E" } },
    memoryManager: {
      getContextualMemoryPrompt: async () => { counts.memory += 1; return "【记忆】M" },
      getGroupWorkflowPrompt: async () => "【工作流】W",
      getGroupKnowledgePrompt: async () => "【群知识】K"
    },
    knowledgeSearcher: { search: async () => ({ knowledgeContext: "KC" }) },
    personaFeedbackManager: { buildFeedbackPrompt: () => { counts.personaFeedback += 1; return "【反馈】F" } }
  }
}

test("同一群的情绪和人设反馈命中缓存，记忆每轮读取", async () => {
  clearPromptLayerCache()
  const deps = buildCountingDeps()
  const profile = resolvePromptLayerProfile({ responseKind: "chat", modelIntent: "search" })
  const options = {
    config: CONFIG,
    profile,
    turn: { ...TURN, messageText: "第一轮", memoryText: "第一轮", rawMessageText: "第一轮", toneText: "第一轮", cardText: "第一轮" },
    precomputed: PRECOMPUTED,
    deps
  }
  await composeTurnPromptLayers(options)
  await composeTurnPromptLayers({
    ...options,
    turn: { ...TURN, messageText: "第二轮", memoryText: "第二轮", rawMessageText: "第二轮", toneText: "第二轮", cardText: "第二轮" }
  })

  assert.equal(deps.counts.emotion, 1, "情绪层应命中缓存")
  assert.equal(deps.counts.personaFeedback, 1, "人设反馈层应命中缓存")
  assert.equal(deps.counts.memory, 2, "记忆层随消息变化,不缓存")
})

test("promptLayerCache.enabled=false 时全部层直读", async () => {
  clearPromptLayerCache()
  const deps = buildCountingDeps()
  const profile = resolvePromptLayerProfile({ responseKind: "chat", modelIntent: "search" })
  const options = {
    config: { ...CONFIG, promptLayerCache: { enabled: false } },
    profile,
    turn: TURN,
    precomputed: PRECOMPUTED,
    deps
  }
  await composeTurnPromptLayers(options)
  await composeTurnPromptLayers(options)
  assert.equal(deps.counts.emotion, 2)
  assert.equal(deps.counts.personaFeedback, 2)
  assert.equal(deps.counts.memory, 2)
})

const snapshot = (overrides = {}) => ({
  botId: '99', personaId: 'persona-a', personaVersion: 'v1', personaName: '同名人格',
  persona: {name: '同名人格', identity: '当前人格', speechStyle: ['快照里的说话习惯']},
  systemContent: '', personaGuard: {enabled: true}, ...overrides
})

test('feedback cache isolates same-name personas, revisions and bots throughout A to B to A', async () => {
  const calls = []
  const deps = {personaFeedbackManager: {buildFeedbackPrompt: (config, {source}) => {
    calls.push(source)
    return `反馈:${source.botId}/${source.personaId}/${source.personaVersion}`
  }}}
  const profile = resolvePromptLayerProfile({responseKind: 'chat'})
  const compose = personaSnapshot => composeTurnPromptLayers({config: CONFIG, personaSnapshot, profile, turn: TURN, deps})
  const a = snapshot()
  const b = snapshot({personaId: 'persona-b'})
  const aV2 = snapshot({personaVersion: 'v2'})
  const otherBot = snapshot({botId: '100'})
  for (const source of [a, b, aV2, otherBot, a, b]) {
    const result = await compose(source)
    assert.equal(result.layerValues.personaFeedback, `反馈:${source.botId}/${source.personaId}/${source.personaVersion}`)
    assert.match(result.layerValues.personaTone, /同名人格场景口吻/)
  }
  assert.equal(calls.length, 4)
})

test('snapshot persona and guard remain authoritative and changed guard config invalidates feedback cache', async () => {
  const guards = []
  const deps = {personaFeedbackManager: {buildFeedbackPrompt: (guard, {personaName}) => {
    guards.push(guard)
    return `${personaName}:${guard.maxPromptItems}`
  }}}
  const base = snapshot({personaGuard: {maxPromptItems: 1}})
  const options = {config: CONFIG, personaSnapshot: base, turn: TURN, deps}
  const a = await composeTurnPromptLayers(options)
  const b = await composeTurnPromptLayers({...options, config: {...CONFIG, persona: {name: '热切换后的人格'}, personaGuard: {maxPromptItems: 8}}})
  const c = await composeTurnPromptLayers({...options, personaSnapshot: {...base, personaGuard: {maxPromptItems: 2}}})
  assert.equal(a.layerValues.personaFeedback, '同名人格:1')
  assert.equal(b.layerValues.personaFeedback, '同名人格:1')
  assert.match(b.layerValues.personaTone, /同名人格场景口吻/)
  assert.equal(c.layerValues.personaFeedback, '同名人格:2')
  assert.deepEqual(guards, [{maxPromptItems: 1}, {maxPromptItems: 2}])
})

test('legacy composer calls use stable persona content plus bot and guard instead of a global key', async () => {
  const calls = []
  const deps = {personaFeedbackManager: {buildFeedbackPrompt: (guard, {source, personaName}) => {
    calls.push({guard, source})
    return `${source?.botId}:${personaName}:${guard.enabled}`
  }}}
  const options = {config: {...CONFIG, persona: {name: 'A', tone: '直率'}}, turn: TURN, deps}
  const a = await composeTurnPromptLayers(options)
  const same = await composeTurnPromptLayers({...options, config: {...options.config, persona: {tone: '直率', name: 'A'}}})
  const b = await composeTurnPromptLayers({...options, config: {...options.config, persona: {name: 'B', tone: '平静'}}})
  const otherBot = await composeTurnPromptLayers({...options, turn: {...TURN, viewerSelfId: '100'}})
  const guard = await composeTurnPromptLayers({...options, config: {...options.config, personaGuard: {enabled: false}}})
  assert.equal(a.layerValues.personaFeedback, same.layerValues.personaFeedback)
  assert.equal(b.layerValues.personaFeedback, '99:B:true')
  assert.equal(otherBot.layerValues.personaFeedback, '100:A:true')
  assert.equal(guard.layerValues.personaFeedback, '99:A:false')
  assert.equal(calls.length, 4)
  assert.notEqual(calls[0].source.personaId, calls[1].source.personaId)
  assert.equal(calls[0].source.personaName, 'A')
})

test('concurrent persona feedback loads cannot overwrite each other in the shared cache', async () => {
  const pending = new Map()
  const deps = {personaFeedbackManager: {buildFeedbackPrompt: (_config, {source}) => new Promise(resolve => pending.set(source.personaId, resolve))}}
  const a = snapshot()
  const b = snapshot({personaId: 'persona-b'})
  const compose = personaSnapshot => composeTurnPromptLayers({config: {}, personaSnapshot, turn: TURN, deps})
  const first = compose(a)
  const second = compose(b)
  for (let attempt = 0; pending.size < 2 && attempt < 100; attempt += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(pending.size, 2, 'both persona-specific loaders should start independently')
  pending.get(b.personaId)('B 独有反馈')
  assert.equal((await second).layerValues.personaFeedback, 'B 独有反馈')
  pending.get(a.personaId)('A 独有反馈')
  assert.equal((await first).layerValues.personaFeedback, 'A 独有反馈')
  assert.equal((await compose(a)).layerValues.personaFeedback, 'A 独有反馈')
  assert.equal((await compose(b)).layerValues.personaFeedback, 'B 独有反馈')
})

test('recorded scoped feedback invalidates its cached prompt immediately and persists across manager restart', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-feedback-'))
  const manager = new PersonaFeedbackManager({cwd, logger: null})
  const source = snapshot()
  const event = {group_id: TURN.groupId, user_id: TURN.userId, self_id: source.botId, isMaster: true}
  const options = {config: CONFIG, personaSnapshot: source, turn: TURN, deps: {personaFeedbackManager: manager}}
  try {
    assert.equal((await composeTurnPromptLayers(options)).layerValues.personaFeedback, '')
    manager.rememberBotReply(event, '这是一条已确认投递的回复', source)
    await manager.recordFeedback(event, '.希洛反馈 太客服了')
    const result = await composeTurnPromptLayers(options)
    assert.match(result.layerValues.personaFeedback, /同名人格近期微雕反馈/)
    assert.match(result.layerValues.personaFeedback, /客服腔/)
    const other = await composeTurnPromptLayers({...options, personaSnapshot: snapshot({personaId: 'persona-b'})})
    assert.equal(other.layerValues.personaFeedback, '')
    clearPromptLayerCache()
    const restarted = new PersonaFeedbackManager({cwd, logger: null})
    assert.match((await composeTurnPromptLayers({...options, deps: {personaFeedbackManager: restarted}})).layerValues.personaFeedback, /客服腔/)
  } finally { fs.rmSync(cwd, {recursive: true, force: true}) }
})
