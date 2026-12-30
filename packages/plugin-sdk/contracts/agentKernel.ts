/**
 * Platform-neutral single-loop streaming ReAct AgentKernel contracts.
 *
 * The kernel depends ONLY on 4 platform-neutral abstractions:
 * 1. Channel turn input & stream output events
 * 2. Tool / Device execution with L0/L1/L2 risk tiers
 * 3. Unified 3-layer relational storage (`UnifiedStoragePort`)
 * 4. Pluggable Persona Extensions governed by the Task-First iron rule
 */
import type { UnifiedEmbeddingPort } from './unifiedEmbedding.js'
import type { DeviceTaskBinding } from './deviceTaskBinding.js'
import type { DeviceTaskLease } from './unifiedStorage.js'
import type { JarvisChatAttachmentDto } from './jarvisWebAttachments.js'
import type { ActionRiskTier, TrustDomain, UnifiedScopeKey, UnifiedStoragePort } from './unifiedStorage.js'

export type KernelTurnMode = 'owner_direct' | 'public_addressed' | 'public_ambient'

export type KernelTurnIntent =
  | 'explicit_task'
  | 'device_control'
  | 'owner_command'
  | 'question'
  | 'casual_chat'
  | 'ambient_group'

export interface KernelTurnClassification {
  readonly mode: KernelTurnMode
  readonly intent: KernelTurnIntent
  /**
   * Iron rule: when `true` (explicit task, device control, or owner command),
   * all non-essential persona state extensions (mood, rhythm, life thread,
   * group memes, social aura) step aside with zero interference.
   */
  readonly taskFirst: boolean
  /** True only for unaddressed public group chatter where a lightweight pre-check decides participation. */
  readonly requiresParticipationPreCheck: boolean
  readonly reason: string
}

import type { KernelMessageAttachment } from './jarvisWebAttachments.js'
export type { KernelMessageAttachment } from './jarvisWebAttachments.js'

export interface KernelQuotedMessage {
  readonly messageId?: string
  readonly senderId?: string
  readonly senderName?: string
  readonly text: string
}

export interface KernelTurnInput extends DeviceTaskBinding {
  readonly turnId: string
  readonly clientTurnId?: string
  /** A paired device can enter a Web session with its own request identifier. */
  readonly deviceRequest?: boolean
  /** The channel may return the original receipt without repeating notifications. */
  onReplay?(): void
  onAttachmentAccessChanged?(attachments: readonly JarvisChatAttachmentDto[]): void
  readonly platform: string
  readonly scope: UnifiedScopeKey
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  /** Raw unmodified text of the primary platform message when coalesced; used for tool source verification. */
  readonly sourceMessageText?: string
  /** Timestamp of the primary platform message when coalesced; used for tool source verification. */
  readonly sourceOccurredAt?: number
  readonly connectionId?: string
  readonly accountId?: string
  readonly conversationId?: string
  readonly personaId?: string
  /** Upper-layer channels persist the text only after confirming external delivery. */
  readonly deferAssistantPersistence?: boolean
  /** Storage IDs may be namespaced while tools continue to receive the native message IDs. */
  readonly workingPlatformMessageId?: string
  readonly workingReplyToMessageId?: string
  readonly mentionedUserIds?: readonly string[]
  readonly attachments?: readonly KernelMessageAttachment[]
  readonly platformMessageId?: string
  readonly replyToMessageId?: string
  readonly quotedMessage?: KernelQuotedMessage
  /** True when the user directly addressed the agent (DM, Web/PWA, @mention, explicit command). */
  readonly directlyAddressed: boolean
  /** True when an upstream channel router already ran the structured participation pre-check for this ambient turn. */
  readonly skipParticipationPreCheck?: boolean
  /** Explicit override when the caller already verified an owner command or device control intent. */
  readonly forcedIntent?: KernelTurnIntent
  /** Tool names withheld from this turn, including discovery. */
  readonly excludeToolNames?: readonly string[]
  readonly delegationDepth?: number
  readonly occurredAt: number
  readonly signal?: AbortSignal
  /** Synchronous authority recheck before external calls/side effects. */
  isCurrent?(): boolean
  /** Asynchronous authority recheck before external calls/side effects. */
  ensureCurrent?(): Promise<void>
}

export interface KernelToolCall {
  readonly id: string
  readonly name: string
  readonly argumentsJson: string
}

export interface KernelToolContext extends DeviceTaskBinding {
  /** Only installed by the kernel for this specific dispatch. */
  readonly approvalId?: string
  readonly approvedReadPath?: string
  readonly currentTaskLease?: () => DeviceTaskLease | undefined
  readonly turnId: string
  readonly clientTurnId?: string
  readonly platform: string
  readonly scope: UnifiedScopeKey
  readonly senderId: string
  readonly senderName: string
  readonly connectionId?: string
  readonly accountId?: string
  readonly conversationId?: string
  readonly platformMessageId?: string
  readonly messageText?: string
  readonly occurredAt?: number
  readonly replyToMessageId?: string
  readonly replyAuthorId?: string
  readonly mentionedUserIds?: readonly string[]
  readonly trustDomain: TrustDomain
  readonly taskFirst: boolean
  readonly delegationDepth?: number
  readonly signal?: AbortSignal
  isCurrent(): boolean
  ensureCurrent(): Promise<void>
}

export interface KernelToolExecutionResult {
  /** Ephemeral, model-authorized tool data. Never place in events, breadcrumbs or history. */
  readonly modelContent?: string
  readonly status: 'succeeded' | 'failed' | 'unknown'
  readonly content: string
  readonly data?: unknown
}

export type KernelToolExecutionCode =
  | 'completed'
  | 'tool_args_invalid'
  | 'tool_timeout'
  | 'tool_threw'
  | 'tool_returned_failed'
  | 'tool_returned_unknown'
  | 'tool_unknown_name'
  | 'tool_permission_denied'
  | 'tool_approval_failed'
  | 'tool_cancelled'

export interface KernelToolExecutionTelemetry {
  readonly turnId: string
  readonly platform: string
  readonly scope: UnifiedScopeKey
  readonly phase: 'turn' | 'approval'
  readonly toolName: string
  readonly riskTier: ActionRiskTier
  readonly outcome: 'succeeded' | 'failed' | 'unknown' | 'cancelled'
  readonly code: KernelToolExecutionCode
  readonly durationMs: number
  readonly error?: unknown
}

export interface KernelToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
  /** Risk tier governing auto-execution vs Owner L2 confirmation gate. */
  readonly riskTier: ActionRiskTier
  /** True when this tool targets a connected physical/remote device node. */
  readonly deviceTool?: boolean
  readonly deviceId?: string
  readonly deviceToolName?: string
  readonly deviceName?: string
  readonly ownerUserId?: string
  readonly readOnly?: boolean
  readonly reversible?: boolean
  readonly timeoutMs?: number
  execute(input: Record<string, unknown>, context: KernelToolContext): Promise<KernelToolExecutionResult>
}

export interface KernelModelMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string | null
  readonly attachments?: readonly KernelMessageAttachment[]
  readonly name?: string
  readonly toolCallId?: string
  readonly toolCalls?: readonly KernelToolCall[]
}

export interface KernelModelUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedTokens?: number
  readonly totalTokens?: number
}

export interface KernelModelRequest {
  readonly model: string
  readonly messages: readonly KernelModelMessage[]
  readonly tools?: readonly {
    readonly type: 'function'
    readonly function: {
      readonly name: string
      readonly description: string
      readonly parameters: Readonly<Record<string, unknown>>
    }
  }[]
  readonly temperature?: number
  readonly maxTokens?: number
  readonly reasoningEffort?: string
  readonly disableThinking?: boolean
  readonly responseFormat?: 'json_object'
  readonly stream: boolean
}

export type ModelStreamChunk =
  | { readonly type: 'text_delta'; readonly delta: string }
  | { readonly type: 'reasoning_delta'; readonly delta: string }
  | {
      readonly type: 'tool_call_delta'
      readonly index: number
      readonly id?: string
      readonly name?: string
      readonly argumentsDelta?: string
    }
  | { readonly type: 'usage'; readonly usage: KernelModelUsage }
  | { readonly type: 'done'; readonly finishReason: string | null }

export interface StreamingModelRequestBudget {
  readonly attempts: number
  readonly remaining: number
  readonly signal: AbortSignal | undefined
  limitTime(timeoutMs: number | undefined): AbortSignal | undefined
  startAttempt(): void
}

export interface StreamingModelCallOptions {
  readonly signal?: AbortSignal
  /** Compatibility retries and route changes are available only on the first model round. */
  readonly allowRetry?: boolean
  /** Shared by the router and its underlying transport for a single model round. */
  readonly requestBudget?: StreamingModelRequestBudget
  onAttachmentsUnavailable?(which: 'images' | 'all'): Promise<void>
  isCurrent?(): boolean
  ensureCurrent?(): Promise<void>
}

export interface StreamingModelProvider {
  /** Bind a route once across all model and tool rounds of a turn. */
  forTurn?(context?: {agentId:string;sessionId:string}): StreamingModelProvider
  streamCompletion(
    request: KernelModelRequest,
    options?: StreamingModelCallOptions,
  ): AsyncIterable<ModelStreamChunk>
}

export interface ParticipationPreCheckInput {
  /** When present, decide whether the speaker is addressing this name. */
  readonly candidateAlias?: string
  readonly mode?: 'address' | 'floor_followup' | 'ambient'
  readonly ambientTrigger?: 'cue' | 'social' | 'glance'
  readonly activeFloor?: {
    readonly lastInterlocutorId: string
    readonly lastInterlocutorName: string
    readonly lastBotTextExcerpt: string
    readonly secondsSinceBotReply: number
    readonly interveningOtherCount: number
  }
  readonly quotedTarget?: string
  readonly mentionedNames?: readonly string[]
  readonly hasImage?: boolean
  readonly ambientRhythm?: {
    readonly secondsSinceLastAmbientReply?: number
    readonly consecutiveUnansweredAmbient: number
    readonly ambientRepliesInLastHour: number
    readonly hourlyAmbientLimit: number
  }
  readonly scope: UnifiedScopeKey
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly recentMessages: readonly {
    readonly senderName: string
    readonly role: string
    readonly text: string
    readonly secondsAgo?: number
    readonly replyTarget?: string
  }[]
}

export interface ParticipationPreCheckResult {
  readonly shouldRespond: boolean
  readonly reason: string
  readonly action?: 'silent' | 'react' | 'sticker' | 'reply'
  readonly addressee?: 'bot' | 'other_human' | 'group_open' | 'unclear'
  /** Optional legacy/informational field; participation gating is strictly categorical. */
  readonly confidence?: number
  readonly emojiCue?: string
}

export type ParticipationPreCheck = (
  input: ParticipationPreCheckInput,
  options?: StreamingModelCallOptions,
) => Promise<ParticipationPreCheckResult>

export type KernelStreamEvent =
  | { readonly type: 'turn_classified'; readonly classification: KernelTurnClassification }
  | { readonly type: 'skipped'; readonly reason: string }
  | { readonly type: 'reasoning_delta'; readonly delta: string }
  | { readonly type: 'text_delta'; readonly delta: string }
  | { readonly type: 'tool_call_start'; readonly callId: string; readonly name: string; readonly riskTier: ActionRiskTier }
  | { readonly type: 'tool_call_result'; readonly callId: string; readonly name: string; readonly status: 'succeeded' | 'failed' | 'unknown'; readonly content: string }
  | { readonly type: 'approval_required'; readonly callId: string; readonly commitmentId: string; readonly toolName: string; readonly riskTier: 'L2_CONFIRM_REQUIRED'; readonly summary: string }
  | { readonly type: 'turn_complete'; readonly result: KernelTurnResult }
  | { readonly type: 'error'; readonly code: string; readonly message: string }

export interface PendingApprovalSummary {
  readonly commitmentId: string
  readonly callId: string
  readonly toolName: string
  readonly argumentsJson: string
  readonly summary: string
}

export interface KernelTurnResult {
  readonly turnId: string
  readonly status: 'completed' | 'skipped' | 'awaiting_approval' | 'aborted' | 'failed'
  readonly classification: KernelTurnClassification
  readonly replyText: string
  readonly rounds: number
  readonly toolCallsExecuted: number
  readonly pendingApprovals: readonly PendingApprovalSummary[]
  readonly suppressedPersonaExtensions: readonly string[]
  readonly activePersonaExtensions: readonly string[]
  readonly detectedMood?: 'idle' | 'happy' | 'amused' | 'curious' | 'cozy' | 'sleepy' | 'focused' | 'thinking' | 'alert'
  readonly usage?: KernelModelUsage
  readonly errorMessage?: string
}

export interface KernelTurnFailure {
  readonly turnId: string
  readonly platform: string
  readonly errorCode?: string
  readonly failedTools: readonly string[]
  readonly occurredAt: number
  readonly durationMs?: number
  readonly error?: unknown
}

export interface KernelRecalledMemoryTrace {
  /** Omitted on traces written before prompt inclusion was measured. */
  readonly injected?: boolean
  readonly truncated?: boolean
  readonly viaSpeakerCard?: boolean
  readonly id: string
  readonly rrfScore: number
  readonly vectorScore: number
  readonly bm25Score: number
}

export interface KernelToolCallTrace {
  readonly approvedByLeaseId?: string
  readonly name: string
  readonly riskTier: ActionRiskTier
  readonly status: KernelToolExecutionResult['status'] | 'awaiting_approval'
  readonly durationMs: number
  readonly errorSummary?: string
}

export interface KernelTurnTrace {
  readonly turnId: string
  readonly agentId: string
  readonly scopeKey: string
  readonly trustDomain: TrustDomain
  readonly platform: string
  readonly mode: KernelTurnMode
  readonly intent: KernelTurnIntent
  readonly taskFirst: boolean
  readonly status: KernelTurnResult['status']
  readonly skipReason?: string
  readonly errorCode?: string
  readonly errorSummary?: string
  readonly startedAt: number
  readonly completedAt: number
  readonly durationMs: number
  readonly rounds: number
  readonly toolCallsExecuted: number
  readonly usage?: KernelModelUsage
  readonly recalledMemories: readonly KernelRecalledMemoryTrace[]
  readonly toolCalls: readonly KernelToolCallTrace[]
  readonly pendingApprovalIds: readonly string[]
  readonly activePersonaExtensions: readonly string[]
  readonly suppressedPersonaExtensions: readonly string[]
}

export interface KernelTurnTraceStats {
  readonly totalTurns: number
  readonly byStatus: Readonly<Record<KernelTurnResult['status'], number>>
  readonly avgDurationMs: number
  readonly p50DurationMs: number
  readonly p95DurationMs: number
  readonly totalInputTokens: number
  readonly totalCachedTokens: number
  readonly cacheHitRatio: number
  readonly topFailedTools: readonly { readonly name: string; readonly count: number }[]
}

export interface KernelTurnTraceStorePort {
  record(trace: KernelTurnTrace): Promise<void>
  listTraces(filter?: {
    readonly agentId?: string
    readonly scopeKey?: string
    readonly platform?: string
    readonly status?: KernelTurnResult['status']
    readonly sinceMs?: number
    readonly limit?: number
  }): Promise<readonly KernelTurnTrace[]>
  listRecentTurnFailures(sinceMs: number, options?: {
    readonly agentId?: string
    readonly limit?: number
  }): Promise<readonly KernelTurnFailure[]>
  summarizeStats(filter?: { readonly agentId?: string; readonly sinceMs?: number }): Promise<KernelTurnTraceStats>
  waitForIdle?(): Promise<void>
}

export interface AgentKernel {
  streamTurn(input: KernelTurnInput): AsyncGenerator<KernelStreamEvent, KernelTurnResult, void>
  runTurn(input: KernelTurnInput, onEvent?: (event: KernelStreamEvent) => void): Promise<KernelTurnResult>
  approvePendingAction(
    commitmentId: string,
    options: { readonly approvedBy: string; readonly now?: number; readonly leaseOwner?: string; readonly resumeTurn?: boolean;
      readonly deferAssistantPersistence?: boolean },
  ): Promise<{
    readonly status: 'executed' | 'not_found' | 'not_awaiting_approval' | 'unknown' | 'failed'
    readonly output?: string
    readonly followUpReply?: string
  }>
}

export interface AgentKernelDependencies {
  readonly storage: UnifiedStoragePort
  readonly modelProvider: StreamingModelProvider
  readonly defaultModel: string
  readonly baseSystemPrompt: string
  readonly embeddingPort?: UnifiedEmbeddingPort
}
