import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { types } from 'node:util'
import type { AgentConsoleService } from '../contracts/agentConsole.js'
import type { AgentDiagnosticDetails, AgentDiagnosticScope } from '../contracts/agentDiagnostics.js'
import type { AgentKernel, KernelTurnInput, KernelTurnTraceStorePort, StreamingModelProvider } from '../contracts/agentKernel.js'
import type { ButlerGoalTrackerPort, ButlerReflectionServicePort, QqGroupGovernanceEnginePort } from '../contracts/butlerAutonomy.js'
import type {
  ButlerBriefingServicePort,
  ButlerMemoryConsolidatorPort,
  McpKernelBridgePort,
  UnifiedEmbeddingPort,
} from '../contracts/butlerBrain.js'
import type { CapabilityExtensionRegistry } from '../contracts/capabilityExtension.js'
import type { DeviceGatewayFrame, DeviceNodeGateway } from '../contracts/deviceGateway.js'
import type { CrossDeviceOrchestratorPort, DeviceOtaServicePort } from '../contracts/deviceOta.js'
import type { JarvisEventBus } from '../contracts/eventBus.js'
import type { JarvisSettingsData, JarvisSettingsSnapshot, JarvisSettingsStore } from '../contracts/jarvisSettings.js'
import type { MobilePushProvider } from '../contracts/mobileCompanion.js'
import type { QqKernelRouterPort } from '../contracts/qqKernelChannel.js'
import type { UnifiedScopeKey, UnifiedStoragePort } from '../contracts/unifiedStorage.js'
import type { StreamingAsrProvider, StreamingTtsProvider, VoiceSessionController } from '../contracts/voiceSession.js'
import {
  DEFAULT_QQ_KERNEL_SETTINGS,
  buildKernelPersonaSystemPrompt,
  createAgentKernel,
  createButlerBriefingService,
  createButlerMemoryConsolidator,
  createCrossDeviceOrchestrator,
  createDeviceNodeGateway,
  createDeviceOtaService,
  createJarvisBuiltinTools,
  createJarvisEventBus,
  createJarvisOwnerBridge,
  createKernelTurnTraceStore,
  createLightweightParticipationPreCheck,
  createMobilePushRouter,
  createOpenAiStreamingProvider,
  createOpenAiVoiceProviders,
  createPersonaExtensionPipeline,
  createProactiveScheduler,
  createQqAgentKernelRouter,
  createRhythmPersonaExtension,
  createVoiceSessionController,
  createWebhookPushProvider,
  formatKernelGroupUserMessage,
  resolveQqExtensionScopePolicy,
  type JarvisOwnerBridge,
  type MobilePushRouter,
  type ProactiveScheduler,
} from '../core/index.js'
import { resolvePersonaName as personaDisplayName, type PersonaText } from '../modules/conversation/domain/personaSource.js'
import { sanitizeFinalReplyText } from '../modules/conversation/domain/replySanitizer.js'
import { createWsDeviceServer, type WsDeviceServer } from '../modules/devices/infrastructure/wsDeviceServer.js'
import { createMcpKernelBridge } from '../modules/extensions/infrastructure/mcpKernelBridge.js'
import { screenKernelTraceIdentifier } from '../modules/kernel/domain/kernelOutput.js'
import { createButlerGoalTracker } from '../modules/kernel/infrastructure/butlerGoalTracker.js'
import { createButlerReflectionService } from '../modules/memory/infrastructure/butlerReflectionService.js'
import { createUnifiedEmbeddingAdapter, type UnifiedEmbeddingConfig } from '../modules/memory/infrastructure/unifiedEmbeddingAdapter.js'
import { createAgentSecretTextCheck } from '../modules/messaging/infrastructure/agentSecretText.js'
import { resolveChatCompletionUrl } from '../modules/models/domain/chatCompletionUrl.js'
import { createQqGroupGovernanceEngine } from '../modules/qqChannel/infrastructure/qqGroupGovernanceEngine.js'
import type { AgentDiagnosticInput, AgentDiagnostics } from '../modules/runtime/infrastructure/agentDiagnostics.js'
import {
  createFileJarvisSettingsStore,
  DEFAULT_BUTLER_BRIEFING_SETTINGS,
  DEFAULT_BUTLER_MEMORY_SETTINGS,
  DEFAULT_GOAL_TRACKING_SETTINGS,
  DEFAULT_GROUP_GOVERNANCE_SETTINGS,
  DEFAULT_JARVIS_SETTINGS,
  DEFAULT_PERSONA_BINDING_SETTINGS,
  DEFAULT_WEEKLY_REFLECTION_SETTINGS,
} from '../modules/storage/infrastructure/jarvisSettingsStore.js'
import { openSqliteDeviceStores } from '../modules/storage/infrastructure/sqliteDeviceStore.js'
import { createSqliteUnifiedStorage } from '../modules/storage/infrastructure/sqliteUnifiedStorage.js'
import type { AgentMcpTools, openAgentMcpTools } from '../modules/tools/infrastructure/agentMcpTools.js'
import { createStandaloneJarvisEventStreamService } from './standaloneAgentConsoleEvents.js'
import { createStandaloneJarvisConsoleServices } from './standaloneAgentConsoleJarvis.js'
import { createStandalonePhase4ConsoleServices } from './standaloneAgentConsolePhase4.js'
import { createStandalonePhase6BConsoleServices } from './standaloneAgentConsolePhase6B.js'
import { createStandalonePhase8ConsoleServices } from './standaloneAgentConsolePhase8.js'
import { createStandalonePhase9ConsoleServices } from './standaloneAgentConsolePhase9.js'
import { createStandaloneJarvisSettingsServices } from './standaloneAgentConsoleSettings.js'

export interface StandaloneJarvisBackendConfig {
  readonly apiUrl?: string | undefined
  readonly apiKey?: string | undefined
  readonly model?: string | undefined
}

export interface StandaloneJarvisPersonaCatalog {
  listPersonas(): readonly { readonly id: string; readonly name: string }[]
  resolvePersonaById(id: string): { readonly id: string; readonly persona: PersonaText; readonly systemContent?: string } | null | undefined
  resolveQqGroupPersona?(groupId: string): { readonly personaId?: string; readonly persona: PersonaText; readonly systemContent?: string } | undefined
}

export interface StandaloneJarvisRuntimeOptions {
  readonly dataDir: string
  readonly agentId: string
  readonly ownerUserId: string
  readonly baseSystemPrompt?: string
  readonly personaCatalog?: StandaloneJarvisPersonaCatalog
  readonly resolveChatBackend: () => StandaloneJarvisBackendConfig
  readonly resolveEmbeddingBackend?: () => UnifiedEmbeddingConfig | null | undefined
  readonly hostMcp?: AgentMcpTools
  readonly openMcpTools?: typeof openAgentMcpTools
  readonly fetch: typeof fetch
  /** Model and MCP requests have their own diagnostics. */
  readonly fetchDirect?: typeof fetch
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly sendQqOwnerText?: (text: string, signal?: AbortSignal) => Promise<boolean | void>
  readonly webSearch?: (query: string, signal: AbortSignal) => Promise<string>
  readonly readWebPage?: (url: string, signal?: AbortSignal) => Promise<string>
  readonly allowsText?: (text: string) => boolean
  readonly diagnostics?: Pick<AgentDiagnostics, 'emit' | 'emitFailure' | 'withScope'>
  readonly resolveDiagnosticScope?: (platform: string, scope: UnifiedScopeKey,
    source?: Pick<KernelTurnInput, 'accountId' | 'connectionId'>) => AgentDiagnosticScope | undefined
  readonly extensionRegistry?: CapabilityExtensionRegistry
  readonly wsDevicePath?: string
  readonly nodeReleaseDir?: string
  readonly now?: () => number
}

export interface StandaloneJarvisRuntime {
  readonly storage: UnifiedStoragePort
  readonly settingsStore: JarvisSettingsStore
  readonly deviceGateway: DeviceNodeGateway
  readonly deviceOtaService: DeviceOtaServicePort & { attachHttpDownloadRoute(server: import('node:http').Server): () => void }
  readonly crossDeviceOrchestrator: CrossDeviceOrchestratorPort
  readonly extensionRegistry?: CapabilityExtensionRegistry
  readonly embeddingPort: UnifiedEmbeddingPort
  readonly memoryConsolidator: ButlerMemoryConsolidatorPort
  readonly briefingService: ButlerBriefingServicePort
  readonly goalTracker: ButlerGoalTrackerPort
  readonly reflectionService: ButlerReflectionServicePort
  readonly turnTraceStore: KernelTurnTraceStorePort
  readonly groupGovernanceEngine: QqGroupGovernanceEnginePort
  readonly mcpBridge: McpKernelBridgePort
  readonly qqRouter: QqKernelRouterPort
  readonly wsDeviceServer: WsDeviceServer
  readonly eventBus: JarvisEventBus
  readonly ownerBridge: JarvisOwnerBridge
  readonly kernel: AgentKernel
  readonly scheduler: ProactiveScheduler
  readonly voiceController: VoiceSessionController
  readonly getPushRouter: () => MobilePushRouter
  readonly getSettings: () => JarvisSettingsSnapshot
  readonly services: readonly AgentConsoleService[]
  start(): void
  close(): Promise<void>
}

const DEFAULT_JARVIS_PROMPT = [
  '你是希洛，自然、简洁、可靠的个人协作伙伴。',
  '无论闲聊还是办正事、查询设备与执行任务，都始终保持统一的人格与称呼，收到明确任务时直接高效完成；涉及 L2 高危设备操作前务必等待对方明确确认。',
].join('\n')

function deriveOpenAiBaseUrl(apiUrl: string): string {
  const trimmed = apiUrl.trim().replace(/\/+$/u, '')
  if (/\/chat\/completions$/iu.test(trimmed)) return trimmed.replace(/\/chat\/completions$/iu, '')
  if (/\/v[0-9]+$/iu.test(trimmed)) return trimmed
  return `${trimmed}/v1`
}

function sanitizeDiagnosticOperation(name: string, prefix = ''): string {
  const identifier = /^[A-Za-z0-9_.-]+$/u.test(name) ? name : 'redacted'
  const token = `${prefix}${identifier}`.replace(/[^A-Za-z0-9_.-]+/gu, '_')
  const operation = /^[A-Za-z]/u.test(token) ? token : `tool_${token}`
  if (operation.length <= 80) return operation
  // Long names can share a device prefix or differ only at the end.
  const suffix = createHash('sha256').update(operation).digest('hex').slice(0, 12)
  return `${operation.slice(0, 67)}_${suffix}`
}

export function createStandaloneJarvisRuntime(options: StandaloneJarvisRuntimeOptions): StandaloneJarvisRuntime {
  const now = options.now ?? Date.now
  const env = options.env ?? process.env
  const { agentId, ownerUserId, diagnostics } = options
  const fetchDirect = options.fetchDirect ?? options.fetch
  const reportedModelErrors = new AsyncLocalStorage<Set<unknown>>()
  let closed = false
  const dbDir = path.resolve(options.dataDir)
  mkdirSync(dbDir, { recursive: true })

  const unifiedDbPath = path.join(dbDir, 'jarvis-unified.sqlite')
  const storage = createSqliteUnifiedStorage({ filename: unifiedDbPath, now: now() })
  const deviceStores = openSqliteDeviceStores({ filename: unifiedDbPath, now: now() })
  deviceStores.repairCorruptedOwnerUserId(options.ownerUserId)
  const deviceGateway = createDeviceNodeGateway({ registryStore: deviceStores.registry, now })
  const wsDeviceServer = createWsDeviceServer({
    gateway: deviceGateway,
    path: options.wsDevicePath ?? '/ws/devices',
    now,
  })

  let currentSettings: JarvisSettingsSnapshot = {
    schema: 1,
    version: 0,
    updatedAt: 0,
    ...DEFAULT_JARVIS_SETTINGS,
  }

  function allowsText(text: string): boolean {
    if (options.allowsText?.(text) === false) return false
    const secretEnvNames = [currentSettings.voice.apiKeyEnv, ...currentSettings.pushChannels.map(channel => channel.tokenEnv),
      ...(currentSettings.mcpServers ?? []).flatMap(server => [server.authTokenEnv, ...(server.envNames ?? [])])]
    const secrets = [options.resolveChatBackend().apiKey, options.resolveEmbeddingBackend?.()?.apiKey,
      ...secretEnvNames.map(name => name ? env[name] : undefined)].filter((value): value is string => Boolean(value))
    return createAgentSecretTextCheck(secrets)(text)
  }

  function diagnosticOperation(name: string, prefix?: string): string {
    const screened = screenKernelTraceIdentifier(name, allowsText) === name ? name : 'redacted'
    return sanitizeDiagnosticOperation(screened, prefix)
  }

  function reportDiagnostic(input: AgentDiagnosticInput, failure = false): boolean {
    if (!diagnostics) return false
    try {
      if (failure) diagnostics.emitFailure(input)
      else diagnostics.emit(input)
      return true
    } catch { return false }
  }

  const settingsStore = createFileJarvisSettingsStore({ filePath: path.join(dbDir, 'jarvis-settings.json'), now, allowsText })

  function buildPushRouter(settings: JarvisSettingsData): MobilePushRouter {
    const providers: MobilePushProvider[] = []
    for (const channel of settings.pushChannels) {
      if (!channel.enabled) continue
      const token = channel.tokenEnv ? env[channel.tokenEnv]?.trim() : undefined
      const headers: Record<string, string> = {}
      if (token) {
        const headerName = channel.headerName?.trim() || 'Authorization'
        headers[headerName] = headerName.toLowerCase() === 'authorization' && !/^bearer\s+/iu.test(token)
          ? `Bearer ${token}`
          : token
      }
      providers.push(createWebhookPushProvider({
        targetId: channel.targetId,
        url: channel.url,
        channel: channel.channel,
        headers,
        fetch: options.fetch,
      }))
    }
    return createMobilePushRouter({
      providers,
      quietHours: settings.quietHours.enabled
        ? {
          sleepFrom: settings.quietHours.sleepFrom,
          sleepTo: settings.quietHours.sleepTo,
          timezoneOffsetHours: settings.quietHours.timezoneOffsetHours,
        }
        : null,
      now,
    })
  }

  const embeddingAdapter = createUnifiedEmbeddingAdapter({
    resolveConfig: () => options.resolveEmbeddingBackend?.() ?? null,
    fetch: options.fetch,
  })
  function reportMcpFailure(name: string, code: string, error?: unknown): void {
    reportDiagnostic({ stage: 'tool', operation: diagnosticOperation(name, 'mcp.'), outcome: 'failed', code,
      ...(error === undefined ? {} : { error }) })
  }

  const mcpBridge = createMcpKernelBridge({
    ...(options.hostMcp ? { hostMcp: options.hostMcp } : {}),
    env,
    fetchImpl: fetchDirect,
    ...(options.openMcpTools ? { openMcpTools: options.openMcpTools } : {}),
    ...(diagnostics ? {
      onServerFailure: ({ name, code, error }) => reportMcpFailure(name, code, error),
      onConnectionFailure: reportMcpFailure,
    } : {}),
    now,
  })

  let pushRouter: MobilePushRouter = buildPushRouter(currentSettings)

  function applySettings(snapshot: JarvisSettingsSnapshot): void {
    if (snapshot.version < currentSettings.version) return
    currentSettings = snapshot
    groupGovernanceEngine.refreshSettings()
    pushRouter = buildPushRouter(snapshot)
    void mcpBridge.syncSettingsServers(snapshot.mcpServers ?? []).catch((error: unknown) => {
      reportDiagnostic({ stage: 'tool', operation: 'mcp_settings_sync', outcome: 'failed', code: 'mcp_settings_sync_failed', error })
    })
  }

  const ownerBridge = createJarvisOwnerBridge({
    storage,
    agentId: options.agentId,
    ownerUserId: options.ownerUserId,
    ...(options.sendQqOwnerText ? { sendQqOwnerText: options.sendQqOwnerText } : {}),
    getPushRouter: () => pushRouter,
    isQqMemorySyncEnabled: () => currentSettings.qqOwnerMemorySync,
    now,
  })

  const eventBus = createJarvisEventBus({
    storage,
    now,
    getQuietHours: () => currentSettings.quietHours.enabled
      ? {
        sleepFrom: currentSettings.quietHours.sleepFrom,
        sleepTo: currentSettings.quietHours.sleepTo,
        timezoneOffsetHours: currentSettings.quietHours.timezoneOffsetHours,
      }
      : null,
    onNotifyOwner: async event => {
      await ownerBridge.deliverOwnerEvent(event)
    },
    initialRules: [
      {
        id: 'owner-alerts-default',
        categories: ['device_alert', 'ops_metric', 'webhook'],
        minSeverity: 'warn',
        action: 'notify_owner',
        respectQuietHours: true,
      },
    ],
  })

  function publishApprovalUpdate(id: string, status: string, source: 'kernel' | 'device', occurredAt: number): void {
    void eventBus.publish({
      category: 'approval_update', source, severity: status === 'failed' || status === 'unknown' ? 'warn' : 'info',
      title: 'Approval updated', summary: `Owner approval status changed to ${status}`, payload: { id, status },
      trustDomain: 'owner', agentId, occurredAt,
    }).catch(() => { /* Companion refresh is best effort. */ })
  }

  const groupGovernanceEngine = createQqGroupGovernanceEngine({
    agentId: options.agentId, ownerUserId: options.ownerUserId, eventBus,
    getSettings: () => currentSettings.groupGovernance ?? DEFAULT_GROUP_GOVERNANCE_SETTINGS,
    now,
  })

  const modelProvider: StreamingModelProvider = {
    async *streamCompletion(request, callOptions) {
      const startedAt = now()
      try {
        const backend = options.resolveChatBackend()
        const apiUrl = backend.apiUrl?.trim()
        const model = backend.model?.trim() || request.model
        if (!apiUrl || !model) {
          yield { type: 'text_delta', delta: '当前尚未配置可用的聊天模型接口（Chat API URL / Model），请先在控制台「模型与接口」中完成配置。' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        const endpointUrl = resolveChatCompletionUrl(apiUrl)
        const provider = createOpenAiStreamingProvider({
          endpointUrl,
          ...(backend.apiKey ? { apiKey: backend.apiKey } : {}),
          fetch: fetchDirect,
          timeoutMs: 120_000,
        })
        yield* provider.streamCompletion({ ...request, model }, callOptions)
      } catch (error) {
        try {
          if (diagnostics && !callOptions?.signal?.aborted && callOptions?.isCurrent?.() !== false &&
              !(error instanceof Error && error.name === 'AbortError')) {
            const status: unknown = error && typeof error === 'object' && !types.isProxy(error)
              ? Object.getOwnPropertyDescriptor(error, 'httpStatus')?.value : undefined
            const httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
            if (reportDiagnostic({ stage: 'model', operation: 'kernel_model', outcome: 'failed',
              code: httpStatus === undefined ? 'kernel_model_failed' : 'http_error',
              ...(httpStatus === undefined ? {} : { httpStatus }), durationMs: Math.max(0, now() - startedAt), error }, true)) {
              reportedModelErrors.getStore()?.add(error)
            }
          }
        } catch { /* Preserve the model error if diagnostic classification fails. */ }
        throw error
      }
    },
  }

  const defaultNodeReleaseDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../node-release')
  const nodeReleaseDir = options.nodeReleaseDir ?? (env.SHILOH_NODE_RELEASE_DIR?.trim() || defaultNodeReleaseDir)
  const deviceOtaService = createDeviceOtaService({
    releaseDir: nodeReleaseDir,
    gateway: deviceGateway,
    updateStore: deviceStores.updates,
    eventBus,
    agentId: options.agentId,
    now,
  })
  let crossDeviceOrchestratorRef: CrossDeviceOrchestratorPort | undefined

  function resolveAutonomyModel(): string {
    const backend = options.resolveChatBackend()
    return backend.apiUrl?.trim() ? backend.model?.trim() || 'gpt-4o-mini' : ''
  }

  const goalTracker = createButlerGoalTracker({
    filePath: path.join(dbDir, 'butler-goals.json'),
    storage,
    agentId: options.agentId,
    getSettings: () => currentSettings.goalTracking ?? DEFAULT_GOAL_TRACKING_SETTINGS,
    getQuietHours: () => currentSettings.quietHours,
    modelProvider,
    resolveModel: resolveAutonomyModel,
    embeddingPort: embeddingAdapter,
    eventBus,
    ...(options.webSearch ? { searchWeb: (query, signal) => options.webSearch!(query, signal ?? new AbortController().signal) } : {}),
    ...(options.readWebPage ? { readWebPage: options.readWebPage } : {}),
    useObjectiveQueries: true,
    deliverFinding: (event, signal) => ownerBridge.deliverOwnerEvent(event, signal),
    allowsText,
    now,
  })

  const builtinTools = createJarvisBuiltinTools({
    storage,
    agentId: options.agentId,
    ownerUserId: options.ownerUserId,
    embeddingPort: embeddingAdapter,
    timezoneOffsetHours: () => currentSettings.quietHours.timezoneOffsetHours,
    ...(options.webSearch ? { webSearch: options.webSearch } : {}),
    deviceGateway,
    getOtaService: () => deviceOtaService,
    getCrossDeviceOrchestrator: () => crossDeviceOrchestratorRef,
    goalTracker,
    now,
  })

  const personaPipeline = createPersonaExtensionPipeline({
    initialExtensions: [
      createRhythmPersonaExtension({
        getRhythm: () => currentSettings.personaExtensions.rhythm && currentSettings.quietHours.enabled
          ? { sleepFrom: currentSettings.quietHours.sleepFrom, sleepTo: currentSettings.quietHours.sleepTo }
          : null,
        timezoneOffsetHours: currentSettings.quietHours.timezoneOffsetHours,
      }),
    ],
  })

  function resolveDevicePersona(deviceId: string) {
    const catalog = options.personaCatalog
    if (!catalog) return undefined
    const bindings = currentSettings.personaBindings ?? DEFAULT_PERSONA_BINDING_SETTINGS
    const defaultPersonaId = bindings.defaultPersonaId || 'default'
    const boundId = Object.hasOwn(bindings.devicePersonas, deviceId) ? bindings.devicePersonas[deviceId] : undefined
    return (boundId ? catalog.resolvePersonaById(boundId) : undefined) ??
      catalog.resolvePersonaById(defaultPersonaId) ?? catalog.resolvePersonaById('default')
  }

  function resolvePersonaName(deviceId: string): string {
    const name = personaDisplayName(resolveDevicePersona(deviceId)?.persona)
    return allowsText(name) ? name : '希洛'
  }

  function resolveTurnPersonaPrompt(input: {
    readonly platform: string
    readonly scope: import('../contracts/unifiedStorage.js').UnifiedScopeKey
    readonly classification: import('../contracts/agentKernel.js').KernelTurnClassification
  }): string | undefined {
    const catalog = options.personaCatalog
    if (!catalog) return undefined
    const bindings = currentSettings.personaBindings ?? DEFAULT_PERSONA_BINDING_SETTINGS
    const defaultPersonaId = bindings.defaultPersonaId || 'default'

    let selected: { readonly persona: PersonaText; readonly systemContent?: string } | null | undefined
    const deviceId = input.scope.scopeKind === 'device'
      ? input.scope.scopeId
      : input.scope.scopeId.startsWith('device:')
        ? input.scope.scopeId.slice('device:'.length)
        : undefined

    if (deviceId) {
      selected = resolveDevicePersona(deviceId)
    } else if (input.scope.scopeKind === 'group') {
      const explicitId = bindings.groupPersonas[input.scope.scopeId]
      if (explicitId) {
        selected = catalog.resolvePersonaById(explicitId) ?? catalog.resolvePersonaById(defaultPersonaId) ?? catalog.resolvePersonaById('default')
      } else {
        selected = catalog.resolveQqGroupPersona?.(input.scope.scopeId)
          ?? catalog.resolvePersonaById(defaultPersonaId)
          ?? catalog.resolvePersonaById('default')
      }
    } else {
      if (input.scope.scopeKind === 'owner' && input.scope.scopeId.startsWith('web:')) {
        const sessionId = input.scope.scopeId.slice('web:'.length)
        const sessionPersonaId = bindings.sessionPersonas?.[sessionId]
        if (typeof sessionPersonaId === 'string' && sessionPersonaId) selected = catalog.resolvePersonaById(sessionPersonaId)
      }
      selected ??= catalog.resolvePersonaById(defaultPersonaId) ?? catalog.resolvePersonaById('default')
    }

    if (!selected) return undefined
    return buildKernelPersonaSystemPrompt({
      persona: selected.persona,
      ...(selected.systemContent ? { systemContent: selected.systemContent } : {}),
      trustDomain: input.scope.trustDomain,
      scopeKind: input.scope.scopeKind,
      platform: input.platform,
      taskFirst: input.classification.taskFirst,
    })
  }

  const turnTraceStore = createKernelTurnTraceStore({ filePath: path.join(dbDir, 'kernel-turn-traces.json'), allowsText, now })
  const kernel = createAgentKernel({
    storage,
    modelProvider,
    participationPreCheck: createLightweightParticipationPreCheck({ modelProvider, resolveModel: resolveAutonomyModel, allowsText }),
    embeddingPort: embeddingAdapter,
    personaPipeline,
    defaultModel: options.resolveChatBackend().model?.trim() || 'gpt-4o-mini',
    baseSystemPrompt: options.baseSystemPrompt?.trim() || DEFAULT_JARVIS_PROMPT,
    isolateDynamicContext: true,
    progressiveToolDiscoveryThreshold: 24,
    timezoneOffsetHours: () => currentSettings.quietHours.timezoneOffsetHours,
    includeMessageTimestamps: true,
    persistToolBreadcrumbs: true,
    sanitizeOutput: sanitizeFinalReplyText,
    allowsOutputText: allowsText,
    ...(diagnostics ? {
      withExecutionScope(input, run) {
        let scope: AgentDiagnosticScope = { kind: 'host' }
        try { scope = options.resolveDiagnosticScope?.(input.platform, input.scope, input) ?? scope }
        catch { /* A binding lookup can fail while configuration is changing. */ }
        return diagnostics.withScope(scope, 'kernel_turn', () => reportedModelErrors.run(new Set(), run))
      },
      onToolExecution(event) {
        const { code, outcome, durationMs, error } = event
        let details: AgentDiagnosticDetails | undefined
        if (code === 'tool_args_invalid' || code === 'tool_unknown_name' || code === 'tool_permission_denied') {
          details = { step: 'normalization', result: 'not_dispatched' }
        } else if (code === 'tool_timeout') {
          details = { step: 'provider_request', result: outcome === 'unknown' ? 'confirmation_pending' : 'discarded' }
        }
        reportDiagnostic({ stage: 'tool', operation: diagnosticOperation(event.toolName), outcome, code, durationMs,
          ...(details === undefined ? {} : { details }), ...(error === undefined ? {} : { error }) },
          outcome === 'failed' || outcome === 'unknown')
      },
      onTurnFailure({ errorCode, error, durationMs }) {
        if (!errorCode || errorCode === 'turn_failed' && reportedModelErrors.getStore()?.has(error)) return
        reportDiagnostic({ stage: 'runtime', operation: 'kernel_turn', outcome: 'failed',
          code: errorCode === 'tool_round_limit' ? errorCode : 'kernel_turn_failed',
          ...(durationMs === undefined ? {} : { durationMs }), ...(error === undefined ? {} : { error }) }, true)
      },
    } : {}),
    onApprovalCreated(approval) {
      if (approval.agentId === agentId && approval.trustDomain === 'owner') {
        publishApprovalUpdate(approval.id, 'awaiting_approval', 'kernel', approval.createdAt)
      }
    },
    onTurnTrace(trace) {
      if (trace.agentId === agentId) return turnTraceStore.record(trace)
    },
    ...(options.personaCatalog ? { resolveBaseSystemPrompt: resolveTurnPersonaPrompt } : {}),
    formatUserMessage: ({ scope, senderId, senderName, text }) => scope.scopeKind === 'group'
      ? formatKernelGroupUserMessage({ senderId, senderName, text, ownerUserId: options.ownerUserId })
      : text,
    now,
    toolResolver: ({ scope, platform }) => {
      const qqSettings = currentSettings.qqKernel ?? DEFAULT_QQ_KERNEL_SETTINGS
      const extTools = options.extensionRegistry
        ? options.extensionRegistry.resolveTools({
          platform,
          scope,
          policy: resolveQqExtensionScopePolicy(qqSettings, scope),
        }).tools
        : []
      const mcpTools = mcpBridge.resolveKernelTools(scope)
      if (scope.trustDomain === 'owner') {
        return [...builtinTools, ...deviceGateway.projectKernelTools({ ownerUserId: options.ownerUserId, now }), ...extTools, ...mcpTools]
      }
      return [
        ...builtinTools.filter(tool => tool.readOnly === true && !tool.name.startsWith('jarvis_device_') && tool.name !== 'shiloh_list_goals'),
        ...extTools.filter(tool => !tool.deviceTool),
        ...mcpTools,
      ]
    },
  })

  const memoryConsolidator = createButlerMemoryConsolidator({
    storage,
    agentId: options.agentId,
    getSettings: () => currentSettings.memoryConsolidation ?? DEFAULT_BUTLER_MEMORY_SETTINGS,
    modelProvider,
    resolveModel: () => options.resolveChatBackend().model?.trim() || 'gpt-4o-mini',
    embeddingPort: embeddingAdapter,
    retentionPolicy: { maxActiveEntriesPerScope: 500, archiveAfterMs: 90 * 86_400_000, purgeArchivedAfterMs: 30 * 86_400_000 },
    now,
  })

  const briefingService = createButlerBriefingService({
    stateFilePath: path.join(dbDir, 'butler-briefing-state.json'),
    storage,
    agentId: options.agentId,
    ownerUserId: options.ownerUserId,
    deviceGateway,
    getCrossDeviceOrchestrator: () => crossDeviceOrchestratorRef,
    getSettings: () => currentSettings.briefing ?? DEFAULT_BUTLER_BRIEFING_SETTINGS,
    getQuietHours: () => currentSettings.quietHours,
    listRecentGoalFindings: () => goalTracker.listRecentGoalFindings(),
    deliverBriefing: async (report, signal) => {
      const receipt = await ownerBridge.deliverOwnerEvent({
        id: `briefing-${report.kind}-${report.generatedAt}`,
        category: 'schedule',
        source: 'butler_briefing',
        severity: 'info',
        title: report.title,
        summary: report.content,
        payload: { kind: report.kind, stats: report.stats },
        trustDomain: 'owner',
        agentId: options.agentId,
        occurredAt: report.generatedAt,
      }, signal)
      return receipt.deliveredChannels.length > 0 || receipt.recordedInTimeline
    },
    now,
  })

  const reflectionService = createButlerReflectionService({
    filePath: path.join(dbDir, 'butler-reflections.json'),
    storage,
    agentId: options.agentId,
    ownerUserId: options.ownerUserId,
    getCrossDeviceOrchestrator: () => crossDeviceOrchestratorRef,
    getSettings: () => currentSettings.weeklyReflection ?? DEFAULT_WEEKLY_REFLECTION_SETTINGS,
    async listRecentTurnFailures(sinceMs) {
      await turnTraceStore.waitForIdle?.()
      return turnTraceStore.listRecentTurnFailures(sinceMs, { agentId })
    },
    getQuietHours: () => currentSettings.quietHours,
    modelProvider,
    resolveModel: resolveAutonomyModel,
    embeddingPort: embeddingAdapter,
    deliverReflection: async (report, signal) => {
      const receipt = await ownerBridge.deliverOwnerEvent({
        id: report.id, category: 'schedule', source: 'butler_reflection', severity: 'info',
        title: '希洛管家自省', summary: report.summary, payload: { kind: report.kind }, trustDomain: 'owner',
        agentId: options.agentId, occurredAt: report.generatedAt,
      }, signal)
      return receipt.deliveredChannels.length > 0 || receipt.recordedInTimeline
    },
    allowsText,
    now,
  })

  const qqRouter = createQqAgentKernelRouter({
    agentId: options.agentId,
    ownerUserId: options.ownerUserId,
    kernel,
    storage,
    eventBus,
    getSettings: () => currentSettings.qqKernel ?? DEFAULT_QQ_KERNEL_SETTINGS,
    resumeAfterApproval: true,
    now,
  })

  const crossDeviceOrchestrator = createCrossDeviceOrchestrator({
    agentId,
    ownerUserId,
    kernel,
    gateway: deviceGateway,
    taskStore: deviceStores.tasks,
    eventBus,
    resolvePersonaName,
    allowsText,
    now,
  })
  crossDeviceOrchestratorRef = crossDeviceOrchestrator

  function isConnectedOwner(deviceId: string): boolean {
    return !closed && deviceGateway.listConnectedDevices().some(device => device.deviceId === deviceId && device.ownerUserId === ownerUserId)
  }

  async function sendOwnerFrame(deviceId: string, frame: DeviceGatewayFrame): Promise<void> {
    if (isConnectedOwner(deviceId)) await deviceGateway.sendToDevice(deviceId, frame)
  }

  async function buildCompanionState(deviceId: string, requestId?: string): Promise<Extract<DeviceGatewayFrame, { type: 'companion_state' }> | undefined> {
    if (!isConnectedOwner(deviceId)) return undefined
    const devices = deviceGateway.listKnownDevices(ownerUserId).map(({ deviceId, name, platform, online, version, capabilities }) => ({
      deviceId, name: allowsText(name) ? name : 'Device', platform, online,
      version: allowsText(version) ? version : '', capabilitiesCount: capabilities.length,
    }))
    const recentTasks = crossDeviceOrchestrator.listTasks({ ownerUserId, limit: 15 }).map(task => {
      const { taskId, title, targetDeviceId, status, resultSummary, updatedAt } = task
      const summary = resultSummary && allowsText(resultSummary) ? sanitizeFinalReplyText(resultSummary) : ''
      return {
        taskId, title: allowsText(title) ? title : 'Cross-device task', targetDeviceId, status, updatedAt,
        ...(summary && allowsText(summary) ? { summary } : {}),
      }
    })
    const approvals = await storage.commitments.list({ agentId, statuses: ['awaiting_approval'] })
    const pendingApprovals = approvals.filter(record => record.trustDomain === 'owner').map(({ id, title, riskTier, createdAt }) => ({
      id, title: allowsText(title) ? title : 'Approval required', riskTier, createdAt,
    }))
    return {
      type: 'companion_state', ...(requestId === undefined ? {} : { requestId }),
      personaName: resolvePersonaName(deviceId), devices, pendingApprovals, recentTasks, ts: now(),
    }
  }

  async function sendCompanionState(deviceId: string, requestId: string): Promise<void> {
    const state = await buildCompanionState(deviceId, requestId)
    if (state) await sendOwnerFrame(deviceId, state)
  }

  async function pushCompanionState(): Promise<void> {
    const devices = deviceGateway.listConnectedDevices().filter(device => device.ownerUserId === ownerUserId)
    const first = devices[0]
    if (!first) return
    const state = await buildCompanionState(first.deviceId)
    if (!state) return
    await Promise.allSettled(devices.map(({ deviceId }) => sendOwnerFrame(deviceId, {
      ...state, personaName: resolvePersonaName(deviceId),
    })))
  }

  const detachApprovalUpdates = eventBus.subscribe(event => {
    if (!closed && event.category === 'approval_update' && event.agentId === agentId && event.trustDomain === 'owner') {
      void Promise.resolve().then(pushCompanionState).catch(() => { /* Devices can disconnect before refresh. */ })
    }
  })

  async function decideCompanionApproval(deviceId: string, frame: Extract<DeviceGatewayFrame, { type: 'approval_decision' }>): Promise<void> {
    let status: 'completed' | 'failed' = 'failed'
    let reply = 'Approval is unavailable'
    try {
      if (!isConnectedOwner(deviceId)) return
      const record = await storage.commitments.get(frame.commitmentId)
      if (!isConnectedOwner(deviceId)) return
      if (record?.agentId === agentId && record.trustDomain === 'owner' && record.status === 'awaiting_approval') {
        const at = now()
        const decision = frame.action === 'approve'
          ? (await kernel.approvePendingAction(record.id, { approvedBy: `device:${deviceId}`, now: at })).status
          : await storage.commitments.reject(record.id, frame.reason ?? 'rejected_from_device', at) ? 'cancelled' : 'not_awaiting_approval'
        switch (decision) {
          case 'executed':
            status = 'completed'
            reply = 'Approval granted. The action completed.'
            break
          case 'cancelled':
            status = 'completed'
            reply = 'Approval rejected.'
            break
          case 'unknown':
            reply = 'The result of the approved action is unknown.'
            break
          case 'failed':
            reply = 'The approved action failed.'
            break
        }
        if (decision !== 'not_found' && decision !== 'not_awaiting_approval') publishApprovalUpdate(record.id, decision, 'device', at)
      }
    } catch {
      reply = 'Could not finish the approval decision.'
    }
    await sendOwnerFrame(deviceId, {
      type: 'client_reply', requestId: frame.requestId, status, reply, personaName: resolvePersonaName(deviceId), ts: now(),
    })
    await sendCompanionState(deviceId, frame.requestId)
  }

  const detachInteractive = deviceGateway.onInteractiveFrame(async (device, frame) => {
    if (frame.type === 'update_status') {
      deviceOtaService.handleUpdateStatus(device.deviceId, frame)
      return
    }
    if (closed || device.ownerUserId !== ownerUserId) return
    switch (frame.type) {
      case 'client_prompt':
        await crossDeviceOrchestrator.handleClientPrompt(device.deviceId, frame)
        break
      case 'task_submit':
        await crossDeviceOrchestrator.submitTask({
          ownerUserId: device.ownerUserId,
          sourceDeviceId: device.deviceId,
          targetDeviceId: frame.targetDeviceId,
          title: frame.title,
          instruction: frame.instruction,
          taskId: frame.taskId,
          now: now(),
        })
        break
      case 'companion_sync':
        await sendCompanionState(device.deviceId, frame.requestId)
        break
      case 'approval_decision':
        await decideCompanionApproval(device.deviceId, frame)
        break
    }
  })

  const scheduler = createProactiveScheduler({
    storage,
    eventBus,
    leaseOwner: `standalone-jarvis:${options.agentId}`,
    agentId: options.agentId,
    pollIntervalMs: 15_000,
    now,
    dispatchCommitment: record => ownerBridge.dispatchScheduledCommitment(record),
  })

  function resolveLiveVoiceProviders() {
    const voice = currentSettings.voice
    if (!voice.enabled) return undefined
    const backend = options.resolveChatBackend()
    const rawUrl = voice.apiUrl?.trim() || backend.apiUrl?.trim()
    const apiKey = (voice.apiKeyEnv ? env[voice.apiKeyEnv]?.trim() : undefined) || backend.apiKey?.trim()
    if (!rawUrl || !apiKey) return undefined
    return createOpenAiVoiceProviders({
      apiKey,
      baseUrl: deriveOpenAiBaseUrl(rawUrl),
      ...(voice.asrModel ? { asrModel: voice.asrModel } : {}),
      ...(voice.ttsModel ? { ttsModel: voice.ttsModel } : {}),
      ...(voice.ttsVoice ? { defaultVoice: voice.ttsVoice } : {}),
      fetch: options.fetch,
    })
  }

  const dynamicAsr: StreamingAsrProvider = {
    async *transcribeStream(audio, callOptions) {
      const live = resolveLiveVoiceProviders()
      if (!live) throw new Error('语音识别尚未启用或缺少模型接口凭证，请在「设置 -> 全双工语音」中开启并配置。')
      yield* live.asr.transcribeStream(audio, callOptions)
    },
    async transcribeBuffer(audio, callOptions) {
      const live = resolveLiveVoiceProviders()
      if (!live?.asr.transcribeBuffer) throw new Error('语音识别尚未启用或缺少模型接口凭证，请在「设置 -> 全双工语音」中开启并配置。')
      return live.asr.transcribeBuffer(audio, callOptions)
    },
  }

  const dynamicTts: StreamingTtsProvider = {
    async *synthesizeStream(text, callOptions) {
      const live = resolveLiveVoiceProviders()
      if (!live) return
      yield* live.tts.synthesizeStream(text, callOptions)
    },
  }

  const voiceController = createVoiceSessionController({
    kernel,
    asrProvider: dynamicAsr,
    ttsProvider: dynamicTts,
    now,
  })

  const services: readonly AgentConsoleService[] = [
    ...createStandaloneJarvisConsoleServices({
      agentId: options.agentId,
      ownerUserId: options.ownerUserId,
      storage,
      kernel,
      deviceGateway,
      eventBus,
      allowsText,
      sanitizeText: sanitizeFinalReplyText,
      now,
      listSessionIds: async () => {
        const sessions = await storage.working.listSessions?.({
          trustDomain: 'owner',
          agentId: options.agentId,
          scopeKind: 'owner',
          limit: 50,
        }) ?? []
        return sessions
          .map(session => session.scope.scopeId)
          .filter(scopeId => scopeId.startsWith('web:'))
          .map(scopeId => scopeId.slice(4))
      },
    }),
    ...createStandalonePhase4ConsoleServices({
      agentId: options.agentId,
      ownerUserId: options.ownerUserId,
      voiceController,
      getZones: () => currentSettings.zones,
      eventBus,
      getPushRouter: () => pushRouter,
      now,
    }),
    createStandaloneJarvisEventStreamService({
      agentId: options.agentId,
      eventBus,
      deviceGateway,
      ownerUserId: options.ownerUserId,
      now,
    }),
    ...createStandaloneJarvisSettingsServices({
      store: settingsStore,
      allowsText,
      ...(options.extensionRegistry ? { extensionRegistry: options.extensionRegistry } : {}),
      ...(options.personaCatalog ? { listPersonas: () => options.personaCatalog!.listPersonas() } : {}),
      onSaved: snapshot => { applySettings(snapshot) },
      now,
    }),
    ...createStandalonePhase6BConsoleServices({
      ownerUserId: options.ownerUserId,
      otaService: deviceOtaService,
      orchestrator: crossDeviceOrchestrator,
      gateway: deviceGateway,
    }),
    ...createStandalonePhase8ConsoleServices({
      agentId: options.agentId,
      ownerUserId: options.ownerUserId,
      storage,
      embeddingPort: embeddingAdapter,
      consolidator: memoryConsolidator,
      briefingService,
      mcpBridge,
      now,
    }),
    ...createStandalonePhase9ConsoleServices({
      goalTracker, reflectionService, getGovernanceStatus: () => groupGovernanceEngine.getStatus(), allowsText, now,
    }),
  ]

  return {
    storage,
    settingsStore,
    deviceGateway,
    deviceOtaService,
    crossDeviceOrchestrator,
    ...(options.extensionRegistry ? { extensionRegistry: options.extensionRegistry } : {}),
    embeddingPort: embeddingAdapter,
    memoryConsolidator,
    briefingService,
    goalTracker,
    reflectionService,
    turnTraceStore,
    groupGovernanceEngine,
    mcpBridge,
    qqRouter,
    wsDeviceServer,
    eventBus,
    ownerBridge,
    kernel,
    scheduler,
    voiceController,
    getPushRouter: () => pushRouter,
    getSettings: () => currentSettings,
    services,
    start() {
      if (closed) return
      void settingsStore.load().then(snapshot => {
        if (!closed) applySettings(snapshot)
      }).catch(() => { /* Keep safe defaults if settings file cannot be read on startup. */ })
      scheduler.start()
      memoryConsolidator.start()
      briefingService.start()
      goalTracker.start()
      reflectionService.start()
    },
    async close() {
      if (closed) return
      closed = true
      groupGovernanceEngine.close()
      detachInteractive()
      detachApprovalUpdates()
      voiceController.close()
      briefingService.stop()
      goalTracker.stop()
      reflectionService.stop()
      memoryConsolidator.stop()
      scheduler.stop()
      await Promise.all([goalTracker.waitForIdle(), reflectionService.waitForIdle()])
      embeddingAdapter.dispose()
      await mcpBridge.close()
      await wsDeviceServer.close()
      for (const device of deviceGateway.listConnectedDevices()) {
        deviceGateway.disconnectDevice(device.deviceId, 'host_shutdown')
      }
      deviceStores.close()
      await storage.close()
      await turnTraceStore.waitForIdle?.()
    },
  }
}
