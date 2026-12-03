import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { AgentConsoleService } from '../contracts/agentConsole.js'
import type { AgentKernel, StreamingModelProvider } from '../contracts/agentKernel.js'
import type { DeviceNodeGateway } from '../contracts/deviceGateway.js'
import type { JarvisEventBus } from '../contracts/eventBus.js'
import type { UnifiedStoragePort } from '../contracts/unifiedStorage.js'
import {
  createAgentKernel,
  createDeviceNodeGateway,
  createJarvisEventBus,
  createMobilePushRouter,
  createOpenAiStreamingProvider,
  createProactiveScheduler,
  createVoiceSessionController,
  type MobilePushRouter,
  type ProactiveScheduler,
  type VoiceSessionController,
} from '../core/index.js'
import { resolveChatCompletionUrl } from '../modules/models/domain/chatCompletionUrl.js'
import { createSqliteUnifiedStorage } from '../modules/storage/infrastructure/sqliteUnifiedStorage.js'
import { createStandaloneJarvisConsoleServices } from './standaloneAgentConsoleJarvis.js'
import { createStandalonePhase4ConsoleServices } from './standaloneAgentConsolePhase4.js'

export interface StandaloneJarvisBackendConfig {
  readonly apiUrl?: string | undefined
  readonly apiKey?: string | undefined
  readonly model?: string | undefined
}

export interface StandaloneJarvisRuntimeOptions {
  readonly dataDir: string
  readonly agentId: string
  readonly ownerUserId: string
  readonly baseSystemPrompt?: string
  readonly resolveChatBackend: () => StandaloneJarvisBackendConfig
  readonly fetch: typeof fetch
  readonly now?: () => number
}

export interface StandaloneJarvisRuntime {
  readonly storage: UnifiedStoragePort
  readonly deviceGateway: DeviceNodeGateway
  readonly eventBus: JarvisEventBus
  readonly kernel: AgentKernel
  readonly scheduler: ProactiveScheduler
  readonly voiceController: VoiceSessionController
  readonly pushRouter: MobilePushRouter
  readonly services: readonly AgentConsoleService[]
  start(): void
  close(): Promise<void>
}

const DEFAULT_JARVIS_PROMPT = [
  '你是希洛（Jarvis 模式），主人的专属个人管家与技术协作伙伴。',
  '在主人私域对话中保持自然、简洁、可靠；办正事、查询设备与执行任务时直接高效，不掺杂无意义寒暄。',
  '涉及 L2 高危设备操作前务必等待主人明确审批。',
].join('\n')

export function createStandaloneJarvisRuntime(options: StandaloneJarvisRuntimeOptions): StandaloneJarvisRuntime {
  const now = options.now ?? Date.now
  const dbDir = path.resolve(options.dataDir)
  mkdirSync(dbDir, { recursive: true })
  const storage = createSqliteUnifiedStorage({ filename: path.join(dbDir, 'jarvis-unified.sqlite'), now: now() })
  const deviceGateway = createDeviceNodeGateway({ now })
  const eventBus = createJarvisEventBus({ storage, now })

  const modelProvider: StreamingModelProvider = {
    async *streamCompletion(request, callOptions) {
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
        fetch: options.fetch,
      })
      yield* provider.streamCompletion({ ...request, model }, callOptions)
    },
  }

  const kernel = createAgentKernel({
    storage,
    modelProvider,
    defaultModel: options.resolveChatBackend().model?.trim() || 'gpt-4o-mini',
    baseSystemPrompt: options.baseSystemPrompt?.trim() || DEFAULT_JARVIS_PROMPT,
    now,
    toolResolver: ({ scope }) => scope.trustDomain === 'owner'
      ? deviceGateway.projectKernelTools({ ownerUserId: options.ownerUserId, now })
      : [],
  })

  const scheduler = createProactiveScheduler({
    storage,
    eventBus,
    leaseOwner: `standalone-jarvis:${options.agentId}`,
    agentId: options.agentId,
    pollIntervalMs: 15_000,
    now,
    dispatchCommitment: async record => ({
      status: 'completed',
      resultJson: JSON.stringify({ dispatchedAt: now(), title: record.title, kind: record.kind }),
    }),
  })

  const voiceController = createVoiceSessionController({ kernel, now })
  const pushRouter = createMobilePushRouter({ providers: [], now })

  const services: readonly AgentConsoleService[] = [
    ...createStandaloneJarvisConsoleServices({
      agentId: options.agentId,
      ownerUserId: options.ownerUserId,
      storage,
      kernel,
      deviceGateway,
      eventBus,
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
      zones: [],
      eventBus,
      pushRouter,
      now,
    }),
  ]

  let closed = false
  return {
    storage,
    deviceGateway,
    eventBus,
    kernel,
    scheduler,
    voiceController,
    pushRouter,
    services,
    start() {
      if (!closed) scheduler.start()
    },
    async close() {
      if (closed) return
      closed = true
      voiceController.close()
      scheduler.stop()
      for (const device of deviceGateway.listConnectedDevices()) {
        deviceGateway.disconnectDevice(device.deviceId, 'host_shutdown')
      }
      await storage.close()
    },
  }
}
