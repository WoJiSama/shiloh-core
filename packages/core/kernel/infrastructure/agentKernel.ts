import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import type {
  AgentKernel,
  AgentKernelDependencies,
  KernelMessageAttachment,
  KernelModelMessage,
  KernelModelUsage,
  KernelRecalledMemoryTrace,
  KernelStreamEvent,
  KernelToolCall,
  KernelToolCallTrace,
  KernelToolContext,
  KernelToolDefinition,
  KernelToolExecutionCode,
  KernelToolExecutionResult,
  KernelToolExecutionTelemetry,
  KernelTurnClassification,
  KernelTurnFailure,
  KernelTurnInput,
  KernelTurnResult,
  KernelTurnTrace,
  ParticipationPreCheck,
  PendingApprovalSummary,
} from '../../../plugin-sdk/contracts/agentKernel.js'
import type { ActionRiskDecision, ActionRiskPolicy } from '../../../plugin-sdk/contracts/deviceGateway.js'
import type { DeviceTaskBinding } from '../../contracts/deviceOta.js'
import { createDefaultActionRiskPolicy } from '../../contracts/modules/devices/domain/actionRiskPolicy.js'
import { describeRemoteApproval, isAbsoluteDevicePath, refusedReadPath } from '../domain/remoteApproval.js'
import { recordSoftwareDiscovery } from './remoteOpsTools.js'
import type { PersonaExtensionPipeline } from '../../../plugin-sdk/contracts/personaExtension.js'
import type { CommitmentRecord, HybridSearchHit, UnifiedScopeKey, WorkingMessageRecord } from '../../../plugin-sdk/contracts/unifiedStorage.js'
import { safeTruncateUnicode } from '../../../plugin-sdk/modules/models/domain/unicodeText.js'
import { assertValidUnifiedScopeKey, serializeUnifiedScopeKey } from '../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { attachmentMetadata, isEphemeralQqImageUrl } from '../../../plugin-sdk/modules/kernel/domain/attachmentMetadata.js'
import { createSlidingStreamScreener, protectKernelText, screenKernelTraceIdentifier, summarizeKernelTraceText } from '../../../plugin-sdk/modules/kernel/domain/kernelOutput.js'
import { compactKernelModelContext, truncateContextText } from '../domain/modelContext.js'
import { createToolCallAccumulator } from '../domain/sseStreamParser.js'
import { ToolInputError } from '../domain/toolInputError.js'
import { createOwnerTurnCoordinator, type OwnerTurnAttempt } from './ownerTurnRequests.js'
import {
  classifyKernelTurn,
  composeKernelDynamicContextBlock,
  composeKernelStaticSystemPrompt,
  composeKernelSystemPrompt,
} from '../../../plugin-sdk/modules/kernel/domain/turnClassifier.js'
import { buildSpeakerCard } from '../modules/memory/domain/speakerCard.js'
import {
  createStreamingMoodTagFilter,
  extractMoodTags,
  type ExtendedMoodTag,
} from '../../../plugin-sdk/modules/persona/domain/moodTagParser.js'

export interface AgentKernelOptions extends AgentKernelDependencies {
  readonly personaPipeline?: PersonaExtensionPipeline | undefined
  readonly resolveBaseSystemPrompt?: (input: Pick<KernelTurnInput, 'accountId' | 'connectionId' | 'conversationId' | 'personaId'> & {
    readonly platform: string
    readonly scope: UnifiedScopeKey
    readonly senderId: string
    readonly senderName: string
    readonly classification: KernelTurnClassification
    readonly userText: string
    readonly addReferenceBlock: (text: string) => void
  }) => string | undefined
  readonly resolveAssistantSenderName?: (scope: UnifiedScopeKey) => string | undefined
  readonly formatUserMessage?: (input: {
    readonly scope: UnifiedScopeKey
    readonly senderId: string
    readonly senderName: string
    readonly text: string
  }) => string
  readonly prepareTools?: () => Promise<void>
  readonly toolResolver?: (input: DeviceTaskBinding & {
    platform: string
    targetDeviceId?: string
    scope: UnifiedScopeKey
    classification: KernelTurnClassification
  }) => readonly KernelToolDefinition[]
  readonly riskPolicy?: ActionRiskPolicy
  readonly participationPreCheck?: ParticipationPreCheck
  readonly maxToolRounds?: number
  readonly gracefulRoundLimitSynthesis?: boolean
  readonly defaultToolTimeoutMs?: number
  readonly maxToolOutputChars?: number
  readonly maxContextChars?: number
  readonly progressiveToolDiscoveryThreshold?: number
  readonly isolateDynamicContext?: boolean
  readonly timezoneOffsetHours?: () => number
  readonly includeMessageTimestamps?: boolean
  readonly persistToolBreadcrumbs?: boolean
  readonly sanitizeOutput?: (text: string) => string
  readonly allowsOutputText?: (text: string) => boolean
  readonly workingHistoryLimit?: number
  readonly allowEmbedding?: (scope: UnifiedScopeKey) => boolean
  readonly longTermRecallLimit?: number
  readonly minMemoryVectorSimilarity?: number
  readonly skipPhaticRecall?: boolean
  readonly enableSpeakerCard?: boolean
  readonly enableMoodTags?: boolean
  readonly enableTonePolicy?: boolean
  readonly onMoodDetected?: (mood: ExtendedMoodTag, scope: UnifiedScopeKey) => void | Promise<void>
  readonly resolveDynamicSupplementalContext?: (input: {
    readonly platform: string
    readonly delegationDepth?: number
    readonly turnId: string
    readonly scope: UnifiedScopeKey
    readonly senderId: string
    readonly senderName: string
    readonly classification: KernelTurnClassification
    readonly now: number
  }) => Promise<readonly string[] | undefined> | readonly string[] | undefined
  readonly onApprovalCreated?: (approval: Pick<CommitmentRecord, 'id' | 'agentId' | 'trustDomain' | 'createdAt'>) => void | Promise<void>
  readonly onToolExecution?: (event: KernelToolExecutionTelemetry) => void
  readonly onTurnFailure?: (failure: KernelTurnFailure, scope: UnifiedScopeKey) => void
  readonly onTurnTrace?: (trace: KernelTurnTrace) => void | Promise<void>
  readonly onTurnComplete?: (result: KernelTurnResult, input: KernelTurnInput) => void | Promise<void>
  readonly withExecutionScope?: <T>(
    input: Pick<KernelTurnInput, 'platform' | 'scope' | 'accountId' | 'connectionId' | 'conversationId'>,
    run: () => T,
  ) => T
  readonly now?: () => number
}

const approvalLeaseDurationMs = 60_000
const approvalSettlementGraceMs = 5_000
const liveRecallEmbeddingTimeoutMs = 2_500
const discoverToolsName = 'shiloh_discover_tools'
const noReplyMarker = '[NO_REPLY]'
const ambientSkipReason = 'model_declined_ambient_reply'
const staySilentTool: KernelToolDefinition = {
  name: 'shiloh_stay_silent',
  description: 'Choose to stay silent in an unaddressed public group conversation when no reply is needed.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: { reason: { type: 'string', maxLength: 200 } },
  },
  riskTier: 'L0_READ',
  readOnly: true,
  async execute({ reason }) {
    const cleaned = typeof reason === 'string' ? safeTruncateUnicode(reason.replace(/[\p{Cc}\s]+/gu, ' ').trim(), 200) : ''
    return { status: 'succeeded', content: cleaned || ambientSkipReason }
  },
}
const wrapUpPrompt = '工具调用轮次已达上限，请直接基于已获取的工具结果向用户总结答复，不要再尝试调用工具。'
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const usageFields = ['inputTokens', 'outputTokens', 'cachedTokens', 'totalTokens'] as const
const toolStatusCodes = {
  succeeded: 'completed', failed: 'tool_returned_failed', unknown: 'tool_returned_unknown',
} as const satisfies Record<KernelToolExecutionResult['status'], KernelToolExecutionCode>
const phaticUtterance = /^(?:ok(?:ay)?|kk?|yes|yep|thanks|thx|got it|lol|(?:ha){2,}|好(?:的|嘞)?|嗯+|收到|谢谢|谢啦|哈{2,}|了解|明白|行|是的|对|你好|嗨|哦+|啊+|呃+)$/u
const contextualFollowUp = /^(?:继续(?:吧|说说?|讲讲?)?|然后呢|接下来呢|刚才那个(?:呢|问题|话题)?|展开(?:说说|讲讲|一下)?|为什么(?:呢|啊|会这样)?|怎么回事|那(?:个|件事)呢|continue|go on|elaborate|why|how so|and then|what next)$/u

function normalizeRecallText(text: string): string {
  return text.normalize('NFKC').trim().toLowerCase()
    .replace(/^(?:@[^\s,，:：]+[\s,，:：]+)+/u, '')
    .replace(/[\p{P}\s]+$/u, '')
}

function isPhatic(text: string): boolean {
  const phrase = normalizeRecallText(text)
  return phrase.split(/\p{P}+/u).every(part => !/[\p{L}\p{N}]/u.test(part) || phaticUtterance.test(part.trim()))
}

function isContextualFollowUp(text: string): boolean {
  const phrase = normalizeRecallText(text)
  return phrase.length <= 12 && contextualFollowUp.test(phrase)
}

function findPreviousRecallMessage(messages: readonly WorkingMessageRecord[], beforeSeq: number) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const record = messages[index]!
    if (record.seq < beforeSeq && record.role === 'user' && !isPhatic(record.text) && !isContextualFollowUp(record.text)) return record
  }
}

function errorMessage(error: unknown): string {
  try { return String(error instanceof Error ? error.message : error) }
  catch { return 'Operation failed' }
}

function isAbortError(error: unknown): boolean {
  try { return error instanceof Error && error.name === 'AbortError' }
  catch { return false }
}

function localDate(timestamp: number, offsetMinutes: number): Date | undefined {
  const date = new Date(timestamp + offsetMinutes * 60_000)
  return Number.isFinite(date.getTime()) ? date : undefined
}

function currentLocalTime(timestamp: number, offsetMinutes: number): string | undefined {
  const date = localDate(timestamp, offsetMinutes)
  if (!date) return undefined
  const localTime = date.toISOString().slice(0, -8).replace('T', ' ')
  const hours = Math.trunc(Math.abs(offsetMinutes) / 60)
  const minutes = Math.abs(offsetMinutes) % 60
  const offset = `UTC${offsetMinutes < 0 ? '-' : '+'}${hours}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''}`
  return `当前时间：${localTime} (${weekdays[date.getUTCDay()]}, ${offset})`
}

function parseJsonObject(json: string): Record<string, unknown> {
  const value: unknown = JSON.parse(json)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object')
  return value as Record<string, unknown>
}

function taskBinding({ executionId, taskId, targetDeviceId, executionSubject, parentTaskId, workspaceId, leaseGeneration }: DeviceTaskBinding): DeviceTaskBinding {
  return {
    ...(executionId === undefined ? {} : { executionId }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(targetDeviceId === undefined ? {} : { targetDeviceId }),
    ...(executionSubject === undefined ? {} : { executionSubject }),
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(leaseGeneration === undefined ? {} : { leaseGeneration }),
  }
}

function riskArguments(call: KernelToolCall): Record<string, unknown> | undefined {
  try { return parseJsonObject(call.argumentsJson) } catch { return undefined } // parseTurnArguments reports malformed calls.
}

function parseWorkingAttachments(json: string | null): KernelMessageAttachment[] | undefined {
  if (!json) return undefined
  try {
    const parsed: unknown = JSON.parse(json)
    const value: unknown = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>).attachments : undefined
    if (!Array.isArray(value) || !value.length) return undefined
    const valid = value.every((item: unknown): item is KernelMessageAttachment => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false
      const attachment = item as Record<string, unknown>
      const { kind } = attachment
      return (kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'file') &&
        Object.keys(attachment).every(key => key === 'kind' || key === 'status' || key === 'sizeBytes' ||
          (key === 'mime' || key === 'name' || key === 'url' || key === 'base64') && typeof attachment[key] === 'string')
    })
    return valid ? value.map(attachmentMetadata) : undefined
  } catch {
    return undefined
  }
}

function addUsage(total: KernelModelUsage | undefined, round: KernelModelUsage): KernelModelUsage {
  const sums: Partial<Record<keyof KernelModelUsage, number>> = { ...total }
  for (const key of usageFields) {
    const count = round[key]
    if (count !== undefined) sums[key] = (sums[key] ?? 0) + count
  }
  return sums
}

function readApprovalPayload(record: CommitmentRecord) {
  if (record.executionClass !== 'approval_deferred_action' || record.kind !== 'deferred_action' || record.riskTier !== 'L2_CONFIRM_REQUIRED') return null
  try {
    const { toolName, argumentsJson, turnId, callId, platform, accountId, connectionId, conversationId, personaId,
      targetDeviceId, taskId, executionId, parentTaskId, executionSubject, workspaceId, leaseGeneration, remoteSummary, deviceOwnerId, approvedReadPath } = parseJsonObject(record.payloadJson)
    if (typeof toolName !== 'string' || typeof argumentsJson !== 'string' || typeof turnId !== 'string'
      || typeof callId !== 'string' || typeof platform !== 'string') return null
    if (record.idempotencyKey !== `kernel-l2:${turnId}:${callId}` || record.title !== toolName) return null
    return { toolName, argumentsJson, turnId, callId, platform,
      ...(typeof targetDeviceId === 'string' ? { targetDeviceId } : {}),
      ...(typeof deviceOwnerId === 'string' ? { deviceOwnerId } : {}),
      ...(typeof executionId === 'string' ? { executionId } : {}),
      ...(typeof taskId === 'string' ? { taskId } : {}),
      ...(typeof parentTaskId === 'string' ? { parentTaskId } : {}),
      ...(typeof executionSubject === 'string' ? { executionSubject } : {}),
      ...(typeof workspaceId === 'string' ? { workspaceId } : {}),
      ...(typeof leaseGeneration === 'number' ? { leaseGeneration } : {}),
      ...(typeof remoteSummary === 'string' ? { remoteSummary } : {}),
      ...(isAbsoluteDevicePath(approvedReadPath) ? { approvedReadPath } : {}),
      ...(typeof accountId === 'string' ? { accountId } : {}),
      ...(typeof conversationId === 'string' ? { conversationId } : {}),
      ...(typeof personaId === 'string' ? { personaId } : {}),
      ...(typeof connectionId === 'string' ? { connectionId } : {}) }
  } catch {
    return null
  }
}

function canRunReadOnly(tool: KernelToolDefinition, decision: ActionRiskDecision): boolean {
  return tool.riskTier === 'L0_READ' && tool.readOnly === true &&
    decision.allowed && !decision.requiresApproval && decision.riskTier === 'L0_READ'
}

function prepareToolDiscovery(toolsByName: Map<string, KernelToolDefinition>, threshold: number) {
  const otherTools = [...toolsByName.values()].filter(({ name }) =>
    !name.startsWith('jarvis_') && !name.startsWith('shiloh_') && name !== 'webParserTool')
  const coreCount = toolsByName.size - otherTools.length
  const deferred = otherTools.slice(Math.max(4, threshold - coreCount))
  if (!deferred.length) return

  const catalog = new Map<string, { tool: KernelToolDefinition; searchText: string }>()
  const categories = new Map<string, number>()
  for (const tool of deferred) {
    toolsByName.delete(tool.name)
    const searchText = [tool.name, tool.deviceToolName, tool.description, tool.deviceId].join('\n').normalize('NFKC').toLowerCase()
    catalog.set(tool.name, { tool, searchText })
    const category = tool.deviceTool || tool.name.startsWith('device__') ? '设备' : tool.name.startsWith('mcp_') ? 'MCP' : '扩展'
    categories.set(category, (categories.get(category) ?? 0) + 1)
  }

  const discovered: KernelToolDefinition[] = []
  const maxQueryLength = 200
  const maxLimit = 12
  toolsByName.set(discoverToolsName, {
    name: discoverToolsName,
    description: 'Find additional tools by name, purpose, device, or MCP server and make them available in the next round.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: maxQueryLength },
        limit: { type: 'integer', minimum: 1, maximum: maxLimit, default: 8 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    riskTier: 'L0_READ',
    readOnly: true,
    async execute({ query, limit = 8 }) {
      if (typeof query !== 'string' || query.length > maxQueryLength || !query.trim()) {
        return { status: 'failed', content: `Expected a non-empty query of at most ${maxQueryLength} characters.` }
      }
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
        return { status: 'failed', content: 'Expected a positive integer limit.' }
      }
      const phrase = query.normalize('NFKC').trim().toLowerCase()
      const tokens = phrase.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
      const matches = [...catalog.values()].filter(({ searchText }) => searchText.includes(phrase) ||
        (tokens.length > 0 && tokens.every(token => searchText.includes(token)))).slice(0, Math.min(limit, maxLimit))
      for (const { tool } of matches) {
        catalog.delete(tool.name)
        discovered.push(tool)
      }
      const tools = matches.map(({ tool: { name, description } }) => ({
        name, summary: truncateContextText(description.replace(/\s+/gu, ' ').trim(), 180),
      }))
      return { status: 'succeeded', content: JSON.stringify({ tools, remaining: catalog.size }) }
    },
  })
  const counts = [...categories].map(([category, count]) => `${category} ${count} 项`).join('、')
  return {
    discovered,
    hint: `本轮还有 ${deferred.length} 个工具可按需启用（${counts}）。需要时调用 ${discoverToolsName} 按名称、用途、设备或服务查找。`,
  }
}

interface ToolExecution {
  readonly output: KernelToolExecutionResult
  readonly timeoutError?: DOMException
}

async function executeToolWithTimeout(
  tool: KernelToolDefinition,
  args: Record<string, unknown>,
  context: KernelToolContext,
  riskTier: ActionRiskDecision['riskTier'],
  timeoutMs: number,
): Promise<ToolExecution> {
  const deadline = new AbortController()
  const signal = context.signal ? AbortSignal.any([context.signal, deadline.signal]) : deadline.signal
  signal.throwIfAborted()
  const guardedContext: KernelToolContext = {
    ...context,
    signal,
    isCurrent: () => !signal.aborted && context.isCurrent(),
    async ensureCurrent() {
      signal.throwIfAborted()
      await context.ensureCurrent()
      signal.throwIfAborted()
    },
  }

  const message = `Tool ${tool.name} timed out after ${timeoutMs}ms`
  const timeoutError = new DOMException(message, 'TimeoutError')
  let onAbort!: () => void
  const interrupted = new Promise<ToolExecution>((resolve, reject) => {
    onAbort = () => {
      if (signal.reason !== timeoutError) {
        reject(signal.reason)
      } else if (riskTier === 'L0_READ' && tool.readOnly === true) {
        resolve({ output: { status: 'failed', content: message }, timeoutError })
      } else {
        resolve({ output: { status: 'unknown', content: `${message} (execution outcome is unknown)` }, timeoutError })
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const timer = setTimeout(() => deadline.abort(timeoutError), timeoutMs)
  try {
    return await Promise.race([interrupted, Promise.resolve().then(async () => {
      signal.throwIfAborted()
      return { output: await tool.execute(args, guardedContext) }
    })])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

export function createAgentKernel(options: AgentKernelOptions): AgentKernel {
  const { storage, embeddingPort, allowsOutputText, sanitizeOutput } = options
  const defaultRiskPolicy = createDefaultActionRiskPolicy()
  const now = options.now ?? Date.now
  const configuredRounds = options.maxToolRounds ?? 6
  const maxToolRounds = Number.isNaN(configuredRounds) ? 6 : Math.min(12, Math.max(1, Math.trunc(configuredRounds)))
  const maxModelRounds = options.gracefulRoundLimitSynthesis === false ? maxToolRounds : maxToolRounds + 1
  const defaultToolTimeoutMs = options.defaultToolTimeoutMs ?? 45_000
  const maxToolOutputChars = options.maxToolOutputChars ?? 12_000
  const maxContextChars = options.maxContextChars ?? 80_000
  let approvalClaims = Promise.resolve()

  function reportToolExecution(event: KernelToolExecutionTelemetry): void {
    if (!options.onToolExecution) return
    try { void Promise.resolve(options.onToolExecution(event)).catch(() => {}) }
    catch { /* Observers cannot interrupt tool execution. */ }
  }

  function screenText(text: string): string {
    return protectKernelText(text, allowsOutputText)
  }

  function sanitizeReply(text: string): string {
    return protectKernelText(text, allowsOutputText, sanitizeOutput)
  }

  function toolExcerpt(text: string): string {
    return truncateContextText(sanitizeReply(text).replace(/\s+/gu, ' ').trim(), 180)
  }

  function formatQuote(sender: string, text: string, limit: number): string {
    const quote = `[引用 ${sender}: ${text.slice(0, limit)}]\n`
    return allowsOutputText?.(text) === false || allowsOutputText?.(quote) === false ? '' : quote
  }

  function resolveTools(platform: string, scope: UnifiedScopeKey, classification: KernelTurnClassification, binding: DeviceTaskBinding) {
    const { targetDeviceId } = binding
    const tools = options.toolResolver?.({ platform, scope, classification, ...taskBinding(binding),
      ...(targetDeviceId === undefined ? {} : { targetDeviceId }) }) ?? []
    return new Map(tools.filter(tool => {
      if (tool.name === staySilentTool.name) return false
      if (tool.ownerUserId && scope.trustDomain !== 'owner') return false
      if (scope.scopeKind === 'owner' && scope.scopeId.startsWith('work:')) {
        // Device focus never grants a cross-device operation or an implicit target.
        if (!targetDeviceId && tool.deviceTool) return false
        if (/^jarvis_(device_|request_task_lease|dispatch_)/u.test(tool.name)) return false
      }
      if (targetDeviceId === undefined) return true
      if (tool.name === 'jarvis_device_dispatch_task' || tool.name === 'jarvis_device_update') return false
      return !tool.deviceTool || tool.deviceId === targetDeviceId
    }).map(tool => [tool.name, tool]))
  }

  function activeLeases(input: KernelTurnInput) {
    return storage.remoteOps?.listActiveTaskLeases({ ownerUserId: input.senderId, scope: input.scope, now: now(),
      ...taskBinding(input), ...(input.targetDeviceId ? { deviceId: input.targetDeviceId } : {}) }) ?? []
  }

  function evaluateRisk(scope: UnifiedScopeKey, tool: KernelToolDefinition, args?: Record<string, unknown>, turn?: KernelTurnInput): ActionRiskDecision {
    const deviceTool = tool.deviceTool === true
    const riskTier = tool.riskTier === 'L0_READ' || tool.riskTier === 'L1_SAFE_WRITE' ? tool.riskTier : 'L2_CONFIRM_REQUIRED'
    if (options.riskPolicy || tool.deviceToolName) {
      const canUseLease = args && turn && deviceTool && tool.ownerUserId === turn.senderId && scope.trustDomain === 'owner' &&
        riskTier === 'L2_CONFIRM_REQUIRED'
      return (options.riskPolicy ?? defaultRiskPolicy).evaluate({
        trustDomain: scope.trustDomain,
        scope,
        toolName: tool.name,
        ...(args ? { input: args } : {}),
        ...(tool.deviceId ? { deviceId: tool.deviceId } : {}),
        ...(tool.deviceToolName ? { deviceToolName: tool.deviceToolName } : {}),
        ...(tool.ownerUserId ? { ownerUserId: tool.ownerUserId } : {}),
        ...(turn ? taskBinding(turn) : {}),
        ...(canUseLease ? { taskLeases: activeLeases(turn), now: now() } : {}),
        deviceTool,
        declaredRiskTier: riskTier,
        ...(tool.readOnly === undefined ? {} : { readOnly: tool.readOnly }),
        ...(tool.reversible === undefined ? {} : { reversible: tool.reversible }),
      })
    }

    const allowed = !deviceTool || scope.trustDomain === 'owner'
    return {
      allowed,
      riskTier,
      requiresApproval: riskTier === 'L2_CONFIRM_REQUIRED',
      reason: allowed ? '' : 'Device tools require an owner scope',
    }
  }

  const coordinateOwnerTurn = createOwnerTurnCoordinator(storage.ownerRequests, now, sanitizeReply, async (id, input) => {
    const record = await storage.commitments.get(id)
    if (record?.status !== 'awaiting_approval' || record.createdBy !== input.senderId ||
        record.targetScopeKey !== serializeUnifiedScopeKey(input.scope)) return
    const payload = readApprovalPayload(record)
    if (!payload || payload.platform !== input.platform) return
    const { toolName, argumentsJson, callId } = payload
    return { commitmentId: id, toolName, callId, argumentsJson: screenText(argumentsJson),
      summary: screenText(payload.remoteSummary ?? `Approval required for ${toolName}`) }
  })

  type Continuation = { readonly leaseApprovalId?: string }
  async function* streamTurn(input: KernelTurnInput, resume?: Continuation): AsyncGenerator<KernelStreamEvent, KernelTurnResult, void> {
    if (options.prepareTools) await options.prepareTools()
    const stream = coordinateOwnerTurn(input, (turn, attempt) => executeTurn(turn, resume, attempt))
    if (options.withExecutionScope) {
      const { platform, scope, accountId, connectionId, conversationId } = input
      options.withExecutionScope({ platform, scope,
        ...(accountId === undefined ? {} : { accountId }),
        ...(conversationId === undefined ? {} : { conversationId }),
        ...(connectionId === undefined ? {} : { connectionId }) }, () => {
        // Consumers can resume an async generator from a different async context.
        stream.next = AsyncLocalStorage.bind(stream.next.bind(stream))
        stream.return = AsyncLocalStorage.bind(stream.return.bind(stream))
        stream.throw = AsyncLocalStorage.bind(stream.throw.bind(stream))
      })
    }
    return yield* stream
  }

  async function* executeTurn(input: KernelTurnInput, resume?: Continuation, attempt?: OwnerTurnAttempt): AsyncGenerator<KernelStreamEvent, KernelTurnResult, void> {
    const startedAt = now()
    const scope = assertValidUnifiedScopeKey(input.scope)
    const toolTelemetry = { turnId: input.turnId, platform: input.platform, scope, phase: 'turn' } as const
    let classification: KernelTurnClassification | undefined
    let replyText = ''
    let rounds = 0
    let toolCallsExecuted = 0
    let confirmedWrite = false
    let hadToolFailure = false
    let suppressedPersonaExtensions: readonly string[] = []
    let activePersonaExtensions: readonly string[] = []
    let detectedMood: ExtendedMoodTag | undefined
    let sawStrippedMoodTag = false
    let usage: KernelModelUsage | undefined
    const pendingApprovals = new Map<string, PendingApprovalSummary>()
    const uncertainWrites: { name: string; args: Record<string, unknown> }[] = []
    const toolBreadcrumbs: { label: string; excerpt: string }[] = []
    const failedTools = new Set<string>()
    let recalledMemories: readonly KernelRecalledMemoryTrace[] = []
    const tracedTools = new Map<KernelToolCall, KernelToolCallTrace | undefined>()
    let turnErrorCode: string | undefined
    let turnError: unknown
    // Use a bounded sliding-window screener so long safe replies stream immediately without leaking split credentials.
    const textScreener = allowsOutputText || sanitizeOutput
      ? createSlidingStreamScreener({
        ...(allowsOutputText ? { allowsText: allowsOutputText } : {}),
        ...(sanitizeOutput ? { sanitizeText: sanitizeOutput } : {}),
      })
      : undefined
    const reasoningScreener = allowsOutputText
      ? createSlidingStreamScreener({ allowsText: allowsOutputText })
      : undefined

    const isCurrent = () => !input.signal?.aborted && input.isCurrent?.() !== false
    function assertCurrent(): void {
      input.signal?.throwIfAborted()
      if (!isCurrent()) throw new DOMException('Turn authority revoked', 'AbortError')
    }
    async function ensureCurrent(): Promise<void> {
      assertCurrent()
      try {
        await input.ensureCurrent?.()
      } catch (error) {
        throw new DOMException(errorMessage(error), 'AbortError')
      }
      assertCurrent()
    }

    const callOptions = { ...(input.signal ? { signal: input.signal } : {}), isCurrent, ensureCurrent }

    function reportTurnFailure(): void {
      if (!options.onTurnFailure || (!turnErrorCode && !failedTools.size)) return
      try {
        if (!isCurrent()) return
        const occurredAt = now()
        options.onTurnFailure({ turnId: input.turnId, platform: input.platform, failedTools: [...failedTools], occurredAt,
          ...(turnErrorCode ? { errorCode: turnErrorCode, durationMs: Math.max(0, occurredAt - startedAt), error: turnError } : {}) }, scope)
      } catch {
        // Failure evidence is optional and cannot interrupt the turn.
      }
    }

    function traceIdentifier(value: string): string {
      return screenKernelTraceIdentifier(value, allowsOutputText)
    }

    function startToolTrace(call: KernelToolCall, riskTier: KernelToolCallTrace['riskTier'], approvedByLeaseId?: string) {
      if (!options.onTurnTrace) return undefined
      const toolStart = now()
      tracedTools.set(call, undefined)
      return (status: KernelToolCallTrace['status'], error?: string) => {
        const durationMs = Math.max(0, now() - toolStart)
        const errorSummary = summarizeKernelTraceText(error, allowsOutputText, sanitizeOutput)
        tracedTools.set(call, { name: traceIdentifier(call.name), riskTier, status, durationMs,
          ...(approvedByLeaseId ? { approvedByLeaseId: traceIdentifier(approvedByLeaseId) } : {}),
          ...(errorSummary === undefined ? {} : { errorSummary }) })
      }
    }

    function reportTurnTrace(result: KernelTurnResult, reason?: string): void {
      const { onTurnTrace } = options
      if (!onTurnTrace) return
      const completedAt = now()
      void Promise.resolve().then(() => {
        const { mode, intent, taskFirst } = result.classification
        const skipReason = summarizeKernelTraceText(reason, allowsOutputText, sanitizeOutput)
        const errorSummary = summarizeKernelTraceText(result.errorMessage, allowsOutputText, sanitizeOutput)
        const trace: KernelTurnTrace = {
          turnId: traceIdentifier(input.turnId), agentId: traceIdentifier(scope.agentId),
          scopeKey: traceIdentifier(serializeUnifiedScopeKey(scope)), trustDomain: scope.trustDomain,
          platform: traceIdentifier(input.platform), mode, intent, taskFirst, status: result.status,
          ...(skipReason === undefined ? {} : { skipReason }),
          ...(turnErrorCode === undefined ? {} : { errorCode: turnErrorCode }),
          ...(errorSummary === undefined ? {} : { errorSummary }),
          startedAt, completedAt, durationMs: Math.max(0, completedAt - startedAt), rounds, toolCallsExecuted,
          ...(usage ? { usage: addUsage(undefined, usage) } : {}),
          recalledMemories,
          toolCalls: [...tracedTools.values()].filter(tool => tool !== undefined),
          pendingApprovalIds: [...pendingApprovals.keys()].map(traceIdentifier),
          activePersonaExtensions: activePersonaExtensions.map(traceIdentifier),
          suppressedPersonaExtensions: suppressedPersonaExtensions.map(traceIdentifier),
        }
        return onTurnTrace(trace)
      }).catch(() => {})
    }

    async function saveToolBreadcrumbs(): Promise<void> {
      if (!toolBreadcrumbs.length) return
      await ensureCurrent()
      const outcomes = toolBreadcrumbs.splice(0)
      const maxBreadcrumbChars = 800
      const labelChars = outcomes.reduce((total, { label }) => total + label.length + 3, 0)
      const excerptLimit = Math.max(0, Math.floor((maxBreadcrumbChars - labelChars) / outcomes.length))
      const trace = outcomes.map(({ label, excerpt }) =>
        excerptLimit && excerpt ? `${label}: ${truncateContextText(excerpt, excerptLimit)}` : label).join('\n')
      assertCurrent()
      await storage.working.appendMessage({
        scope, senderId: scope.agentId, senderName: 'tool_trace', role: 'tool',
        text: screenText(truncateContextText(screenText(trace), maxBreadcrumbChars)), createdAt: now(),
      })
    }

    function makeResult(status: KernelTurnResult['status'], message?: string, finalReply = sanitizeReply(replyText)): KernelTurnResult {
      return {
        turnId: input.turnId,
        status,
        classification: classification ?? classifyKernelTurn(input),
        replyText: finalReply,
        rounds,
        toolCallsExecuted,
        pendingApprovals: [...pendingApprovals.values()].map(approval => ({
          ...approval,
          argumentsJson: screenText(approval.argumentsJson),
        })),
        suppressedPersonaExtensions,
        activePersonaExtensions,
        ...(detectedMood === undefined ? {} : { detectedMood }),
        ...(usage ? { usage } : {}),
        ...(message === undefined ? {} : { errorMessage: message }),
      }
    }

    async function notifyTurnComplete(completed: KernelTurnResult): Promise<void> {
      const callback = options.onTurnComplete
      if (!callback) return
      try {
        await callback(completed, input)
      } catch {
        // Turn completion observers cannot interrupt or fail a turn.
      }
    }

    async function* skipTurn(reason: string): AsyncGenerator<KernelStreamEvent, KernelTurnResult, void> {
      replyText = ''
      try {
        await saveToolBreadcrumbs()
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error
        // A trace write failure cannot turn a skip into a reply.
      }
      await ensureCurrent()
      assertCurrent()
      const skipped = makeResult('skipped', undefined, '')
      reportTurnFailure()
      yield { type: 'skipped', reason: screenText(reason) }
      reportTurnTrace(skipped, reason)
      await notifyTurnComplete(skipped)
      yield { type: 'turn_complete', result: skipped }
      return skipped
    }

    function* emitReplyDelta(delta: string, startsLaterRound: boolean): Generator<KernelStreamEvent> {
      if (startsLaterRound && replyText && !replyText.endsWith('\n') && !delta.startsWith('\n')) {
        replyText += '\n\n'
        if (textScreener) {
          for (const chunk of textScreener.push('\n\n')) {
            yield { type: 'text_delta', delta: chunk }
            assertCurrent()
          }
        } else {
          yield { type: 'text_delta', delta: '\n\n' }
          assertCurrent()
        }
      }
      replyText += delta
      if (textScreener) {
        for (const chunk of textScreener.push(delta)) {
          yield { type: 'text_delta', delta: chunk }
          assertCurrent()
        }
      } else {
        yield { type: 'text_delta', delta }
      }
    }

    let result: KernelTurnResult
    try {
      await ensureCurrent()
      assertCurrent()
      classification = classifyKernelTurn(input)
      // Only a new owner utterance can trigger revocation, never quotes or delegated instructions.
      if (scope.trustDomain === 'owner' && !input.delegationDepth && !resume &&
          /^(?:请|(?:Hespera|希洛)[，, ]*)?(?:先别改了|先别修改|收回权限|撤销(?:本次)?(?:任务)?授权)(?:[，,。！!\s]|$)/u.test((input.sourceMessageText ?? input.text).trim())) {
        storage.remoteOps?.revokeTaskLeases({ ownerUserId: input.senderId, scope, now: now(),
          ...taskBinding(input), ...(input.targetDeviceId ? { deviceId: input.targetDeviceId } : {}) })
      }
      const ambient = classification.mode === 'public_ambient'
      yield { type: 'turn_classified', classification }

      await ensureCurrent()
      assertCurrent()
      const currentAttachments = input.attachments?.map(({ url, ...attachment }) =>
        url !== undefined && !isEphemeralQqImageUrl(url) ? { ...attachment, url } : attachment)
      const clientTurnId = scope.trustDomain === 'owner' && scope.scopeKind === 'owner' && scope.scopeId.startsWith('web:')
        ? input.clientTurnId : undefined
      const attachmentHistory = currentAttachments?.map(attachment => attachment.webMetadata ?? attachmentMetadata(attachment))
      const platformMessageId = input.workingPlatformMessageId ?? input.platformMessageId
      const replyToMessageId = input.workingReplyToMessageId ?? input.replyToMessageId
      const { record: incoming } = await storage.working.appendMessage({
        scope,
        senderId: input.senderId,
        senderName: input.senderName,
        role: 'user',
        text: input.text,
        ...(clientTurnId ? { attachmentsJson: JSON.stringify({ clientTurnId, attachments: attachmentHistory }) }
          : attachmentHistory ? { attachmentsJson: JSON.stringify(attachmentHistory) } : {}),
        ...(platformMessageId === undefined ? {} : { platformMessageId }),
        ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
        createdAt: input.occurredAt,
      })
      if (attempt) attempt.userId = incoming.id
      const completionOptions = currentAttachments?.some(attachment => attachment.webMetadata)
        ? { ...callOptions, async onAttachmentsUnavailable(which: 'images' | 'all') {
          assertCurrent()
          let changed = false
          const attachments = currentAttachments.flatMap((attachment, index) => {
            const metadata = attachment.webMetadata
            if (!metadata) return []
            const { status } = metadata
            if (status !== 'image' && (which === 'images' || status !== 'full_text' && status !== 'excerpt')) return [metadata]
            const unreadable = { ...metadata, status: 'unreadable' as const }
            currentAttachments[index] = { ...attachment, webMetadata: unreadable }
            changed = true
            return [unreadable]
          })
          if (!changed) return
          await storage.working.updateMessageAttachments?.(scope, incoming.id, JSON.stringify({ clientTurnId, attachments }))
          input.onAttachmentAccessChanged?.(attachments)
        } }
        : callOptions
      assertCurrent()
      const [recentMessages, session] = await Promise.all([
        storage.working.listRecentMessages(scope, { limit: options.workingHistoryLimit ?? 20, beforeSeq: incoming.seq + 1, now: now() }),
        storage.working.getSession(scope),
      ])
      const previousMessages = recentMessages.filter(record => record.seq < incoming.seq)

      if (!input.skipParticipationPreCheck && classification.requiresParticipationPreCheck && options.participationPreCheck) {
        await ensureCurrent()
        assertCurrent()
        const participation = await options.participationPreCheck({
          scope,
          senderId: input.senderId,
          senderName: input.senderName,
          text: input.text,
          recentMessages: previousMessages.map(({ senderName, role, text }) => ({ senderName, role, text })),
        }, callOptions)
        await ensureCurrent()
        assertCurrent()
        if (!participation.shouldRespond) return yield* skipTurn(participation.reason)
      }

      await ensureCurrent()
      assertCurrent()
      const embeddingConfigured = embeddingPort?.configured === true && options.allowEmbedding?.(scope) !== false
      const skipPhaticRecall = options.skipPhaticRecall ?? embeddingConfigured
      const loadSpeakerCard = async () => {
        if (options.enableSpeakerCard === false || !input.senderId.trim()) return null
        const [entries, redactions] = await Promise.all([
          storage.longTerm.listEntries({
            viewerScope: scope, subjectId: input.senderId, limit: 12, now: now(),
            ...(input.platform === 'qq' && scope.scopeId.startsWith('qq:account:') ? { exactScopeOnly: true } : {}),
          }),
          storage.longTerm.getRedactions(scope.agentId, input.senderId),
        ])
        const card = buildSpeakerCard({
          viewerScope: scope,
          senderId: input.senderId,
          senderName: input.senderName,
          entries,
          redactions,
          now: now(),
        })
        if (!card || allowsOutputText?.(card.text) === false) return null
        return card
      }
      const recallMemories = async (): Promise<HybridSearchHit[]> => {
        if (skipPhaticRecall && !classification!.taskFirst && isPhatic(input.text)) return []
        let queryText = input.text
        if (isContextualFollowUp(input.text)) {
          let previous = findPreviousRecallMessage(recentMessages, incoming.seq)
          const firstSeq = recentMessages[0]?.seq ?? incoming.seq
          if (!previous && firstSeq > 1) {
            const earlier = await storage.working.listRecentMessages(scope, { beforeSeq: firstSeq, limit: 20, now: now() })
            await ensureCurrent()
            assertCurrent()
            previous = findPreviousRecallMessage(earlier, firstSeq)
          }
          if (previous) queryText = `${previous.text.trim().slice(0, 200)}\n${input.text.trim()}`
        }

        let embedded = null
        if (embeddingConfigured && queryText.trim()) {
          const embedTimeout = AbortSignal.timeout(liveRecallEmbeddingTimeoutMs)
          const embedSignal = input.signal ? AbortSignal.any([input.signal, embedTimeout]) : embedTimeout
          let onEmbedAbort: (() => void) | undefined
          const embedDeadline = new Promise<null>(resolve => {
            if (embedSignal.aborted) {
              resolve(null)
              return
            }
            onEmbedAbort = () => resolve(null)
            embedSignal.addEventListener('abort', onEmbedAbort, { once: true })
          })
          try {
            embedded = await Promise.race([
              Promise.resolve()
                .then(() => embeddingPort.embed(queryText, { ...callOptions, signal: embedSignal }))
                .catch(() => null),
              embedDeadline,
            ])
          } finally {
            if (onEmbedAbort) embedSignal.removeEventListener('abort', onEmbedAbort)
          }
          await ensureCurrent()
          assertCurrent()
        }
        const hits = await storage.longTerm.hybridSearch({
          viewerScope: scope, queryText, limit: options.longTermRecallLimit ?? 6, now: now(),
          minVectorSimilarity: options.minMemoryVectorSimilarity ?? 0.45,
          ...(input.platform === 'qq' && scope.scopeId.startsWith('qq:account:') ? { exactScopeOnly: true } : {}),
          ...(embedded ? { queryEmbedding: embedded.vector, embeddingModel: embedded.model } : {}),
        })
        if (options.onTurnTrace) {
          recalledMemories = hits.map(({ entry, rrfScore, vectorScore, bm25Score }) => ({
            id: traceIdentifier(entry.id), rrfScore, vectorScore, bm25Score, injected: false,
          }))
        }
        return hits
      }
      const loadSupplementalBlocks = async (): Promise<readonly string[] | undefined> => {
        if (!options.resolveDynamicSupplementalContext) return undefined
        const resolved = await options.resolveDynamicSupplementalContext({
          platform: input.platform, ...(input.delegationDepth ? {delegationDepth:input.delegationDepth}:{}),
          turnId: input.turnId,
          scope,
          senderId: input.senderId,
          senderName: input.senderName,
          classification: classification!,
          now: now(),
        })
        const screened = resolved
          ?.map(block => block.trim())
          .filter(block => block.length > 0 && allowsOutputText?.(block) !== false)
        return screened?.length ? screened : undefined
      }
      const loadPersona = () => options.personaPipeline?.compose({
        platform: input.platform,
        scope,
        trustDomain: scope.trustDomain,
        mode: classification!.mode,
        intent: classification!.intent,
        taskFirst: classification!.taskFirst,
        senderId: input.senderId,
        senderName: input.senderName,
        userText: input.text,
        now: now(),
        latestIncomingAt: input.occurredAt,
      })
      const [memories, speakerCard, supplementalBlocks, persona] = await Promise.all([
        recallMemories(),
        loadSpeakerCard(),
        loadSupplementalBlocks(),
        loadPersona(),
      ])
      await ensureCurrent()
      assertCurrent()
      const speakerCardIds = new Set(speakerCard ? speakerCard.memoryIds : [])
      if (persona) {
        suppressedPersonaExtensions = persona.suppressedIds
        activePersonaExtensions = persona.applied.map(item => item.extensionId)
      }

      const toolsByName = resolveTools(input.platform, scope, classification, input)
      if (ambient) toolsByName.set(staySilentTool.name, staySilentTool)
      const excludedToolNames = input.excludeToolNames ?? []
      for (const name of excludedToolNames) toolsByName.delete(name)
      const resumedLease = resume?.leaseApprovalId
        ? activeLeases(input).find(lease => lease.approvalId === resume.leaseApprovalId) : undefined
      if (resume) {
        for (const tool of toolsByName.values()) {
          if (resumedLease && tool.deviceId === resumedLease.deviceId && tool.deviceToolName &&
              resumedLease.allowedToolKinds.includes(tool.deviceToolName)) continue
          if (!canRunReadOnly(tool, evaluateRisk(scope, tool))) toolsByName.delete(tool.name)
        }
      }
      const deviceToolsAvailable = [...toolsByName.values()].some(tool => tool.deviceTool || tool.name === 'jarvis_request_task_lease')
      const threshold = options.progressiveToolDiscoveryThreshold
      const discovery = threshold !== undefined && Number.isInteger(threshold) && threshold > 0 && toolsByName.size > threshold &&
        !excludedToolNames.includes(discoverToolsName) && !toolsByName.has(discoverToolsName)
        ? prepareToolDiscovery(toolsByName, threshold) : undefined
      const toModelTools = () => Array.from(toolsByName.values(), ({ name, description, parameters }) => ({
        type: 'function' as const, function: { name, description, parameters },
      }))
      let modelTools = toModelTools()
      const turnReferences = [...(supplementalBlocks ?? [])]
      const resolvedBaseSystemPrompt = options.resolveBaseSystemPrompt?.({
        userText: input.text,
        addReferenceBlock(block) {
          if (block.trim() && allowsOutputText?.(block) !== false) turnReferences.push(block.trim())
        },
        platform: input.platform,
        scope,
        senderId: input.senderId,
        senderName: input.senderName,
        ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
        ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
        ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
        ...(input.personaId === undefined ? {} : { personaId: input.personaId }),
        classification,
      })?.trim() || options.baseSystemPrompt
      const assistantSenderName = options.resolveAssistantSenderName?.(scope) || 'assistant'
      const offsetHours = options.timezoneOffsetHours?.()
      const offsetMinutes = Math.round((offsetHours ?? 0) * 60)
      const currentTimeLine = offsetHours === undefined ? undefined : currentLocalTime(now(), offsetMinutes)
      const included = new Map<number, boolean>()
      const references = {
        ...(persona ? { personaPromptBlock: persona.promptBlock } : {}),
        ...(session ? { workingSummary: session.activeSummary } : {}),
        ...(speakerCard ? { speakerCardBlock: speakerCard.text } : {}),
        ...(turnReferences.length ? { supplementalBlocks: turnReferences } : {}),
        longTermMemoryLines: memories.map(({ entry }) =>
          speakerCardIds.has(entry.id) || allowsOutputText?.(entry.content) === false ? '' : entry.content),
        onMemoryIncluded: (index: number, truncated: boolean) => included.set(index, truncated),
      }
      const timeAndTools = {
        ...(currentTimeLine === undefined ? {} : { currentTimeLine }),
        recentToolBreadcrumbs: recentMessages.filter(record => record.role === 'tool').slice(-4).map(({ text }) => screenText(text)),
        ...(discovery ? { toolDiscoveryHint: discovery.hint } : {}),
      }
      const dynamicBlock = options.isolateDynamicContext ? composeKernelDynamicContextBlock({ ...references, ...timeAndTools }) : ''
      const systemInput = {
        baseSystemPrompt: resolvedBaseSystemPrompt,
        classification,
        deviceToolsAvailable,
        ...(options.enableMoodTags === true ? { enableMoodTags: true } : {}),
        ...(options.enableTonePolicy === true ? { enableTonePolicy: true } : {}),
      }
      const system: KernelModelMessage = {
        role: 'system',
        content: options.isolateDynamicContext ? composeKernelStaticSystemPrompt(systemInput) : [
          composeKernelSystemPrompt({ ...systemInput, ...references }),
          composeKernelDynamicContextBlock(timeAndTools),
        ].filter(Boolean).join('\n\n'),
      }
      const history: KernelModelMessage[] = []
      const turnMessages: KernelModelMessage[] = []
      let attachmentMessages = 0
      for (const record of [incoming, ...previousMessages.reverse()]) {
        const { role, text } = record
        if (role !== 'user' && role !== 'assistant') continue
        const isIncoming = record.seq === incoming.seq
        let content = text
        if (role === 'user') {
          content = options.formatUserMessage?.({ scope, senderId: record.senderId, senderName: record.senderName, text }) ?? text
          const quoted = isIncoming ? input.quotedMessage : undefined
          if (quoted?.text.trim()) {
            content = formatQuote(quoted.senderName?.trim() || quoted.senderId?.trim() || '未知', quoted.text.trim(), 500) + content
          } else if (record.replyToMessageId) {
            const target = previousMessages.find(message => message.seq < record.seq &&
              (message.platformMessageId === record.replyToMessageId || message.id === record.replyToMessageId))
            if (target) content = formatQuote(target.senderName || target.senderId, target.text, 200) + content
          }
          if (!isIncoming && options.includeMessageTimestamps) {
            const date = localDate(record.createdAt, Number.isFinite(offsetMinutes) ? offsetMinutes : 0)
            if (date) content = `[${date.toISOString().slice(-19, -8).replace('T', ' ')}] ${content}`
          }
        }
        const attachments = role === 'user' && attachmentMessages < 3
          ? (isIncoming ? currentAttachments : undefined) ?? parseWorkingAttachments(record.attachmentsJson)
          : undefined
        if (attachments?.length) attachmentMessages++
        const message = { role, content, ...(attachments?.length ? { attachments } : {}) }
        if (isIncoming) turnMessages.push(message)
        else history.push(message)
      }
      history.reverse()
      if (dynamicBlock) turnMessages.unshift({ role: 'user', content: dynamicBlock })

      const toolContext: KernelToolContext = {
        turnId: input.turnId,
        ...taskBinding(input),
        ...(clientTurnId === undefined ? {} : { clientTurnId }),
        platform: input.platform,
        scope,
        senderId: input.senderId,
        senderName: input.senderName,
        messageText: input.sourceMessageText ?? input.text,
        occurredAt: input.sourceOccurredAt ?? input.occurredAt,
        ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
        ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
        ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
        ...(input.platformMessageId === undefined ? {} : { platformMessageId: input.platformMessageId }),
        ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
        ...(input.quotedMessage?.senderId === undefined ? {} : { replyAuthorId: input.quotedMessage.senderId }),
        ...(input.mentionedUserIds === undefined ? {} : { mentionedUserIds: input.mentionedUserIds }),
        trustDomain: scope.trustDomain,
        taskFirst: classification.taskFirst,
        delegationDepth: input.delegationDepth ?? 0,
        ...callOptions,
      }

      function parseTurnArguments(call: KernelToolCall, riskTier: ActionRiskDecision['riskTier']) {
        try {
          return { args: parseJsonObject(call.argumentsJson) }
        } catch (error) {
          reportToolExecution({ ...toolTelemetry, toolName: call.name, riskTier,
            outcome: 'failed', code: 'tool_args_invalid', durationMs: 0, error })
          return { output: { status: 'failed', content: `Invalid arguments for ${call.name}: expected a JSON object` } } as const
        }
      }

      async function invokeTool(call: KernelToolCall, tool: KernelToolDefinition, decision: ActionRiskDecision) {
        const { riskTier } = decision
        const startedAt = now()
        const finishTrace = startToolTrace(call, riskTier, decision.approvedByLeaseId)
        function report(outcome: KernelToolExecutionTelemetry['outcome'], code: KernelToolExecutionCode, error?: unknown): void {
          reportToolExecution({ ...toolTelemetry, toolName: tool.name, riskTier, outcome, code,
            durationMs: Math.max(0, now() - startedAt), ...(error === undefined ? {} : { error }) })
        }
        try {
          await ensureCurrent()
          const { args, output: invalid } = parseTurnArguments(call, riskTier)
          if (invalid) {
            finishTrace?.('failed', 'Invalid tool arguments')
            return { executed: false, output: invalid }
          }
          const mayWrite = riskTier !== 'L0_READ' || tool.riskTier !== 'L0_READ'
          if (mayWrite && uncertainWrites.some(write => write.name === tool.name && isDeepStrictEqual(write.args, args))) {
            const content = `Prior outcome of ${tool.name} is unknown. Duplicate write withheld. Verify the result before retrying.`
            finishTrace?.('unknown', content)
            report('cancelled', 'tool_cancelled')
            return { executed: false, output: { status: 'unknown', content } } as const
          }
          toolCallsExecuted++
          if (attempt && mayWrite) attempt.mayHaveWritten = true
          let output: KernelToolExecutionResult
          let code: KernelToolExecutionCode
          let toolError: unknown
          try {
            const context = decision.approvedByLeaseId ? {
              ...toolContext, currentTaskLease: () => activeLeases(input).find(item => item.id === decision.approvedByLeaseId),
            } : toolContext
            const execution = await executeToolWithTimeout(tool, args, context, riskTier, tool.timeoutMs ?? defaultToolTimeoutMs)
            output = execution.output
            toolError = execution.timeoutError
            code = execution.timeoutError ? 'tool_timeout' : toolStatusCodes[output.status]
          } catch (error) {
            if (!isCurrent() || isAbortError(error)) throw error
            output = mayWrite && !(error instanceof ToolInputError)
              ? { status: 'unknown', content: `Tool ${tool.name} outcome is unknown. Verify before retrying. ${errorMessage(error)}` }
              : { status: 'failed', content: `Tool ${tool.name} failed: ${errorMessage(error)}` }
            code = 'tool_threw'
            // Diagnostics classify built-in exceptions by their exact prototype.
            toolError = error instanceof ToolInputError ? new TypeError(error.message) : error
          }
          if (mayWrite && output.status === 'unknown') {
            // The tool may have mutated its arguments. Compare retries against the original model request.
            uncertainWrites.push({ name: tool.name, args: parseJsonObject(call.argumentsJson) })
          }
          if (mayWrite && output.status === 'succeeded') confirmedWrite = true
          finishTrace?.(output.status, output.status === 'succeeded' ? undefined : output.content)
          await ensureCurrent()
          if (storage.remoteOps && tool.deviceToolName === 'pc_discover_software' && output.status === 'succeeded') {
            recordSoftwareDiscovery(storage.remoteOps, scope, tool, args.query, output.content, now(), allowsOutputText)
          }
          report(output.status, code, toolError)
          return { executed: true, output }
        } catch (error) {
          if (!isCurrent() || isAbortError(error)) report('cancelled', 'tool_cancelled', error)
          throw error
        }
      }

      function toolResult(call: KernelToolCall, output: KernelToolExecutionResult, executed = false): KernelStreamEvent {
        const content = screenText(truncateContextText(screenText(output.content), maxToolOutputChars))
        const modelContent = call.name === 'read_artifact' && executed && output.status === 'succeeded' && output.modelContent
          ? screenText(truncateContextText(screenText(output.modelContent), maxToolOutputChars)) : content
        turnMessages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: modelContent })
        if (output.status !== 'succeeded') hadToolFailure = true
        if (options.onTurnFailure && executed && output.status !== 'succeeded') failedTools.add(call.name)
        if (executed && options.persistToolBreadcrumbs) {
          toolBreadcrumbs.push({ label: `${call.name} (${output.status})`, excerpt: toolExcerpt(content) })
        }
        return { type: 'tool_call_result', callId: call.id, name: call.name, status: output.status, content }
      }

      let reachedRoundLimit = false
      const turnProvider = options.modelProvider.forTurn?.({agentId:scope.agentId, sessionId:serializeUnifiedScopeKey(scope)}) ?? options.modelProvider
      for (let round = 1; round <= maxModelRounds; round++) {
        if (discovery?.discovered.length) {
          for (const tool of discovery.discovered.splice(0)) toolsByName.set(tool.name, tool)
          modelTools = toModelTools()
        }
        const synthesizing = round > maxToolRounds
        if (synthesizing) turnMessages.push({ role: 'user', content: wrapUpPrompt })
        const awaitingApproval = pendingApprovals.size > 0
        const calls = createToolCallAccumulator()
        const moodFilter = options.enableMoodTags === true ? createStreamingMoodTagFilter() : undefined
        let roundText = ''
        let roundRawText = ''
        let pendingAmbientText = ''
        let roundUsage: KernelModelUsage | undefined
        let finishReason: string | null = null

        await ensureCurrent()
        assertCurrent()
        if (!rounds && recalledMemories.length) {
          recalledMemories = recalledMemories.map((hit, index) => {
            if (speakerCardIds.has(memories[index]!.entry.id)) return { ...hit, injected: true, viaSpeakerCard: true }
            return included.has(index) ? { ...hit, injected: true, truncated: included.get(index)! } : hit
          })
        }
        rounds = round
        for await (const chunk of turnProvider.streamCompletion({
          model: options.defaultModel,
          messages: compactKernelModelContext({ system, history, turn: turnMessages, maxChars: maxContextChars }),
          ...(modelTools.length && !awaitingApproval && !synthesizing ? { tools: modelTools } : {}),
          stream: true,
        }, { ...completionOptions, allowRetry: round === 1 && !resume })) {
          await ensureCurrent()
          assertCurrent()
          switch (chunk.type) {
            case 'text_delta': {
              if (!chunk.delta) break
              const delta = pendingAmbientText + chunk.delta
              if (ambient && !roundText) {
                const candidate = delta.trimStart().toUpperCase()
                if (noReplyMarker.startsWith(candidate) || candidate.trimEnd() === noReplyMarker) {
                  pendingAmbientText = delta
                  break
                }
              }
              pendingAmbientText = ''
              roundRawText += delta
              const cleanDelta = moodFilter?.push(delta) ?? delta
              if (cleanDelta) {
                yield* emitReplyDelta(cleanDelta, round > 1 && !roundText)
                roundText += cleanDelta
              }
              break
            }
            case 'reasoning_delta':
              if (reasoningScreener) {
                for (const delta of reasoningScreener.push(chunk.delta)) {
                  yield { type: 'reasoning_delta', delta }
                  assertCurrent()
                }
              } else {
                yield chunk
              }
              break
            case 'tool_call_delta':
              calls.push(chunk)
              break
            case 'usage':
              roundUsage = { ...roundUsage, ...chunk.usage }
              break
            case 'done':
              finishReason = chunk.finishReason
              break
          }
          assertCurrent()
        }
        if (roundUsage) usage = addUsage(usage, roundUsage)
        if (finishReason === 'length' || finishReason === 'content_filter') {
          throw new Error(`Model response interrupted (${finishReason})`)
        }

        const toolCalls = calls.finalize()
        const silentCall = ambient && toolsByName.has(staySilentTool.name)
          ? toolCalls.find(call => call.name === staySilentTool.name) : undefined
        if (silentCall) {
          const startedAt = now()
          const finishTrace = startToolTrace(silentCall, staySilentTool.riskTier)
          let args: Record<string, unknown> = {}
          try { args = parseJsonObject(silentCall.argumentsJson) } catch { /* The reason is optional. */ }
          const { content } = await staySilentTool.execute(args, toolContext)
          finishTrace?.('succeeded')
          reportToolExecution({ ...toolTelemetry, toolName: staySilentTool.name, riskTier: staySilentTool.riskTier,
            outcome: 'succeeded', code: 'completed', durationMs: Math.max(0, now() - startedAt) })
          return yield* skipTurn(content)
        }
        if (pendingAmbientText) {
          if (!toolCalls.length && pendingAmbientText.trim().toUpperCase() === noReplyMarker) return yield* skipTurn(ambientSkipReason)
          assertCurrent()
          roundRawText += pendingAmbientText
          const cleanAmbient = moodFilter?.push(pendingAmbientText) ?? pendingAmbientText
          if (cleanAmbient) {
            yield* emitReplyDelta(cleanAmbient, round > 1 && !roundText)
            assertCurrent()
            roundText += cleanAmbient
          }
        }
        const flushedMood = moodFilter?.flush()
        if (flushedMood?.mood !== undefined) detectedMood = flushedMood.mood
        if (flushedMood?.text) {
          assertCurrent()
          yield* emitReplyDelta(flushedMood.text, round > 1 && !roundText)
          assertCurrent()
          roundText += flushedMood.text
        }
        if (moodFilter && roundRawText.length > roundText.length) sawStrippedMoodTag = true
        if (synthesizing) {
          reachedRoundLimit = !sanitizeReply(roundText).trim()
          break
        }
        if (awaitingApproval) break
        if (!toolCalls.length) {
          // Device actions may end with an explicit stop after all writes are confirmed.
          const actionOnly = confirmedWrite && !hadToolFailure && finishReason === 'stop' && !replyText.trim()
          if (!actionOnly && !sanitizeReply(roundText).trim()) throw new Error('Model returned no usable reply or tool calls')
          break
        }
        turnMessages.push({ role: 'assistant', content: screenText(roundText) || null, toolCalls })

        const parallelReads = toolCalls.length > 1 ? toolCalls.flatMap(call => {
          const tool = toolsByName.get(call.name)
          if (tool?.riskTier !== 'L0_READ' || tool.readOnly !== true) return []
          const decision = evaluateRisk(scope, tool, riskArguments(call), input)
          return canRunReadOnly(tool, decision) ? [{ call, tool, decision }] : []
        }) : []
        const parallelResults = new Map<KernelToolCall, Awaited<ReturnType<typeof invokeTool>>>()
        if (parallelReads.length === toolCalls.length) {
          for (const { call, decision } of parallelReads) {
            assertCurrent()
            yield { type: 'tool_call_start', callId: call.id, name: call.name, riskTier: decision.riskTier }
          }
          const outputs = await Promise.all(parallelReads.map(({ call, tool, decision }) => invokeTool(call, tool, decision)))
          parallelReads.forEach(({ call }, index) => parallelResults.set(call, outputs[index]!))
        }

        for (const call of toolCalls) {
          await ensureCurrent()
          assertCurrent()
          const tool = toolsByName.get(call.name)
          const decision = tool && evaluateRisk(scope, tool, riskArguments(call), input)
          const allowed = tool && decision?.allowed && (!resume || canRunReadOnly(tool, decision) ||
            resumedLease && (decision.approvedByLeaseId === resumedLease.id || decision.requiresApproval))
          const requiresApproval = decision?.requiresApproval || (!decision?.approvedByLeaseId &&
            (decision?.riskTier === 'L2_CONFIRM_REQUIRED' || tool?.riskTier === 'L2_CONFIRM_REQUIRED'))
          let approvedReadPath: string | undefined
          if (tool && decision && allowed && !requiresApproval) {
            let execution = parallelResults.get(call)
            if (!execution) {
              yield { type: 'tool_call_start', callId: call.id, name: call.name, riskTier: decision.riskTier }
              execution = await invokeTool(call, tool, decision)
            }
            // A canonical path or replace check is only possible on the target. This refusal
            // precedes any write. Never retry a timeout, an unknown outcome or an ordinary error.
            const needsConfirmation = decision.approvedByLeaseId && execution.output.status === 'failed' &&
              execution.output.content.startsWith('LEASE_SCOPE_APPROVAL_REQUIRED:')
            if (!resume || resumedLease) approvedReadPath = refusedReadPath(tool, execution.output)
            if (!needsConfirmation && !approvedReadPath) {
              yield toolResult(call, execution.output, execution.executed)
              continue
            }
          }

          const finishTrace = startToolTrace(call, requiresApproval || approvedReadPath ? 'L2_CONFIRM_REQUIRED' : decision?.riskTier ?? 'L2_CONFIRM_REQUIRED')
          let output: KernelToolExecutionResult

          if (!tool) {
            output = { status: 'failed', content: `Unknown tool: ${call.name}` }
            reportToolExecution({ ...toolTelemetry, toolName: call.name, riskTier: 'L2_CONFIRM_REQUIRED',
              outcome: 'failed', code: 'tool_unknown_name', durationMs: 0 })
          } else if (!allowed) {
            output = { status: 'failed', content: `Permission denied for ${tool.name}: ${decision?.reason || 'Tool is unavailable'}` }
            reportToolExecution({ ...toolTelemetry, toolName: tool.name, riskTier: decision?.riskTier ?? tool.riskTier,
              outcome: 'failed', code: 'tool_permission_denied', durationMs: 0 })
          } else {
            const { args, output: invalid } = parseTurnArguments(call, 'L2_CONFIRM_REQUIRED')
            if (invalid) {
              finishTrace?.('failed', 'Invalid tool arguments')
              yield toolResult(call, invalid)
              continue
            }
            const timestamp = now()
            if (decision?.reason === 'sensitive_desktop_path' && !isAbsoluteDevicePath(args.path ?? args.target ?? args.executable)) {
              finishTrace?.('failed', 'Absolute path required for sensitive access')
              yield toolResult(call, { status: 'failed', content: '敏感路径需要单次审批，请提供目标设备上的完整绝对路径。' })
              continue
            }
            const remoteSummary = describeRemoteApproval(tool, args, input.taskId, approvedReadPath)
            if (remoteSummary && (screenText(remoteSummary) !== remoteSummary || remoteSummary.length > 32_000 ||
                (tool.name === 'jarvis_request_task_lease' &&
                  (input.senderId !== tool.ownerUserId || input.targetDeviceId && input.targetDeviceId !== args.deviceId)))) {
              finishTrace?.('failed', 'Invalid approval scope or summary')
              yield toolResult(call, { status: 'failed', content: '无法安全展示或匹配审批范围，未派发操作。' })
              continue
            }
            const payload = {
              toolName: tool.name, argumentsJson: call.argumentsJson, turnId: input.turnId, callId: call.id, platform: input.platform,
            }
            const approvalTarget = input.targetDeviceId ?? (tool.name === 'jarvis_request_task_lease' ? args.deviceId : tool.deviceId)
            const payloadJson = JSON.stringify({ ...payload, accountId: input.accountId, connectionId: input.connectionId,
              conversationId: input.conversationId, personaId: input.personaId, ...taskBinding(input),
              ...(remoteSummary && typeof approvalTarget === 'string' ? { targetDeviceId: approvalTarget } : {}),
              ...(remoteSummary ? { remoteSummary, deviceOwnerId: tool.ownerUserId, approvedReadPath } : {}) })
            let record: CommitmentRecord
            try {
              assertCurrent()
              if (attempt) attempt.mayHaveWritten = true
              const approval = await storage.commitments.create({
                agentId: scope.agentId,
                trustDomain: scope.trustDomain,
                target: scope,
                createdBy: input.senderId,
                kind: 'deferred_action', executionClass: 'approval_deferred_action',
                riskTier: 'L2_CONFIRM_REQUIRED',
                title: tool.name,
                payloadJson,
                idempotencyKey: `kernel-l2:${input.turnId}:${call.id}`,
                scheduleAt: timestamp,
                now: timestamp,
              })
              record = approval.record
              if (approval.created && record.status === 'awaiting_approval' && options.onApprovalCreated) {
                const { id, agentId, trustDomain, createdAt } = record
                void Promise.resolve().then(() => options.onApprovalCreated?.({ id, agentId, trustDomain, createdAt }))
                  .catch(() => { /* Observer failures leave the stored approval available. */ })
              }
              await ensureCurrent()
              assertCurrent()
            } catch (error) {
              const cancelled = !isCurrent() || isAbortError(error)
              finishTrace?.('failed', 'Could not create the approval')
              reportToolExecution({ ...toolTelemetry, toolName: tool.name, riskTier: 'L2_CONFIRM_REQUIRED',
                outcome: cancelled ? 'cancelled' : 'failed', code: cancelled ? 'tool_cancelled' : 'tool_approval_failed',
                durationMs: Math.max(0, now() - timestamp), error })
              throw error
            }
            const matchesPayload = record.payloadJson === payloadJson || record.payloadJson === JSON.stringify(payload)
            if (record.targetScopeKey !== serializeUnifiedScopeKey(scope) || record.createdBy !== input.senderId || !matchesPayload) {
              output = { status: 'failed', content: `Approval unavailable for ${tool.name}: conflicting call ID` }
            } else if (record.status !== 'awaiting_approval') {
              output = { status: 'failed', content: `Approval for ${tool.name} already has status ${record.status}` }
            } else {
              finishTrace?.('awaiting_approval')
              const summary = remoteSummary ?? `Approval required for ${tool.name}`
              turnMessages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: screenText(summary) })
              if (!pendingApprovals.has(record.id)) {
                const approval = { commitmentId: record.id, callId: call.id, toolName: tool.name, argumentsJson: call.argumentsJson, summary }
                pendingApprovals.set(record.id, approval)
                yield { type: 'approval_required', callId: call.id, commitmentId: record.id, toolName: tool.name, riskTier: 'L2_CONFIRM_REQUIRED', summary }
              }
              continue
            }
            reportToolExecution({ ...toolTelemetry, toolName: tool.name, riskTier: 'L2_CONFIRM_REQUIRED',
              outcome: 'failed', code: 'tool_approval_failed', durationMs: Math.max(0, now() - timestamp) })
          }

          finishTrace?.(output.status, output.content)
          yield toolResult(call, output)
        }
        reachedRoundLimit = round === maxToolRounds && pendingApprovals.size === 0
        if (round === maxToolRounds && pendingApprovals.size) break
      }

      await ensureCurrent()
      await saveToolBreadcrumbs()
      assertCurrent()
      const finalExtracted = options.enableMoodTags === true ? extractMoodTags(replyText) : undefined
      if (finalExtracted?.mood !== undefined) detectedMood = finalExtracted.mood
      const trimTrailingSpace = sawStrippedMoodTag || (finalExtracted?.strippedCount ?? 0) > 0
      const finalText = finalExtracted?.cleanText ?? replyText
      const finalCleaned = trimTrailingSpace ? finalText.replace(/[ \t]+$/, '') : finalText
      let pendingReasoningDeltas: readonly string[] = []
      let pendingTextDeltas: readonly string[] = []
      let finalReply: string
      if (!reachedRoundLimit && textScreener) {
        const flushedText = textScreener.flush({ trimTrailingHorizontalSpace: trimTrailingSpace })
        finalReply = flushedText.finalText
        pendingTextDeltas = flushedText.deltas
        if (reasoningScreener) {
          pendingReasoningDeltas = reasoningScreener.flush().deltas
        }
      } else {
        finalReply = sanitizeReply(finalCleaned)
        if (!reachedRoundLimit && reasoningScreener) {
          pendingReasoningDeltas = reasoningScreener.flush().deltas
        }
      }
      if (!reachedRoundLimit && finalReply.trim() && !input.deferAssistantPersistence) {
        const { record } = await storage.working.appendMessage({
          scope, senderId: scope.agentId, senderName: assistantSenderName, role: 'assistant', text: finalReply, createdAt: now(),
          ...(clientTurnId ? { attachmentsJson: JSON.stringify({ clientTurnId }) } : {}),
        })
        if (attempt) attempt.assistantId = record.id
        assertCurrent()
      }

      if (reachedRoundLimit) {
        const message = `Tool round limit reached (${maxToolRounds})`
        turnErrorCode = 'tool_round_limit'
        yield { type: 'error', code: turnErrorCode, message }
        result = makeResult('failed', message, '')
      } else {
        result = makeResult(pendingApprovals.size ? 'awaiting_approval' : 'completed', undefined, finalReply)
        for (const delta of pendingReasoningDeltas) {
          yield { type: 'reasoning_delta', delta }
        }
        for (const delta of pendingTextDeltas) {
          yield { type: 'text_delta', delta }
        }
      }
    } catch (error) {
      turnError = error
      const message = screenText(errorMessage(error))
      let aborted = !isCurrent() || isAbortError(error)
      if (!aborted && toolBreadcrumbs.length) {
        try {
          await saveToolBreadcrumbs()
        } catch (saveError) {
          aborted = isAbortError(saveError)
        }
        aborted ||= !isCurrent()
      }
      if (!aborted) {
        turnErrorCode = 'turn_failed'
        yield { type: 'error', code: turnErrorCode, message }
      }
      result = makeResult(aborted ? 'aborted' : pendingApprovals.size ? 'awaiting_approval' : 'failed', message, '')
    }

    if (result.status !== 'aborted') reportTurnFailure()
    if (options.enableMoodTags === true && options.onMoodDetected && result.status === 'completed' && result.detectedMood !== undefined) {
      try { void Promise.resolve(options.onMoodDetected(result.detectedMood, scope)).catch(() => {}) }
      catch { /* Mood observers cannot interrupt a turn. */ }
    }
    reportTurnTrace(result)
    await notifyTurnComplete(result)
    yield { type: 'turn_complete', result }
    return result
  }

  async function runTurn(input: KernelTurnInput, onEvent?: (event: KernelStreamEvent) => void, resume?: Continuation): Promise<KernelTurnResult> {
    for await (const event of streamTurn(input, resume)) {
      onEvent?.(event)
      if (event.type === 'turn_complete') return event.result
    }
    throw new Error('Kernel stream ended without a turn result')
  }

  const approvePendingAction: AgentKernel['approvePendingAction'] = async (commitmentId, approval) => {
    const record = await storage.commitments.get(commitmentId)
    if (!record) return { status: 'not_found' }
    if (record.status !== 'awaiting_approval') return { status: 'not_awaiting_approval' }

    const payload = readApprovalPayload(record)
    if (!payload) return { status: 'failed', output: 'Invalid kernel approval payload' }
    if (!approval.approvedBy.trim()) return { status: 'failed', output: 'An approving identity is required' }

    const { platform, accountId, connectionId, conversationId } = payload
    const run = () => executeApproval(record, payload, approval)
    return options.withExecutionScope ? options.withExecutionScope({ platform, scope: record.target,
      ...(accountId === undefined ? {} : { accountId }),
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(connectionId === undefined ? {} : { connectionId }) }, run) : run()
  }

  async function executeApproval(
    record: CommitmentRecord,
    payload: NonNullable<ReturnType<typeof readApprovalPayload>>,
    approval: Parameters<AgentKernel['approvePendingAction']>[1],
  ) {
    const store = storage.commitments
    const commitmentId = record.id
    const startedAt = now()
    let riskTier: KernelToolExecutionTelemetry['riskTier'] = 'L2_CONFIRM_REQUIRED'
    let reported = false
    function report(outcome: KernelToolExecutionTelemetry['outcome'], code: KernelToolExecutionCode, error?: unknown): void {
      if (reported) return
      reported = true
      reportToolExecution({ turnId: payload.turnId, platform: payload.platform, scope: record.target, phase: 'approval',
        toolName: payload.toolName, riskTier, outcome, code, durationMs: Math.max(0, now() - startedAt),
        ...(error === undefined ? {} : { error }) })
    }
    function reportApprovalError(error: unknown): never {
      if (isAbortError(error)) report('cancelled', 'tool_cancelled', error)
      else report('failed', 'tool_approval_failed', error)
      throw error
    }

    // The caller's approval timestamp must not freeze the clock while a tool is running.
    const clock = () => Math.max(approval.now ?? 0, now())
    const leaseOwner = approval.leaseOwner ?? `kernel-approval:${crypto.randomUUID()}`
    const claim = approvalClaims.then(async () => {
      const timestamp = clock()
      if (record.scheduleAt > timestamp) return { status: 'failed', output: 'Commitment is not due' } as const
      const action = await store.approveAndClaim({
        id: commitmentId, agentId: record.agentId, expectedVersion: record.version,
        leaseOwner, leaseDurationMs: approvalLeaseDurationMs, now: timestamp,
      })
      return action ? { status: 'claimed', action } as const : { status: 'not_awaiting_approval' } as const
    })
    approvalClaims = claim.then(() => {}, () => {})
    const claimed = await claim.catch(reportApprovalError)
    if (claimed.status !== 'claimed') return claimed

    const { action } = claimed
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({
      commitmentId, version: action.version, targetScopeKey: action.targetScopeKey,
      approvedBy: approval.approvedBy, leaseOwner, payloadJson: action.payloadJson,
    }))).catch(reportApprovalError)
    const proof = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
    const execution = await store.beginExecution({ id: commitmentId, leaseOwner, preDispatchProofSha256: proof, now: clock() })
      .catch(reportApprovalError)
    if (!execution) {
      report('cancelled', 'tool_cancelled')
      return { status: 'failed', output: 'Could not begin execution of the approved action' } as const
    }

    const scope = execution.target
    async function markUnknown(reason: string) {
      const output = screenText(reason)
      const settled = await store.markUnknown({ id: commitmentId, leaseOwner, reason: output, now: clock() })
      return { status: 'unknown', output, settled: settled?.status === 'unknown' } as const
    }
    async function fail(reason: string) {
      const output = screenText(reason)
      const settled = await store.fail({ id: commitmentId, leaseOwner, reason: output, now: clock() })
      return settled ? { status: 'failed', output, settled: true } as const : markUnknown(output)
    }

    const executeApprovedTool = async () => {
      const classification = classifyKernelTurn({ scope, directlyAddressed: true, text: '', forcedIntent: 'explicit_task' })
      if (options.prepareTools) await options.prepareTools()
      const tool = resolveTools(payload.platform, scope, classification, payload).get(payload.toolName)
      if (!tool || (payload.deviceOwnerId && tool.ownerUserId !== payload.deviceOwnerId)) {
        report('failed', 'tool_unknown_name')
        return await fail(`Unknown tool: ${payload.toolName}`)
      }

      let args: Record<string, unknown>
      try {
        args = parseJsonObject(payload.argumentsJson)
      } catch (error) {
        report('failed', 'tool_args_invalid', error)
        return await fail(`Invalid arguments for ${tool.name}: ${errorMessage(error)}`)
      }

      const decision = evaluateRisk(scope, tool, args)
      riskTier = decision.riskTier
      if (!decision.allowed) {
        report('failed', 'tool_permission_denied')
        return await fail(`Permission denied for ${tool.name}: ${decision.reason}`)
      }
      const timeoutMs = tool.timeoutMs ?? defaultToolTimeoutMs
      const dispatchAt = clock()
      const requiredUntil = dispatchAt + timeoutMs + approvalSettlementGraceMs
      let leaseUntil = execution.leaseUntil
      if ((leaseUntil ?? 0) < requiredUntil) {
        if (!await store.renewLease(commitmentId, leaseOwner, requiredUntil, dispatchAt)) {
          report('cancelled', 'tool_cancelled')
          return await markUnknown('Approved action lost its execution lease')
        }
        leaseUntil = requiredUntil
      }
      const isCurrent = () => leaseUntil !== null && clock() <= leaseUntil
      async function ensureCurrent(): Promise<void> {
        const latest = await store.get(commitmentId)
        leaseUntil = latest?.status === 'executing' && latest.leaseOwner === leaseOwner && latest.preDispatchProofSha256 === proof
          ? latest.leaseUntil : null
        if (!isCurrent()) throw new DOMException('Approved action lost its execution lease', 'AbortError')
      }
      const context: KernelToolContext = {
        turnId: payload.turnId,
        approvalId: commitmentId, ...taskBinding(payload),
        ...(payload.approvedReadPath ? { approvedReadPath: payload.approvedReadPath } : {}),
        platform: payload.platform,
        scope,
        senderId: approval.approvedBy,
        senderName: approval.approvedBy,
        ...(payload.accountId === undefined ? {} : { accountId: payload.accountId }),
        ...(payload.connectionId === undefined ? {} : { connectionId: payload.connectionId }),
        ...(payload.conversationId === undefined ? {} : { conversationId: payload.conversationId }),
        trustDomain: scope.trustDomain,
        taskFirst: true,
        delegationDepth: 0,
        isCurrent,
        ensureCurrent,
      }

      await ensureCurrent()
      if (!isCurrent()) {
        report('cancelled', 'tool_cancelled')
        return await markUnknown('Approved action lost its execution lease')
      }
      let toolExecution: ToolExecution
      try {
        toolExecution = await executeToolWithTimeout(tool, args, context, riskTier, timeoutMs)
        // A late tool result must not reconcile a lease already reaped as unknown.
        await ensureCurrent()
      } catch (error) {
        if (error instanceof ToolInputError) {
          report('failed', 'tool_args_invalid', new TypeError(error.message))
          return await fail(error.message)
        }
        report('unknown', !isCurrent() || isAbortError(error) ? 'tool_returned_unknown' : 'tool_threw', error)
        return await markUnknown(errorMessage(error))
      }
      const { output, timeoutError } = toolExecution
      if (output.status !== 'succeeded') {
        report(output.status, timeoutError ? 'tool_timeout' : toolStatusCodes[output.status], timeoutError)
        return output.status === 'failed' ? await fail(output.content) : await markUnknown(output.content)
      }

      const content = screenText(output.content)
      const settled = await store.complete({
        id: commitmentId, leaseOwner, resultJson: JSON.stringify({ status: output.status, content }), now: clock(),
      })
      if (!settled) {
        report('unknown', 'tool_returned_unknown')
        return await markUnknown('Could not settle the approved action')
      }
      report('succeeded', 'completed')
      return { status: 'executed', output: content, settled: true } as const
    }

    const { status, output, settled } = await executeApprovedTool().catch((error: unknown) => {
      if (isAbortError(error)) report('cancelled', 'tool_cancelled', error)
      else report('unknown', 'tool_approval_failed', error)
      return markUnknown(errorMessage(error))
    })
    const receipt = { status, output }
    if (!settled) return receipt

    let excerpt = truncateContextText(output, 180)
    try {
      excerpt = toolExcerpt(output)
      await storage.working.appendMessage({
        scope, senderId: scope.agentId, senderName: 'tool_trace', role: 'tool', createdAt: clock(),
        text: screenText(`[L2 审批执行结果] commitmentId=${commitmentId} tool=${payload.toolName} status=${status} output=${excerpt}`),
      })
    } catch {
      // The commitment is already settled and remains the execution record.
    }
    const leaseGranted = payload.toolName === 'jarvis_request_task_lease'
    if (status !== 'executed' || (approval.resumeTurn !== true && !(leaseGranted && payload.taskId))) return receipt

    try {
      const continuation = await runTurn({
        turnId: `${payload.turnId}:approval:${commitmentId}`,
        ...taskBinding(payload),
        platform: payload.platform,
        scope,
        ...(payload.accountId === undefined ? {} : { accountId: payload.accountId }),
        ...(payload.connectionId === undefined ? {} : { connectionId: payload.connectionId }),
        ...(payload.conversationId === undefined ? {} : { conversationId: payload.conversationId }),
        ...(payload.personaId === undefined ? {} : { personaId: payload.personaId }),
        deferAssistantPersistence: approval.deferAssistantPersistence === true ||
          (payload.platform === 'qq' && scope.scopeId.startsWith('qq:')),
        senderId: leaseGranted ? record.createdBy : scope.agentId,
        senderName: 'system',
        directlyAddressed: true,
        forcedIntent: 'explicit_task',
        occurredAt: clock(),
        text: screenText(leaseGranted
          ? `[主人批准了本次任务租约。请按原任务继续，遵守已批准的范围和约束。\n${output}]`
          : `[系统通知：用户已批准并完成了工具 ${payload.toolName}（编号 ${commitmentId}），执行结果如下：\n${excerpt}\n请基于此结果向用户简要说明完成情况或继续后续必要的只读检查。]`),
      }, undefined, leaseGranted ? { leaseApprovalId: commitmentId } : {})
      const followUpReply = continuation.status === 'completed' ? screenText(continuation.replyText.trim()) : ''
      return followUpReply ? { ...receipt, followUpReply } : receipt
    } catch {
      return receipt
    }
  }

  return { streamTurn, runTurn, approvePendingAction }
}
