#!/usr/bin/env node
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureBackendArtifacts } from "../utils/backendArtifactGuard.js"
await ensureBackendArtifacts()
const { createConsoleServer } = await import("../dist/backend/modules/platform/infrastructure/console/consoleServer.js")
const { buildTurnTraceReport } = await import("../dist/backend/scripts/turnTraceReport.js")
const { createConfigRepository } = await import("../dist/backend/modules/config/infrastructure/configRepository.js")
const { createTokenLedger } = await import("../dist/backend/modules/models/infrastructure/tokenLedger.js")
const { connectAgentRedis } = await import("../dist/backend/modules/runtime/infrastructure/agentRedis.js")
const { createSimulationRuntime } = await import("../dist/backend/modules/simulation/infrastructure/simulationRuntime.js")
const { createPersonaLibrary } = await import("../dist/backend/modules/conversation/infrastructure/personaLibrary.js")
const { resolveQqAgentBinding } = await import("../dist/backend/adapters/qqAgentBinding.js")

const pluginRoot = process.env.CONSOLE_PLUGIN_ROOT || fileURLToPath(new URL("..", import.meta.url))
const defaults = createConfigRepository({ file: path.join(pluginRoot, "config_default/message.yaml") })
const userConfig = createConfigRepository({ file: path.join(pluginRoot, "config/message.yaml") })
function readPluginSettings() {
  try { return { ...defaults.read().settings, ...userConfig.read().settings } }
  catch { return {} }
}

const tokens = createTokenLedger({
  dataDir: path.join(pluginRoot, "data"),
  priceOverrides: readPluginSettings().pricing?.models,
})

let redisClient
let connectingRedis
async function getRedisClient() {
  if (redisClient?.isReady) return redisClient
  connectingRedis ??= connectAgentRedis(process.env.CONSOLE_SIM_REDIS_URL || "redis://127.0.0.1:6379")
    .then(client => {
      redisClient = client
      return client
    })
    .finally(() => { connectingRedis = undefined })
  return connectingRedis
}
const redis = globalThis.redis ?? new Proxy({}, {
  get(_target, method) {
    if (typeof method !== "string" || method === "then") return undefined
    return async (...args) => {
      const client = await getRedisClient()
      return client[method](...args)
    }
  },
})

const personaLibrary = createPersonaLibrary({
  libraryPath: path.join(pluginRoot, "config/persona-library.yaml"),
  getBasePersona: () => readPluginSettings().persona || {},
  logger: console,
})
const simulationRuntime = createSimulationRuntime({
  redis,
  logger: console,
  getSection: () => readPluginSettings().simulation || {},
  getExecutionConfig: readPluginSettings,
  getSelf: selfId => ({ id: String(selfId ?? ""), name: readPluginSettings().persona?.name || "" }),
  getPersona(groupId, selfId) {
    const resolved = resolveQqAgentBinding(personaLibrary, { message_type: "group", group_id: groupId, self_id: selfId })
    return {
      personaId: resolved.scopeId,
      persona: resolved.selected.persona,
      binding: resolved.binding,
      systemContent: String(readPluginSettings().systemContent || ""),
    }
  },
  async YTapi() { throw new Error("仿真模型调用由 Agent 进程处理") },
})
const simulation = {
  ...simulationRuntime,
  setGroup: (groupId, action) => action === "enable" ? simulationRuntime.enableGroup(groupId)
    : action === "disable" ? simulationRuntime.disableGroup(groupId)
      : simulationRuntime.resetGroup(groupId),
  setReplyMode: simulationRuntime.setGroupReplyMode,
}

// 托付数据（承诺账本+委托记忆）：直连本机 redis 读同一份键（与 bot 进程共享状态），只读+删除，数据不出机
let trusteeship = null
try {
  const { createCommitmentStore } = await import("../dist/backend/modules/commitments/infrastructure/commitmentStore.js")
  const { createDelegatedMemoryStore, delegatedMemoryScopeFromKey } = await import("../dist/backend/modules/memory/infrastructure/delegatedMemoryStore.js")
  const { agentConversationKey, decodeAgentConversationKey } = await import("../dist/backend/modules/runtime/domain/agentBindings.js")
  const { resolvedCommitmentConfig } = await import("../dist/backend/modules/commitments/domain/commitments.js")
  const { resolvedDelegatedConfig } = await import("../dist/backend/modules/memory/domain/delegatedMemory.js")
  const quietLogger = { warn: () => {}, info: () => {} }
  const commitmentStore = createCommitmentStore({ redis, logger: quietLogger })
  const delegatedStore = createDelegatedMemoryStore({ redis, logger: quietLogger, loadConfig: () => ({}), now: () => Date.now() })
  async function delegatedScopes() {
    const scopes = new Map()
    const collect = key => {
      const scope = delegatedMemoryScopeFromKey(String(key))
      if (scope) scopes.set(String(key), scope)
    }
    if (typeof redis.scanIterator === "function") {
      // lazyRedis returns a Promise of the iterator; Redis 5 emits key batches.
      for await (const keys of await redis.scanIterator({ MATCH: "bl-chat:delegated:*", COUNT: 100 })) {
        for (const key of Array.isArray(keys) ? keys : [keys]) collect(key)
      }
    } else {
      for (const key of await redis.keys("bl-chat:delegated:*")) collect(key)
    }
    return scopes.values()
  }
  trusteeship = {
    overview: async () => {
      const settings = readPluginSettings()
      const ccfg = resolvedCommitmentConfig(settings.commitments || {})
      const dcfg = resolvedDelegatedConfig(settings.delegatedMemory || {})
      const [commitments, failures, scopes] = await Promise.all([
        commitmentStore.listActiveCommitments(),
        commitmentStore.readFailLog(),
        delegatedScopes(),
      ])
      const delegated = []
      for (const scope of scopes) {
        try {
          const entries = await delegatedStore.load(scope)
          const groupId = typeof scope === "string" ? scope : scope.target.id
          if (entries.length) delegated.push({
            groupId,
            ...(typeof scope === "string" ? {} : {scopeKey:agentConversationKey(scope), agentId:scope.agentId, account:scope.target.account}),
            entries: entries.map(e => ({ id: e.id, owner: e.owner, ownerName: e.ownerName, content: e.content, dueAt: e.dueAt, status: e.status, createdAt: e.createdAt })),
          })
        } catch { /* 坏键跳过 */ }
      }
      return {
        commitments: commitments.map(c => ({
          id: c.id, groupId: c.group_id, creatorId: c.creator_id, creatorName: c.creator_name,
          ...(c.scope ? {agentId:c.scope.agentId, account:c.scope.target.account} : {}),
          intent: c.intent, schedule: c.schedule.kind === "daily" ? `每天 ${c.schedule.time}` : new Date(c.schedule.time + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " "),
          deliver: c.deliver, nextRunAt: c.next_run_at, expiryAt: c.expiry_at, status: c.execution_state || c.status, lastResult: c.last_result, retryCount: c.retry_count,
        })),
        failures,
        delegated,
        config: {
          maxActivePerGroup: ccfg.maxActivePerGroup, maxPerCreator: ccfg.maxPerCreator, defaultExpiryDays: ccfg.defaultExpiryDays,
          maxPerGroupDelegated: dcfg.maxPerGroup, maxPerOwnerDelegated: dcfg.maxPerOwner,
        },
      }
    },
    cancelCommitment: async id => commitmentStore.cancelCommitment(id),
    deleteDelegated: async (groupId, id, scopeKey) => {
      if (scopeKey === undefined) return delegatedStore.remove(groupId, id)
      const scope = decodeAgentConversationKey(scopeKey)
      return scope?.target.kind === "group" && scope.target.id === groupId ? delegatedStore.remove(scope, id) : false
    },
    clearFailLog: async () => commitmentStore.clearFailLog().then(() => true).catch(() => false),
  }
} catch (error) {
  console.warn?.(`[console] 托付数据不可用（相关页面将显示未启用）：${error?.message || error}`)
}
let style = null
try {
  const { createGlobalStyleLearnerClass } = await import("../dist/backend/modules/memory/infrastructure/globalStyleLearner.js")
  const { createExpressionLearnerClass } = await import("../dist/backend/modules/memory/application/expressionLearner.js")
  const { buildExpressionObservation } = await import("../dist/backend/modules/memory/domain/expressionSequence.js")
  const GlobalStyleLearnerManager = createGlobalStyleLearnerClass({ buildExpressionObservation, botId: () => undefined })
  const ExpressionLearner = createExpressionLearnerClass({ store: redis, fetch: globalThis.fetch })
  const styleLearner = new GlobalStyleLearnerManager({ cwd: path.resolve(pluginRoot, "..", "..") })
  const expressionLearner = new ExpressionLearner()
  style = {
    overview: async (groups) => {
      const settings = readPluginSettings()
      const cfg = settings.globalStyleLearning || {}
      const prompt = styleLearner.buildPrompt(cfg)
      const memory = styleLearner.readMemory(cfg)
      return {
        enabled: cfg.enabled !== false,
        autoSummaryEnabled: cfg.autoSummaryEnabled !== false,
        totalSamples: Number(memory?.totalSamples) || 0,
        // 活性信号：最近一次 AI 总结与最近一次观察落盘（区分「没学到」与「视图坏了」）
        lastSummaryAt: String(memory?.aiSummary?.lastAt || memory?.aiSummary?.lastAutoAt || ''),
        memoryUpdatedAt: String(memory?.updatedAt || ''),
        aiRules: {
          absorb: (memory?.aiRules?.absorb || []).map(r => ({ key: r.key, label: r.label, rule: r.rule, confidence: r.confidence })),
          avoid: (memory?.aiRules?.avoid || []).map(r => ({ key: r.key, label: r.label, rule: r.rule, confidence: r.confidence })),
        },
        promptPreview: prompt.slice(0, 2000),
        groups: await Promise.all((groups || []).slice(0, 30).map(async groupId => {
          try {
            return { groupId, expressions: await expressionLearner.getGroupExpressionsSnapshot(String(groupId)) }
          } catch { return { groupId, expressions: null } }
        })),
      }
    },
    blockWord: async (groupId, word) => {
      expressionLearner.addBlockedWords([String(word || '')])
      return true
    },
    removeGlobalRule: (kind, key) => {
      styleLearner.removeAiRule(kind, key)
      return true
    },
  }
} catch (error) {
  console.warn?.(`[console] 风格学习视图不可用：${error?.message || error}`)
}
const app = createConsoleServer({ pluginRoot, buildTurnTraceReport, tokens, simulation, style, trusteeship })
app.listen()
