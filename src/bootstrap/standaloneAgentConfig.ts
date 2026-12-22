import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ConversationAddress, PlatformConnection } from '../contracts/agentBinding.js'
import { neutralAgentPersona, neutralAgentPersonaId } from '../contracts/agentBinding.js'
import type { ExecutionConfig } from '../contracts/modelExecution.js'
import { decodeModelContextLimits } from '../modules/models/domain/requestContext.js'
import type { SimulationSection } from '../contracts/simulation.js'
import { parseCharacterWorkerEndpoint } from '../modules/simulation/infrastructure/characterWorkerGateway.js'
import type { TextPersonMemoryConfig } from '../contracts/textPersonMemory.js'
import type { MidtermMemoryConfig, EpisodicMemoryConfig } from '../contracts/conversationMemory.js'
import type { GroupMemoryConfig } from '../contracts/groupMemory.js'
import { readAgentGroupPolicy } from '../modules/groupAdmin/domain/agentGroupPolicy.js'
import type { AgentSemanticMemoryConfig } from '../contracts/semanticMemory.js'
import type { AgentHistoryConfig } from '../contracts/agentHistory.js'
import { COGNITION_RETENTION_DAYS, type AgentCognitionConfig } from '../contracts/agentCognition.js'
import type { AgentDiceConfig } from '../contracts/agentDice.js'
import type { AgentImageBackend } from '../modules/tools/infrastructure/agentImageTools.js'
import type { AgentRenderingConfig } from '../modules/tools/infrastructure/agentRenderingTools.js'
import type { AgentMcpServerConfig } from '../modules/tools/infrastructure/agentMcpTools.js'
import { parseOneBotReverseUrl, parseOneBotUrl } from '../adapters/oneBotConnection.js'
import { qqId } from '../adapters/qqIdentity.js'
import { readStandaloneDingTalkConnection, validateStandaloneBindingAddress } from './standaloneDingTalkConfig.js'
import { readStandaloneDingTalkMcp } from './standaloneDingTalkMcp.js'
import { readStandaloneMemorySpaces } from './standaloneMemorySpaces.js'
import { decodeRepositoryCatalog } from '../modules/knowledge/infrastructure/repositoryCatalog.js'
import { normalizePersonaEntry, PERSONA_ENTRY_FIELDS } from '../modules/conversation/infrastructure/personaLibrary.js'
import { decodeHostConfig } from '../modules/host/infrastructure/hostConfig.js'
import type { ForbiddenConfig } from '../modules/conversation/domain/forbiddenWordGuard.js'
import { resolveConfiguredAgentPersona } from '../modules/runtime/application/agentPersona.js'
import { agentConversationKey, conversationAddressKey, createAgentBindingDirectory } from '../modules/runtime/domain/agentBindings.js'
import { groupTextToolNames, isTextRegistryToolName, type GroupTextToolName } from '../modules/conversation/infrastructure/groupTextTools.js'
import { readStandaloneVoiceConfig } from './standaloneVoiceConfig.js'
import { readStandaloneDeltaForceConfig } from './standaloneDeltaForce.js'
import { readStandaloneGamesConfig } from './standaloneGamesConfig.js'
import type { PersonaGuardConfig } from '../contracts/persona.js'
import type { AgentMusicConfig } from '../modules/media/infrastructure/agentMusicProvider.js'
import { validateMusicExtractionConfig } from '../modules/media/domain/musicExtractionConfig.js'
import { normalizeAgentFeatureSwitches } from '../modules/tools/domain/agentFeatureSwitches.js'
import { readStandaloneMediaRelayConfig } from './standaloneMediaRelay.js'
import { readStandaloneTorrentConfig } from './standaloneTorrent.js'
import { readStandaloneGroupLogConfig } from './standaloneGroupLog.js'
import { readStandaloneDiceEngine } from './standaloneDice.js'
import { readStandalonePixivToolsConfig } from './standalonePixiv.js'
import { readStandaloneVideoAnalysisConfig } from './standaloneVideoAnalysis.js'
import { readStandaloneVideoSearchConfig } from './standaloneVideoSearch.js'
import { readStandaloneMagnetSearchConfig } from './standaloneMagnetSearch.js'
import { readStandaloneLocalEmojiConfig } from './standaloneLocalEmoji.js'
import { readStandaloneBilibiliQualityConfig } from './standaloneBilibiliQuality.js'
import { readStandaloneQqActionsConfig, readStandaloneQqActionsConnection } from './standaloneQqActions.js'
import type { AgentPersonalSocialGrant } from '../modules/simulation/infrastructure/agentPersonalRuntime.js'
import { readStandaloneDeferredActionsConfig } from './standaloneDeferredActions.js'
import { resolveAgentTextTriggerConfig } from '../modules/conversation/infrastructure/agentTextTriggerConfig.js'
import { readStandaloneAgentConsoleConfig } from './standaloneAgentConsoleConfig.js'
import type { ConfigSources, SourceSnapshot } from './standaloneAgentConfigSources.js'
import type { ConsoleModelSlot, ConsoleModelView, LiveConfigSection, PoolSlot, ValidatedConsoleCandidate } from './standaloneAgentConsolePersistence.js'
import { modelDataDir, openModelKey } from './standaloneModelCredentials.js'
import { createModelPool, maxModelProviders, type ModelPool } from './standaloneModelPool.js'
import { inspectStandaloneAgentSourceSnapshot, observeStandaloneAgentSourceSnapshot, readStandaloneAgentSourceSnapshot } from './standaloneAgentConfigSources.js'
import type { AgentConsoleJson } from '../contracts/agentConsole.js'
import { readConfigJson, readStandaloneConfigDocument } from './standaloneAgentConfigDocument.js'
import { isStandaloneConfigDatabase } from './standaloneAgentConfigDatabase.js'

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('独立宿主配置应为对象')
  return value as Record<string, unknown>
}

function envName(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(value)) throw new Error('凭据必须引用环境变量名')
  return value
}

function readModel(value: unknown, section: ConsoleModelSlot | 'characterConsistency' | 'tools.search' | 'tools.images.generation' |
  'tools.images.edit' | 'tools.modrinth.translation' | 'tools.rendering.mindMap', env: NodeJS.ProcessEnv, requireCredentials: boolean,
  local?: { directory: string; instance: string }) {
  const model = object(value)
  if (['developmentModel', 'characterConsistency', 'personMemoryExtraction', 'midtermSummary', 'groupMemoryExtraction', 'textTriggerModel'].includes(section) && Object.keys(model).some(key => !['baseUrl', 'name', 'apiKeyEnv'].includes(key) && !(local && key === 'apiKeySealed'))) {
    throw new Error(`${section} 仅支持 baseUrl、name 和 apiKeyEnv`)
  }
  let apiUrl: URL
  try { apiUrl = new URL(typeof model.baseUrl === 'string' ? model.baseUrl : '') } catch { throw new Error(`${section}.baseUrl 必须是有效的模型服务 URL`) }
  if (!['http:', 'https:'].includes(apiUrl.protocol) || apiUrl.username || apiUrl.password || apiUrl.search || apiUrl.hash) throw new Error(`${section}.baseUrl 不支持凭据、查询参数或片段`)
  if (typeof model.name !== 'string' || !model.name.trim()) throw new Error(`${section}.name 必须指定模型`)
  if (section === 'model' && model.reasoningEffort !== undefined &&
      (typeof model.reasoningEffort !== 'string' || !['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(model.reasoningEffort))) {
    throw new Error('model.reasoningEffort 必须是 none、minimal、low、medium、high 或 xhigh')
  }
  const stored = local && model.apiKeySealed !== undefined
  if (local && (model.apiKey !== undefined || stored && model.apiKeyEnv !== undefined)) throw new Error(`${section} 仅支持一种凭据来源`)
  const keyName = stored ? '' : envName(model.apiKeyEnv)
  const apiKey = stored ? openModelKey({ ...local, slot: section, baseUrl: apiUrl.href }, model.apiKeySealed, requireCredentials) : env[keyName]?.trim() || ''
  if (!apiKey && requireCredentials) throw new Error(`环境变量 ${keyName} 缺少模型 API Key`)
  return { apiUrl: apiUrl.href, model: model.name.trim(), apiKey, apiKeyEnv: keyName,
    ...(section === 'model' && typeof model.reasoningEffort === 'string' ? { reasoningEffort: model.reasoningEffort } : {}) }
}

function readMemorySection(value: unknown, section: string, booleans: readonly string[], integers: Readonly<Record<string, readonly [number, number]>>) {
  const config = value === undefined ? {} : object(value)
  if (Object.keys(config).some(key => !booleans.includes(key) && !Object.hasOwn(integers, key))) throw new Error(`${section} 包含不支持的字段`)
  for (const key of booleans) {
    if (config[key] !== undefined && typeof config[key] !== 'boolean') throw new Error(`${section}.${key} 必须是布尔值`)
  }
  for (const [key, [minimum, maximum]] of Object.entries(integers)) {
    const value = config[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum)) {
      throw new Error(`${section}.${key} 必须是 ${minimum}–${maximum} 的整数`)
    }
  }
  return config
}

function readHistory(value: unknown): Required<AgentHistoryConfig> {
  const input: AgentHistoryConfig = readMemorySection(value, 'history', ['enabled'], {
    retentionDays: [1, 90], maxMessagesPerConversation: [50, 2000], timeoutMs: [100, 30_000],
  })
  return {
    enabled: input.enabled === true,
    retentionDays: input.retentionDays ?? 30,
    maxMessagesPerConversation: input.maxMessagesPerConversation ?? 1000,
    timeoutMs: input.timeoutMs ?? 5000,
  }
}

function readDice(value: unknown): Required<AgentDiceConfig> {
  const { engine: _engine, ...legacy } = value === undefined ? {} : object(value)
  const input: Partial<AgentDiceConfig> = readMemorySection(legacy, 'dice', ['enabled'], {
    maxDiceCount: [1, 10_000], maxDiceSides: [2, 100_000_000], maxRounds: [1, 1000],
  })
  return Object.freeze({
    enabled: input.enabled === true,
    maxDiceCount: input.maxDiceCount ?? 100,
    maxDiceSides: input.maxDiceSides ?? 100_000,
    maxRounds: input.maxRounds ?? 20,
  })
}

interface StandaloneSemanticModel {
  baseUrl: string
  name: string
  apiKey: string
  apiKeyEnv: string
}

export interface StandaloneSemanticMemoryConfig extends Required<Omit<AgentSemanticMemoryConfig, 'groupOnly'>> {
  groupOnly?: boolean
  embedding?: StandaloneSemanticModel
  rerank?: StandaloneSemanticModel
}

function readSemanticMemory(value: unknown, env: NodeJS.ProcessEnv, requireCredentials: boolean,
  local: { directory: string; instance: string }): StandaloneSemanticMemoryConfig {
  const input = value === undefined ? {} : object(value)
  const allowed = ['enabled', 'groupOnly', 'retentionDays', 'maxMessagesPerConversation', 'topK', 'minScore', 'timeoutMs', 'embedding', 'rerank']
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('semanticMemory 包含不支持的字段')
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('semanticMemory.enabled 必须是布尔值')
  if (input.groupOnly !== undefined && typeof input.groupOnly !== 'boolean') throw new Error('semanticMemory.groupOnly 必须是布尔值')
  const enabled = input.enabled === true
  function integer(key: string, minimum: number, maximum: number, fallback: number): number {
    const value = input[key]
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
      throw new Error(`semanticMemory.${key} 必须是 ${minimum}–${maximum} 的整数`)
    }
    return value
  }
  const minScore = input.minScore === undefined ? 0.35 : input.minScore
  if (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) throw new Error('semanticMemory.minScore 必须是 0–1 的有限数值')
  function backend(operation: 'embedding' | 'rerank'): StandaloneSemanticModel | undefined {
    if (input[operation] === undefined) return undefined
    const model = object(input[operation])
    const section = `semanticMemory.${operation}` as const
    if (Object.keys(model).some(key => !['baseUrl', 'name', 'apiKeyEnv', 'apiKeySealed'].includes(key))) throw new Error(`${section} 包含不支持的字段`)
    let endpoint: URL
    try { endpoint = new URL(typeof model.baseUrl === 'string' ? model.baseUrl : '') } catch { throw new Error(`${section}.baseUrl 必须是有效的 HTTP(S) endpoint`) }
    const suffix = operation === 'embedding' ? '/embeddings' : '/rerank'
    if (typeof model.baseUrl !== 'string' || model.baseUrl.length > 2048 || /[\s\\?#]/u.test(model.baseUrl) ||
        !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !endpoint.pathname.endsWith(suffix)) {
      throw new Error(`${section}.baseUrl 必须显式指向 ${suffix}，不支持凭据、查询参数或片段`)
    }
    if (typeof model.name !== 'string' || !model.name.trim() || model.name.length > 200 || /[\u0000-\u001f\u007f]/u.test(model.name)) throw new Error(`${section}.name 必须指定有界模型名称`)
    const stored = model.apiKeySealed !== undefined
    if (stored && (model.apiKeyEnv !== undefined || typeof model.apiKeySealed !== 'string' || !/^[A-Za-z0-9_-]{39,10960}$/u.test(model.apiKeySealed))) throw new Error(`${section} 凭据声明无效`)
    const keyName = stored ? '' : envName(model.apiKeyEnv)
    // A disabled feature validates declarations without reading credentials.
    const apiKey = !enabled ? '' : stored ? openModelKey({ ...local, slot: section, baseUrl: endpoint.href }, model.apiKeySealed, requireCredentials) : env[keyName]?.trim() || ''
    if (enabled && requireCredentials && !apiKey) throw new Error(`环境变量 ${keyName} 缺少语义记忆 API Key`)
    if (apiKey.length > 8192 || /[\u0000-\u001f\u007f]/u.test(apiKey)) throw new Error(`${section} API Key 格式或长度无效`)
    return { baseUrl: endpoint.href, name: model.name.trim(), apiKey, apiKeyEnv: keyName }
  }
  const embedding = backend('embedding'), rerank = backend('rerank')
  if (enabled && !embedding) throw new Error('启用 semanticMemory.enabled 需要显式配置 embedding')
  return {
    enabled,
    ...(input.groupOnly !== undefined ? { groupOnly: input.groupOnly } : {}),
    retentionDays: integer('retentionDays', 1, 90, 30),
    maxMessagesPerConversation: integer('maxMessagesPerConversation', 50, 2000, 1000),
    topK: integer('topK', 1, 10, 5), minScore,
    timeoutMs: integer('timeoutMs', 200, 5000, 1000),
    ...(embedding ? { embedding } : {}), ...(rerank ? { rerank } : {}),
  }
}

function readMcp(value: unknown, env: NodeJS.ProcessEnv, requireCredentials: boolean, directory: string): { servers: Readonly<Record<string, AgentMcpServerConfig>> } | undefined {
  type DecodedServer = { -readonly [Key in keyof AgentMcpServerConfig]: AgentMcpServerConfig[Key] }
  const config = object(value)
  if (Object.keys(config).some(key => key !== 'servers')) throw new Error('tools.mcp 仅支持 servers')
  const servers = Object.entries(object(config.servers))
  if (servers.length > 8) throw new Error('MCP 最多配置 8 个服务器')
  const active: [string, AgentMcpServerConfig][] = []
  const bounded = (input: unknown, maximum: number, allowEmpty = false): input is string => typeof input === 'string' &&
    input.length <= maximum && (allowEmpty || input.trim().length > 0) && !/[\u0000-\u001f\u007f]/u.test(input)
  for (const [name, value] of servers) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,39}$/u.test(name)) throw new Error('MCP 服务器名称无效')
    const server = object(value)
    const common = ['type', 'enabled', 'includeTools', 'excludeTools', 'connectTimeoutMs', 'toolCallTimeoutMs', 'autoReconnect', 'reconnectMaxAttempts']
    if (typeof server.type !== 'string' || !['stdio', 'http', 'sse'].includes(server.type)) throw new Error('MCP type 只接受 stdio、http 或 sse')
    const stdio = server.type === 'stdio'
    const allowed = [...common, ...(stdio ? ['command', 'args', 'cwd', 'envFrom'] : ['baseUrl', 'headersFromEnv'])]
    if (Object.keys(server).some(key => !allowed.includes(key))) throw new Error('MCP 服务器包含不支持的字段')
    for (const key of ['enabled', 'autoReconnect']) {
      if (server[key] !== undefined && typeof server[key] !== 'boolean') throw new Error(`MCP ${key} 必须是布尔值`)
    }
    const decoded: DecodedServer = { type: server.type as AgentMcpServerConfig['type'] }
    for (const key of ['includeTools', 'excludeTools'] as const) {
      const names = server[key]
      if (names === undefined) continue
      if (!Array.isArray(names) || names.length > 128 || names.some(item => !bounded(item, 128)) || new Set(names).size !== names.length) {
        throw new Error(`MCP ${key} 必须为不超过 128 个唯一非空工具名`)
      }
      decoded[key] = [...names] as string[]
    }
    for (const [key, maximum] of [['connectTimeoutMs', 30_000], ['toolCallTimeoutMs', 120_000], ['reconnectMaxAttempts', 3]] as const) {
      const number = server[key]
      if (number === undefined) continue
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < (key === 'reconnectMaxAttempts' ? 0 : 100) || number > maximum) {
        throw new Error(`MCP ${key} 超出允许的整数范围`)
      }
      decoded[key] = number
    }
    if (typeof server.autoReconnect === 'boolean') decoded.autoReconnect = server.autoReconnect
    if (stdio) {
      if (!bounded(server.command, 4096)) throw new Error('MCP stdio.command 必须是有界非空字符串')
      decoded.command = server.command
      if (server.args !== undefined) {
        if (!Array.isArray(server.args) || server.args.length > 128 || server.args.some(item => !bounded(item, 4096, true))) throw new Error('MCP stdio.args 必须是不超过 128 项的有界字符串数组')
        decoded.args = [...server.args] as string[]
      }
      if (server.cwd !== undefined) {
        if (!bounded(server.cwd, 4096)) throw new Error('MCP stdio.cwd 必须是有界非空路径')
        decoded.cwd = path.resolve(directory, server.cwd)
      }
    } else {
      if (!bounded(server.baseUrl, 2048) || /[\s?#\\]/u.test(server.baseUrl)) throw new Error('MCP baseUrl 必须是有界 HTTP(S) URL')
      let url: URL
      try { url = new URL(server.baseUrl) } catch { throw new Error('MCP baseUrl 必须是有效的 HTTP(S) URL') }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('MCP baseUrl 不支持凭据、查询参数或片段')
      decoded.baseUrl = url.href
    }
    const references = stdio ? server.envFrom : server.headersFromEnv
    if (references !== undefined) {
      const entries = Object.entries(object(references))
      if (entries.length > 32) throw new Error('MCP 环境变量映射最多 32 项')
      const resolved: [string, string][] = [], seen = new Set<string>()
      for (const [destination, reference] of entries) {
        if (stdio) {
          if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(destination)) throw new Error('MCP envFrom 目标变量名无效')
        } else {
          const lower = destination.toLowerCase()
          if (destination.length > 128 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(destination) ||
              /^(?:host|content-length|cookie|set-cookie|connection|transfer-encoding|te|trailer|upgrade|expect|content-type|accept|proxy-authorization|proxy-authenticate|forwarded|last-event-id|mcp-session-id|mcp-protocol-version)$/u.test(lower) ||
              /^(?:sec-|proxy-|x-forwarded-|mcp-)/u.test(lower) || seen.has(lower)) throw new Error('MCP headersFromEnv 含无效、重复或保留的传输头')
          seen.add(lower)
        }
        const source = envName(reference)
        if (server.enabled === false) continue
        const secret = env[source] ?? ''
        if (!secret.trim() && requireCredentials) throw new Error(`环境变量 ${source} 缺少 MCP 凭据`)
        if (secret.length > (stdio ? 32_768 : 8192) || (stdio ? /\u0000/u : /[\u0000-\u001f\u007f]/u).test(secret)) throw new Error('MCP 环境变量内容格式或长度无效')
        resolved.push([destination, stdio ? secret : secret.trim()])
      }
      if (server.enabled !== false) {
        if (stdio) decoded.env = Object.fromEntries(resolved)
        else decoded.headers = Object.fromEntries(resolved)
      }
    }
    if (server.enabled !== false) active.push([name, decoded])
  }
  return active.length ? { servers: Object.fromEntries(active) } : undefined
}

function readTools(value: unknown, env: NodeJS.ProcessEnv, requireCredentials: boolean, directory: string,
  local: { directory: string; instance: string }) {
  const config = value === undefined ? {} : object(value)
  if (Object.keys(config).some(key => !['search', 'web', 'images', 'imageSearch', 'localEmoji', 'mcp', 'github', 'modrinth', 'rendering', 'excel', 'files', 'voice', 'music', 'pixiv', 'videoAnalysis', 'videoSearch', 'magnetSearch', 'deltaForce', 'interactions', 'qqActions', 'deferredActions'].includes(key))) throw new Error('tools 含不支持的工具配置')
  const deltaForce = readStandaloneDeltaForceConfig(config.deltaForce, env, requireCredentials)
  const localEmoji = readStandaloneLocalEmojiConfig(config.localEmoji, env, requireCredentials)
  const qqActions = readStandaloneQqActionsConfig(config.qqActions)
  const deferredActions = readStandaloneDeferredActionsConfig(config.deferredActions)
  const voice = readStandaloneVoiceConfig(config.voice, env, requireCredentials)
  const videoAnalysis = readStandaloneVideoAnalysisConfig(config.videoAnalysis, env, requireCredentials)
  const videoSearch = readStandaloneVideoSearchConfig(config.videoSearch)
  const magnetSearch = readStandaloneMagnetSearchConfig(config.magnetSearch)
  const pixiv = readStandalonePixivToolsConfig(config.pixiv, env, requireCredentials)
  let imageSearch: { emoji?: { enabled: true }; bing?: { enabled: true } } | undefined
  if (config.imageSearch !== undefined) {
    const input = object(config.imageSearch)
    if (Object.keys(input).some(key => !['emoji', 'bing'].includes(key))) throw new Error('tools.imageSearch 仅支持 emoji 和 bing')
    const decoded: NonNullable<typeof imageSearch> = {}
    for (const name of ['emoji', 'bing'] as const) {
      if (input[name] === undefined) continue
      const selected = object(input[name])
      if (Object.keys(selected).some(key => key !== 'enabled') || typeof selected.enabled !== 'boolean') throw new Error('tools.imageSearch 渠道仅支持布尔字段 enabled')
      if (selected.enabled) decoded[name] = { enabled: true }
    }
    if (Object.keys(decoded).length) imageSearch = decoded
  }
  let interactions: Readonly<{ enabled: true }> | undefined
  if (config.interactions !== undefined) {
    const input = object(config.interactions)
    if (Object.keys(input).some(key => key !== 'enabled') || typeof input.enabled !== 'boolean') throw new Error('tools.interactions 仅支持布尔字段 enabled')
    if (input.enabled) interactions = Object.freeze({ enabled: true })
  }
  let music: AgentMusicConfig | undefined
  if (config.music !== undefined) {
    const input = object(config.music)
    if (Object.keys(input).some(key => !['enabled', 'cookieEnv'].includes(key)) || typeof input.enabled !== 'boolean') throw new Error('tools.music 仅支持布尔字段 enabled 和可选 cookieEnv')
    const reference = input.cookieEnv === undefined ? undefined : envName(input.cookieEnv)
    if (input.enabled) {
      const cookie = reference ? env[reference]?.trim() || '' : ''
      if (reference && requireCredentials && !cookie) throw new Error(`环境变量 ${reference} 缺少 QQ 音乐 Cookie`)
      if (cookie && !/^[\x20-\x7e]{1,32768}$/u.test(cookie)) throw new Error('QQ 音乐 Cookie 格式或长度无效')
      music = { enabled: true, ...(cookie ? { cookie } : {}) }
    }
  }
  let files: { enabled: true; nativeFormats: ('doc' | 'rtf' | 'ocr' | 'dxf')[] } | undefined
  if (config.files !== undefined) {
    const input = object(config.files)
    if (Object.keys(input).some(key => !['enabled', 'nativeFormats'].includes(key)) || typeof input.enabled !== 'boolean') throw new Error('tools.files 仅支持布尔字段 enabled 和 nativeFormats')
    const nativeFormats = input.nativeFormats ?? []
    if (!Array.isArray(nativeFormats) || nativeFormats.length > 4 || new Set(nativeFormats).size !== nativeFormats.length ||
        nativeFormats.some(format => typeof format !== 'string' || !['doc', 'rtf', 'ocr', 'dxf'].includes(format))) throw new Error('tools.files.nativeFormats 仅支持不重复的 doc、rtf、ocr、dxf')
    if (input.enabled) files = { enabled: true, nativeFormats: [...nativeFormats] }
  }
  let excel: { enabled: true } | undefined
  if (config.excel !== undefined) {
    const input = object(config.excel)
    if (Object.keys(input).some(key => key !== 'enabled') || typeof input.enabled !== 'boolean') throw new Error('tools.excel 仅支持布尔字段 enabled')
    if (input.enabled) excel = { enabled: true }
  }
  let rendering: AgentRenderingConfig | undefined
  if (config.rendering !== undefined) {
    const input = object(config.rendering)
    if (Object.keys(input).some(key => !['textImage', 'mindMap'].includes(key))) throw new Error('tools.rendering 仅支持 textImage 和 mindMap')
    let textImage: { enabled: true } | undefined
    if (input.textImage !== undefined) {
      const section = object(input.textImage)
      if (Object.keys(section).some(key => key !== 'enabled') || typeof section.enabled !== 'boolean') throw new Error('tools.rendering.textImage 仅支持布尔字段 enabled')
      if (section.enabled) textImage = { enabled: true }
    }
    let mindMap: AgentRenderingConfig['mindMap']
    if (input.mindMap !== undefined) {
      const section = object(input.mindMap)
      if (Object.keys(section).some(key => !['baseUrl', 'name', 'apiKeyEnv'].includes(key))) throw new Error('tools.rendering.mindMap 仅支持 baseUrl、name 和 apiKeyEnv')
      const model = readModel(section, 'tools.rendering.mindMap', env, requireCredentials)
      if (model.apiUrl.length > 2048 || /[\s\\]/u.test(String(section.baseUrl)) || model.model.length > 200 || /[\u0000-\u001f\u007f]/u.test(model.model) ||
          model.apiKey && !/^[\x21-\x7e]{1,8192}$/u.test(model.apiKey)) throw new Error('思维导图模型名称或凭据格式无效')
      mindMap = { baseUrl: model.apiUrl, name: model.model, apiKey: model.apiKey }
    }
    if (textImage || mindMap) rendering = { ...(textImage ? { textImage } : {}), ...(mindMap ? { mindMap } : {}) }
  }
  let modrinth: { enabled: true; translation: { baseUrl: string; name: string; apiKey: string } } | undefined
  if (config.modrinth !== undefined) {
    const input = object(config.modrinth)
    if (Object.keys(input).some(key => !['enabled', 'translation'].includes(key)) || typeof input.enabled !== 'boolean') throw new Error('tools.modrinth 仅支持布尔字段 enabled 和 translation')
    let translation: { baseUrl: string; name: string; apiKey: string } | undefined
    if (input.translation !== undefined) {
      const backend = object(input.translation)
      if (Object.keys(backend).some(key => !['baseUrl', 'name', 'apiKeyEnv'].includes(key))) throw new Error('tools.modrinth.translation 仅支持 baseUrl、name 和 apiKeyEnv')
      // Validate disabled declarations without resolving their credentials.
      const model = readModel(backend, 'tools.modrinth.translation', input.enabled ? env : {}, input.enabled && requireCredentials)
      if (model.model.length > 200 || /[\u0000-\u001f\u007f]/u.test(model.model) || model.apiKey.length > 8192 || /[\u0000-\u001f\u007f]/u.test(model.apiKey)) throw new Error('Modrinth 翻译模型名称或凭据格式无效')
      translation = { baseUrl: model.apiUrl, name: model.model, apiKey: model.apiKey }
    }
    if (input.enabled) {
      if (!translation) throw new Error('启用 tools.modrinth 需要显式 translation 模型')
      modrinth = { enabled: true, translation }
    }
  }
  let github: { enabled: true; token?: string } | undefined
  if (config.github !== undefined) {
    const input = object(config.github)
    if (Object.keys(input).some(key => !['enabled', 'tokenEnv'].includes(key)) || typeof input.enabled !== 'boolean') throw new Error('tools.github 仅支持布尔字段 enabled 和可选 tokenEnv')
    const tokenReference = input.tokenEnv === undefined ? undefined : envName(input.tokenEnv)
    if (input.enabled) {
      const token = tokenReference ? env[tokenReference] ?? '' : ''
      if (tokenReference && !token && requireCredentials) throw new Error(`环境变量 ${tokenReference} 缺少 GitHub 凭据`)
      if (token && !/^[\x21-\x7e]{1,8192}$/u.test(token)) throw new Error('GitHub 凭据格式或长度无效')
      github = { enabled: true, ...(token ? { token } : {}) }
    }
  }
  let search: { baseUrl: string; name: string; apiKey: string; webSearch?: 'auto' | 'on' | 'off' } | undefined
  if (config.search !== undefined) {
    const input = object(config.search)
    if (Object.keys(input).some(key => !['baseUrl', 'name', 'apiKeyEnv', 'apiKeySealed', 'webSearch'].includes(key))) {
      throw new Error('tools.search 包含不支持的字段')
    }
    const webSearch = input.webSearch
    if (webSearch !== undefined && webSearch !== 'auto' && webSearch !== 'on' && webSearch !== 'off') {
      throw new Error('tools.search.webSearch 只接受 auto、on 或 off')
    }
    const model = readModel(input, 'tools.search', env, requireCredentials, local)
    search = { baseUrl: model.apiUrl, name: model.model, apiKey: model.apiKey, ...(webSearch === undefined ? {} : { webSearch }) }
  }
  let web: { enabled: true; reuse?: { groups?: readonly string[] } } | undefined
  if (config.web !== undefined) {
    const input = object(config.web)
    if (Object.keys(input).some(key => key !== 'enabled' && key !== 'reuse') || typeof input.enabled !== 'boolean') {
      throw new Error('tools.web 仅支持布尔字段 enabled 和可选的 reuse')
    }
    if (input.enabled) web = { enabled: true }
    if (input.reuse !== undefined) {
      const reuse = object(input.reuse), groups = reuse.groups
      if (!web || Object.keys(reuse).some(key => key !== 'groups') || groups !== undefined &&
          (!Array.isArray(groups) || !groups.length || groups.length > 128 || groups.some(group => typeof group !== 'string' || qqId(group) !== group) ||
            new Set(groups).size !== groups.length)) throw new Error('tools.web.reuse 需要启用网页工具，groups 须为不重复的 QQ 群号字符串列表')
      web.reuse = Object.freeze(groups === undefined ? {} : { groups: Object.freeze([...groups]) })
    }
  }
  let images: { generation?: AgentImageBackend | readonly AgentImageBackend[]; edit?: AgentImageBackend | readonly AgentImageBackend[] } | undefined
  if (config.images !== undefined) {
    const input = object(config.images)
    if (Object.keys(input).some(key => !['generation', 'edit'].includes(key))) throw new Error('tools.images 仅支持 generation 和 edit')
    images = {}
    for (const operation of ['generation', 'edit'] as const) {
      if (input[operation] === undefined) continue
      const list = Array.isArray(input[operation]) ? input[operation] : [input[operation]]
      if (!list.length || list.length > 8) throw new Error(`tools.images.${operation} 须指定 1–8 个有序图片后端`)
      const decoded = list.map(value => {
        const backend = object(value)
        if (Object.keys(backend).some(key => !['baseUrl', 'name', 'model', 'aliases', 'apiKeyEnv', 'protocol', 'size', 'quality'].includes(key))) throw new Error(`tools.images.${operation} 包含不支持的字段`)
        const text = (value: unknown) => typeof value === 'string' && !!value.trim() && value.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value)
        if (!text(backend.name) || backend.model !== undefined && !text(backend.model)) throw new Error('图片渠道或模型名称无效')
        if (backend.aliases !== undefined && (!Array.isArray(backend.aliases) || backend.aliases.length > 16 || backend.aliases.some(value => !text(value)))) throw new Error('图片渠道别名无效')
        const aliases = Array.isArray(backend.aliases) ? [...new Set(backend.aliases.map(value => String(value).trim()))] : undefined
        if (backend.protocol !== undefined && (typeof backend.protocol !== 'string' || !['images', 'chat'].includes(backend.protocol))) throw new Error('图片协议只接受 images 或 chat')
        if (backend.size !== undefined && (typeof backend.size !== 'string' || !/^(?:auto|[1-9]\d{0,4}x[1-9]\d{0,4}|[1248]k)$/iu.test(backend.size))) throw new Error('图片尺寸格式无效')
        if (typeof backend.size === 'string' && backend.size.toLowerCase().includes('x')) {
          const [width, height] = backend.size.toLowerCase().split('x').map(Number)
          if (width! > 16_384 || height! > 16_384 || width! * height! > 64 * 1024 * 1024) throw new Error('图片尺寸超过画布上限')
        }
        if (backend.quality !== undefined && (typeof backend.quality !== 'string' || !['auto', 'low', 'medium', 'high', 'standard', 'hd'].includes(backend.quality))) throw new Error('图片质量配置无效')
        const selected = readModel({ ...backend, name: backend.model ?? backend.name }, `tools.images.${operation}`, env, requireCredentials)
        if (selected.apiKey && !/^[\x21-\x7e]{1,8192}$/u.test(selected.apiKey)) throw new Error('图片凭据格式或长度无效')
        return { baseUrl: selected.apiUrl, name: String(backend.name).trim(), apiKey: selected.apiKey,
          ...(backend.model === undefined ? {} : { model: selected.model }),
          ...(aliases === undefined ? {} : { aliases }),
          ...(backend.protocol === undefined ? {} : { protocol: backend.protocol as 'images' | 'chat' }),
          ...(typeof backend.size === 'string' ? { size: backend.size } : {}),
          ...(typeof backend.quality === 'string' ? { quality: backend.quality } : {}),
        }
      })
      images[operation] = Array.isArray(input[operation]) ? Object.freeze(decoded) : decoded[0]!
    }
    if (!Object.keys(images).length) images = undefined
  }
  const mcp = config.mcp === undefined ? undefined : readMcp(config.mcp, env, requireCredentials, directory)
  return { qqActions, deferredActions, localEmoji, ...(deltaForce ? { deltaForce } : {}), ...(search ? { search } : {}), ...(web ? { web } : {}), ...(images ? { images } : {}), ...(imageSearch ? { imageSearch } : {}), ...(mcp ? { mcp } : {}), ...(github ? { github } : {}), ...(modrinth ? { modrinth } : {}), ...(rendering ? { rendering } : {}), ...(excel ? { excel } : {}), ...(files ? { files } : {}), ...(voice ? { voice } : {}), ...(music ? { music } : {}), ...(pixiv.enabled ? { pixiv } : {}), ...(videoAnalysis ? { videoAnalysis } : {}), ...(videoSearch.enabled ? { videoSearch } : {}), ...(magnetSearch.enabled ? { magnetSearch } : {}), ...(interactions ? { interactions } : {}) }
}

function parseSource(source: string, label: string, format: ConfigSources['format']): Record<string, unknown> {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 2 * 1024 * 1024) throw new Error(`${label} 配置源无效`)
  if (format === 'json') return readConfigJson(source)
  const document = readStandaloneConfigDocument(source, format)
  if (document.errors.length) throw new Error(`无法解析 ${label}`)
  return object(document.toJS())
}

function safeJson(value: unknown, depth = 0): AgentConsoleJson {
  if (depth > 32) throw new Error('人设 JSON 嵌套过深')
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value)) return Object.freeze(value.map(item => safeJson(item, depth + 1)))
  if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, child]) => [key, safeJson(child, depth + 1)])))
  }
  throw new Error('人设必须使用安全 JSON 值')
}
function safeJsonObject(value: Record<string, unknown>): Readonly<Record<string, AgentConsoleJson>> {
  return safeJson(value) as Readonly<Record<string, AgentConsoleJson>>
}

/** Strict source templates; invalid sources or references invalidate the snapshot. */
function parsedPersonaLibrary(source: string | undefined, base: { name?: string; [key: string]: unknown }, format: ConfigSources['format']) {
  const raw = source === undefined ? {} : parseSource(source, '人设库', format)
  const entries = raw.personas === undefined ? [] : raw.personas
  if (!Array.isArray(entries) || entries.length > 500) throw new Error('人设库 personas 必须是不超过 500 项的列表')
  const byId = new Map<string, ReturnType<typeof normalizePersonaEntry>>(), names = new Set<string>()
  const text = (value: unknown, label: string, maximum = 32768, empty = true): string => {
    if (typeof value !== 'string' || value.length > maximum || !empty && !value.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw new Error(`人设库 ${label} 无效`)
    return value
  }
  for (const item of entries) {
    const entry = object(item), id = text(entry.id, 'id', 128, false), name = text(entry.name, 'name', 200, false).trim()
    if (id.trim() !== id || /[\r\n\t]/u.test(id) || id === 'default' || id === neutralAgentPersonaId || byId.has(id) || names.has(name.toLowerCase())) throw new Error('人设库模板 ID、名字重复或字段无效')
    const projected: Record<string, unknown> = {}
    for (const field of PERSONA_ENTRY_FIELDS) {
      if (!Object.hasOwn(entry, field)) continue
      const value = entry[field]
      if (['speechStyle', 'preferences', 'boundaries'].includes(field)) {
        if (!Array.isArray(value) || value.length > 256) throw new Error(`人设库 ${field} 必须是有界列表`)
        for (const line of value) text(line, field, 1000)
      } else if (field === 'moods') {
        if (!Array.isArray(value) || value.length > 100) throw new Error('人设库 moods 必须是有界列表')
        for (const item of value) {
          const mood = object(item)
          text(mood.name, 'moods.name', 200, false); text(mood.hint, 'moods.hint', 2000)
          if (mood.probability !== undefined && (typeof mood.probability !== 'number' || !Number.isFinite(mood.probability) || mood.probability < 0 || mood.probability > 1)) throw new Error('人设库 moods.probability 无效')
        }
      } else text(value, field, field === 'name' ? 200 : 32768, field !== 'name')
      // Opaque persisted extensions stay in their source document, outside runtime prompts and public views.
      projected[field] = field === 'moods' ? (value as unknown[]).map(item => {
        const mood = object(item)
        return { name: mood.name, hint: mood.hint, ...(mood.probability === undefined ? {} : { probability: mood.probability }) }
      }) : value
    }
    byId.set(id, normalizePersonaEntry(projected)); names.add(name.toLowerCase())
  }
  const exists = (value: unknown, allowEmpty = false) => {
    if (allowEmpty && value === '') return
    if (typeof value !== 'string' || value.trim() !== value || value !== 'default' && !byId.has(value)) throw new Error('人设库绑定引用的人设不存在')
  }
  for (const key of ['groupBindings', 'accountBindings']) {
    if (raw[key] === undefined) continue
    for (const [id, value] of Object.entries(object(raw[key]))) {
      if (!id || id.trim() !== id || /[\u0000-\u001f\u007f]/u.test(id)) throw new Error('人设库绑定标识无效')
      exists(value)
    }
  }
  if (raw.privateBinding !== undefined) exists(raw.privateBinding, true)
  return { list: () => [{ id: 'default', name: base.name || '默认人设' },
    ...[...byId].map(([id, persona]) => ({ id, name: String(persona.name ?? id) }))],
  detailById(id: string) {
    if (id === 'default') return { id, source: 'default', persona: { ...base } }
    if (id === neutralAgentPersonaId) return { id, source: 'default', persona: { ...neutralAgentPersona } }
    const entry = byId.get(id)
    return entry ? { id, source: 'library', persona: { ...base, ...entry } } : null
  } }
}

function decodeStandaloneAgentConfig(file: string, env: NodeJS.ProcessEnv, options: { requireCredentials?: boolean } | undefined, input: {
  sources: ConfigSources; bindingRevision: string; hostVersion: string
  readBindings?(initial: ReturnType<typeof createAgentBindingDirectory>): ReturnType<typeof createAgentBindingDirectory> | undefined
  isConfigCurrent?(): boolean
}) {
  const directory = path.dirname(file)
  const raw = parseSource(input.sources.host, path.basename(file), input.sources.format)
  const featureSwitches = normalizeAgentFeatureSwitches(raw.featureSwitches)
  if (raw.version !== 1 || typeof raw.instance !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(raw.instance)) throw new Error('独立宿主配置需要 version: 1 和有效的 instance')
  const instance = raw.instance
  const dataDir = modelDataDir(file, instance, raw.dataDir)
  const games = readStandaloneGamesConfig(raw.games, { dataDir })
  const groupPolicy = readAgentGroupPolicy(raw.groupAdmin)
  const userBlacklist = raw.userBlacklist === undefined ? {} : object(raw.userBlacklist)
  const blockedUsers = userBlacklist.users ?? []
  if (Object.keys(userBlacklist).some(key => !['enabled', 'users', 'accounts'].includes(key)) ||
      (userBlacklist.enabled !== undefined && typeof userBlacklist.enabled !== 'boolean') ||
      !Array.isArray(blockedUsers) || blockedUsers.length > 200 ||
      blockedUsers.some(id => typeof id !== 'string' || !/^[1-9]\d{4,11}$/u.test(id))) throw new Error('用户黑名单配置无效')
  const blockedQqUsers = new Set<string>(userBlacklist.enabled === true ? blockedUsers : [])
  const riskControl = raw.riskControl === undefined ? {} : object(raw.riskControl)
  if (Object.keys(riskControl).some(key => !['enabled', 'signalMonitorEnabled', 'maxSendsPerMinute', 'censorEnabled', 'censorMark', 'censorReplaceWords', 'censorBlockWords'].includes(key)) ||
      ['enabled', 'signalMonitorEnabled', 'censorEnabled'].some(key => riskControl[key] !== undefined && typeof riskControl[key] !== 'boolean') ||
      riskControl.maxSendsPerMinute !== undefined && (!Number.isSafeInteger(riskControl.maxSendsPerMinute) ||
        Number(riskControl.maxSendsPerMinute) < 5 || Number(riskControl.maxSendsPerMinute) > 300)) throw new Error('QQ 出站约束配置无效')
  const censorLists = ['censorReplaceWords', 'censorBlockWords'].map(key => {
    const value = riskControl[key] ?? []
    if (!Array.isArray(value) || value.length > 200 || value.some(word => typeof word !== 'string' ||
      !word.trim() || word.length > 128 || /[\u0000-\u001f\u007f]/u.test(word))) throw new Error('QQ 出站词表无效')
    return value as string[]
  })
  const censorMark = riskControl.censorMark ?? '*'
  if (typeof censorMark !== 'string' || !censorMark.trim() || censorMark.length > 8 || /[\u0000-\u001f\u007f]/u.test(censorMark)) throw new Error('QQ 出站替换符无效')
  const qqOutbound = { enabled: riskControl.enabled === true, maxSendsPerMinute: Number(riskControl.maxSendsPerMinute ?? 24),
    signalMonitorEnabled: riskControl.signalMonitorEnabled !== false,
    ...(riskControl.censorEnabled === true ? { censor: { censorMark, censorReplaceWords: censorLists[0]!, censorBlockWords: censorLists[1]! } } : {}) }
  const chatCommands = raw.chatCommands === undefined ? {} : object(raw.chatCommands)
  if (Object.keys(chatCommands).some(key => !['operators', 'knowledge', 'styleLearning', 'styleRoleSummary', 'styleAccounts', 'diceScenes'].includes(key)) ||
      ['styleLearning', 'styleRoleSummary'].some(key => chatCommands[key] !== undefined && typeof chatCommands[key] !== 'boolean')) throw new Error('QQ 管理命令配置无效')
  const chatCommandOperators = chatCommands.operators ?? []
  if (!Array.isArray(chatCommandOperators) || chatCommandOperators.length > 100 ||
      chatCommandOperators.some(id => typeof id !== 'string' || !/^[1-9]\d{4,11}$/u.test(id))) throw new Error('QQ 管理命令负责人名单无效')
  const logging = raw.logging === undefined ? {} : object(raw.logging)
  if (Object.keys(logging).some(key => !['maxFileBytes', 'maxFiles', 'retentionDays'].includes(key)) ||
      (['maxFileBytes', 'maxFiles', 'retentionDays'] as const).some((key, index) => logging[key] !== undefined &&
        (!Number.isSafeInteger(logging[key]) || Number(logging[key]) < [65536, 1, 1][index]! || Number(logging[key]) > [67108864, 128, 365][index]!))) {
    throw new Error('logging 需要有界的文件大小、文件数量及保留天数')
  }
  const operationLogging = { maxFileBytes: Number(logging.maxFileBytes ?? 8 * 1024 * 1024), maxFiles: Number(logging.maxFiles ?? 14), retentionDays: Number(logging.retentionDays ?? 14) }
  const requireCredentials = options?.requireCredentials !== false
  type Backend = ReturnType<typeof readModel>
  function readPool(slot: PoolSlot) {
    const { alternates = [], ...primary } = object(raw[slot])
    if (!Array.isArray(alternates) || alternates.length >= maxModelProviders) throw new Error(`${slot} 模型渠道数量无效`)
    return createModelPool([primary, ...alternates].map(row => {
      const { weight = 1, ...provider } = object(row)
      if (typeof weight !== 'number' || provider.alternates !== undefined) throw new Error(`${slot} 模型渠道或权重无效`)
      return { weight, backend: readModel(provider, slot, env, requireCredentials, { directory: dataDir, instance }) }
    }))
  }
  const modelPools: Partial<Record<PoolSlot, ModelPool<Backend>>> & { model: ModelPool<Backend> } = { model: readPool('model') }
  function optionalModel(slot: PoolSlot) {
    if (raw[slot] === undefined) return undefined
    const pool = modelPools[slot] = readPool(slot)
    return pool.entries[0]!.backend
  }
  const mainModel = modelPools.model.entries[0]!.backend
  const { apiUrl, model: modelName, apiKey } = mainModel
  const developmentModel = optionalModel('developmentModel')
  const vision = optionalModel('vision')
  const personMemoryExtraction = optionalModel('personMemoryExtraction')
  const midtermSummary = optionalModel('midtermSummary')
  const groupMemoryExtraction = optionalModel('groupMemoryExtraction')
  const groupMemory: GroupMemoryConfig = readMemorySection(raw.groupMemory, 'groupMemory', ['enabled'], {
    groupExtractMinIntervalMinutes: [0, 1440], groupExtractMaxBatchMessages: [1, 40],
  })
  const local = { directory: dataDir, instance }
  const semanticMemory = readSemanticMemory(raw.semanticMemory, env, requireCredentials, local)
  const cognitionSection = raw.cognition === undefined ? undefined
    : readMemorySection(raw.cognition, 'cognition', ['enabled'], { retentionDays: [COGNITION_RETENTION_DAYS.min, COGNITION_RETENTION_DAYS.max] })
  if (cognitionSection !== undefined && typeof cognitionSection.enabled !== 'boolean') throw new Error('cognition 仅支持布尔值 enabled')
  const cognition: AgentCognitionConfig = { enabled: cognitionSection?.enabled === true,
    ...(typeof cognitionSection?.retentionDays === 'number' ? { retentionDays: cognitionSection.retentionDays } : {}) }
  const personalFollow = raw.personalFollow === undefined ? { enabled: true } : object(raw.personalFollow)
  if (Object.keys(personalFollow).some(key => key !== 'enabled') || typeof personalFollow.enabled !== 'boolean') {
    throw new Error('personalFollow 仅支持布尔值 enabled')
  }
  const history = readHistory(raw.history)
  const dice = readDice(raw.dice)
  const textTrigger = resolveAgentTextTriggerConfig(raw.textTrigger)
  const textTriggerModel = optionalModel('textTriggerModel')
  const consoleConfig = readStandaloneAgentConsoleConfig(raw.console, { directory, dataDir, env, requireCredentials })
  const musicExtraction = validateMusicExtractionConfig(raw.musicExtraction)
  const midtermMemory: MidtermMemoryConfig = readMemorySection(raw.midtermMemory, 'midtermMemory', ['enabled'], {
    minMessages: [4, 200], debounceMs: [5000, 3_600_000], maxSummaryChars: [120, 4000], bufferMaxLines: [50, 1000], retentionDays: [1, 30],
  })
  const episodicMemory: EpisodicMemoryConfig = readMemorySection(raw.episodicMemory, 'episodicMemory', ['enabled', 'proactiveEnabled'], {
    maxPerGroup: [20, 1000], recallDays: [1, 30],
  })
  const memorySystem: TextPersonMemoryConfig = raw.memorySystem === undefined ? {} : object(raw.memorySystem)
  if (Object.keys(memorySystem).some(key => !['enabled', 'userExtractDebounceSeconds', 'userExtractMaxBatchMessages'].includes(key)) ||
      (memorySystem.enabled !== undefined && typeof memorySystem.enabled !== 'boolean') ||
      (memorySystem.userExtractDebounceSeconds !== undefined && (!Number.isInteger(memorySystem.userExtractDebounceSeconds) || memorySystem.userExtractDebounceSeconds < 0 || memorySystem.userExtractDebounceSeconds > 3600)) ||
      (memorySystem.userExtractMaxBatchMessages !== undefined && (!Number.isInteger(memorySystem.userExtractMaxBatchMessages) || memorySystem.userExtractMaxBatchMessages < 1 || memorySystem.userExtractMaxBatchMessages > 40))) {
    throw new Error('memorySystem 仅支持 enabled、0–3600 秒防抖和 1–40 条批量上限')
  }
  const tools = readTools(raw.tools, env, requireCredentials, directory, local)
  const execution: ExecutionConfig = {
    providers: 'openai', useTools: true,
    chatAiConfig: { chatApiUrl: apiUrl, chatApiModel: modelName, chatApiKey: apiKey,
      ...(mainModel.reasoningEffort ? { chatReasoningEffort: mainModel.reasoningEffort } : {}) },
    toolsAiConfig: { toolsAiUrl: apiUrl, toolsAiModel: modelName, toolsAiApikey: apiKey },
    ...(raw.modelContext === undefined ? {} : { modelContext: decodeModelContextLimits(raw.modelContext) }),
    ...(developmentModel ? { taskAiConfig: { development: developmentModel } } : {}),
  }
  const hostConfig = decodeHostConfig({ ...(raw.simulation === undefined ? {} : { simulation: object(raw.simulation) }), persona: raw.persona, forbiddenWords: raw.forbiddenWords })
  const personaGuard: PersonaGuardConfig | undefined = raw.personaGuard === undefined ? undefined : object(raw.personaGuard)
  if (personaGuard) {
    const booleans = ['enabled', 'stripSelfDoubt', 'stripCustomerTone', 'avoidUnpromptedIntimacy', 'rewriteHardRefusal']
    if (Object.keys(personaGuard).some(key => ![...booleans, 'maxPromptItems', 'badPatterns'].includes(key)) ||
        booleans.some(key => personaGuard[key] !== undefined && typeof personaGuard[key] !== 'boolean') ||
        personaGuard.maxPromptItems !== undefined && (typeof personaGuard.maxPromptItems !== 'number' || !Number.isInteger(personaGuard.maxPromptItems) || personaGuard.maxPromptItems < 0 || personaGuard.maxPromptItems > 8) ||
        personaGuard.badPatterns !== undefined && (!Array.isArray(personaGuard.badPatterns) || personaGuard.badPatterns.length > 100 || personaGuard.badPatterns.some(value => typeof value !== 'string' || value.length > 300))) throw new Error('personaGuard 包含不支持的字段或无效的守卫设置')
  }
  const simulation: SimulationSection = hostConfig.simulation ?? {}
  const worker = simulation.worker === undefined ? {} : object(simulation.worker)
  if (Object.keys(worker).some(key => !['enabled', 'endpoint', 'tokenEnv'].includes(key)) ||
      worker.enabled !== undefined && typeof worker.enabled !== 'boolean' ||
      worker.endpoint !== undefined && typeof worker.endpoint !== 'string') throw new Error('simulation.worker 配置无效')
  const workerEndpoint = typeof worker.endpoint === 'string' ? parseCharacterWorkerEndpoint(worker.endpoint).href : undefined
  const workerTokenEnv = worker.tokenEnv === undefined ? undefined : envName(worker.tokenEnv)
  const workerToken = workerTokenEnv ? env[workerTokenEnv]?.trim() || '' : ''
  if (worker.enabled === true && (!workerEndpoint || requireCredentials && workerTokenEnv && !workerToken) ||
      workerToken.length > 4096 || /[^\x21-\x7e]/u.test(workerToken)) throw new Error('工作器需要有效的网关和已声明的环境凭据')
  const characterWorker = worker.enabled === true && workerEndpoint ? { endpoint: workerEndpoint, token: workerToken } : undefined
  const reviewEnabled = simulation.consistency?.enabled === true
  if (reviewEnabled && raw.characterConsistency === undefined) throw new Error('启用 simulation.consistency.enabled 需要配置 characterConsistency')
  const reviewModel = raw.characterConsistency === undefined ? undefined
    : readModel(raw.characterConsistency, 'characterConsistency', env, reviewEnabled && requireCredentials)
  if (reviewModel && modelPools.model.entries.some(({ backend }) => reviewModel.apiKeyEnv === backend.apiKeyEnv)) throw new Error('characterConsistency.apiKeyEnv 必须与 model.apiKeyEnv 分开声明')
  const privateChat = raw.privateChat === undefined ? {} : object(raw.privateChat)
  if (Object.keys(privateChat).some(key => !['enabled', 'allowTools'].includes(key)) || (privateChat.enabled !== undefined && typeof privateChat.enabled !== 'boolean')) {
    throw new Error('独立宿主的 privateChat 仅支持 enabled 和 allowTools，允许的好友由会话绑定声明')
  }
  const privateAllowTools = privateChat.allowTools === undefined ? [] : privateChat.allowTools
  if (!Array.isArray(privateAllowTools) || privateAllowTools.some(tool => tool !== 'likeTool' && tool !== 'recallTool' && !isTextRegistryToolName(tool)) ||
      new Set(privateAllowTools).size !== privateAllowTools.length) throw new Error('privateChat.allowTools 只接受已支持的好友或通用工具，工具名不能重复')
  const privateTextTools: readonly string[] = Object.freeze([...privateAllowTools])
  if (raw.systemContent !== undefined && typeof raw.systemContent !== 'string') throw new Error('systemContent 必须是文本')
  const systemContent = typeof raw.systemContent === 'string' ? raw.systemContent : ''
  const rawBindings = parseSource(input.sources.bindings, '角色绑定', input.sources.format)
  const bindings = createAgentBindingDirectory(rawBindings, input.bindingRevision, validateStandaloneBindingAddress)
  const diceEngineConfig = readStandaloneDiceEngine(raw.dice, bindings.listBindings())
  const readBindings = () => input.readBindings ? input.readBindings(bindings) : bindings
  const library = parsedPersonaLibrary(input.sources.personas, hostConfig.persona ?? {}, input.sources.format)
  for (const agent of bindings.listAgents()) {
    if (!library.detailById(agent.personaId)) throw new Error('角色绑定引用的人设不存在')
    if (library.detailById('agent:' + agent.id)) throw new Error('角色状态标识与现有人设 ID 冲突')
  }
  for (const connection of bindings.listConnections()) {
    if (connection.personaId && !library.detailById(connection.personaId)) throw new Error('账号引用的人设不存在')
  }
  for (const binding of bindings.listBindings()) resolveConfiguredAgentPersona(binding, library.detailById)
  if (!Array.isArray(raw.connections) || !raw.connections.length) throw new Error('独立宿主配置需要至少一个 connections 条目')
  const hostIds = new Set<string>()
  const hostConnections = raw.connections.map(value => {
    const item = object(value)
    const connection: PlatformConnection | undefined = typeof item.id === 'string' ? bindings.connectionById(item.id) : undefined
    if (!connection || hostIds.has(connection.id)) throw new Error('宿主连接必须引用唯一、已登记的账号')
    hostIds.add(connection.id)
    return { item, connection }
  })
  const styleAccounts = chatCommands.styleAccounts
  if (styleAccounts !== undefined && (!Array.isArray(styleAccounts) || new Set(styleAccounts).size !== styleAccounts.length ||
      styleAccounts.some(id => !hostConnections.some(({ connection }) => connection.account.platform === 'qq' &&
        connection.account.namespace === 'global' && connection.account.id === id)))) throw new Error('表达学习范围需对应已配置的 QQ 账号')
  const configuredDiceScenes = new Map<string, { dice?: boolean; diceReplies?: boolean; logAi?: boolean; defaultDiceSides?: number; rule?: string; system?: string }>()
  const diceScenes = chatCommands.diceScenes ?? []
  if (!Array.isArray(diceScenes) || diceScenes.length > 256) throw new Error('骰娘旧群设置数量无效')
  for (const row of diceScenes) {
    const item = object(row), binding = bindings.listBindings().find(value => value.id === item.bindingId)
    if (!binding || binding.target.kind !== 'group' || binding.target.account.platform !== 'qq' || binding.target.account.id !== item.account ||
        binding.agentId !== item.agentId || binding.personaId !== item.personaId || !hostIds.has(binding.connectionId) ||
        configuredDiceScenes.has(agentConversationKey(binding)) ||
        Object.keys(item).some(key => !['bindingId', 'account', 'agentId', 'personaId', 'dice', 'diceReplies', 'logAi', 'defaultDiceSides', 'rule', 'system'].includes(key)) ||
        ['dice', 'diceReplies', 'logAi'].some(key => item[key] !== undefined && typeof item[key] !== 'boolean') ||
        item.defaultDiceSides !== undefined && (!Number.isSafeInteger(item.defaultDiceSides) || Number(item.defaultDiceSides) < 2 || Number(item.defaultDiceSides) > 10_000) ||
        item.rule !== undefined && (typeof item.rule !== 'string' || !/^(?:[0-5]|coc7|nofumble|crit1)$/u.test(item.rule)) ||
        item.system !== undefined && item.system !== 'dnd5e' && item.system !== 'coc7') throw new Error('骰娘旧群设置与当前绑定或房规不一致')
    const { dice, diceReplies, logAi, defaultDiceSides, rule, system } = item
    configuredDiceScenes.set(agentConversationKey(binding), {
      ...(typeof dice === 'boolean' ? { dice } : {}), ...(typeof diceReplies === 'boolean' ? { diceReplies } : {}),
      ...(typeof logAi === 'boolean' ? { logAi } : {}), ...(typeof defaultDiceSides === 'number' ? { defaultDiceSides } : {}),
      ...(typeof rule === 'string' ? { rule } : {}), ...(typeof system === 'string' ? { system } : {}),
    })
  }
  const accountBlacklist = new Map<string, readonly string[]>()
  for (const [id, value] of Object.entries(userBlacklist.accounts === undefined ? {} : object(userBlacklist.accounts))) {
    if (!hostConnections.some(({ connection }) => connection.account.platform === 'qq' && connection.account.namespace === 'global' &&
        connection.account.id === id) || !Array.isArray(value) || value.length > 200 ||
        value.some(user => typeof user !== 'string' || !/^[1-9]\d{4,11}$/u.test(user))) throw new Error('账号级黑名单需对应已配置的 QQ 账号')
    accountBlacklist.set(id, Object.freeze([...new Set<string>(value)]))
  }
  const report = raw.healthReport === undefined ? {} : object(raw.healthReport)
  if (Object.keys(report).some(key => !['enabled', 'connectionId', 'groupId', 'intervalHours'].includes(key)) ||
      report.enabled !== undefined && typeof report.enabled !== 'boolean' ||
      ['connectionId', 'groupId'].some(key => report[key] !== undefined && typeof report[key] !== 'string') ||
      report.intervalHours !== undefined && (!Number.isSafeInteger(report.intervalHours) || Number(report.intervalHours) < 1 || Number(report.intervalHours) > 168)) {
    throw new Error('定期健康报告的目标或周期格式无效')
  }
  const reportBinding = report.enabled === true ? bindings.listBindings().find(row => row.connectionId === report.connectionId &&
    row.target.account.platform === 'qq' && row.target.account.namespace === 'global' && row.target.kind === 'group' && row.target.id === report.groupId) : undefined
  if (report.enabled === true && (!reportBinding || !hostIds.has(reportBinding.connectionId))) throw new Error('定期健康报告需指定已绑定的管理群和接收账号')
  const healthReport = reportBinding ? { binding: reportBinding, intervalHours: Number(report.intervalHours ?? 24) } : undefined
  const configuredKnowledge = new Map<string, { entries: readonly string[]; dialogue: boolean }>()
  const knowledgeRows = chatCommands.knowledge ?? []
  if (!Array.isArray(knowledgeRows) || knowledgeRows.length > 256) throw new Error('静态知识接续项数量无效')
  for (const row of knowledgeRows) {
    const item = object(row)
    const binding = bindings.listBindings().find(binding => binding.id === item.bindingId)
    if (Object.keys(item).some(key => !['bindingId', 'account', 'agentId', 'entries', 'dialogue'].includes(key)) ||
        !binding || binding.target.account.platform !== 'qq' || binding.target.account.id !== item.account ||
        binding.agentId !== item.agentId || !hostIds.has(binding.connectionId) ||
        item.dialogue !== undefined && typeof item.dialogue !== 'boolean') throw new Error('静态知识条目必须对应已绑定的 QQ 账号和角色')
    const entries = item.entries ?? [], scope = agentConversationKey(binding)
    if (configuredKnowledge.has(scope) || !Array.isArray(entries) || entries.length > 1000 ||
        entries.some(entry => typeof entry !== 'string' || !entry.trim() || entry.length > 2000 ||
          /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(entry))) throw new Error('静态知识条目重复或内容超限')
    configuredKnowledge.set(scope, { entries: Object.freeze([...entries]), dialogue: item.dialogue === true })
  }
  for (const scope of groupPolicy.samples.keys()) {
    const [connectionId, accountId, groupId] = JSON.parse(scope) as [string, string, string]
    const source = bindings.resolve({ account: { platform: 'qq', namespace: 'global', id: accountId }, kind: 'group', id: groupId })
    if (!source || source.connectionId !== connectionId || !hostIds.has(connectionId)) throw new Error('旧广告样本与目标群绑定不一致')
  }
  const commandHelp = raw.commandHelp === undefined ? {} : object(raw.commandHelp)
  const commandMarkdown = commandHelp.markdown
  if (commandMarkdown !== undefined && (typeof commandMarkdown !== 'string' || commandMarkdown.length > 8000)) throw new Error('命令说明超限')
  const dingtalkConnections = hostConnections.filter(row => row.connection.account.platform === 'dingtalk')
    .map(({ item, connection }) => readStandaloneDingTalkConnection(item, connection, env, requireCredentials))
  const dingtalkMcp = readStandaloneDingTalkMcp(raw.dingtalkMcp, directory, dingtalkConnections.map(row => row.connection), target => !!bindings.resolve(target))
  const memorySpaces = readStandaloneMemorySpaces(raw.memorySpaces, hostConnections.map(row => row.connection), target => !!bindings.resolve(target))
  const accountIds = new Set<string>()
  const connections = hostConnections.filter(row => row.connection.account.platform !== 'dingtalk').map(({ item, connection }) => {
    if (!connection || connection.account.platform !== 'qq' || connection.account.namespace !== 'global' || qqId(connection.account.id) !== connection.account.id) {
      throw new Error('连接必须引用绑定配置中登记的 QQ 账号')
    }
    if (accountIds.has(connection.account.id)) throw new Error('同一 QQ 账号只能配置一个 OneBot 连接')
    accountIds.add(connection.account.id)
    if (item.transport !== undefined && item.transport !== 'forward-websocket' && item.transport !== 'reverse-websocket') {
      throw new Error('connections.transport 只支持 forward-websocket 或 reverse-websocket')
    }
    const reverse = item.transport === 'reverse-websocket'
    const url = (reverse ? parseOneBotReverseUrl : parseOneBotUrl)(typeof item.url === 'string' ? item.url : '').href
    const qqActions = readStandaloneQqActionsConnection(item.qqActions)
    const endpoint = { connection, url, ...(reverse ? { transport: 'reverse-websocket' as const } : {}), ...(qqActions ? { qqActions } : {}) }
    if (item.accessTokenEnv === undefined) {
      if (reverse) throw new Error('反向 OneBot 连接必须声明 accessTokenEnv')
      return endpoint
    }
    const name = envName(item.accessTokenEnv)
    const accessToken = env[name]?.trim()
    if (!accessToken) {
      if (options?.requireCredentials === false) return endpoint
      throw new Error(`环境变量 ${name} 缺少 OneBot access token`)
    }
    return { ...endpoint, accessToken }
  })
  const repositoryInput = raw.projectKnowledge === undefined ? {} : object(raw.projectKnowledge)
  if (Object.keys(repositoryInput).some(key => !['enabled', 'allowModel', 'syncIntervalSeconds', 'catalog'].includes(key)) ||
      ['enabled', 'allowModel'].some(key => repositoryInput[key] !== undefined && typeof repositoryInput[key] !== 'boolean') ||
      repositoryInput.syncIntervalSeconds !== undefined && (!Number.isInteger(repositoryInput.syncIntervalSeconds) ||
      Number(repositoryInput.syncIntervalSeconds) < 30 || Number(repositoryInput.syncIntervalSeconds) > 86400)) throw new Error('projectKnowledge 配置无效')
  const projectKnowledge = { enabled: repositoryInput.enabled === true, allowModel: repositoryInput.allowModel === true,
    syncIntervalMs: Number(repositoryInput.syncIntervalSeconds ?? 300) * 1000,
    ...(repositoryInput.catalog === undefined ? {} : { seed: decodeRepositoryCatalog(repositoryInput.catalog, target => !!bindings.resolve(target) &&
      hostIds.has(bindings.resolve(target)!.connectionId)) }),
  }
  const socialRows = raw.personalSocial === undefined ? [] : raw.personalSocial
  if (!Array.isArray(socialRows) || socialRows.length > connections.length) throw new Error('personalSocial 必须是按 QQ 连接声明的本人授权列表')
  const socialOwners = new Set<string>(), socialConnections = new Set<string>()
  const personalSocial = Object.freeze(socialRows.map((value): AgentPersonalSocialGrant => {
    const row = object(value), { agentId, connectionId, readQzone, publishQzone, interactQzone, likeProfile, sendEmoji } = row
    const grants = ['readQzone', 'publishQzone', 'interactQzone', 'likeProfile', 'sendEmoji']
    const connection = connections.find(endpoint => endpoint.connection.id === connectionId)
    if (Object.keys(row).some(key => key !== 'agentId' && key !== 'connectionId' && !grants.includes(key)) ||
        grants.some(key => row[key] !== undefined && typeof row[key] !== 'boolean') ||
        typeof agentId !== 'string' || typeof connectionId !== 'string' || socialOwners.has(agentId) || socialConnections.has(connectionId) ||
        !connection || (readQzone || publishQzone || interactQzone) && connection.qqActions?.qzone !== true ||
        likeProfile === true && tools.interactions?.enabled !== true || sendEmoji === true && !tools.localEmoji.enabled ||
        !bindings.listBindings().some(binding => binding.agentId === agentId && binding.connectionId === connectionId)) {
      throw new Error('personalSocial 需要唯一的本人和已绑定的 QQ 连接，授权的动作须配置对应能力')
    }
    socialOwners.add(agentId)
    socialConnections.add(connectionId)
    return Object.freeze({ agentId, connectionId, readQzone: readQzone === true, publishQzone: publishQzone === true,
      ...(interactQzone === undefined ? {} : { interactQzone: interactQzone === true }),
      ...(likeProfile === undefined ? {} : { likeProfile: likeProfile === true }), ...(sendEmoji === undefined ? {} : { sendEmoji: sendEmoji === true }) })
  }))
  if (consoleConfig.qqLogin.some(row => !connections.some(({ connection }) =>
    connection.id === row.connectionId && connection.account.id === row.accountId))) {
    throw new Error('console.qqLogin 的连接和 QQ 账号须与当前宿主绑定一致')
  }
  const mediaRelay = readStandaloneMediaRelayConfig(raw.mediaRelay, connections.map(({ connection }) => connection), env, requireCredentials)
  const bilibiliQuality = readStandaloneBilibiliQualityConfig(raw.bilibiliQuality, connections.map(({ connection }) => connection))
  if (tools.pixiv?.enabled && !mediaRelay.bridges.length) {
    throw new Error('启用 tools.pixiv 需要配置 mediaRelay.bridges')
  }
  if (bilibiliQuality.enabled && !mediaRelay.bridges.length) {
    throw new Error('启用 bilibiliQuality 需要配置 mediaRelay.bridges')
  }
  const videoSearchAttachments = tools.videoSearch?.enabled && tools.videoSearch.attachments === true
  if (videoSearchAttachments && !mediaRelay.bridges.length) {
    throw new Error('启用 tools.videoSearch.attachments 需要配置 mediaRelay.bridges')
  }
  const torrentDownload = readStandaloneTorrentConfig(raw.torrentDownload, connections.map(({ connection }) => connection))
  if ((mediaRelay.enabled || tools.pixiv?.enabled || bilibiliQuality.enabled || videoSearchAttachments) && torrentDownload.enabled && mediaRelay.bridges.some(media => torrentDownload.bridges.some(torrent =>
    torrent.listen.host === media.listen.host && torrent.listen.port === media.listen.port))) throw new Error('媒体搬运和磁链 ZIP 桥须使用不同监听地址')
  const groupLog = readStandaloneGroupLogConfig(raw.groupLog, connections.map(({ connection }) => connection))
  if (groupLog.enabled && groupLog.bridges.some(log => [
    ...(mediaRelay.enabled || tools.pixiv?.enabled || bilibiliQuality.enabled || videoSearchAttachments ? mediaRelay.bridges : []), ...(torrentDownload.enabled ? torrentDownload.bridges : []),
  ].some(bridge => bridge.listen.port === log.listen.port))) throw new Error('团录桥须使用独立监听端口')
  const textGroups = new Map<string, readonly GroupTextToolName[]>()
  if (raw.textGroups !== undefined) {
    if (!Array.isArray(raw.textGroups)) throw new Error('textGroups 必须是会话列表')
    for (const value of raw.textGroups) {
      const item = object(value)
      const hostConnection = connections.find(({connection}) => connection.id === item.connectionId)
      if (Object.keys(item).some(key => !['connectionId', 'conversationId', 'tools'].includes(key)) ||
          !hostConnection || typeof item.conversationId !== 'string' || qqId(item.conversationId) !== item.conversationId) {
        throw new Error('textGroups 必须指定已在本宿主配置的 connectionId 和 QQ 群号字符串 conversationId')
      }
      const target = { account: hostConnection.connection.account, kind: 'group' as const, id: item.conversationId }
      const key = conversationAddressKey(target)
      if (textGroups.has(key) || !bindings.resolve(target)) throw new Error('textGroups 的会话必须已声明角色绑定且不能重复')
      const tools = item.tools === undefined ? [] : item.tools
      if (!Array.isArray(tools) || tools.some(tool => !groupTextToolNames.some(name => name === tool) && !isTextRegistryToolName(tool)) || new Set(tools).size !== tools.length) {
        throw new Error(`textGroups.tools 只接受 ${groupTextToolNames.join('、')}，工具名不能重复`)
      }
      textGroups.set(key, Object.freeze([...tools]) as readonly GroupTextToolName[])
    }
  }
  const textGroupRevision = textGroups.size ? createHash('sha256')
    .update(JSON.stringify([input.hostVersion, [...textGroups].sort(), privateTextTools])).digest('hex') : undefined
  function resolvePersona(target: ConversationAddress) {
    const directory = readBindings(), binding = directory?.resolve(target)
    if (!binding) return undefined
    const { selected, scopeId } = resolveConfiguredAgentPersona(binding, library.detailById)
    const neutral = binding.personaId === neutralAgentPersonaId
    return { binding, personaId: scopeId, persona: selected.persona,
      systemContent: neutral ? '你是通用助手。用清楚自然的语言回答。' : systemContent,
      ...(neutral || directory?.connectionById(binding.connectionId)?.personaId ? { fixedPersona: true } : {}),
      ...(!neutral && personaGuard ? { personaGuard } : {}) }
  }
  function checkBindings() {
    const counts = new Map(hostConnections.map(({ connection }) => [connection.id, { simulationGroups: 0, textGroups: 0, friends: 0 }]))
    const current = readBindings()
    if (!current || current !== bindings) throw new Error('检查期间角色绑定文件已改变，请重试')
    for (const binding of current.listBindings()) {
      const { target, connectionId } = binding
      const count = counts.get(connectionId)
      if (!count) continue
      resolveConfiguredAgentPersona(binding, library.detailById)
      if (target.kind === 'group') {
        if (target.account.platform === 'dingtalk') count.textGroups++
        else count.simulationGroups++
      } else if (target.kind === 'private') {
        count.friends++
      }
    }
    return counts
  }
  const forbiddenWords: ForbiddenConfig = hostConfig.forbiddenWords ?? {}
  if (forbiddenWords.replyText !== undefined && (forbiddenWords.replyText.length > 500 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(forbiddenWords.replyText))) throw new Error('违禁词提示文字超限')
  const models: Partial<Record<ConsoleModelSlot, ConsoleModelView>> = {}
  for (const slot of Object.keys(modelPools) as PoolSlot[]) {
    const [primary, ...alternates] = modelPools[slot]!.entries.map(({ backend, weight }) => Object.freeze({
      baseUrl: backend.apiUrl, name: backend.model, apiKeyEnv: backend.apiKeyEnv, apiKeyConfigured: !!backend.apiKey,
      ...(!backend.apiKeyEnv ? { keyStored: true } : {}), ...(weight !== 1 ? { weight } : {}),
    }))
    models[slot] = Object.freeze({ ...primary!, ...(alternates.length ? { alternates: Object.freeze(alternates) } : {}) })
  }
  if (tools.search) {
    const { name, baseUrl, apiKey, webSearch = 'auto' } = tools.search
    const apiKeyEnv = String(object(object(raw.tools).search).apiKeyEnv ?? '')
    models['tools.search'] = Object.freeze({ name, baseUrl, apiKeyEnv, apiKeyConfigured: !!apiKey, keyStored: !apiKeyEnv, webSearch })
  }
  for (const operation of ['embedding', 'rerank'] as const) {
    const backend = semanticMemory[operation]
    if (!backend) continue
    const { name, baseUrl, apiKey, apiKeyEnv } = backend
    models[`semanticMemory.${operation}`] = Object.freeze({ name, baseUrl, apiKeyEnv, apiKeyConfigured: !!apiKey,
      keyStored: !apiKeyEnv, enabled: semanticMemory.enabled })
  }
  const candidate: ValidatedConsoleCandidate = Object.freeze({ dice, featureSwitches, persona: safeJsonObject(normalizePersonaEntry(hostConfig.persona ?? {})),
    personaGuard: safeJsonObject(personaGuard ?? {}), models: Object.freeze(models) })
  const workspaceAgents = Object.freeze(bindings.listAgents().map(({ id, personaId }) => {
    const selected = library.detailById(personaId)!
    const personaName = typeof selected.persona.name === 'string' && selected.persona.name.trim() ? selected.persona.name.trim() : personaId
    return Object.freeze({ id, name: personaName, personaId, personaName })
  }))
  const personalSeeds = workspaceAgents.map(({ id, name, personaId }) => ({
    id, name: name.replace(/\s+/gu, ' ').slice(0, 64),
    identity: String(library.detailById(personaId)!.persona.identity ?? '').replace(/\s+/gu, ' ').trim().slice(0, 1000),
  }))
  return { candidate, config: {
    instance, dataDir, modelPools, games, groupPolicy, blockedQqUsers, operationLogging, simulation, memorySystem, midtermMemory, episodicMemory, groupMemory, semanticMemory,
    chatCommandOperators: Object.freeze([...new Set<string>(chatCommandOperators)]), listPersonas: library.list, resolvePersonaById: library.detailById,
    configuredKnowledge, configuredDiceScenes, commandMarkdown, styleLearning: chatCommands.styleLearning === true,
    styleAccounts: typeof styleAccounts === 'undefined' ? undefined : new Set<string>(styleAccounts),
    styleRoleSummary: chatCommands.styleRoleSummary === true, qqOutbound, accountBlacklist, characterWorker, healthReport,
    cognition: { enabled: cognition.enabled, ...(cognition.retentionDays === undefined ? {} : { retentionDays: cognition.retentionDays }) }, history, dice, diceEngineConfig, textTrigger, textTriggerModel, console: consoleConfig, musicExtraction, mediaRelay, bilibiliQuality, torrentDownload, groupLog, privateChatEnabled: privateChat.enabled === true, privateTextTools, execution, vision, tools, connections, dingtalkConnections, dingtalkMcp, memorySpaces, projectKnowledge, resolvePersona, checkBindings, forbiddenWords, featureSwitches,
    workspaceAgents,
    personalSeeds,
    personalSocial,
    personalFollow: { enabled: personalFollow.enabled },
    loadedBindings: Object.freeze([...bindings.listBindings()]),
    loadedAccountSettings: bindings.connectionById,
    listBindings: () => readBindings()?.listBindings() ?? [],
    accountSettings: (target: ConversationAddress) => readBindings()?.connectionFor(target.account),
    hasMusicGroup(account: ConversationAddress['account']) {
      return readBindings()?.listBindings().some(binding => binding.target.kind === 'group' &&
        binding.target.account.platform === account.platform && binding.target.account.namespace === account.namespace && binding.target.account.id === account.id &&
        !!resolvePersona(binding.target)) === true
    },
    ...(personMemoryExtraction ? { personMemoryExtraction } : {}),
    ...(midtermSummary ? { midtermSummary } : {}),
    ...(groupMemoryExtraction ? { groupMemoryExtraction } : {}),
    ...(reviewEnabled && reviewModel ? { characterConsistency: { apiUrl: reviewModel.apiUrl, model: reviewModel.model, apiKey: reviewModel.apiKey } } : {}),
    isConfigCurrent: input.isConfigCurrent ?? (() => true),
    ...(textGroupRevision ? {
      migratedGroupToolNames: (target: ConversationAddress) => textGroups.get(conversationAddressKey(target)),
      groupTextTools: (target: ConversationAddress) => textGroups.get(conversationAddressKey(target)) ?? [],
      textGroupRevision,
    } : {}),
    redisUrl: env.SHILOH_AGENT_REDIS_URL || 'redis://127.0.0.1:6379',
  } }
}

/** Complete offline validation of caller-supplied source bytes in the original host directory. */
export function createStandaloneAgentCandidateValidator(file: string, env: NodeJS.ProcessEnv, options?: {
  requireCredentials?: boolean; sourceSnapshot?: Pick<SourceSnapshot, 'hostFile' | 'sources' | 'versions'>
}): (sources: ConfigSources) => ValidatedConsoleCandidate {
  const hostFile = path.resolve(file)
  if (options?.sourceSnapshot && options.sourceSnapshot.hostFile !== hostFile) throw new Error('配置候选快照不属于当前宿主')
  return sources => {
    if (isStandaloneConfigDatabase(hostFile) !== (sources.format === 'json')) throw new Error('配置候选格式与宿主不一致')
    const result = decodeStandaloneAgentConfig(hostFile, env, options, { sources,
      bindingRevision: options?.sourceSnapshot?.sources.bindings === sources.bindings ? options.sourceSnapshot.versions.bindings
        : createHash('sha256').update(sources.bindings).digest('hex'),
      hostVersion: options?.sourceSnapshot?.sources.host === sources.host ? options.sourceSnapshot.versions.host
        : createHash('sha256').update(sources.host).digest('hex') })
    result.config.checkBindings()
    return result.candidate
  }
}

// A console edit must not absorb an unrelated change, including one introduced
// through a shared YAML node. Only the designated runtime settings can change.
function unchangedSettings(sources: ConfigSources, section: LiveConfigSection) {
  const host = parseSource(sources.host, '宿主', sources.format)
  if (section === 'reasoning') {
    delete object(host.model).reasoningEffort
    const simulation = object(host.simulation ?? {}), wakeGate = object(simulation.wakeGate ?? {})
    delete wakeGate.model
    if (!Object.keys(wakeGate).length) delete simulation.wakeGate
    if (!Object.keys(simulation).length) delete host.simulation
  } else if (section.includes('.')) {
    const [parent, key] = section.split('.') as [string, string]
    const branch = object(host[parent] ?? {})
    delete branch[key]
    if (section === 'semanticMemory.embedding') delete branch.enabled
    if (!Object.keys(branch).length) delete host[parent]
  } else delete host[section]
  return host
}

/** Startup and live binding reads compile the same complete, fenced source snapshot. */
export function readStandaloneAgentConfig(file: string, env: NodeJS.ProcessEnv, options?: { requireCredentials?: boolean }) {
  const hostFile = path.resolve(file)
  let sourceSnapshot = readStandaloneAgentSourceSnapshot(hostFile)
  let liveBindingRevision: string | undefined
  let liveBindings: ReturnType<typeof createAgentBindingDirectory> | undefined
  const isConfigCurrent = () => {
    try {
      const current = inspectStandaloneAgentSourceSnapshot(sourceSnapshot, 'execution')
      return current.fence === sourceSnapshot.fence && current.versions.host === sourceSnapshot.versions.host && current.versions.personas === sourceSnapshot.versions.personas
    } catch { return false }
  }
  const { config } = decodeStandaloneAgentConfig(hostFile, env, options, { sources: sourceSnapshot.sources,
    bindingRevision: sourceSnapshot.versions.bindings, hostVersion: sourceSnapshot.versions.host, isConfigCurrent,
    readBindings(initial) {
      try {
        const current = inspectStandaloneAgentSourceSnapshot(sourceSnapshot, 'execution')
        if (current.fence !== sourceSnapshot.fence || current.versions.host !== sourceSnapshot.versions.host || current.versions.personas !== sourceSnapshot.versions.personas) return undefined
        // Preserve the initial directory identity used by checkBindings while its revision is unchanged.
        if (current.versions.bindings === sourceSnapshot.versions.bindings) return initial
        if (liveBindingRevision !== current.versions.bindings) {
          liveBindings = createAgentBindingDirectory(parseSource(current.sources.bindings, '角色绑定', current.sources.format), current.versions.bindings, validateStandaloneBindingAddress)
          liveBindingRevision = current.versions.bindings
        }
        return liveBindings
      } catch { return undefined }
    } })
  if (inspectStandaloneAgentSourceSnapshot(sourceSnapshot).revision !== sourceSnapshot.revision) throw new Error('检查期间宿主配置已改变，请重试')
  const runtime = { ...config, get sourceSnapshot() { return sourceSnapshot },
    prepareLiveUpdate(section: LiveConfigSection, sources: ConfigSources) {
      const before = sourceSnapshot
      if (sources.format !== before.sources.format || sources.bindings !== before.sources.bindings ||
          sources.personas !== before.sources.personas ||
          !isDeepStrictEqual(unchangedSettings(before.sources, section), unchangedSettings(sources, section))) {
        throw new Error('即时配置变更范围不匹配')
      }
      const { config: next } = decodeStandaloneAgentConfig(hostFile, env, options, { sources,
        bindingRevision: before.versions.bindings, hostVersion: createHash('sha256').update(sources.host).digest('hex') })
      next.checkBindings()
      const semantic = section === 'semanticMemory.embedding' || section === 'semanticMemory.rerank'
      const slot = section === 'reasoning' ? 'model' : section === 'groupAdmin' || section === 'featureSwitches' ||
        section === 'tools.search' || semantic ? undefined : section
      return {
        secrets: semantic ? [next.semanticMemory.embedding?.apiKey ?? '', next.semanticMemory.rerank?.apiKey ?? ''] :
          section === 'tools.search' ? [next.tools.search?.apiKey ?? ''] : slot ? next.modelPools[slot]?.entries.map(row => row.backend.apiKey) ?? [] : [],
        apply(snapshot: SourceSnapshot) {
          if (before !== sourceSnapshot || snapshot.hostFile !== hostFile || !isDeepStrictEqual(snapshot.sources, sources)) {
            throw new Error('即时配置版本不匹配')
          }
          if (section === 'groupAdmin') runtime.groupPolicy = next.groupPolicy
          else if (section === 'featureSwitches') runtime.featureSwitches = next.featureSwitches
          else if (semantic) runtime.semanticMemory = next.semanticMemory
          else if (section === 'tools.search') {
            if (next.tools.search) runtime.tools.search = next.tools.search
            else delete runtime.tools.search
          }
          else if (slot) {
            // Preserve the weighted counters and cooldowns of unrelated pools.
            if (!next.modelPools[slot]) delete runtime.modelPools[slot]
            else runtime.modelPools[slot] = next.modelPools[slot]!
            if (slot === 'model' || slot === 'developmentModel') runtime.execution = next.execution
            else runtime[slot] = next[slot]!
            if (section === 'reasoning') runtime.simulation = next.simulation
          }
          sourceSnapshot = snapshot
        },
      }
    },
    observeConfigCurrent(check: () => boolean): boolean {
      const result = observeStandaloneAgentSourceSnapshot(sourceSnapshot, check, 'execution')
      return result.current && result.accepted
    },
  }
  return runtime
}
