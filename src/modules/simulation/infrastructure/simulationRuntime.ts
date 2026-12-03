import { performance } from 'node:perf_hooks'
import type { AgentInteractionPlan, AgentInteractionResult } from '../../../contracts/agentInteraction.js'
import { normalizeAgentInteractionResult, validateAgentInteractionPlan } from '../../tools/infrastructure/agentInteractions.js'
import type { AgentDiagnosticDetails, AgentDiagnosticScope } from '../../../contracts/agentDiagnostics.js'
import { agentErrorDetails, annotateAgentError, diagnosticValueType, type AgentDiagnostics } from '../../runtime/infrastructure/agentDiagnostics.js'
import { createAgentConversationActivity, type AgentConversationActivityCapture } from '../../runtime/infrastructure/agentConversationActivity.js'
import { generateAgentFailureNotice } from '../../conversation/infrastructure/agentFailureNotice.js'
import type { CommitmentRunOptions, CommitmentRunResult } from '../../../contracts/commitments.js'
import type { CoreCapabilityToolFactory } from '../../tools/infrastructure/agentCoreCapabilities.js'
import type { ChatRequestData, ChatResponse } from '../../../contracts/modelGateway.js'
import type { ExecutionOptions } from '../../../contracts/modelExecution.js'
import { awaitModelRequestAuthority } from '../../../contracts/modelExecution.js'
import type { AgentHistoryRecall, AgentHistoryRequestSource } from '../../../contracts/agentHistory.js'
import type { ConversationTopicRecall } from '../../../contracts/conversationTopic.js'
import type { CognitionConsolidator, CognitionGuard, CognitionRecall, CognitionTurnProjection } from '../../../contracts/agentCognition.js'
import { prepareCognitionModel } from '../../memory/infrastructure/cognitionConsolidation.js'
import { CognitionProposalError } from '../../memory/domain/cognitionSelf.js'
import { CognitionCapacityError } from '../../memory/domain/cognitionState.js'
import type { AgentFileBytes, AgentFileListing, AgentFileRequest, ConversationFileCatalog, ConversationFileEntry, ConversationFileReadOptions, FileReadGuard, MessageFileReadOptions } from '../../../contracts/agentFiles.js'
import type { AgentFileUpload, FileDeliveryReceipt } from '../../../contracts/agentFileDelivery.js'
import type { AgentMessageVideo, AgentVideoInput, MessageVideoReadOptions } from '../../../contracts/agentVideo.js'
import type { SendMediaAction } from '../../../contracts/agentMedia.js'
import type { AgentMusicCard } from '../../../contracts/agentMusic.js'
import type { AgentVideoCard } from '../../../contracts/agentVideoCard.js'
import type { AgentLifeThreadContext, AgentLifeThreadProvider } from '../../../contracts/agentLifeThread.js'
import type { AgentLocalEmojiCollectionContext } from '../../../contracts/agentLocalEmoji.js'
import { createAgentLifeThreadRuntime } from './agentLifeThreadRuntime.js'
import type { AgentMediaArtifact, AgentMediaRelayPlan, AgentMediaResourceContext } from '../../../contracts/agentMediaRelay.js'
import { validateAgentMediaRelayPlan } from '../../media/domain/agentMediaRelayPlan.js'
import { validateAgentMusicCard } from '../../media/infrastructure/agentMusicCard.js'
import { validateAgentVideoCard } from '../../media/infrastructure/agentVideoCard.js'
import type { PersonaGuardConfig } from '../../../contracts/persona.js'
import { validateAgentMedia } from '../../media/infrastructure/agentMediaBytes.js'
import { agentFileUploadText, normalizeFileDeliveryReceipt, validateAgentFileUpload } from '../../messaging/infrastructure/agentFileDelivery.js'
import { buildPersonaStyleOverride, renderPersonaTemplate, type PersonaText } from '../../conversation/domain/personaSource.js'
import { randomUUID, createHash } from 'node:crypto'
import type { CharacterScope, CharacterReceipt, CharacterDecision, CharacterState } from '../../../contracts/character.js'
import { createPersonaSnapshot } from '../../conversation/infrastructure/personaSnapshot.js'
import { createCharacterStore } from './characterStore.js'
import { createSimulationAdministration, type SimulationAdministrationGuard } from './simulationAdministration.js'
import { createCharacterTools } from './characterTools.js'
import { compactFinishTurnInfo, createCharacterTurnTool, type CharacterTurnFinishResult } from './characterTurn.js'
import { createCharacterConsistencyReviewer } from './characterConsistency.js'
import { formatSimulationDelivery, planMessageDelivery } from '../domain/messageDelivery.js'
import type { CharacterActivityOperation, CharacterFeedItem } from '../../../contracts/characterActivities.js'
import { createCharacterWorkspace, createCharacterWorkspaceTools } from './characterWorkspace.js'
import { createCharacterSubscriptions, createCharacterSubscriptionTools } from './characterSubscriptions.js'
import { createCharacterReflection } from './characterReflection.js'
import { createCharacterSharedSelf, createSharedSelfTools } from './characterSharedSelf.js'
import { createCharacterWorkerTools, formatSavedCharacterWorkResult, type CharacterWorkerTask, type CharacterWorkerResult } from './characterWorker.js'
import { activeCharacterMemories, characterMemoryVisibility, beginCharacterGoalAttempt, beginCharacterGoalAction, recordCharacterReceipt, dueCharacterGoal, expireCharacterGoals, formatCharacterSection, classifyCharacterResult, setCharacterPaused, transitionCharacterGoal, deleteCharacterMemory } from '../domain/characterState.js'
import { recoverInterruptedCharacter } from '../domain/characterTransfer.js'
import { resolveSimulationActor, AUTONOMOUS_EXTRA_TOOLS, AUTONOMOUS_DENIED_SIM_TOOLS, isAutonomousExtraToolAllowed, type SimulationActor } from '../domain/executionActor.js'
import type { SimAffinityEntry, SimAffinityMap, SimulationSection, SimHistoryMessage, SimMemoryEntry, SimMessage, SimMoodState, SimRuntimeConfig, SimSessionState, SimToolResultObservation, SimWakeReason } from '../../../contracts/simulation.js'
import type { PersonMemorySource } from '../../../contracts/personMemory.js'
import type { PersonProfileExtractor, PersonProfileExtractionContext } from '../../../contracts/personProfileExtraction.js'
import { PersonProfileExtractionError } from '../../memory/infrastructure/agentPersonExtractor.js'
import type { AgentBindingSnapshot, AgentBindingTurn, AgentConversationScope, ConversationAddress, PlatformAccountRef, PlatformUserRef } from '../../../contracts/agentBinding.js'
import { messageImageReadSteps, type ForwardContent, type ForwardReference, type MessageImage, type MessageImageReadFailure,
  type MessageImageReadOptions, type PlatformNudgeEvent } from '../../../contracts/platformConnection.js'
import type { IncomingMessage, MessageActionOptions, MessageActionPort, MessagePart, OutgoingPart, MessageBundleItem, MessageBundlePart } from '../../../contracts/platformMessage.js'
import type { DeliveryReceipt } from '../../../contracts/delivery.js'
import type { AgentQqActionRunner, AgentToolContext, AgentToolMessage, AgentToolRequest } from '../../../contracts/agentTool.js'
import type { AgentQzoneOperation, AgentQzoneResult } from '../../../contracts/agentQzone.js'
import { createAgentQzoneTools } from '../../tools/infrastructure/agentQzoneTools.js'
import { authorizeAgentToolContext } from '../../tools/infrastructure/agentToolAuthorization.js'
import { normalizeMessageTextsInput } from '../domain/paramTolerance.js'
import { parseAgentToolArguments, validateAgentToolInput } from '../../tools/infrastructure/agentToolSchema.js'
import type { ConversationMembersSnapshot } from '../../../contracts/platformConnection.js'
import type { PersonaScope } from '../../../contracts/persona.js'
import { agentBindingToken, agentPersonaScopeId, conversationAddressKey, isPlatformIdentifier } from '../../runtime/domain/agentBindings.js'
import { createDefaultSimSession, dayKey, isSimulationUserId } from '../domain/simConfig.js'
import { affinityLevel, bumpMemeUsage, defaultAffinityEntry, dueMemories, formatSelfMemorySection, mergeMemeCandidates, normalizeMemoryList, parseMemeCandidates } from '../domain/simMemory.js'
import { mineUserCatchphrases } from '../domain/userStyle.js'
import { boundedTimerDelay, safeSetTimeout, isDuplicateMessageId, sanitizeUntrustedText, safeToolErrorText, shouldSendErrorNotice } from '../domain/safety.js'
import { directGroupAddress, evaluateWakeTrigger, formatWakeReason, hasExplicitGroupSalutation, mergeWakeReason, messageReasonStillPending, pushPendingReason, TIMER_WAKE_REASONS } from '../domain/wakeTrigger.js'
import { resolveSimToolSurface } from '../domain/toolPolicy.js'
import { acknowledgeMessages, expireStaleUnread, isStaleUnread, noteModelSeen, readThroughSeq, STALE_UNREAD_MS } from '../domain/watermark.js'
import { buildWakeSnapshot, compactSimMessage } from '../domain/messageView.js'
import { buildGroupWakeRouting, currentGroupReplies, isAddressedElsewhere, isImplicitGroupContinuation, rememberGroupReply, validateGroupWakeSelection,
  type GroupWakeSelection } from '../domain/groupTurnRouting.js'
import { buildSocialPermissionRequest, readSocialVerdict, type SocialAction } from '../domain/socialPermission.js'
import { computeWaitOutcome, normalizeWaitPlan, type SimWaitPlan } from '../domain/waitGate.js'
import { checkSendAllowance, checkWakeBudget, describeBudgetLimit, isDirectAddressKind, limitNoticeDue, shouldAnnounceBudgetLimit, invalidatePreSleepWaitByParticipation, markPreSleepSatisfied, recordSend, recordWake, recordWakeTokens, resetPreSleepWait, rollBudgetDay, type SendDenial } from '../domain/budget.js'
import { buildCharacterTurnContext, buildSimSystemPrompt, buildWakePrompt, FINISH_CHOICE_GUIDANCE, isSimpleSimulationGreeting, trimAgentHistory } from '../domain/promptBuilder.js'
import { selectDirectedToolSurface } from '../domain/simulationToolSurface.js'
import { prepareEarlierSimulationRead, projectSimulationToolResult, type SimulationActionReceipt } from '../domain/toolContextExcerpt.js'
import { isSilentDeclaration, isWrappedAnnotation, mentionsSilenceVocabulary } from '../domain/silentDeclaration.js'
import { parsePersonProfilePatches, groundPersonProfileCandidate, interestMatchesTitle, type PersonProfile } from '../domain/personProfile.js'
import { isSleeping, activityFactor, sleepinessNote, staleMessageNote, type RhythmWindow } from '../domain/rhythm.js'
import { normalizeLifeThreads, mergeThreadSync, formatLifeThreads, type LifeThread } from '../domain/lifeThread.js'
import { applyMoodUpdate, formatMoodSection, moodSummaryLine, normalizeSimMood, projectMood, type MoodAxis } from '../domain/mood.js'
import { checkHealth, formatAlerts, type HealthAlert } from '../domain/healthSentinel.js'
import { buildChatRequestData } from '../../models/domain/modelGateway.js'
import { excerptContext, modelContextRequest, optionalContext } from '../../models/domain/requestContext.js'
import { safeTruncateUnicode } from '../../models/domain/unicodeText.js'
import { createSimSessionStore, simulationSessionKey, type SimGroupOverrides, type SimSessionStore } from './simSessionStore.js'
import { AgentSimulationModelError, WAKE_GATE_TIMEOUT_MS, wakeGateChecksSources, type AgentSimulationWakeInput, type AgentSimulationWakePhase, type AgentSimulationWakeVerdict } from './agentSimulationModels.js'
import { createInitialPromptStore } from './simInitialPrompt.js'
import { resolveSimulationGroupConfig, seedSimulationOverrides, simulationGroupOverride } from './simulationGroupPolicy.js'
import { decodeSimulationAddressKey, isQqSimulationAddress, qqSimulationAddress, simulationAddressKey } from './simulationAddress.js'
import { createPersonMemoryStore } from '../../memory/infrastructure/personMemoryStore.js'
import { canReadUnattributedMemory, formatPersonMemoryFacts, personMemoryAddress, revokePersonMemorySourceForAccount } from '../../memory/infrastructure/personMemoryContext.js'
import type { AgentSemanticMemoryRecall } from '../../../contracts/semanticMemory.js'
import type { WebEvidenceQuestion, WebEvidenceRecall } from '../../../contracts/webEvidence.js'
import { isPersonMemoryRedacted } from '../../memory/domain/personMemory.js'
import { AbstractTool, type ReportToolFailure, type ToolExecutionFailure, type ToolParameters } from '../../toolSupport/infrastructure/AbstractTool.js'
import { redactInternalStatusLeaks } from '../../conversation/domain/internalStatusLeak.js'
import { sanitizeFinalReplyText, looksLikeToolArguments } from '../../conversation/domain/replySanitizer.js'
import { normalizeDelegatedEntries, formatDelegatedSection } from '../../memory/domain/delegatedMemory.js'
import { createSimTools, simToolsAsFunctions, type SimSendResult, type SimWaitResult, type SimToolContext } from './simTools.js'
import { prepareSimulationToolInput, SIMULATION_TOOL_INPUT_MAX_CHARS } from './simulationToolInput.js'
import type { ToolParameterIssue } from '../../tools/infrastructure/agentToolSchema.js'
import { semanticMemoryFailureCode } from '../../memory/infrastructure/agentSemanticMemory.js'
import { normalizeDeliveryReceipt } from '../../messaging/domain/deliveryReceipt.js'
import { validateAgentToolImage } from '../../image/infrastructure/agentToolImage.js'
import { validateMessageBundle } from '../../messaging/infrastructure/messageBundle.js'
import { validateAgentToolMessage } from '../../messaging/infrastructure/agentToolMessage.js'
import { createSimulationAgentFiles, simulationFileMetadata, type SimulationFileProjection, type SimulationMessageFileSource } from './simulationAgentFiles.js'
import { createSimulationAgentVideo, simulationVideoCount } from './simulationAgentVideo.js'
import { createSimulationVideoCardLedger } from './simulationVideoCardLedger.js'
import { createSimulationReadContext } from './simulationReadContext.js'

export const SIM_RECENT_LIMIT = 60
export const SIM_SWEEP_INTERVAL_MS = 30_000

/** 仅@才回模式下仍放行的唤醒：点名（@/引用）、一次性开场、被点名后的定时延伸（等待超时/回合补发）、管理指令、承诺到期（答应了的事必须兑现）。主动冒泡(proactiveCheck)不放行。 */
const AT_ONLY_WAKE_KINDS = new Set<SimWakeReason['kind']>(['atMention', 'bootstrap', 'timeout', 'replyCheck', 'admin', 'commitment'])
const DIRECT_OR_SCHEDULED_WAKE_KINDS = new Set<SimWakeReason['kind']>(['atMention', 'nameMention', 'admin', 'commitment'])
const FORWARD_READ_ERROR = '无法确认原群消息或转发已不可用'

/**
 * 唤醒预判闸旁路：这些唤醒不经便宜模型预判、直达完整回合——
 * 被@/开场/管理天然高价值；session(活跃档)是管理员明确要的参与；timeout/replyCheck 是已参与回合的收尾延伸。
 */
const WAKE_GATE_BYPASS_KINDS = new Set<SimWakeReason['kind']>([...AT_ONLY_WAKE_KINDS, 'nameMention', 'session', 'characterGoal'])
/** A meme batch that fails this many times in a row is left behind so that later chat is still read. */
const MEME_EXTRACT_MAX_ATTEMPTS = 3
/** Background cognition consolidation may collide with ordinary chat appends; retry quietly a few times before alerting. */
const REFLECTION_SNAPSHOT_MAX_ATTEMPTS = 3
const REFLECTION_SNAPSHOT_RETRY_MS = 10 * 60_000
/** Refusals that tell the model what was wrong with its call; it may still correct the call in a later round. */
const CORRECTABLE_TOOL_REJECTIONS = new Set(['tool_arguments_invalid', 'tool_schema_invalid', 'finish_messages_missing', 'finish_read_range_invalid',
  'finish_reply_reference_invalid', 'finish_social_memory_requires_remember', 'sim_send_join_limit', 'sim_send_follow_up_limit',
  'sim_send_join_reply', 'sim_send_join_mentions', 'sim_send_continuation_reply'])
/** Key names of an unexpected object argument and never its values: enough to tell which shape the model sent. */
function argumentShape(value: unknown): string | undefined {
  const name = (key: string) => key.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 24) || '_'
  if (Array.isArray(value)) return `array_${value.length}_${value.length ? typeof value[0] : 'empty'}`
  if (value === null || typeof value !== 'object') return undefined
  const shape = Object.keys(value).sort().slice(0, 8).map(key => {
    const child = (value as Record<string, unknown>)[key]
    return child !== null && typeof child === 'object' && !Array.isArray(child)
      ? `${name(key)}{${Object.keys(child).sort().slice(0, 6).map(name).join('.')}}` : name(key)
  }).join('.')
  return shape ? shape.slice(0, 119) : 'object'
}

interface NudgeIngressOptions extends MessageActionOptions {
  binding?: AgentBindingSnapshot
  ingressId?: string
}

export interface SimulationRuntimePorts {
  coreCapabilityTool?: CoreCapabilityToolFactory
  diagnostics?: Pick<AgentDiagnostics, 'emit' | 'traceId'> & Partial<Pick<AgentDiagnostics, 'withScope' | 'emitFailure' | 'emitReceipt'>>
  /** Start a scope after resolving the actual wake owner; timers must not inherit an unrelated ingress. */
  withDiagnosticScope?<T>(scope: AgentDiagnosticScope, operation: string, run: () => Promise<T>): Promise<T>
  /** Optional trusted last-resort text when every explanation model is unavailable. */
  failureNoticeFallback?: string
  redis: Parameters<typeof createSimSessionStore>[0]['redis']
  logger: { info(message: string): void; warn(message: string, error?: unknown): void; error(message: string, error?: unknown): void }
  /** 每次调用重读（config 热更新即时生效） */
  getSection(): SimulationSection
  /** 解码后的宿主执行配置（YTapi 的 config 参数） */
  getExecutionConfig(): unknown
  /** 当前 bot 身份（多号时以事件的 self_id 为准） */
  getSelf(selfIdHint?: string | number, account?: PlatformAccountRef): { id: string; name: string; userId?: string }
  isAccountReady?(account: PlatformAccountRef): boolean
  /** Share one host configuration observation only within a pure synchronous check. */
  observeCurrent?(check: () => boolean): boolean
  /** Scope a turn to the current privacy state through its final synchronous transport guard. */
  beginMemoryTurn?(binding: AgentBindingSnapshot): Promise<{ isCurrent(): boolean; release(): void; signal: AbortSignal }>
  readCognition?(target: ConversationAddress, query: string, guard: CognitionGuard): Promise<CognitionRecall | undefined>
  projectCognition?(input: CognitionTurnProjection, guard: CognitionGuard): Promise<void>
  consolidateCognition?(binding: AgentBindingSnapshot, guard: CognitionGuard, model: CognitionConsolidator): Promise<void>
  isMemoryInputAvailable?(account: PlatformAccountRef): boolean
  YTapi(requestData: ChatRequestData, config: unknown, signal?: AbortSignal, isCurrent?: ExecutionOptions['isCurrent'], ensureCurrent?: ExecutionOptions['ensureCurrent']): Promise<ChatResponse>
  /** Dynamic host credential fence before model content or tool arguments enter retained history. */
  allowsToolInput?(input: string): boolean
  /** Isolated, abortable model path for private reflection; absent means no background model calls. */
  reflectCharacter?(requestData: ChatRequestData, config: unknown, signal: AbortSignal, isCurrent?: ExecutionOptions['isCurrent'], ensureCurrent?: ExecutionOptions['ensureCurrent']): Promise<ChatResponse>
  /** Bounded semantic review. Production wires this to an abortable, tool-free model call. */
  reviewCharacter?(requestData: ChatRequestData, config: unknown, signal: AbortSignal, isCurrent?: ExecutionOptions['isCurrent'], ensureCurrent?: ExecutionOptions['ensureCurrent']): Promise<ChatResponse>
  /** Tool-free classification of the triggering message for deferred social actions. */
  judgeSocialPermission?(requestData: ChatRequestData, config: unknown, signal: AbortSignal, isCurrent?: ExecutionOptions['isCurrent'], ensureCurrent?: ExecutionOptions['ensureCurrent']): Promise<ChatResponse>
  fetchCharacterFeed?(url: string, kind: 'rss' | 'github'): Promise<CharacterFeedItem[]>
  runCharacterWorker?(task: CharacterWorkerTask, scope: CharacterScope, signal: AbortSignal): Promise<CharacterWorkerResult>
  characterWorkerAvailable?(): boolean
  /** Core metadata resolver; the runtime retains turn, binding and send ownership. */
  resolveVideoCard?(input: { readonly query?: string; readonly url?: string }, target: ConversationAddress, context: AgentMediaResourceContext): Promise<AgentVideoCard>
  /** Legacy QQ compatibility resolver; configured Core hosts use resolveVideoCard. */
  resolveBilibiliCard?(input: { query?: string; url?: string }): Promise<{ ok: boolean; error?: string; title?: string; cardJson?: string }>
  /** 视觉侧模型把图片转成文字描述（主模型纯文本时 simGetMessageImages 的看图走这里）；返回 null/空 表示描述不可用 */
  describeImages?(images: readonly MessageImage[], context: { groupId: string; label: string; isCurrent?: () => boolean; signal?: AbortSignal }): Promise<string | null>
  messageActions?: MessageActionPort
  /** Checks which platform accounts this host can execute for. The default host accepts QQ groups. */
  handlesTarget?(target: ConversationAddress): boolean
  /** Mode selection may suppress execution while this host still owns recall and storage. */
  allowsSimulation?(target: ConversationAddress): boolean
  unifiedGroupChat?: boolean
  migratedGroupToolNames?(target: ConversationAddress): readonly string[] | undefined
  /** Temporary host permission; does not alter the user's simulation configuration. */
  allowsConversationAI?(target: ConversationAddress): boolean
  /** Process hosts acknowledge a durable inbox entry after this runtime records its wake. */
  durableIngress?: boolean
  readHealthStyleMemory?(): Promise<unknown>
  /** Compatibility transport for native segments emitted by existing QQ tools and cards. */
  sendGroupMessage?(groupId: string, segments: unknown[], selfId?: string, options?: SimSendOptions): Promise<SimTransportReceipt>
  getPersona(groupId: string, selfId: string, target?: ConversationAddress): { personaId?: string; persona: PersonaText; systemContent: string; personaGuard?: PersonaGuardConfig; binding?: AgentBindingSnapshot; aliases?: readonly string[] }
  readQuotedMessage?(target: ConversationAddress, messageId: string, guard: MessageActionOptions): Promise<IncomingMessage | undefined>
  supportsForwardRead?(target: ConversationAddress): boolean
  readForward?(target: ConversationAddress, source: ForwardReference, guard: MessageActionOptions): Promise<ForwardContent | undefined>
  supportsMessageImages?(target: ConversationAddress): boolean
  readMessageImages?(target: ConversationAddress, source: { messageId: string; quotedMessageId?: string }, guard: MessageImageReadOptions): Promise<readonly MessageImage[] | undefined>
  readMessageFile?(target: ConversationAddress, source: { messageId: string; quotedMessageId?: string }, fileIndex: number, guard: MessageFileReadOptions): Promise<AgentFileBytes | undefined>
  readMessageVideo?(target: ConversationAddress, messageId: string, guard: MessageVideoReadOptions): Promise<AgentMessageVideo | undefined>
  listConversationFiles?(target: ConversationAddress, guard: FileReadGuard): Promise<ConversationFileCatalog | undefined>
  readConversationFile?(target: ConversationAddress, entry: ConversationFileEntry, guard: ConversationFileReadOptions): Promise<AgentFileBytes | undefined>
  readPublicFile?(url: string, guard: FileReadGuard): Promise<AgentFileBytes>
  isMessageRecalled?(target: ConversationAddress, messageId: string): Promise<boolean>
  recalledMessageIds?(target: ConversationAddress, messageIds: readonly string[], signal: AbortSignal): Promise<ReadonlySet<string>>
  /** 仿真回合额外放通的既有工具（toolPolicy 解析出的实际放通名清单；从 localToolRegistry 取实例） */
  getExtraTools?(names: string[]): import('../../toolSupport/infrastructure/AbstractTool.js').AbstractTool[]
  isToolEnabled?(name: string, target: ConversationAddress): boolean
  /** Only hosts whose registry uses the neutral AgentTool contract may opt in. */
  extraToolsPlatformNeutral?: boolean
  isExtraToolAutonomous?(name: string): boolean
  /** Explicit tools that use platform bindings in place of a native QQ event. */
  getBoundTools?(target: ConversationAddress): AbstractTool[]
  /** 注册表工具名清单（toolPolicy open 模式的默认能力面）；缺省时安全回落 legacy 白名单行为 */
  listRegistryToolNames?(): { builtIn: string[]; all: string[] }
  /** 本群近期主线摘要（中期记忆）；无则空串 */
  getGroupDigest?(groupId: string, options?: { after?: number }): string
  /** 近两天情节记忆文本（"这两天聊过/做过什么"）；无则空串 */
  getRecentEpisodesText?(groupId: string, options?: { after?: number; viewer?: PersonaScope }): string
  readConversationMemory?(target: ConversationAddress, viewer: PersonaScope, isCurrent?: () => boolean): Promise<{ digest: string; episodes: string }>
  readTopicContext?(binding: AgentBindingSnapshot, authorId: string, messageId: string, text: string, existing: readonly string[], isCurrent: () => boolean,
    signal?: AbortSignal): Promise<ConversationTopicRecall | undefined>
  webEvidenceEnabled?(target: ConversationAddress): boolean
  readWebEvidence?(binding: AgentBindingSnapshot, question: WebEvidenceQuestion, isCurrent: () => boolean, signal?: AbortSignal): Promise<WebEvidenceRecall | undefined>
  readGroupMemory?(target: ConversationAddress, viewer: PersonaScope, sourceId: string | undefined, isCurrent: () => boolean): Promise<string>
  isGroupMemoryCurrent?(target: ConversationAddress, expected: string, includeWorkflows: boolean, isCurrent: () => boolean): Promise<boolean>
  recordGroupReply?(target: ConversationAddress, isCurrent: () => boolean): Promise<void>
  /** 委托记忆（群友托付记的事，原文锚定）；无/失败=空数组，绝不阻塞唤醒 */
  loadDelegatedMemories?(scope: string | AgentConversationScope): Promise<unknown[]> | unknown[]
  /** 长程语义召回（更早的相关聊天片段，来自语义记忆混合检索）；无/超时/失败=空串，绝不阻塞唤醒 */
  getSemanticRecall?(groupId: string, query: string, options: { botId: string; personaId: string; filterSource: ((source: PersonMemorySource, text: string) => Promise<boolean>) & { refresh(): void } }): Promise<string>
  /** Scoped Core retrieval; the address is host evidence, never a model argument. */
  readSemanticMemory?(target: ConversationAddress, query: string, isCurrent: () => boolean, signal?: AbortSignal, excludeMessageIds?: readonly string[]): Promise<AgentSemanticMemoryRecall | undefined>
  readHistory?(target: ConversationAddress, input: Record<string, unknown>, source: AgentHistoryRequestSource, isCurrent: () => boolean, signal?: AbortSignal): Promise<AgentHistoryRecall>
  /** 说话风格参考（群级表达学习 + 全局表达学习的注入文本）；无则空串 */
  getStyleDigest?(groupId: string): Promise<string> | string
  /** 读归档消息（按人挖口头禅的数据源）：近 N 天该群消息（userId+text） */
  readArchiveMessages?(groupId: string, days: number): Promise<{ userId: string; text: string }[]>
  /** Core history originals, scoped to the current binding and revocable after the read. */
  readUserStyleSources?(target: ConversationAddress, days: number, isCurrent: () => boolean, signal: AbortSignal): Promise<{
    messages: { userId: string; text: string }[]; isCurrent(): Promise<boolean>
  }>
  /** P0 反污染：风格学习要跳过的机器人 QQ（pluginSettings.botUserIds + 自家账号） */
  getStyleBotUserIds?(): string[]
  /** 戳群成员（B2：回应拍一拍/主动逗熟人） */
  pokeMember?(groupId: string, userId: string, selfId?: string): Promise<{ ok: boolean; error?: string }>
  /** Trusted scoped Core workflow; no native platform arguments or message IDs are fabricated. */
  performInteractions?(input: { target: ConversationAddress; binding: AgentBindingSnapshot; identity: string; plan: AgentInteractionPlan;
    source?: { messageId: string; author: PlatformUserRef; occurredAt: number; text: string };
    signal: AbortSignal; isCurrent(): boolean; ensureCurrent(): Promise<void> }): Promise<AgentInteractionResult>
  supportsInteractions?(target: ConversationAddress): boolean
  supportsMessageRecall?(target: ConversationAddress): boolean
  supportsGroupManagement?(target: ConversationAddress): boolean
  /** Explicit current capability for QQ extension tools; absence denies the neutral extension surface. */
  supportsQqAction?(target: ConversationAddress, toolName: string): boolean
  executeQzone?(operation: AgentQzoneOperation, context: AgentToolContext): Promise<AgentQzoneResult>
  /** Core resolves the conversational target here. Legacy hosts may continue when the judge is unavailable. */
  wakeGateJudge?(input: AgentSimulationWakeInput, isCurrent?: ExecutionOptions['isCurrent'],
    context?: PersonProfileExtractionContext, onPhase?: (phase: AgentSimulationWakePhase, httpStatus?: number) => void): Promise<AgentSimulationWakeVerdict | null>
  /** QQ空间互动：看指定成员的最近说说 / 点赞 / 评论（凭据由装配层处理；内容已在上层脱敏） */
  qzoneInteract?(input: { action: 'visit' | 'like' | 'comment'; userId?: string; tid?: string; text?: string }, target: ConversationAddress, options?: SimSendOptions): Promise<{ ok: boolean; error?: string; feeds?: { tid: string; time: string; text: string; likes: number }[] }>
  /** 人物核心档案提取（侧路小模型）：近期消息 → 跨群身份级事实补丁 */
  personProfileExtract?: PersonProfileExtractor
  /** 生活线真实数据源：resolve 按 kind 用真实搜索定位（找不到返回 error，拒绝编造）；sync 拉取真实更新 */
  lifeThreadResolve?(input: { title: string }): Promise<{ ok: true; sourceId: string; title: string; episode?: number } | { ok: false; error: string }>
  lifeThreadSync?(input: { sourceId: string; title: string; lastEpisode?: number }): Promise<{ newNotes: string[]; episode?: number } | { error: string }>
  /** Independent fixed-source provider; the complete binding is retained through persistence. */
  lifeThreadProvider?: AgentLifeThreadProvider
  isLifeThreadsCurrent?(): boolean
  /** Trusted visible-message bytes, never a model-selected URL or legacy event. */
  collectMessageSticker?(image: MessageImage, context: AgentLocalEmojiCollectionContext): Promise<{ ok: boolean; error?: string }>
  isLocalEmojiCurrent?(): boolean
  /** 群成员列表（B3）：[{userId, nick}] */
  getGroupMembers?(groupId: string, selfId?: string): Promise<{ userId: string; nick: string }[]>
  readGroupMembers?(target: ConversationAddress, signal: AbortSignal, isCurrent: () => boolean): Promise<ConversationMembersSnapshot | undefined>
  /** 合并转发内容（B4）：逐条正文 + 图片 URL 列表（按 [图片#N] 编号）+ 内嵌转发 id 列表（可递归展开） */
  getForwardContent?(forwardId: string, selfId?: string, options?: MessageActionOptions): Promise<{ lines: string[]; error?: string; total?: number; truncated?: boolean; nestedForwardIds?: string[]; imageUrls?: string[] }>
  /** 精选收藏表情（B6）：把消息附图收进表情包库（走完整 VLM 审核打标管线） */
  collectStickerImage?(groupId: string, url: string): Promise<{ ok: boolean; error?: string }>
  /** 仿真回合结束补记情节（仿真群不走主链路，情节记忆会断档） */
  recordEpisode?(input: { groupId: string; userId?: string; userName?: string; summary: string; reply: string; source?: PersonaScope;
    binding?: AgentBindingSnapshot; at?: number; messageIds?: string[]; replyIds?: string[]; isCurrent?: () => boolean }): void | Promise<void>
  /** 本群专属梗提取（侧路小模型，返回原始模型文本；runtime 负责容错解析） */
  memeExtract?(messages: { name: string; text: string }[], isCurrent?: () => boolean, context?: PersonProfileExtractionContext,
    onPhase?: (phase: AgentSimulationWakePhase) => void, repairField?: string): Promise<string>
  /** 令牌账本：仿真回合/梗提取的归组记录 */
  recordTokens?(input: { scope: string; stage: string; model?: string; usage?: unknown; ms?: number }): void
  /** 只读观察实际工具协议回复；返回值不参与执行，观察失败不影响业务。 */
  recordToolResult?(result: SimToolResultObservation): void
  /** 当日该群花费（元，读令牌账本；预算闸用） */
  getTodaySpendCny?(scope: string): number
  /** 仿真回合表情冷却（毫秒；读 emojiSystem.postSendCooldownMs） */
  getEmojiCooldownMs?(): number
  /** 下载图片为 base64（simGetMessageImages 用；SSRF/大小限制由实现负责） */
  fetchImageBase64?(url: string, options?: MessageActionOptions): Promise<{ mime: string; base64: string; error?: undefined } | { mime?: undefined; base64?: undefined; error: string }>
  now?(): number
  random?(): number
}

export interface SimulationRuntime {
  /** Serialized administration leases follow store queues through each real Redis call. */
  runAdministration<T>(guard: SimulationAdministrationGuard, operation: () => Promise<T>): Promise<T>
  ingest(message: IncomingMessage, options?: MessageActionOptions): Promise<boolean>
  ingestNudge(event: PlatformNudgeEvent, options?: NudgeIngressOptions): Promise<boolean>
  start(): Promise<void>
  stop(): void
  drain(): Promise<void>
  sweepOnce(): Promise<void>
  /** Revoke current work and timers synchronously without changing simulation settings. */
  invalidateConversation(target: ConversationAddress): void
  enableGroup(groupId: string): Promise<string>
  disableGroup(groupId: string): Promise<string>
  /** 按群回复模式：atOnly=仅被@才回（消息照常入库），auto=自主，active=自主·活跃（持续活动按节奏主动跟进）；缺省=query 查询 */
  setGroupReplyMode(groupId: string, mode?: 'atOnly' | 'auto' | 'active' | 'query'): Promise<string>
  groupStatus(groupId: string): Promise<string>
  resetGroup(groupId: string): Promise<string>
  listMemories(groupId: string): Promise<string>
  listAffinity(groupId: string, askerId?: string): Promise<string>
  ingestPoke(e: { group_id?: string | number; user_id?: string | number; self_id?: string | number; target_id?: string | number }, target?: ConversationAddress): Promise<boolean>
  /** A3 撤回处理：从 unread/recent 里移除已撤回的消息 */
  handleRecall(e: { group_id?: string | number; message_id?: string | number }, target?: ConversationAddress): Promise<boolean>
  conversationKey(target: ConversationAddress): Promise<string | null>
  /** 承诺账本查询口：该群当前是否仿真生效（commitmentTool 创建 agent 类承诺前的闸） */
  isGroupActive(groupId: string): boolean
  isConversationActive(target: ConversationAddress): Promise<boolean>
  canInitiateGroupChat(target: ConversationAddress, checkAvailability?: boolean): Promise<boolean>
  personalGroupActivity(target: ConversationAddress): Promise<'recent' | 'earlier' | 'empty' | undefined>
  readPersonalWorkContext(binding: AgentBindingSnapshot, isCurrent: () => boolean, allowsText: (value: string) => boolean): Promise<{
    messages: readonly { messageId: string; authorId: string; name: string; at: number; text: string }[]
    isCurrent(): Promise<boolean>
  } | undefined>
  groupTextBudget(target: ConversationAddress, at: number): Promise<{
    maxTurns: number; dailyCostCny: number; minGapMs: number; carriedTurns: number; todayCostCny: number
  }>
  /** 承诺账本兑现口：agent 类承诺到期唤醒仿真回合（timer 类 1s 直醒；群未生效则忽略） */
  wakeForCommitment(groupId: string, detail: string, options?: CommitmentRunOptions, target?: ConversationAddress): Promise<CommitmentRunResult>
  /** 控制台总览：全部生效群的状态列表 */
  overview(groupIds?: readonly string[]): Promise<Record<string, unknown>>
  describeGroup(groupId: string): Promise<Record<string, unknown>>
  controlCharacter(groupId: string, action: 'pause' | 'resume' | 'cancel-goal' | 'pause-goal' | 'resume-goal' | 'delete-memory', id?: string): Promise<string>
  controlActivity(groupId: string, action: CharacterActivityOperation, id?: string, payload?: Record<string, unknown>): Promise<string>
  getInitialPrompt(groupId: string): Promise<string>
  setInitialPrompt(groupId: string, text: string): Promise<string>
  /** 控制台：设置/清除按群每日金额上限（-1=不限，0=清除回落，>0=上限） */
  setGroupBudget(groupId: string, cap: number): Promise<string>
  /** 控制台：设置/清除按群每日回合上限（-1=不限，0=清除回落，>0=上限） */
  setGroupTurnsCap(groupId: string, cap: number): Promise<string>
  /** 控制台：设置/清除全局默认每日金额上限（cny<=0 清除，回落 yaml） */
  setDefaultBudget(cny: number): Promise<string>
  /** 控制台「人物记忆」：列出/删除跨群人物档案（透明化与被遗忘权） */
  listPersonProfiles(): Promise<{ userId: string; name?: string; interests: string[]; taboos: string[]; traits?: string[]; facts?: string[]; globalAffinity?: number; updatedAt?: number }[]>
  deletePersonProfile(userId: string): Promise<boolean>
  deletePersonProfileField(userId: string, field: string, value?: string): Promise<unknown>
  /** 控制台「作息与生活」页：总览 + 修改作息 */
  lifeOverview(groupIds?: readonly string[]): Promise<{ rhythm: { sleepFrom: number; sleepTo: number; setBy?: string }; threads: unknown[]; now: { hour: number; sleeping: boolean } }>
  setLifeRhythm(from: number, to: number, groupIds?: readonly string[]): Promise<string>
  /** 控制台：健康哨兵告警列表 */
  getHealthAlerts(): Promise<{ alerts: unknown[]; checkedAt: number }>
}

interface SimSendOptions extends MessageActionOptions {
  binding?: AgentBindingSnapshot
}

interface SimTransportReceipt {
  ok: boolean
  error?: string
  messageId?: string | number
  unknown?: boolean
}

interface SimulationToolObservation { failureReported?: boolean; round?: number; receipt?: SimulationActionReceipt; executionFailure?: ToolExecutionFailure }

class CharacterBackgroundRevokedError extends Error {}

interface PendingWake { timer: ReturnType<typeof setTimeout>; reason: SimWakeReason; bindingToken: string | undefined }
interface CommitmentExecution {
  options: CommitmentRunOptions
  result: CommitmentRunResult
  started: boolean
  finalized: boolean
}

function sleep(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, boundedTimerDelay(ms))) }

class SimulationSourceRevokedError extends Error {}

function awaitSideModel<T>(start: () => Promise<T>, signal: AbortSignal, isCurrent: () => boolean): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false, poll: ReturnType<typeof setInterval> | undefined
    const cleanup = () => { if (poll) clearInterval(poll); signal.removeEventListener('abort', cancel) }
    const fail = (error: unknown) => { if (settled) return; settled = true; cleanup(); reject(error) }
    const cancel = () => fail(new Error('侧路处理已取消'))
    signal.addEventListener('abort', cancel, { once: true })
    poll = setInterval(() => { try { if (!isCurrent()) cancel() } catch { cancel() } }, 25)
    poll.unref?.()
    try { if (signal.aborted || !isCurrent()) { cancel(); return } } catch { cancel(); return }
    Promise.resolve().then(() => { signal.throwIfAborted(); if (!isCurrent()) throw new Error('侧路处理已取消'); return start() })
      .then(value => { if (settled) return; settled = true; cleanup(); resolve(value) }, fail)
  })
}
function record(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
function safeText(resolve: () => string | undefined): string {
  try { return String(resolve() || '') } catch { return '' }
}

/** 额外工具 e.reply 的负载归一：字符串→文本段；单个段对象/段数组原样透传。 */
function normalizeReplyPayload(payload: unknown): unknown[] {
  if (typeof payload === 'string') return [{ type: 'text', data: { text: payload } }]
  if (Array.isArray(payload)) return payload.map(segment => typeof segment === 'string' ? { type: 'text', data: { text: segment } } : segment)
  if (payload && typeof payload === 'object' && typeof (payload as { type?: unknown }).type === 'string') return [payload]
  return [{ type: 'text', data: { text: String(payload ?? '') } }]
}

export function createSimulationRuntime(ports: SimulationRuntimePorts): SimulationRuntime {
  const { logger } = ports
  const administration = createSimulationAdministration(ports.redis)
  // Every store created below, including dynamic character scopes, shares this guarded adapter.
  ports = { ...ports, redis: administration.redis }
  const now = ports.now ?? Date.now
  const random = ports.random ?? Math.random
  const storePorts = { redis: ports.redis, logger, now, ...(ports.diagnostics ? { diagnostics: ports.diagnostics } : {}) }
  const store: SimSessionStore = createSimSessionStore(storePorts)
  const lifeThreads = ports.lifeThreadProvider ? createAgentLifeThreadRuntime(ports.lifeThreadProvider, now) : undefined
  const videoCardLedger = createSimulationVideoCardLedger(ports.redis, now)
  const initialPromptStore = ports.durableIngress ? createInitialPromptStore(ports.redis) : undefined
  const personMemory = createPersonMemoryStore({ redis: ports.redis, now })
  const workspaceFor = (scope: CharacterScope) => createCharacterWorkspace({ redis: ports.redis, scope, now })
  const retainEvidenceRefs = async (scope: CharacterScope) => (await workspaceFor(scope).list()).flatMap(work => work.versions.flatMap(version => version.evidenceRefs))
  const characters = createCharacterStore({ redis: ports.redis, now, retainEvidenceRefs })
  const subscriptionsFor = (scope: CharacterScope) => createCharacterSubscriptions({ redis: ports.redis, scope, now, ...(ports.fetchCharacterFeed ? { fetchFeed: ports.fetchCharacterFeed } : {}) })
  const sharedFor = (scope: CharacterScope) => createCharacterSharedSelf({ redis: ports.redis, scope, now })
  const reflectionFor = (scope: CharacterScope) => createCharacterReflection({ redis: ports.redis, scope, now, retainEvidenceRefs })
  const background = new Set<string>()
  const backgroundControllers = new Set<AbortController>()
  const backgroundByGroup = new Map<string, AbortController>()
  const activity = createAgentConversationActivity()
  const groupTargets = new Map<string, ConversationAddress>()
  const recoveredCharacters = new Set<string>()
  let stopped = false

  function targetFor(groupId: string, botId: string): ConversationAddress {
    const target = decodeSimulationAddressKey(groupId) ?? qqSimulationAddress(groupId, botId)
    groupTargets.set(groupId, target)
    return target
  }

  function allowsConversationAI(target: ConversationAddress): boolean {
    try { return ports.allowsConversationAI?.(target) !== false && ports.allowsSimulation?.(target) !== false }
    catch { return false }
  }

  function handlesTarget(target: ConversationAddress): boolean {
    const qq = isQqSimulationAddress(target)
    return (qq || !!ports.messageActions) && (ports.handlesTarget?.(target) ?? qq)
  }

  function personaFor(target: ConversationAddress): ReturnType<SimulationRuntimePorts['getPersona']> {
    if (!handlesTarget(target)) throw new Error('仿真会话不属于当前宿主')
    const resolved = ports.getPersona(target.id, target.account.id, target)
    if (resolved.binding && conversationAddressKey(resolved.binding.target) !== conversationAddressKey(target)) {
      throw new Error('仿真角色绑定与会话地址不一致')
    }
    if (resolved.binding?.source === 'configured') return { ...resolved, personaId: agentPersonaScopeId(resolved.binding.agentId) }
    if (!isQqSimulationAddress(target)) throw new Error('仿真会话需要显式角色绑定')
    return resolved
  }

  function selfFor(target: ConversationAddress): ReturnType<SimulationRuntimePorts['getSelf']> {
    return ports.getSelf(target.account.id, target.account)
  }

  function characterScopeFor(target: ConversationAddress, personaId: string): CharacterScope {
    const { botId, scene } = personMemoryAddress(target)
    return { botId, personaId, groupId: scene.id }
  }

  function displayConversation(groupId: string): string {
    const target = decodeSimulationAddressKey(groupId)
    return target ? `${target.id}（${target.account.platform}/${target.account.namespace} ${target.account.id}）` : groupId
  }

  function scopeFor(groupId: string, botId = ports.getSelf().id): CharacterScope {
    const target = targetFor(groupId, botId)
    return characterScopeFor(target, personaFor(target).personaId || 'default')
  }
  // A console process may have no adapter identity, or an unrelated default bot.
  // Only an actual session binding establishes ownership of character data.
  function boundScopeFor(groupId: string, botId?: string): CharacterScope | null {
    if (!botId) return null
    const target = targetFor(groupId, botId)
    return target.account.id === botId && handlesTarget(target) ? scopeFor(groupId, botId) : null
  }
  function scopedStore(scope: CharacterScope, binding?: AgentBindingSnapshot): SimSessionStore {
    return createSimSessionStore({ ...storePorts, characterScope: scope,
      ...(binding?.source === 'configured' ? { memoryScope: binding } : {}),
    })
  }
  async function withLifeThreads<T>(groupId: string, target: ConversationAddress, binding: AgentBindingSnapshot, signal: AbortSignal | undefined,
    outerCurrent: () => boolean, outerEnsure: () => Promise<void>, operation: (store: SimSessionStore, context: AgentLifeThreadContext) => Promise<T>): Promise<T> {
    const lifetime = new AbortController(), token = agentBindingToken(binding)
    const scope = characterScopeFor(target, agentPersonaScopeId(binding.agentId))
    const current = () => {
      try { return !stopped && !lifetime.signal.aborted && !signal?.aborted && outerCurrent() &&
        runtimeConfig().enabled && groupActive(runtimeConfig(), groupId) && runtimeConfig(groupId).lifeThreads.enabled &&
        ports.isToolEnabled?.('simLifeThread', target) !== false && ports.isLifeThreadsCurrent?.() !== false && ports.isMemoryInputAvailable?.(target.account) !== false &&
        allowsConversationAI(target) && agentBindingToken(personaFor(target).binding!) === token }
      catch { return false }
    }
    const combined = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])])
    let memory: Awaited<ReturnType<NonNullable<SimulationRuntimePorts['beginMemoryTurn']>>> | undefined
    const authorized = () => !combined.aborted && current() && memory?.isCurrent() !== false
    const check = () => {
      if ((ports.observeCurrent ? ports.observeCurrent(authorized) : authorized()) !== true) throw new Error('生活线所属角色或权限已改变')
    }
    const ensure = async () => {
      check(); await outerEnsure(); check()
      if ((await characters.load(scope)).paused) throw new Error('生活线所属角色已暂停')
      check()
    }
    try {
      check()
      memory = await ports.beginMemoryTurn?.(binding); check()
      const context: AgentLifeThreadContext = { binding, signal: memory ? AbortSignal.any([combined, memory.signal]) : combined,
        isCurrent: () => { try { check(); return true } catch { return false } }, ensureCurrent: ensure }
      return await awaitSideModel(() => administration.run({ signal: context.signal, isCurrent: context.isCurrent,
        ensureCurrent: check, beforeWrite: ensure }, () => operation(scopedStore(scope, binding), context)), context.signal, context.isCurrent)
    } finally { lifetime.abort(); memory?.release() }
  }
  async function sceneMemories(groupId: string, at = now()): Promise<SimMemoryEntry[]> {
    const state = liveStates.get(groupId) ?? await store.load(groupId)
    const botId = state.botId
    if (!botId) return normalizeMemoryList(await store.loadMemories(groupId), at)
    const target = targetFor(groupId, botId)
    const resolved = personaFor(target)
    const scope = characterScopeFor(target, resolved.personaId || 'default')
    return normalizeMemoryList(await scopedStore(scope, resolved.binding).loadMemories(groupId), at, isQqSimulationAddress(target) ? undefined : isSimulationUserId)
  }
  async function redactSceneMessages(scope: CharacterScope, messages: SimMessage[], signal?: AbortSignal): Promise<SimMessage[]> {
    const scene = { kind: 'group' as const, id: scope.groupId }
    const [sceneState, batch] = await Promise.all([
      personMemory.getSceneRedactions({ identity: scope, scene }),
      signal && messages.length ? personMemory.getRedactionsBatch?.(scope, messages.map(message => message.userId), signal) : undefined,
    ])
    const cutoff = sceneState.invalidatedAt
    const snapshots = new Map<string, Awaited<ReturnType<typeof personMemory.getRedactions>>>()
    const readRedactions = async (subjectId: string) => {
      let snapshot = batch?.get(subjectId) ?? snapshots.get(subjectId)
      if (!snapshot) { snapshot = await personMemory.getRedactions({ identity: scope, subjectId }); snapshots.set(subjectId, snapshot) }
      return snapshot
    }
    const out: SimMessage[] = []
    for (const message of messages) {
      const excerpt = message.text || (message.forwardId ? '[合并转发]' : message.imageCount > 0 ? '[图片]' : message.videoCount ? '[视频]' : message.files?.length ? '[文件]' : message.quoteSource?.video ? '[引用视频]' : '')
      const source = { scene, authorId: message.userId, messageId: String(message.messageId || `sim:${message.at}:${message.seq}`), at: message.at, excerpt }
      if (isPersonMemoryRedacted(source, message.text, await readRedactions(message.userId))) continue
      let filtered = message
      if (message.quoteSource) {
        if (message.quoteSource.invalidatedAt !== cutoff) filtered = withoutResolvedQuote(message)
      } else if (cutoff > 0 && (message.quoteText || message.quoteImageUrls)) {
        // Legacy quote snapshots lack provenance for their content.
        filtered = { ...message }
        delete filtered.quoteText; delete filtered.quoteImageUrls
      }
      if (cutoff > 0 && message.at <= cutoff && filtered.forwardId) {
        filtered = { ...filtered }
        delete filtered.forwardId
      }
      out.push(filtered)
    }
    return out
  }

  async function sideModelSourcesCurrent(scope: CharacterScope, target: ConversationAddress, sources: SimMessage[], isCurrent: () => boolean,
    signal?: AbortSignal, triggerIds: readonly string[] = []): Promise<boolean> {
    if (!isCurrent()) return false
    const ids = [...new Set([...triggerIds, ...sources.flatMap(source => source.messageId ? [String(source.messageId)] : [])])]
    const [allowed, recalled] = await Promise.all([
      redactSceneMessages(scope, sources, signal),
      signal && ports.recalledMessageIds ? ports.recalledMessageIds(target, ids, signal).then(rows => rows.size > 0)
        : Promise.all(ids.map(id => ports.isMessageRecalled?.(target, id))).then(rows => rows.some(Boolean)),
    ])
    return allowed.length === sources.length && !recalled && isCurrent()
  }

  function withoutResolvedQuote(message: SimMessage): SimMessage {
    const filtered = { ...message, quoteToSelf: false }
    delete filtered.quoteAuthor; delete filtered.quoteText; delete filtered.quoteImageUrls
    delete filtered.quoteSource
    delete filtered.replyMessageId
    delete filtered.replyToUserId
    return filtered
  }

  const needsQuoteForWake = (message?: SimMessage) => Boolean((message?.quoteSource || message?.replyMessageId) && message?.quoteToSelf && !message.atSelf)
  async function revokeSharedDerived(groupId: string, scope: CharacterScope): Promise<void> {
    const active = new Set((await sharedFor(scope).projection()).map(entry => entry.id))
    const source = await characters.load(scope)
    const revoked = source.memories.filter(memory => memory.sharedSources?.some(id => !active.has(id)))
    const goals = source.goals.filter(goal => ['active','waiting','paused'].includes(goal.status) && goal.sharedSources?.some(id => !active.has(id)))
    if (revoked.length || goals.length) {
      await store.invalidateActivity(groupId)
      await characters.update(scope, current => {
        let next = current
        for (const memory of revoked) if (next.memories.some(item => item.id === memory.id)) next = deleteCharacterMemory(next, memory.id, now())
        for (const goal of goals) if (next.goals.some(item => item.id === goal.id && ['active','waiting','paused'].includes(item.status))) next = transitionCharacterGoal(next, goal.id, 'abandoned', { now: now(), lastOutcome: '共享自我来源已撤销，停止派生目标' })
        return next
      })
      await store.invalidateActivity(groupId)
      const live = liveStates.get(groupId)
      if (live) {
        administration.ensureCurrent()
        live.agentHistory = []
        await store.save(groupId, live)
      }
    }
    await workspaceFor(scope).pruneShared([...active])
  }
  async function recoverCharacter(scope: CharacterScope): Promise<void> {
    const key = JSON.stringify(scope)
    if (recoveredCharacters.has(key)) return
    const at = now()
    await characters.maintain(scope, current => recoverInterruptedCharacter(current, at))
    recoveredCharacters.add(key)
  }

  function safeNumber(resolve: () => number | undefined): number {
    try { return Number(resolve() || 0) || 0 } catch { return 0 }
  }

  function parseSimImages(resultText: string, max = 2): { mime: string; base64: string }[] {
    try {
      const parsed = JSON.parse(resultText) as { images?: { mime?: string; base64?: string }[] }
      return (parsed?.images || []).filter((image): image is { mime: string; base64: string } => Boolean(image?.mime && image?.base64)).slice(0, Math.max(1, max))
    } catch { return [] }
  }

  const diagnose = (event: Parameters<AgentDiagnostics['emit']>[0], fallback?: () => void, causeReceipt?: ToolExecutionFailure) => {
    try {
      if (causeReceipt && ports.diagnostics?.emitReceipt) ports.diagnostics.emitReceipt(event, causeReceipt)
      else if (ports.diagnostics) ports.diagnostics.emit(event)
      else fallback?.()
    } catch { /* Diagnostics never affect execution. */ }
  }
  function modelResponseFailure(response: ChatResponse): string | undefined {
    if (response.error) return 'returned_error'
    const message = record(response.choices?.[0]?.message), calls = message.tool_calls
    const namedCall = (call: unknown) => {
      const fn = record(record(call).function)
      return typeof fn.name === 'string' && fn.name.length > 0
    }
    if (calls !== undefined && (!Array.isArray(calls) || calls.some(call => !namedCall(call)))) return 'malformed_tool_calls'
    return typeof message.content === 'string' && message.content.trim() || Array.isArray(calls) && calls.length ? undefined : 'empty_response'
  }
  async function invokeSimModel(request: ChatRequestData, config: unknown, signal?: AbortSignal, isCurrent?: ExecutionOptions['isCurrent'],
    ensureCurrent?: ExecutionOptions['ensureCurrent'], compaction?: Pick<AgentDiagnosticDetails, 'compactedToolResults' | 'savedToolResultBytes'>): Promise<ChatResponse> {
    signal?.throwIfAborted()
    if (isCurrent?.() === false) throw new Error('本会话 AI 活动已暂停')
    const started = Date.now()
    const requestBytes = Buffer.byteLength(JSON.stringify(request))
    // A cheap, backend-independent estimate. The provider reports its own tokenizer's count when available.
    const contextUsage = { requestBytes, estimatedInputTokens: Math.ceil(requestBytes / 3), ...compaction }
    diagnose({ stage: 'model', operation: 'simulation_main', outcome: 'started', details: contextUsage })
    try {
      const response = await ports.YTapi(request, config, signal, isCurrent, ensureCurrent)
      const code = modelResponseFailure(response)
      const usage = record(response.usage), inputTokens = usage.prompt_tokens ?? usage.input_tokens
      diagnose({ stage: 'model', operation: 'simulation_main', outcome: code ? 'failed' : 'succeeded',
        code: code ?? 'completed', durationMs: Date.now() - started, details: {
          ...contextUsage, ...(typeof inputTokens === 'number' && Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? { inputTokens } : {}),
        } })
      return response
    } catch (error) {
      diagnose({ stage: 'model', operation: 'simulation_main', outcome: signal?.aborted ? 'cancelled' : 'failed', code: 'model_threw', error, durationMs: Date.now() - started })
      throw error
    }
  }

  // Pass only names of installed tools; a rejected call can carry arbitrary model text.
  const toolOperation = (name?: string) => name && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(name) ? name : 'simulation_tool'

  function confirmedReadResult(name: string, result: string): boolean {
    if (!['simGetUnreadMessages', 'simGetRecentMessages', 'simGetMessageDetail', 'simGetMessageImages',
      'simGetForward', 'simGetGroupMembers', 'simWaitForMessages'].includes(name)) return false
    try {
      const value: unknown = JSON.parse(result)
      if (name === 'simGetGroupMembers') return Array.isArray(value) && value.every(member => typeof record(member).userId === 'string')
      const row = record(value)
      if (row.status === 'unknown' || row.unknown === true || row.uncertain === true) return false
      switch (name) {
        case 'simGetUnreadMessages':
        case 'simGetRecentMessages': return Array.isArray(row.messages) && Number.isSafeInteger(row.readThroughSeq)
        case 'simGetMessageDetail': return typeof row.found === 'boolean'
        case 'simGetMessageImages': return Number.isSafeInteger(row.seq) &&
          (typeof row.description === 'string' && row.description.trim().length > 0 || Array.isArray(row.images) && row.images.length > 0)
        case 'simGetForward': return Array.isArray(row.lines) && row.lines.every(line => typeof line === 'string')
        case 'simWaitForMessages': return typeof row.hint === 'string' && Number.isSafeInteger(row.readThroughSeq)
        default: return false
      }
    } catch { return false }
  }

  function rejectToolCall(name: string | undefined, code: string, reply: string, observed?: SimulationToolObservation, error?: unknown,
    details?: AgentDiagnosticDetails): string {
    diagnose({ stage: 'tool', operation: toolOperation(name), outcome: 'failed', code,
      details: { result: 'not_dispatched', ...(observed?.round === undefined ? {} : { attempt: observed.round }), ...details },
      ...(error === undefined ? {} : { error }) })
    if (observed) observed.failureReported = true
    return reply
  }

  /** 工具执行统一包装：事件含 reply 绑定（文本段/段数组归一 + message_id 回执） */
  async function runSimTool(tool: AbstractTool, args: Record<string, unknown>,
    event: AgentBindingTurn & { simulationReportOutcome?: ((status: 'succeeded' | 'failed') => void) | undefined },
    observed?: SimulationToolObservation): Promise<string> {
    const started = Date.now(), operation = toolOperation(tool.name)
    if (event._isAgentBindingCurrent?.() === false) {
      const text = 'error: 工具所属回合已失效，未执行'
      diagnose({ stage: 'tool', operation, outcome: 'cancelled', code: 'conversation_activity_revoked' })
      if (observed) observed.failureReported = true
      return text
    }
    if (!tool.agentDiagnosesExecution) diagnose({ stage: 'tool', operation, outcome: 'started' })
    try {
      let invalid: ToolParameterIssue | undefined, error: unknown, returned: ToolExecutionFailure | undefined
      let reported: 'succeeded' | 'failed' | undefined
      const reporter = event.simulationReportOutcome
      const toolEvent = reporter ? { ...event, simulationReportOutcome(status: 'succeeded' | 'failed') { reported = status; reporter(status) } } : event
      const result = await tool.execute(args, toolEvent, { invalid: issue => { invalid = issue }, failed: failure => { error = failure },
        returnedFailure: failure => { returned ??= failure } })
      error = returned?.error ?? error
      const text = typeof result === 'string' ? result : JSON.stringify(result) ?? 'null'
      const classified = classifyCharacterResult(text)
      const status = returned?.outcome ?? (classified === 'unknown' && typeof result === 'string' && error === undefined
        ? reported ?? (confirmedReadResult(tool.name, text) ? 'succeeded' : 'unknown') : classified)
      if (!tool.agentDiagnosesExecution) {
        let code = returned?.code
        let httpStatus = returned?.httpStatus
        if (status !== 'succeeded' && ['simGetMessageImages', 'simGetForward', 'simSendPoke'].includes(tool.name)) {
          try {
            const { code: resultCode, httpStatus: resultStatus } = record(JSON.parse(text))
            if (typeof resultCode === 'string' && /^(?:image|forward|poke)_[a-z_]{1,52}$/u.test(resultCode)) code = resultCode
            if (tool.name === 'simGetMessageImages' && code === 'image_download_http_error' && typeof resultStatus === 'number') httpStatus = resultStatus
          } catch { /* Legacy result prose stays in the tool response. */ }
        }
        const imageStep = tool.name === 'simGetMessageImages' && code && Object.hasOwn(messageImageReadSteps, code)
          ? messageImageReadSteps[code as keyof typeof messageImageReadSteps] : undefined
        const details: AgentDiagnosticDetails | undefined = invalid ? { ...invalid, result: 'not_dispatched' } : returned?.details ?? (
          status === 'unknown' ? { result: 'confirmation_pending' } :
          code === 'image_turn_limit' ? { limit: 2, result: 'not_dispatched' } :
          code === 'image_source_is_file' ? { step: 'image_attachment_select', result: 'not_dispatched' } :
          code === 'poke_rate_limit' ? { limit: 6, result: 'not_dispatched' } :
          imageStep ? { step: imageStep, result: 'discarded' } :
          code === 'image_description_unavailable' ? { step: 'response_validation', result: 'discarded' } : undefined)
        const diagnosticCode = invalid ? 'tool_schema_invalid' : status === 'succeeded' ? 'completed' : code ?? (error === undefined ? `returned_${status}` : 'tool_threw')
        const failure: ToolExecutionFailure | undefined = status === 'succeeded' ? undefined : returned ?? { code: diagnosticCode,
          ...(status === 'unknown' ? { outcome: status } : {}), ...(details ? { details } : {}), ...(error === undefined ? {} : { error }) }
        if (observed && failure) observed.executionFailure = failure
        diagnose({ stage: 'tool', operation, outcome: status, code: diagnosticCode,
          durationMs: Date.now() - started, ...(error === undefined ? {} : { error }), ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(details ? { details } : {}) }, undefined, failure?.causeReceipt ?? failure)
      }
      if (observed && status !== 'succeeded') observed.failureReported = true
      return text
    } catch (error) {
      const uncertain = error && typeof error === 'object' && 'uncertain' in error && error.uncertain === true
      const failure: ToolExecutionFailure = { code: 'tool_threw', error, ...(uncertain ? { outcome: 'unknown' } : {}) }
      if (!tool.agentDiagnosesExecution) diagnose({ stage: 'tool', operation, outcome: failure.outcome ?? 'failed', code: failure.code, error, durationMs: Date.now() - started }, undefined, failure)
      if (observed) { observed.failureReported = true; observed.executionFailure = failure }
      if (uncertain) return JSON.stringify({ kind: 'tool_outcome', status: 'unknown', error: { message: safeToolErrorText(String(tool.name || ''), error) } })
      return safeToolErrorText(String(tool.name || ''), error)
    }
  }

  const running = new Set<string>()
  const fileTurnControllers = new Set<AbortController>()
  const turnsByGroup = new Map<string, AbortController>()
  const scheduledTurns = new Set<Promise<void>>()
  const activeSweeps = new Set<Promise<void>>()
  const pendingWakes = new Map<string, PendingWake>()
  const ingressQueue = new Map<string, Promise<void>>()
  const commitmentQueue = new Map<string, Promise<CommitmentRunResult>>()
  const commitmentRuns = new Map<string, Promise<CommitmentRunResult>>()
  const retryTimers = new Map<string, PendingWake>()

  function invalidateConversation(target: ConversationAddress): void {
    const key = conversationAddressKey(target)
    activity.set(target, false)
    activity.set(target, true)
    for (const [groupId, known] of groupTargets) {
      if (conversationAddressKey(known) !== key) continue
      turnsByGroup.get(groupId)?.abort()
      backgroundByGroup.get(groupId)?.abort()
      const pending = pendingWakes.get(groupId), retry = retryTimers.get(groupId)
      if (pending) { clearTimeout(pending.timer); pendingWakes.delete(groupId) }
      if (retry) { clearTimeout(retry.timer); retryTimers.delete(groupId) }
    }
  }
  /** 回合进行中的群 → 共享内存状态。回合期间 ingest 直接改这份对象，避免双写者互覆。 */
  const liveStates = new Map<string, SimSessionState>()
  /** wait 实现：群 → 待踢醒的 resolver（新消息到达即全部触发重新判定） */
  const waiters = new Map<string, Set<() => void>>()
  /** 仿真回合表情冷却：群 → 上次成功发表情时间 */
  const emojiLastSentAt = new Map<string, number>()
  /** 戳人频率护栏：群 → 历史戳的时间戳（每小时上限 6 次，防骚扰） */
  const pokeTimes = new Map<string, number[]>()
  /** 后台认知整理遇并发写入冲突时的本进程重试计数（成功、非冲突失败或重置时清空） */
  const reflectionSnapshotRetries = new Map<string, number>()
  let sweeper: ReturnType<typeof setInterval> | null = null
  let overridesCache: SimGroupOverrides | null = null
  // 每日限额触发时的群内提示:同群 30 分钟最多一条,避免刷屏
  const limitNoticeAt = new Map<string, number>()
  // B站卡片分享冷却:同群 20 分钟一张,保持「偶尔甩一张」的克制感
  const videoCardAt = new Map<string, number>()
  let overridesLoadedAt = 0
  let healthSentinelLastRun = 0
  let wakeGateRetryAt = 0
  let knownGroupsCache: string[] = []

  function runtimeConfig(groupId?: string): SimRuntimeConfig {
    return resolveSimulationGroupConfig(ports.getSection(), overridesCache, groupId)
  }

  async function groupBudgetUsage(groupId: string, at: number) {
    const carried = ports.durableIngress ? await store.loadBudgetCarryover(groupId, at) : null
    const cost = safeNumber(() => ports.getTodaySpendCny?.(groupId)) + (carried?.costCny ?? 0)
    return { carriedTurns: carried?.turns ?? 0, todayCostCny: Math.round(cost * 10_000) / 10_000 }
  }

  async function checkGroupWakeBudget(state: SimSessionState, cfg: SimRuntimeConfig, groupId: string, reason: SimWakeReason | null = null) {
    const at = now()
    const { carriedTurns, todayCostCny } = await groupBudgetUsage(groupId, at)
    return checkWakeBudget(state, cfg, at, todayCostCny, reason, groupId, carriedTurns)
  }

  async function groupTextBudget(target: ConversationAddress, at: number) {
    await refreshGroupState()
    const groupId = simulationAddressKey(target)
    const cfg = runtimeConfig(groupId)
    return {
      maxTurns: cfg.turn.groups[groupId] ?? cfg.turn.maxTurnsPerDay,
      dailyCostCny: cfg.budget.groups[groupId] ?? cfg.budget.dailyCostCny,
      minGapMs: Math.max(1, cfg.turn.minSendGapMs),
      ...await groupBudgetUsage(groupId, at),
    }
  }

  /**
   * 群覆盖状态（.仿真 开/关 写 Redis）：60s 缓存 + 强制刷新。
   * 首次运行（从未写过覆盖）时把 yaml simulation.groups 种子进显式启用清单。
   */
  async function refreshGroupState(force = false): Promise<void> {
    if (!force && overridesCache && now() - overridesLoadedAt <= 60_000) return
    let overrides = await store.loadOverrides()
    if (overrides === null) {
      overrides = seedSimulationOverrides(ports.getSection())
      await store.saveOverrides(overrides)
    }
    const knownGroups = await store.loadKnownGroups()
    administration.ensureCurrent()
    overridesCache = overrides
    knownGroupsCache = knownGroups
    overridesLoadedAt = now()
  }

  /** 群是否处于仿真模式：enabled 总开关 → 显式退出优先 → allGroups 默认全开 / 显式清单。 */
  function groupActive(cfg: SimRuntimeConfig, groupId: string): boolean {
    if (!overridesCache) return false
    const target = groupTargets.get(groupId) ?? decodeSimulationAddressKey(groupId)
    if (target && (!handlesTarget(target) || !allowsConversationAI(target))) return false
    if (ports.unifiedGroupChat && target?.kind === 'group') return true
    if (!cfg.enabled) return false
    return simulationGroupOverride(overridesCache, groupId) ?? cfg.allGroups
  }

  function proactiveAllowed(groupId: string): boolean {
    const legacyAtOnly = overridesCache?.atOnly || []
    if (!ports.unifiedGroupChat) return !legacyAtOnly.includes(groupId)
    const setting = overridesCache?.proactive?.[groupId]
    if (setting !== undefined) return setting
    const target = groupTargets.get(groupId) ?? decodeSimulationAddressKey(groupId)
    if (legacyAtOnly.includes(groupId) || (target && legacyAtOnly.includes(target.id)) ||
        (target && ports.migratedGroupToolNames?.(target) !== undefined)) return false
    const config = runtimeConfig(groupId)
    return config.enabled && (overridesCache ? simulationGroupOverride(overridesCache, groupId) ?? config.allGroups : config.allGroups)
  }

  function mayWake(groupId: string, reason: SimWakeReason, state?: SimSessionState): boolean {
    if (proactiveAllowed(groupId)) return true
    if (!ports.unifiedGroupChat) return AT_ONLY_WAKE_KINDS.has(reason.kind)
    if (!DIRECT_OR_SCHEDULED_WAKE_KINDS.has(reason.kind)) return false
    if (reason.kind !== 'atMention' || !state) return true
    const message = state.recent.find(entry => entry.seq === reason.seq)
    return message?.kind === 'text' && message.atSelf
  }

  /** 承诺账本查询口：该群当前是否仿真生效（commitmentTool 创建 agent 类承诺前的闸） */
  function isSimulationGroup(groupId: string): boolean {
    return groupActive(runtimeConfig(), String(groupId || ''))
  }

  async function conversationKey(target: ConversationAddress): Promise<string | null> {
    const scoped = simulationAddressKey(target)
    if (!decodeSimulationAddressKey(scoped) || !handlesTarget(target)) return null
    const remember = (key: string) => { groupTargets.set(key, target); return key }
    if (!isQqSimulationAddress(target)) return remember(scoped)
    const { id, account } = target
    const legacy = liveStates.get(id) ?? await store.load(id)
    if (legacy.botId === account.id) return remember(id)
    const existing = liveStates.get(scoped) ?? await store.load(scoped)
    if (existing.botId === account.id) return remember(scoped)
    if (personaFor(target).binding?.source === 'configured') return remember(scoped)
    return legacy.botId ? null : remember(id)
  }

  async function isConversationActive(target: ConversationAddress): Promise<boolean> {
    if (!allowsConversationAI(target)) return false
    const key = await conversationKey(target)
    if (!key) return false
    await refreshGroupState()
    return isSimulationGroup(key)
  }

  async function personalGroupKey(target: ConversationAddress, checkAvailability: boolean): Promise<string | undefined> {
    if (target.kind !== 'group' || !allowsConversationAI(target)) return
    await refreshGroupState()
    const key = await conversationKey(target)
    if (!key || !isSimulationGroup(key) || !proactiveAllowed(key)) return
    if (!checkAvailability) return key
    const scope = characterScopeFor(target, personaFor(target).personaId || 'default')
    if ((await characters.load(scope)).paused) return
    const cfg = runtimeConfig(key)
    if (!cfg.rhythm.enabled || !isSleeping(new Date(now() + 8 * 3600_000).getUTCHours(), await loadRhythmWindow(cfg, scope))) return key
  }

  async function canInitiateGroupChat(target: ConversationAddress, checkAvailability = false): Promise<boolean> {
    return !!await personalGroupKey(target, checkAvailability)
  }

  function personalWorkMessages(state: SimSessionState, botId: string) {
    return [...new Map([...state.recent, ...state.unread].map(message => [message.seq, message])).values()]
      .filter(message => message.kind === 'text' && message.text.trim() && message.messageId && message.userId !== botId)
      .sort((a, b) => a.seq - b.seq).slice(-16)
  }

  async function personalGroupActivity(target: ConversationAddress): Promise<'recent' | 'earlier' | 'empty' | undefined> {
    const key = await personalGroupKey(target, true)
    if (!key || !proactiveAllowed(key) || !allowsConversationAI(target)) return
    const state = liveStates.get(key) ?? await store.load(key)
    const binding = personaFor(target).binding
    if (!binding || !allowsConversationAI(target) || !proactiveAllowed(key)) return
    if (state.botId !== target.account.id || state.bindingToken !== agentBindingToken(binding)) return 'empty'
    const latest = personalWorkMessages(state, target.account.id).at(-1)
    return latest ? now() - latest.at < 4 * 3600_000 ? 'recent' : 'earlier' : 'empty'
  }

  async function readPersonalWorkContext(binding: AgentBindingSnapshot, guard: () => boolean, allowsText: (value: string) => boolean) {
    const target = binding.target
    const current = () => guard() && allowsConversationAI(target) && personaFor(target).binding?.agentId === binding.agentId
    if (binding.source !== 'configured' || target.kind !== 'group' || !current()) return undefined
    const key = await conversationKey(target)
    if (!key || !current()) return undefined
    const resolved = personaFor(target)
    const scope = characterScopeFor(target, resolved.personaId || 'default')
    const state = liveStates.get(key) ?? await store.load(key)
    if (state.botId !== target.account.id || state.bindingToken !== agentBindingToken(binding)) return undefined
    const candidates = personalWorkMessages(state, target.account.id)
    const redacted = await redactSceneMessages(scope, candidates)
    const visible: SimMessage[] = []
    for (const message of redacted) {
      if (allowsText(message.text) && allowsText(message.name) && !await ports.isMessageRecalled?.(target, String(message.messageId))) visible.push(message)
    }
    if (!await sideModelSourcesCurrent(scope, target, visible, current)) return undefined
    return {
      messages: visible.map(message => ({ messageId: String(message.messageId), authorId: message.userId,
        name: message.name, at: message.at, text: message.text.slice(0, 800) })),
      isCurrent: () => sideModelSourcesCurrent(scope, target, visible, current),
    }
  }

  /** 承诺账本兑现口：agent 类承诺到期由 commitmentTick 调这里唤醒仿真回合（timer 类 1s 直醒） */
  async function wakeForCommitment(groupId: string, detail: string, options?: CommitmentRunOptions, target?: ConversationAddress): Promise<CommitmentRunResult> {
    if (target && (groupId !== target.id || (options?.botId && options.botId !== target.account.id))) {
      return { status: 'cancelled', sent: 0, error: '承诺会话地址与账号不一致' }
    }
    if (target && !allowsConversationAI(target)) {
      return { status: ports.durableIngress ? 'deferred' : 'cancelled', sent: 0, error: '会话当前使用文字回复' }
    }
    const gid = target ? await conversationKey(target) : String(groupId || '')
    if (!gid || !options?.taskId || typeof options.isCurrent !== 'function') return { status: 'cancelled', sent: 0, error: '承诺执行缺少有效领取标识' }
    const executionOptions = target ? { ...options, botId: target.account.id } : options
    const expectedBinding = target ? personaFor(target).binding : undefined
    const key = `${gid}:${options.taskId}`
    const existing = commitmentRuns.get(key)
    if (existing) return existing
    const previous = commitmentQueue.get(gid)
    const execution: CommitmentExecution = { options: executionOptions, result: { status: 'failed', sent: 0, actions: 0, error: '回合未确认任何执行或发送' }, started: false, finalized: false }
    const operation = (async (): Promise<CommitmentRunResult> => {
      if (previous) await previous.catch(() => undefined)
      await startTurn(gid, { kind: 'commitment', detail: String(detail || '').slice(0, 4000) }, execution,
        expectedBinding ? agentBindingToken(expectedBinding) : undefined)
      return execution.result
    })().catch((error: unknown): CommitmentRunResult => {
      if (execution.finalized) return execution.result
      return { ...execution.result, status: execution.started ? 'unknown' : 'failed', error: error instanceof Error ? error.message : '承诺回合启动失败' }
    })
    commitmentRuns.set(key, operation); commitmentQueue.set(gid, operation)
    try { return await operation } finally {
      if (commitmentRuns.get(key) === operation) commitmentRuns.delete(key)
      if (commitmentQueue.get(gid) === operation) commitmentQueue.delete(gid)
    }
  }

  function notifyWaiters(groupId: string) {
    const set = waiters.get(groupId)
    if (!set) return
    for (const wake of [...set]) { try { wake() } catch { /* resolver 自防 */ } }
  }

  /** 白名单放通的既有工具（simulation.extraTools）：装配期合并进仿真回合工具面 */
  function resolveExtraTools(names: string[]): AbstractTool[] {
    if (!names.length || typeof ports.getExtraTools !== 'function') return []
    try {
      return ports.getExtraTools(names)
    } catch {
      return []
    }
  }

  /** 实际放通的既有工具名清单:open=内置安全面−减法+追加(自定义/敏感走 extraTools/allowTools);legacy=extraTools 白名单。
   *  端口缺省或解析异常都安全回落 legacy 行为——能力面只会更小不会更大。 */
  function resolveExtraToolNames(cfg: SimRuntimeConfig, groupId: string): string[] {
    const target = groupTargets.get(groupId) ?? decodeSimulationAddressKey(groupId)
    if (target && !isQqSimulationAddress(target) && !ports.extraToolsPlatformNeutral) return []
    const available = (names: string[]) => names.filter(name =>
      (!target || ports.isToolEnabled?.(name, target) !== false) &&
      (!['qqZoneTool', 'sendGiftTool', 'grabRedBagTool', 'simQzoneInteract'].includes(name) ||
        !!target && (ports.supportsQqAction?.(target, name) === true || name === 'simQzoneInteract' && isQqSimulationAddress(target) && typeof ports.qzoneInteract === 'function')) &&
      (!target || !(ports.supportsInteractions?.(target) === false && ['pokeTool', 'likeTool', 'reactionTool', 'recallTool', 'jinyanTool', 'changeCardTool'].includes(name)) &&
      !(['jinyanTool', 'changeCardTool'].includes(name) && ports.supportsGroupManagement?.(target) === false) &&
      !(name === 'recallTool' && ports.supportsMessageRecall?.(target) === false)))
    const migrated = target ? ports.migratedGroupToolNames?.(target) : undefined
    if (migrated && target) {
      const denied = new Set([...cfg.toolPolicy.denyTools, ...(cfg.toolPolicy.groups[target.id] ?? [])])
      return available(migrated.filter(name => !denied.has(name)))
    }
    if (cfg.toolPolicy.mode === 'legacy' || typeof ports.listRegistryToolNames !== 'function') return available(cfg.extraTools)
    try {
      const registry = ports.listRegistryToolNames()
      return available(resolveSimToolSurface({ policy: cfg.toolPolicy, builtInNames: registry.builtIn, extraTools: cfg.extraTools, groupId: target?.id ?? groupId }))
    } catch {
      return available(cfg.extraTools)
    }
  }

  function imageUrlsOf(parts: readonly MessagePart[], limit: number): string[] {
    const urls: string[] = []
    for (const part of parts) {
      if (part.kind !== 'image' || part.resource?.kind !== 'url' || part.resource.value.length > 1024) continue
      urls.push(part.resource.value)
      if (urls.length === limit) break
    }
    return urls
  }

  function alignSessionBinding(state: SimSessionState, binding?: AgentBindingSnapshot): boolean {
    const token = binding ? agentBindingToken(binding) : undefined
    if (state.bindingToken === token) return false
    // Adopt unversioned QQ sessions on their existing legacy route. A change
    // of ownership invalidates queued work and the model's old conversation.
    const changed = state.bindingToken !== undefined || binding?.source === 'configured'
    if (token) state.bindingToken = token
    else delete state.bindingToken
    if (!changed) return false
    const fresh = createDefaultSimSession(now(), runtimeConfig().agentPresetKeywords)
    state.unread = []
    state.recent = []
    state.modelSeenSeqs = []
    state.lastReadThroughSeq = state.seq
    state.lastAiSendAt = 0
    state.lastWakeAt = 0
    state.lastWakeReason = null
    state.wakeConfig = fresh.wakeConfig
    state.pendingWakeReasons = []
    delete state.queuedIngressWake
    delete state.confirmedMessageIds
    state.agentHistory = []
    state.conversation = fresh.conversation
    state.preSleepWait = fresh.preSleepWait
    state.nextProactiveCheckAt = 0
    state.nextReplyCheckAt = 0
    delete state.lastConfirmedChat
    delete state.confirmedGroupReplies
    state.lastProactiveCheckedSeq = state.seq
    delete state.offeredFollowUpIds
    delete state.lastPlayAlongWakeAt
    state.personProfileCursor = {seq:state.seq, at:0}
    delete state.personProfileRetryAt
    state.memeCursor = {seq:state.seq, at:0}
    delete state.memeRetryAt
    delete state.memeFailures
    return true
  }

  async function queueIngress<T>(groupId: string, apply: () => Promise<T>): Promise<T> {
    const result = (ingressQueue.get(groupId) ?? Promise.resolve()).then(apply)
    const pending = result.then(() => {}, () => {})
    ingressQueue.set(groupId, pending)
    try { return await result } finally {
      if (ingressQueue.get(groupId) === pending) ingressQueue.delete(groupId)
    }
  }

  async function sessionForIncoming(groupId: string, botId: string, token: string | undefined, isCurrent: () => boolean): Promise<SimSessionState | null> {
    while (!stopped && isCurrent()) {
      const live = liveStates.get(groupId)
      const state = live ?? await store.load(groupId)
      if (!isCurrent()) return null
      if (state.botId && state.botId !== botId) {
        diagnose({ stage: 'inbox', operation: 'simulation_ingest', outcome: 'failed', code: 'session_owned_by_another_bot' },
          () => logger.warn(`[仿真] 群 ${groupId} 已绑定另一机器人，本账号不接管其会话`))
        return null
      }
      if (!live || state.bindingToken === token) return state
      await waitForArrival(groupId, 500)
    }
    return null
  }

  /** 会话延续：登记对话对象（≤5，最近优先）并刷新活跃窗口 */
  function markConversationEngaged(state: SimSessionState, userId: string, windowMs: number): void {
    if (!userId) return
    const nowAt = now()
    state.conversation.activeUntil = Math.max(state.conversation.activeUntil, nowAt + windowMs)
    state.conversation.interlocutorIds = [userId, ...state.conversation.interlocutorIds.filter(id => id !== userId)].slice(0, 5)
    state.conversation.lastTriggerUserId = userId
  }

  async function ingest(incoming: IncomingMessage, options?: MessageActionOptions): Promise<boolean> {
    const target = incoming.conversation
    if (!allowsConversationAI(target)) return false
    const ingressActivity = activity.capture(target)
    try {
    if (ports.getSection().enabled === false && !(ports.unifiedGroupChat && target.kind === 'group')) return false
    let key: string | null
    try { key = await conversationKey(target) } catch (error) {
      diagnose({ stage: 'inbox', operation: 'simulation_ingest', outcome: 'failed', code: 'simulation_binding_unavailable', error },
        () => logger.warn(`[仿真] 会话 ${target.id} 角色绑定无效，跳过本次入站`))
      return true
    }
    if (!key) {
      // Preserve ownership of a legacy QQ session when another account sees the same event.
      if (isQqSimulationAddress(target) && handlesTarget(target)) {
        await refreshGroupState()
        return isSimulationGroup(target.id)
      }
      return false
    }
    return await queueIngress(key, () => ingestGroup(key, incoming, { ...options,
      isCurrent: () => ingressActivity.isCurrent() && allowsConversationAI(target) && options?.isCurrent?.() !== false }))
    } finally { ingressActivity.release() }
  }

  async function ingestGroup(groupId: string, incoming: IncomingMessage, options?: MessageActionOptions): Promise<boolean> {
    const target = incoming.conversation
    if (!allowsConversationAI(target)) return true
    const { account } = target
    await refreshGroupState()
    if (!isSimulationGroup(groupId)) return false
    if (options?.isCurrent?.() === false) return true
    const self = selfFor(target)
    if (self.id !== account.id) return true
    let scope: CharacterScope
    let binding: AgentBindingSnapshot | undefined
    let selfName = self.name
    let aliases: readonly string[] = []
    let capturedBinding: string | undefined
    try {
      const resolved = personaFor(target)
      binding = resolved.binding
      capturedBinding = binding ? agentBindingToken(binding) : undefined
      if (incoming.binding && (conversationAddressKey(incoming.binding.target) !== conversationAddressKey(target) || agentBindingToken(incoming.binding) !== capturedBinding)) return true
      scope = characterScopeFor(target, resolved.personaId || 'default')
      if (resolved.binding?.source === 'configured') selfName = String(resolved.persona.name || self.name)
      aliases = resolved.aliases ?? []
    } catch (error) {
      diagnose({ stage: 'inbox', operation: 'simulation_ingest', outcome: 'failed', code: 'simulation_binding_unavailable', error },
        () => logger.warn(`[仿真] 群 ${groupId} 角色绑定无效，跳过本次入站`))
      return true
    }
    const bindingCurrent = () => {
      try {
        const resolved = personaFor(target)
        return allowsConversationAI(target) && options?.isCurrent?.() !== false && (resolved.personaId || 'default') === scope.personaId &&
          (resolved.binding ? agentBindingToken(resolved.binding) : undefined) === capturedBinding
      } catch { return false }
    }
    const inAccountNamespace = (identity: PlatformAccountRef) => identity.platform === account.platform && identity.namespace === account.namespace
    if (!inAccountNamespace(incoming.sender)) return true
    const userId = incoming.sender.id
    const selfUserId = self.userId ?? self.id
    if (!isSimulationUserId(userId) || userId === selfUserId) return true
    const images = incoming.parts.filter(part => part.kind === 'image').length
    const videos = simulationVideoCount(incoming.parts)
    const files = simulationFileMetadata(incoming.parts)
    const state = await sessionForIncoming(groupId, self.id, capturedBinding, bindingCurrent)
    if (!state || !bindingCurrent() || !isSimulationGroup(groupId)) return true
    if (ports.durableIngress && incoming.messageId && state.recent.some(message => message.messageId === incoming.messageId)) return true
    const atSelf = incoming.directedToAccount
    const atOther = incoming.mentions.some(user => inAccountNamespace(user) && user.id !== selfUserId)
    let quote = incoming.quote
    let quoteSource: SimMessage['quoteSource']
    const quoteId = quote?.messageId
    const knownBotReply = Boolean(quoteId && state.bindingToken === capturedBinding && state.confirmedMessageIds?.includes(quoteId))
    const canReadImages = !!ports.readMessageImages
    const canReadFiles = !!ports.readMessageFile
    const canReadVideos = !!ports.readMessageVideo
    if (ports.readQuotedMessage && quoteId && (!quote?.author || canReadVideos) && (!knownBotReply || (canReadImages && images === 0) || (canReadFiles && files.length === 0) || canReadVideos)) {
      quote = { messageId: quoteId, parts: [] }
      let original: IncomingMessage | undefined
      // Read only the id attached by the incoming event.
      if (quoteId !== incoming.messageId) {
        try { original = await ports.readQuotedMessage(target, quoteId, { isCurrent: bindingCurrent }) } catch { /* reply text still works */ }
      }
      if (original?.messageId === quoteId && original.text.length <= 4_000 && inAccountNamespace(original.sender) && isSimulationUserId(original.sender.id) &&
          Number.isSafeInteger(original.occurredAt) && original.occurredAt > 0 && original.occurredAt <= incoming.occurredAt &&
          conversationAddressKey(original.conversation) === conversationAddressKey(target)) {
        const scene = { kind: 'group' as const, id: scope.groupId }
        const excerpt = original.text || (original.parts.some(part => part.kind === 'file') ? '[文件]' : original.parts.some(part => part.kind === 'video') ? '[视频]' : '引用消息')
        const source = { messageId: quoteId, authorId: original.sender.id, at: original.occurredAt, excerpt }
        const { invalidatedAt } = await personMemory.getSceneRedactions({ identity: scope, scene })
        const redactions = await personMemory.getRedactions({ identity: scope, subjectId: source.authorId })
        const staleBotReply = source.authorId === selfUserId && invalidatedAt > 0 && source.at <= invalidatedAt
        if (!staleBotReply && !isPersonMemoryRedacted({ scene, ...source }, excerpt, redactions)) {
          const count = canReadImages ? original.parts.filter(part => part.kind === 'image').length : 0
          const quotedFiles = canReadFiles ? simulationFileMetadata(original.parts) : []
          const quotedVideos = canReadVideos ? simulationVideoCount(original.parts) : 0
          const quotedForward = canReadVideos && original.parts.some(part => part.kind === 'forward')
          quoteSource = { messageId: quoteId, invalidatedAt,
            ...(count ? { image: { count, authorId: source.authorId, occurredAt: source.at } } : {}),
            ...(quotedFiles.length ? { file: { files: quotedFiles, authorId: source.authorId, occurredAt: source.at } } : {}),
            ...(quotedVideos || quotedForward ? { video: { count: quotedVideos, authorId: source.authorId, occurredAt: source.at, ...(quotedForward ? { hasForward: true } : {}) } } : {}) }
          quote = { messageId: quoteId, author: original.sender, text: original.text, parts: [],
            ...(original.senderName ? { authorName: sanitizeUntrustedText(original.senderName.replace(/\s+/gu, ' ').trim()).slice(0, 80) } : {}) }
        }
      }
      if (!bindingCurrent() || !isSimulationGroup(groupId)) return true
    }
    const quotedUserId = quote?.author && inAccountNamespace(quote.author) ? quote.author.id : undefined
    const quoteToSelf = quotedUserId === selfUserId || knownBotReply
    const text = incoming.text.replace(/\s+/g, ' ').trim()
      || (atSelf ? '@你' : atOther ? '@了某人' : '')
    const forwardId = incoming.parts.find((part): part is Extract<MessagePart, { kind: 'forward' }> =>
      part.kind === 'forward' && part.id.length > 0 && part.id.length <= 256)?.id
    if (!text && images === 0 && !videos && !files.length && !quoteSource?.file?.files.length && !quoteSource?.video && !forwardId) return true
    if (text && /^[#./\\]/.test(text) && !atSelf && !quoteToSelf) return true

    if (ports.durableIngress) {
      // Register before saving. Replaying an inbox entry after an interrupted
      // save can then find its conversation and its pending wake on disk.
      await store.addKnownGroup(groupId)
    } else if (isDuplicateMessageId(incoming.messageId, [conversationAddressKey(target)])) return true
    const cfg = runtimeConfig()
    alignSessionBinding(state, binding)
    state.botId = self.id
    state.seq += 1
    const imageUrls = imageUrlsOf(incoming.parts, 2)
    const quoteAuthor = quote?.authorName || (quotedUserId
      ? state.recent.find(m => m.userId === quotedUserId)?.name || `群友${quotedUserId.slice(-4)}` : '')
    const quoteText = sanitizeUntrustedText((quote?.text || '').replace(/\s+/g, ' ').trim())
    const quoteImageUrls = imageUrlsOf(quote?.parts ?? [], 3)
    const sanitizedText = sanitizeUntrustedText(text)
    const message: SimMessage = {
      seq: state.seq,
      messageId: incoming.messageId ?? null,
      userId,
      name: incoming.senderName || userId,
      text: sanitizedText.slice(0, cfg.turn.messageTextMaxChars),
      ...(sanitizedText.length > cfg.turn.messageTextMaxChars ? { textTruncated: true } : {}),
      at: incoming.occurredAt,
      atSelf,
      ...(atOther ? { atOther: true } : {}),
      ...(incoming.mentions.length ? { mentionUserIds: [...new Set(incoming.mentions.filter(inAccountNamespace).map(user => user.id))].slice(0, 20) } : {}),
      quoteToSelf,
      ...(quoteId && quoteId !== incoming.messageId && (quoteSource || knownBotReply || quotedUserId) ? { replyMessageId: quoteId } : {}),
      ...(quote && !quoteToSelf ? {
        ...(quotedUserId ? { replyToUserId: quotedUserId } : {}),
        ...(quoteAuthor ? { quoteAuthor } : {}),
      } : {}),
      ...(quoteText ? { quoteText: quoteText.length > 160 ? `${quoteText.slice(0, 159)}…` : quoteText } : {}),
      ...(quoteSource ? { quoteSource } : {}),
      ...(quoteImageUrls.length ? { quoteImageUrls } : {}),
      ...(forwardId ? { forwardId } : {}),
      imageCount: images,
      ...(videos ? { videoCount: videos } : {}),
      ...(files.length ? { files } : {}),
      ...(imageUrls.length ? { imageUrls } : {}),
      kind: 'text',
    }
    state.unread.push(message)
    if (state.unread.length > cfg.turn.unreadLimit) state.unread = state.unread.slice(-cfg.turn.unreadLimit)
    state.recent.push(message)
    if (state.recent.length > SIM_RECENT_LIMIT) state.recent = state.recent.slice(-SIM_RECENT_LIMIT)
    state.lastIncomingAt = message.at
    if (message.messageId !== null && message.text && !message.forwardId) {
      try { await scopedStore(scope).registerPersonSource(userId, {
        scene: { kind: 'group', id: scope.groupId }, authorId: userId, messageId: String(message.messageId), at: message.at, excerpt: message.text.slice(0, 400)
      }) } catch (error) {
        diagnose({ stage: 'memory', operation: 'simulation_person_source', outcome: 'failed', code: 'person_source_not_recorded', error },
          () => logger.warn('[仿真] 人物来源登记失败'))
      }
    }
    resetPreSleepWait(state)

    const atOnlyGroup = !proactiveAllowed(groupId)
    let reason = ports.unifiedGroupChat ? directGroupAddress(message, [selfName, ...aliases], !atOnlyGroup) : null
    if (!state.bootstrapSent) {
      if (!reason && (!ports.unifiedGroupChat || !atOnlyGroup && !isAddressedElsewhere(message))) {
        reason = message.atSelf || message.quoteToSelf ? { kind: 'atMention', seq: message.seq } : { kind: 'bootstrap', seq: message.seq }
      }
      state.bootstrapSent = true
    } else if (!reason && (!ports.unifiedGroupChat || !atOnlyGroup)) {
      const hourNow = new Date(now() + 8 * 3600_000).getUTCHours()
      // The legacy host still uses its conversation window. Core checks its
      // confirmed reply first and sends potential continuations to the model.
      const interveningSinceBotTurn = !ports.unifiedGroupChat && state.lastAiSendAt > 0
        && state.recent.some(m => m.at > state.lastAiSendAt && m.userId !== message.userId)
      const wake = evaluateWakeTrigger(message, state.wakeConfig, { selfId: selfUserId, selfName, random, ...(ports.unifiedGroupChat ? {} : { conversation: state.conversation }),
        interveningSinceBotTurn, activityFactor: cfg.rhythm.enabled ? activityFactor(hourNow) : 1 })
      // In Core, a weak keyword can wake the observer but cannot hide a live continuation candidate.
      const possibleContinuation = ports.unifiedGroupChat && isImplicitGroupContinuation(state, message, cfg.wake.continuationWindowMs)
      reason = possibleContinuation && (!wake || ['keyword', 'speaker', 'probability', 'anyMessage'].includes(wake.kind))
        ? { kind: 'continuation', seq: message.seq, detail: message.name } : wake
    }
    // 管理员设定的「仅@才回」优先于一切触发器（含 AI 自设唤醒）：非点名类唤醒压掉。
    // 消息照常入库——AI 被点名醒来后仍可读到全部内容；定时器/管理类唤醒是被点名后的延伸，不受影响。
    if (reason && !mayWake(groupId, reason, state)) reason = null
    // 生物节律：睡眠窗口内非点名唤醒全部压掉（真人在睡觉；被@会醒，这是唯一的例外）
    if (reason && cfg.rhythm.enabled) {
      const rhythmWin = await loadRhythmWindow(cfg, scope)
      const hour = new Date(now() + 8 * 3600_000).getUTCHours()
      if (isSleeping(hour, rhythmWin) && !AT_ONLY_WAKE_KINDS.has(reason.kind) && !DIRECT_OR_SCHEDULED_WAKE_KINDS.has(reason.kind)) reason = null
    }
    // 自主·活跃档：群里持续有动静时按节奏主动醒来跟进剧情，不等点名。
    // 节奏由 lastPlayAlongWakeAt 冷却（默认 5 分钟）控制，防刷屏/烧钱；仅@模式优先于活跃档，两者同开时主动跟进被压掉。
    if (!reason && !atOnlyGroup && playAlongActive(groupId)
      && message.at - (state.lastPlayAlongWakeAt || 0) >= cfg.wake.playAlongGapMs) {
      reason = { kind: 'session', seq: message.seq }
      state.lastPlayAlongWakeAt = message.at
    }
    await saveIncoming(groupId, state, message, reason, capturedBinding, cfg)
    return true
  }

  async function saveIncoming(groupId: string, state: SimSessionState, message: SimMessage, reason: SimWakeReason | null, bindingToken: string | undefined, cfg: SimRuntimeConfig): Promise<void> {
    const busy = running.has(groupId) || background.has(groupId) || liveStates.has(groupId)
    if (busy && reason) {
      state.pendingWakeReasons = pushPendingReason(state.pendingWakeReasons, reason)
      reason = null
    }
    if (!ports.unifiedGroupChat && reason && message.kind === 'text') markConversationEngaged(state, message.userId, cfg.wake.continuationWindowMs)
    if (reason && ports.durableIngress) {
      const prior = state.queuedIngressWake
      const merged = mergeWakeReason(prior ?? null, reason)
      state.queuedIngressWake = merged.reason
      // Separate directed messages retain their own turn when a batch is merged.
      if (prior && isDirectAddressKind(prior.kind) && isDirectAddressKind(reason.kind) &&
          (ports.unifiedGroupChat ? prior.seq !== reason.seq : state.recent.find(item => item.seq === prior.seq)?.userId !== message.userId)) {
        state.pendingWakeReasons = pushPendingReason(state.pendingWakeReasons, merged.changed ? prior : reason)
      }
    }
    await store.save(groupId, state)
    if (!ports.durableIngress) await store.addKnownGroup(groupId).catch(error => diagnose({
      stage: 'runtime', operation: 'simulation_sweep', outcome: 'failed', code: 'schedule_registration_failed', error,
    }, () => logger.warn(`[仿真] 会话 ${groupId} 调度登记失败`)))
    notifyWaiters(groupId)
    if (reason) await scheduleWake(groupId, reason, bindingToken, cfg, ports.durableIngress || message.kind === 'text' ? state : undefined)
  }

  async function scheduleWake(groupId: string, reason: SimWakeReason, bindingToken: string | undefined, cfg?: SimRuntimeConfig, ingressState?: SimSessionState) {
    if (stopped) return
    const target = groupTargets.get(groupId) ?? decodeSimulationAddressKey(groupId)
    if (target && !allowsConversationAI(target)) return
    const config = cfg ?? runtimeConfig()
    if (running.has(groupId)) {
      const live = liveStates.get(groupId)
      if (live && live.bindingToken === bindingToken) {
        if (ports.durableIngress && sameWake(live.queuedIngressWake, reason)) return
        live.pendingWakeReasons = pushPendingReason(live.pendingWakeReasons, reason)
        await store.save(groupId, live)
      }
      return
    }
    let existing = pendingWakes.get(groupId)
    if (existing && existing.bindingToken !== bindingToken) {
      clearTimeout(existing.timer)
      pendingWakes.delete(groupId)
      existing = undefined
    }
    if (ports.durableIngress && ingressState?.queuedIngressWake) reason = ingressState.queuedIngressWake
    if (existing) {
      const merged = mergeWakeReason(existing.reason, reason)
      if (ports.durableIngress && ingressState) pendingWakes.set(groupId, { ...existing, reason })
      else if (merged.changed) pendingWakes.set(groupId, { ...existing, reason: merged.reason })
      if (!ports.durableIngress && ingressState && isDirectAddressKind(existing.reason.kind) && isDirectAddressKind(reason.kind)) {
        const previous = ingressState.recent.find(message => message.seq === existing.reason.seq)
        const incoming = ingressState.recent.find(message => message.seq === reason.seq)
        if (previous && incoming && previous.userId !== incoming.userId) {
          const deferred = merged.changed ? existing.reason : reason
          ingressState.pendingWakeReasons = pushPendingReason(ingressState.pendingWakeReasons, deferred)
          await store.save(groupId, ingressState)
        }
      }
      return
    }
    // 定时器类唤醒到点即醒（不再等合并窗），消息类按 batchWindowMs 合并可能更高优先级的触发
    const delay = TIMER_WAKE_REASONS.includes(reason.kind) ? 1_000 : config.wake.batchWindowMs
    const timer = administration.background(() => safeSetTimeout(() => {
      // 读 map 里的最新 reason：合并窗口内高优先级触发会替换 map 条目，闭包里的旧值会把它降级（实测抓到的潜伏 bug）
      const entry = pendingWakes.get(groupId)
      pendingWakes.delete(groupId)
      if (entry) launchTurn(groupId, entry.reason, entry.bindingToken)
    }, delay, 3_600_000))
    pendingWakes.set(groupId, { timer, reason, bindingToken })
  }

  function launchTurn(groupId: string, reason: SimWakeReason, bindingToken: string | undefined): void {
    administration.background(() => {
      const turn = startTurn(groupId, reason, undefined, bindingToken)
      scheduledTurns.add(turn)
      void turn.catch(error => diagnose({ stage: 'runtime', operation: 'simulation_sweep', outcome: 'failed', code: 'turn_dispatch_failed', error },
        () => logger.error('[仿真] 调度回合失败', error))).finally(() => scheduledTurns.delete(turn))
    })
  }

  const sameWake = (queued: SimWakeReason | undefined, reason: SimWakeReason) =>
    queued?.kind === reason.kind && queued.seq === reason.seq && queued.detail === reason.detail

  function queueWake(state: SimSessionState, reason: SimWakeReason): SimWakeReason {
    const prior = state.queuedIngressWake
    const { reason: next, changed } = mergeWakeReason(prior ?? null, reason)
    state.queuedIngressWake = next
    if (prior && !sameWake(prior, reason)) state.pendingWakeReasons = pushPendingReason(state.pendingWakeReasons, changed ? prior : reason)
    return next
  }

  async function loadWakeState(groupId: string, reason: SimWakeReason, bindingToken: string | undefined): Promise<SimSessionState | null> {
    return await queueIngress(groupId, async () => {
      const state = await store.load(groupId)
      if (stopped || state.bindingToken !== bindingToken) return null
      if (state.queuedIngressWake && !sameWake(state.queuedIngressWake, reason)) return null
      if (reason.seq !== undefined && !state.recent.some(message => message.seq === reason.seq)) return null
      liveStates.set(groupId, state)
      return state
    })
  }

  async function startTurn(groupId: string, reason: SimWakeReason, commitment?: CommitmentExecution, expectedBinding?: string): Promise<void> {
    const scopedTarget = decodeSimulationAddressKey(groupId)
    const hostUnavailable = (target = scopedTarget) => stopped || (target !== null && ports.isAccountReady?.(target.account) === false)
    let deferred = false
    if (commitment) {
      for (;;) {
        await refreshGroupState(true)
        if (hostUnavailable()) {
          commitment.result.status = 'deferred'; commitment.result.error = '宿主或原账号暂不可用'; commitment.finalized = true
          return
        }
        const bindingStillCurrent = await commitment.options.isCurrent()
        if (!groupActive(runtimeConfig(), groupId) || !bindingStillCurrent) {
          commitment.result.status = bindingStillCurrent && ports.durableIngress ? 'deferred' : 'cancelled'
          commitment.result.error = '承诺领取已失效或本群已停用'; commitment.finalized = true
          return
        }
        // Check and reserve without an await between them. Formal tasks must not
        // enter the ordinary wake merger or disappear behind an intervening turn.
        if (!running.has(groupId) && !background.has(groupId) && !ingressQueue.has(groupId)) { running.add(groupId); break }
        await sleep(50)
      }
    } else {
      if (stopped || !groupActive(runtimeConfig(), groupId)) return
      if (hostUnavailable()) return
      if (background.has(groupId)) { await scheduleWake(groupId, reason, expectedBinding, runtimeConfig()); return }
      if (running.has(groupId)) return
      running.add(groupId)
    }
    const startedAt = now()
    let toolCalls = 0
    let sends = 0
    let tokens = 0
    let confirmedActions = 0, uncertainAction = false, executionError = '', cancelled = false
    const checkCommitment = async () => {
      if (!commitment) return
      const target = scopedTarget ?? groupTargets.get(groupId)
      if (target && !allowsConversationAI(target)) {
        if (!commitment.started) deferred = true
        else cancelled = true
        throw new Error('本会话 AI 活动已暂停')
      }
      if (!commitment.started && hostUnavailable()) {
        deferred = true; throw new Error('宿主或原账号暂不可用')
      }
      if (!await commitment.options.isCurrent()) {
        cancelled = true; throw new Error('承诺执行领取已失效')
      }
      if (!commitment.started && hostUnavailable()) {
        deferred = true; throw new Error('宿主或原账号暂不可用')
      }
      if (!groupActive(runtimeConfig(), groupId)) {
        if (!commitment.started && ports.durableIngress) deferred = true
        else cancelled = true
        throw new Error('本群仿真已停用')
      }
    }
    let state: SimSessionState | null = null
    let nextWake: SimWakeReason | undefined
    let memoryTurn: Awaited<ReturnType<NonNullable<SimulationRuntimePorts['beginMemoryTurn']>>> | undefined
    const fileTurnController = new AbortController()
    fileTurnControllers.add(fileTurnController)
    turnsByGroup.set(groupId, fileTurnController)
    let activityTurn: AgentConversationActivityCapture | undefined
    const durableWake = ports.durableIngress === true && !commitment
    try {
      await store.markBusy(groupId)
      let needsSession = false
      if (commitment) {
        await refreshGroupState(true)
        state = await queueIngress(groupId, async () => {
          const snapshot = await store.load(groupId)
          const target = scopedTarget ?? targetFor(groupId, snapshot.botId || ports.getSelf().id)
          const self = selfFor(target)
          await checkCommitment()
          const binding = personaFor(target).binding
          const token = binding ? agentBindingToken(binding) : undefined
          if (self.id !== target.account.id || (snapshot.botId && snapshot.botId !== self.id) ||
              (commitment.options.botId && commitment.options.botId !== self.id) ||
              (expectedBinding !== undefined && expectedBinding !== token)) {
            cancelled = true
            return null
          }
          if (!snapshot.botId) {
            if (binding?.source !== 'configured' || !scopedTarget || !expectedBinding || commitment.options.botId !== self.id) {
              cancelled = true
              return null
            }
            // A verified scoped task can establish its own session without importing chat or a wake.
            snapshot.botId = self.id
            snapshot.personaId = agentPersonaScopeId(binding.agentId)
            snapshot.bootstrapSent = true
            needsSession = true
          }
          alignSessionBinding(snapshot, binding)
          liveStates.set(groupId, snapshot)
          return snapshot
        })
      } else {
        state = durableWake
          ? await loadWakeState(groupId, reason, expectedBinding)
          : await store.load(groupId)
      }
      if (!state) return
      const episodeConfirmedBefore = new Set(state.confirmedMessageIds ?? [])
      const cfg = runtimeConfig(groupId)
      if (!state.botId && scopedTarget && !commitment) return
      const target = scopedTarget ?? targetFor(groupId, state.botId || ports.getSelf().id)
      groupTargets.set(groupId, target)
      if (!handlesTarget(target) || !allowsConversationAI(target) || (state.botId && target.account.id !== state.botId)) {
        if (commitment && !commitment.started && !allowsConversationAI(target)) deferred = true
        return
      }
      activityTurn = activity.capture(target)
      const self = selfFor(target)
      if (self.id !== target.account.id) return
      const resolvedPersona = personaFor(target)
      const capturedBinding = resolvedPersona.binding ? agentBindingToken(resolvedPersona.binding) : undefined
      if ((!commitment || expectedBinding !== undefined) && capturedBinding !== expectedBinding) {
        if (commitment) cancelled = true
        return
      }
      if (resolvedPersona.binding && ports.beginMemoryTurn) {
        memoryTurn = await ports.beginMemoryTurn(resolvedPersona.binding)
      }
      const commitmentSignal = (commitment?.options as (CommitmentRunOptions & { signal?: AbortSignal }) | undefined)?.signal
      const turnSignal = AbortSignal.any([fileTurnController.signal, activityTurn.signal,
        ...(memoryTurn ? [memoryTurn.signal] : []), ...(commitmentSignal ? [commitmentSignal] : [])])
      if (alignSessionBinding(state, resolvedPersona.binding)) await store.save(groupId, state)
      const characterScope = characterScopeFor(target, resolvedPersona.personaId || 'default')
      const persona = createPersonaSnapshot({ botId: characterScope.botId, personaId: characterScope.personaId, persona: { ...resolvedPersona.persona, name: String(resolvedPersona.persona.name || self.name) }, systemContent: resolvedPersona.systemContent, ...(resolvedPersona.personaGuard ? { personaGuard: resolvedPersona.personaGuard } : {}), ...(resolvedPersona.binding ? {binding: resolvedPersona.binding} : {}) })
      const selfName = resolvedPersona.binding?.source === 'configured' ? persona.personaName : self.name
      let bindingCurrent = true
      const isBindingCurrent = () => {
        if (!bindingCurrent) return false
        bindingCurrent = false
        try {
          const current = personaFor(target)
          bindingCurrent = (current.personaId || 'default') === persona.personaId &&
            (current.binding ? agentBindingToken(current.binding) : undefined) === capturedBinding
        } catch { /* Invalid configuration revokes the captured binding. */ }
        return bindingCurrent
      }
      const turnState = state
      const queuedWake = durableWake ? state.queuedIngressWake : undefined
      let wakeStarted = false
      const turnCurrent = () => !stopped && !turnSignal.aborted && activityTurn?.isCurrent() !== false && allowsConversationAI(target) && groupActive(runtimeConfig(), groupId) && ports.isAccountReady?.(target.account) !== false &&
        isBindingCurrent() && memoryTurn?.isCurrent() !== false
      const canRunTurn = () => ports.observeCurrent ? ports.observeCurrent(turnCurrent) === true : turnCurrent()
      const wakeSourceExists = () => reason.seq === undefined || turnState.recent.some(message => message.seq === reason.seq)
      const canCallModel = () => canRunTurn() && (!ports.unifiedGroupChat || mayWake(groupId, reason, turnState)) && wakeSourceExists()
      const beginWake = async <T>(start: () => T): Promise<{ result: T } | null> => {
        if (!canRunTurn() || !wakeSourceExists()) return null
        if (queuedWake && !wakeStarted) {
          if (!sameWake(turnState.queuedIngressWake, reason)) return null
          delete turnState.queuedIngressWake
          let claimed = false
          try {
            await store.save(groupId, turnState)
            claimed = canRunTurn() && wakeSourceExists()
          } finally {
            // An interruption during the save can precede every model call and
            // external action. Restore only a still-owned, still-visible wake.
            if (!claimed && !turnState.queuedIngressWake && wakeSourceExists() && isBindingCurrent()) {
              turnState.queuedIngressWake = queuedWake
              await store.save(groupId, turnState)
            }
          }
          if (!claimed) return null
        }
        wakeStarted = true
        return { result: start() }
      }
      const discardWake = () => beginWake(() => {})
      let wakeRecorded = false
      const recordWakeStart = (countTowardRate = true) => {
        if (wakeRecorded) return
        wakeRecorded = true
        recordWake(turnState, now(), countTowardRate)
        turnState.lastWakeReason = reason
      }
      if ((ports.unifiedGroupChat || ['characterGoal', 'interestUpdate', 'proactiveCheck'].includes(reason.kind)) && !mayWake(groupId, reason, state)) {
        if (durableWake) await discardWake()
        return
      }
      const sendOptions: SimSendOptions = {
        ...(resolvedPersona.binding ? {binding: resolvedPersona.binding} : {}),
        isCurrent: ports.unifiedGroupChat ? canCallModel : canRunTurn,
      }
      const triggerSource = reason.seq === undefined ? undefined : state.recent.find(message => message.seq === reason.seq)
      const historyProjections: AgentHistoryRecall[] = []
      const fileProjections: SimulationFileProjection[] = []
      let historyRead = false
      let ephemeralRead = false
      let unrelatedEphemeralRead = false
      const sendText = (text: string, mentions: readonly string[] = [], replyTo?: string) =>
        sendTextMessage(groupId, self.id, text, sendOptions, mentions, replyTo)
      const selfStore = scopedStore(characterScope, resolvedPersona.binding)
      const memoryScene = { kind: 'group' as const, id: characterScope.groupId }
      const memorySceneState = await personMemory.getSceneRedactions({ identity: characterScope, scene: memoryScene })
      const attachmentSourceIds = new Set<string>()
      const triggerRevoked = Boolean(triggerSource?.messageId && await ports.isMessageRecalled?.(target, String(triggerSource.messageId)))
      const replyMessageId = triggerSource?.quoteSource?.messageId ?? triggerSource?.replyMessageId
      const quoteRevoked = Boolean(replyMessageId && await ports.isMessageRecalled?.(target, replyMessageId))
      if ((state.personMemoryInvalidatedAt || 0) !== memorySceneState.invalidatedAt) {
        state.agentHistory = []
        delete state.lastConfirmedChat
        delete state.confirmedGroupReplies
      }
      state.personMemoryInvalidatedAt = memorySceneState.invalidatedAt
      state.recent = await redactSceneMessages(characterScope, state.recent)
      state.unread = await redactSceneMessages(characterScope, state.unread)
      // A message that waited past the freshness window is closed here: it never reaches this turn's snapshot.
      expireStaleUnread(state, now())
      // A queued wake for such a message has nothing current to answer. A direct address keeps its turn.
      if (triggerSource && !DIRECT_OR_SCHEDULED_WAKE_KINDS.has(reason.kind) &&
          isStaleUnread({ at: triggerSource.at, atSelf: false, quoteToSelf: false }, now())) {
        if (durableWake) await discardWake()
        return
      }
      const lostQuoteTrigger = reason.kind === 'atMention' && needsQuoteForWake(triggerSource) &&
        !state.recent.find(message => message.seq === reason.seq)?.quoteToSelf
      if (durableWake && (triggerRevoked || lostQuoteTrigger ||
          (quoteRevoked && reason.kind === 'atMention' && needsQuoteForWake(triggerSource)))) {
        if (sameWake(state.queuedIngressWake, reason)) {
          delete state.queuedIngressWake
          await store.save(groupId, state)
        }
        return
      }
      const triggerEvidenceIds = () => {
        const visibleMessage = triggerSource && state!.recent.find(message => message.seq === triggerSource.seq)
        const visibleQuoteId = visibleMessage?.quoteSource?.messageId ?? visibleMessage?.replyMessageId
        return [...(triggerSource?.messageId ? [String(triggerSource.messageId)] : []),
          ...(visibleQuoteId ? [visibleQuoteId] : []), ...attachmentSourceIds]
      }
      const assertTriggerCurrent = async () => {
        for (const id of triggerEvidenceIds()) if (await ports.isMessageRecalled?.(target, id)) {
          throw new SimulationSourceRevokedError('消息或附件来源已撤回，停止使用旧上下文')
        }
      }
      const allowUnprovenAggregates = memorySceneState.invalidatedAt === 0
      // Summary stores have no per-line provenance. While any known person is
      // disabled in this scene, their later messages cannot safely be excluded.
      const subjectRedactions = await Promise.all((await personMemory.listSubjects(characterScope)).map(subject => personMemory.getRedactions(subject)))
      const allowRebuiltAggregates = !subjectRedactions.some(redactions => redactions.disabled || redactions.scenes.some(rule => rule.scene.kind === 'group' && rule.scene.id === memoryScene.id && rule.disabled))
      await recoverCharacter(characterScope)
      await revokeSharedDerived(groupId, characterScope)
      let activityVersion = await store.loadActivityVersion(groupId)
      if ((state.activityVersion || '') !== activityVersion) {
        state.agentHistory = []
        delete state.lastConfirmedChat
        delete state.confirmedGroupReplies
      }
      state.activityVersion = activityVersion
      const goalCheckAt = now()
      let character = await characters.maintain(characterScope, current => expireCharacterGoals(current, goalCheckAt))
      const cognitionMessageRefs = () => [...new Map([...state!.recent, ...state!.unread].filter(message => message.messageId != null).map(message => [message.seq, { seq: message.seq, messageId: String(message.messageId) }])).values()]
      if (resolvedPersona.binding && ports.projectCognition) try {
        await ports.projectCognition({ agentId: resolvedPersona.binding.agentId, conversation: target, character,
          messageRefs: cognitionMessageRefs(), expressions: [],
        }, { isCurrent: canCallModel, signal: turnSignal })
      } catch (error) { diagnose({ stage: 'memory', operation: 'cognition_project', outcome: 'failed', code: 'cognition_projection_failed', error }) }
      const shared = sharedFor(characterScope)
      const sharedSnapshot = ports.readCognition ? [] : await shared.contextProjection()
      const sharedFingerprint = await shared.fingerprint()
      if (state.sharedSelfFingerprint !== sharedFingerprint) {
        state.agentHistory = []
        delete state.lastConfirmedChat
      }
      state.sharedSelfFingerprint = sharedFingerprint
      const sharedIds = sharedSnapshot.map(entry => entry.id)
      const workspace = workspaceFor(characterScope)
      await workspace.pruneEvidence([...characterMemoryVisibility(character, memorySceneState.invalidatedAt).memories.map(m => `memory:${m.id}`), ...characterMemoryVisibility(character, memorySceneState.invalidatedAt).receipts.map(r => `receipt:${r.id}`)])
      const sourceMemoryIds = new Set(characterMemoryVisibility(character, memorySceneState.invalidatedAt).memories.map(memory => memory.id))
      let revisedSources = false
      if (state.personaId !== persona.personaId) {
        state.agentHistory = []
        delete state.lastConfirmedChat
        delete state.confirmedGroupReplies
      }
      state.personaId = persona.personaId
      state.botId = self.id
      let actor = resolveSimulationActor(characterScope, reason, state.recent)
      const runResolvedTurn = async (state: SimSessionState): Promise<void> => {
        const routedGroup = ports.unifiedGroupChat === true && target.kind === 'group'
        const directSource = state.recent.find(message => message.seq === reason.seq)
        const transportAddressed = reason.kind === 'atMention' && !!directSource && (directSource.atSelf || directSource.quoteToSelf)
        const clearSalutation = reason.kind === 'nameMention' && !!directSource && hasExplicitGroupSalutation(directSource, reason.detail ?? '')
        const explicitlyAddressed = transportAddressed || clearSalutation
        const judgeWake = ports.wakeGateJudge
        if (routedGroup && actor.kind === 'user' && !explicitlyAddressed) actor = { ...characterScope, kind: 'autonomous' }
        const screenGroup = routedGroup && !explicitlyAddressed &&
          !['admin', 'commitment', 'characterGoal', 'interestUpdate', 'timeout'].includes(reason.kind)
        let groupSelection: GroupWakeSelection | undefined
        let relatedMessages: SimMessage[] | undefined
        let relatedReply: string | undefined
        if (!routedGroup && actor.kind === 'autonomous' && character.paused) {
          if (durableWake) await discardWake()
          return
        }
        let focusedGoalId: string | undefined
        let focusedGoalRevision: number | undefined
        let decision: CharacterDecision['kind'] | undefined
        let turnClosed = false
        let requiresClosing = false
        let managementTerminal = false
        let qqActionTerminal = false
        let qqActionSends = 0
        // Only the synchronous final announcement can use the committed goal version.
        // This permit is never exposed to a subsequent model tool call.
        type AnnouncementPermit = { revision: number; goalRevision?: number; goalStatus?: string }
        let announcement: AnnouncementPermit | undefined
        const focusGoal = async (id: string) => {
          if (reason.kind === 'commitment') throw new Error('正式托付回合不能转为自主目标并借用托付预算')
          if (!proactiveAllowed(groupId)) throw new Error('本群已关闭主动接话')
          if (focusedGoalId && focusedGoalId !== id) throw new Error('一回合只能推进一个自主目标')
          if (focusedGoalId) return
          if (!characterMemoryVisibility(character, memorySceneState.invalidatedAt).goals.some(goal => goal.id === id)) throw new Error('目标的聊天来源已失效')
          const receiptId = randomUUID()
          character = await characters.update(characterScope, current => beginCharacterGoalAttempt(current, id, { id: receiptId, toolName: 'simGoalCheck' }, now()))
          const pending = character.receipts.find(item => item.id === receiptId)!
          focusedGoalId = id
          focusedGoalRevision = pending.goalRevision
          actor = { ...characterScope, kind: 'autonomous' }
          character = await characters.update(characterScope, current => recordCharacterReceipt(current, { ...pending, status: 'unknown', summary: '已进行一次目标检查，尚无外部行动结果', at: now() }, now()))
        }
        liveStates.set(groupId, state)
        rollBudgetDay(state, now())
        const verdict = await checkGroupWakeBudget(state, cfg, groupId, reason)
        if (!verdict.allowed) {
          // 预算类(回合/金额)今日不会再放行:群内提示一次后不再重试;
          // 限频类延后重试（丢弃会让 timeout 唤醒停在无定时器静默态）
          const limitText = describeBudgetLimit(verdict.reason)
          if (limitText) {
            const announceBudget = () => {
              diagnose({ stage: 'runtime', operation: 'simulation_wake_budget', outcome: 'failed',
                code: verdict.reason.startsWith('dailyTurns:') ? 'daily_turn_limit' : 'daily_cost_limit' },
              () => logger.warn(`[仿真] 群 ${groupId} 唤醒被预算拦截：${verdict.reason}（今日剩余唤醒不再重试）`))
              const hasAudience = (!routedGroup || actor.kind === 'user') && shouldAnnounceBudgetLimit(String(reason.kind), Number(turnState.lastIncomingAt) || 0, now())
              if (hasAudience && limitNoticeDue(limitNoticeAt.get(groupId) || 0, now())) {
                limitNoticeAt.set(groupId, now())
                void sendText(`（${limitText}，调用已限额，明天自动恢复）`)
                  .then(receipt => {
                    if (!receipt.ok) diagnose({ stage: 'delivery', operation: 'simulation_budget_notice',
                      outcome: receipt.unknown ? 'unknown' : 'failed', code: 'budget_notice_not_confirmed' },
                    () => logger.warn(`[仿真] 群 ${groupId} 限额提示发送失败`))
                  })
                  .catch(error => diagnose({ stage: 'delivery', operation: 'simulation_budget_notice', outcome: 'unknown',
                    code: 'budget_notice_not_confirmed', error }, () => logger.warn(`[仿真] 群 ${groupId} 限额提示发送失败`)))
              }
            }
            if (durableWake) await beginWake(announceBudget)
            else announceBudget()
            return
          }
          if (!retryTimers.has(groupId)) {
            const timer = administration.background(() => safeSetTimeout(() => {
              retryTimers.delete(groupId)
              launchTurn(groupId, reason, capturedBinding)
            }, 60_000))
            retryTimers.set(groupId, { timer, reason, bindingToken: capturedBinding })
          }
          return
        }
        if (reason.kind === 'characterGoal') {
          const goal = dueCharacterGoal(character, now())
          if (!goal || (reason.detail && reason.detail !== goal.id)) {
            if (durableWake) await discardWake()
            return
          }
          if (durableWake) {
            const attempt = await beginWake(() => focusGoal(goal.id).then(() => undefined, error => ({ error })))
            if (!attempt) return
            const failure = await attempt.result
            if (failure) throw failure.error
          } else await focusGoal(goal.id)
        }
        if (!durableWake && !commitment) recordWakeStart(!routedGroup || !explicitlyAddressed)
        const memories = normalizeMemoryList(await selfStore.loadMemories(groupId), now(), isQqSimulationAddress(target) ? undefined : isSimulationUserId)
        const followUpId = reason.kind === 'proactiveCheck' ? reason.detail : undefined
        let noteProactiveCheck: (() => void) | undefined
        if (reason.kind === 'proactiveCheck') {
          let offeredFollowUpIds: string[] | undefined
          if (followUpId) {
            const due = dueMemories(memories, now())
            if (!due.some(item => item.id === followUpId && item.proactiveSourceSeq !== undefined) || state.offeredFollowUpIds?.includes(followUpId)) {
              if (durableWake) await discardWake()
              return
            }
            const offered = new Set(state.offeredFollowUpIds)
            offeredFollowUpIds = [...due.filter(item => offered.has(item.id)).map(item => item.id), followUpId]
          }
          noteProactiveCheck = () => {
            if (offeredFollowUpIds) turnState.offeredFollowUpIds = offeredFollowUpIds
            turnState.lastProactiveCheckedSeq = turnState.seq
          }
          if (!durableWake) noteProactiveCheck()
        }

        const declineGroupWake = async (seqs: number[]) => {
          if (durableWake && !wakeStarted && !await discardWake()) return
          const pending = state.pendingWakeReasons.filter(entry => !sameWake(entry, reason))
          const reserved = new Set(pending.filter(entry => isDirectAddressKind(entry.kind) || entry.kind === 'continuation').map(entry => entry.seq))
          noteModelSeen(state, seqs.filter(seq => !reserved.has(seq)))
          acknowledgeMessages(state, readThroughSeq(state))
          const [next, ...remaining] = pending.filter(entry =>
            reserved.has(entry.seq) && state.recent.some(message => message.seq === entry.seq) || messageReasonStillPending(entry, state.unread))
          state.pendingWakeReasons = remaining
          nextWake = ports.durableIngress && next ? queueWake(state, next) : next
          await store.save(groupId, state)
        }
        if (!followUpId && cfg.wakeGate.enabled && judgeWake && now() >= wakeGateRetryAt &&
            (routedGroup ? screenGroup : !WAKE_GATE_BYPASS_KINDS.has(reason.kind))) {
          const gateReadThroughSeq = turnState.unread.reduce((max, message) => Math.max(max, message.seq), turnState.lastReadThroughSeq)
          // A topic older than the freshness window has moved on; it is no longer a candidate to join.
          const gateNow = now()
          const available = [...(routedGroup ? turnState.recent : turnState.unread)].sort((a, b) => a.seq - b.seq)
            .filter(message => (!resolvedPersona.binding || message.kind === 'text' && !!message.messageId && !message.forwardId && !message.textTruncated) &&
              (message.at <= 0 || gateNow - message.at <= STALE_UNREAD_MS))
          const gateSources = available.slice(-10)
          const focal = available.find(message => message.seq === reason.seq)
          if (routedGroup && focal && !gateSources.includes(focal)) gateSources.splice(0, 1, focal)
          gateSources.sort((a, b) => a.seq - b.seq)
          const previous = routedGroup && focal ? currentGroupReplies(state, now(), cfg.wake.continuationWindowMs)
            .filter(item => item.source.userId === focal.userId && item.source.seq < focal.seq).slice(0, 3) : []
          const answeredSeqs = new Set(state.confirmedGroupReplies?.map(reply => reply.sourceSeq))
          const routingAt = now()
          const joinable = routedGroup && proactiveAllowed(groupId) && !character.paused ? new Set(state.unread
            .filter(message => routingAt - message.at <= cfg.wake.continuationWindowMs && message.at <= routingAt + 2_000 &&
              !answeredSeqs.has(message.seq) &&
              (reason.kind !== 'continuation' || message.seq !== reason.seq) &&
              !state.pendingWakeReasons.some(item => item.seq === message.seq && (isDirectAddressKind(item.kind) || item.kind === 'continuation')))
            .map(message => message.seq)) : new Set<number>()
          const routing = routedGroup ? buildGroupWakeRouting(gateSources, previous, reason, self.id, selfName, joinable, routingAt,
            reason.kind !== 'continuation' || previous.length > 0) : undefined
          if (routing?.reply === 'none' && !routing.allowJoin) { await declineGroupWake([]); return }
          const witnesses = [...new Map([...gateSources, ...previous.map(item => item.source)].map(message => [message.seq, message])).values()]
          const witnessIds = [...gateSources.flatMap(message => message.replyMessageId ? [message.replyMessageId] : message.quoteSource ? [message.quoteSource.messageId] : []),
            ...previous.flatMap(({ reply }) => [reply.replyId, ...(reply.evidenceIds ?? [])])]
          let sourceFailure: 'wake_gate_source_changed' | 'wake_gate_source_check_failed' | undefined
          let gateUsageRecorded = false, gateActive = true
          const gateTimeoutMs = WAKE_GATE_TIMEOUT_MS, gateStarted = performance.now(), gateLoop = performance.eventLoopUtilization()
          const backoffBeforeRequest = wakeGateRetryAt
          const providerChecksSources = wakeGateChecksSources(judgeWake)
          type GateStep = AgentSimulationWakePhase | 'provider_request'
          let gateStep: GateStep = 'wake_request_authorization'
          let gateStepStarted = gateStarted, gateDispatched = false, gateHttpStatus: number | undefined
          let slowest: { step: GateStep; ms: number } | undefined
          const gatePhase = (step: GateStep, status?: number) => {
            const at = performance.now(), ms = Math.round(at - gateStepStarted)
            if (!slowest || ms > slowest.ms) slowest = { step: gateStep, ms }
            gateStep = step; gateStepStarted = at
            if (step === 'response_headers') gateDispatched = true
            if (status !== undefined) gateHttpStatus = status
          }
          const gateSignal = AbortSignal.any([turnSignal, AbortSignal.timeout(gateTimeoutMs)])
          const gateAuthorized = () => gateActive && !sourceFailure && canCallModel() && witnesses.every(source => turnState.recent.some(message =>
            message.seq === source.seq && message.messageId === source.messageId && message.userId === source.userId &&
            message.at === source.at && message.text === source.text && message.quoteSource?.messageId === source.quoteSource?.messageId &&
            message.replyMessageId === source.replyMessageId))
          const gateCurrent = () => !gateSignal.aborted && gateAuthorized()
          const gateContext: PersonProfileExtractionContext = { target, ...(resolvedPersona.binding ? { binding: resolvedPersona.binding } : {}),
            signal: gateSignal, isCurrent: gateCurrent,
            async ensureCurrent() {
              try {
                if (!await sideModelSourcesCurrent(characterScope, target, witnesses, gateCurrent, gateSignal, [...triggerEvidenceIds(), ...witnessIds])) {
                  gateSignal.throwIfAborted()
                  throw new SimulationSourceRevokedError('唤醒预判来源已失效')
                }
              } catch (error) {
                if (!gateSignal.aborted) sourceFailure = error instanceof SimulationSourceRevokedError ? 'wake_gate_source_changed' : 'wake_gate_source_check_failed'
                throw error
              }
              gateSignal.throwIfAborted()
            },
            recordUsage(model, usage) {
              if (!gateActive || gateUsageRecorded) return
              gateUsageRecorded = true
              ports.recordTokens?.({ scope: groupId, stage: 'wake-gate', model, usage })
            },
          }
          const invokeGate = async () => {
            try {
              if (!gateCurrent() || !gateSources.length) return null
              const started = now()
              if (durableWake) { recordWakeStart(); noteProactiveCheck?.() }
              if (!providerChecksSources) await awaitSideModel(() => gateContext.ensureCurrent(), gateSignal, gateCurrent)
              gatePhase('provider_request')
              const verdict = await awaitSideModel(() => judgeWake({
                reason: formatWakeReason(reason),
                messages: gateSources
                  .map(m => ({ name: String(m.name || ''), text: String(m.text || '').slice(0, 80), atSelf: Boolean(m.atSelf || m.quoteToSelf) })),
                ...(routing ? { routing } : {}),
              }, gateCurrent, gateContext, (phase, status) => { if (!gateSignal.aborted) gatePhase(phase, status) }), gateSignal, gateCurrent)
              if (!providerChecksSources) {
                gatePhase('wake_response_authorization')
                await awaitSideModel(() => gateContext.ensureCurrent(), gateSignal, gateCurrent)
              }
              if (verdict === null) diagnose({ stage: 'model', operation: 'simulation_wake_gate', outcome: 'failed', code: 'wake_gate_unavailable',
                durationMs: now() - started, details: { step: 'response_validation', result: 'discarded' } })
              else {
                const recovered = backoffBeforeRequest > 0 && wakeGateRetryAt === backoffBeforeRequest
                if (recovered) wakeGateRetryAt = 0
                diagnose({ stage: 'model', operation: 'simulation_wake_gate', outcome: 'succeeded', durationMs: now() - started,
                  ...(recovered ? { code: 'wake_gate_provider_recovered', details: { result: 'recovered' } } : {}) })
              }
              return verdict
            } finally { gateActive = false }
          }
          const runGate = () => invokeGate().catch(error => {
            const cancelled = sourceFailure === 'wake_gate_source_changed' || turnSignal.aborted && gateSignal.reason === turnSignal.reason
            const timedOut = gateSignal.aborted && gateSignal.reason instanceof DOMException && gateSignal.reason.name === 'TimeoutError'
            const failure = error instanceof AgentSimulationModelError ? error : undefined
            const httpStatus = failure?.httpStatus ?? gateHttpStatus
            const durationMs = performance.now() - gateStarted, stepMs = Math.round(performance.now() - gateStepStarted)
            const useBackoff = !cancelled && (timedOut || failure?.code === 'provider_timeout' || failure?.code === 'provider_transport_error' ||
                httpStatus === 429 || httpStatus !== undefined && httpStatus >= 500)
            const retryInMs = 60_000
            if (useBackoff) wakeGateRetryAt = now() + retryInMs
            diagnose({ stage: 'model', operation: 'simulation_wake_gate', outcome: cancelled ? 'cancelled' : 'failed',
              code: sourceFailure ?? (cancelled ? 'wake_gate_cancelled' : timedOut ? 'wake_gate_timeout' : failure?.code ?? 'wake_gate_unavailable'),
              ...(httpStatus === undefined ? {} : { httpStatus }), error, durationMs,
              details: { step: gateStep, stepMs,
                ...(slowest && slowest.ms > stepMs ? { slowestCompletedStep: slowest.step, slowestCompletedStepMs: slowest.ms } : {}),
                ...(gateStep === 'provider_request' ? {} : { dispatched: gateDispatched }), result: gateDispatched || gateStep === 'provider_request' ? 'discarded' : 'not_dispatched',
                ...(useBackoff ? { retryInMs } : {}), ...(timedOut ? { limit: gateTimeoutMs,
                  timeoutOverrunMs: Math.max(0, Math.round(durationMs - gateTimeoutMs)),
                  loopActiveMs: Math.round(performance.eventLoopUtilization(gateLoop).active) } : {}) } })
            return null
          })
          const gate = durableWake ? await beginWake(runGate) : { result: runGate() }
          if (!gate) return
          const verdict = await gate.result
          if (!canCallModel() || sourceFailure) {
            if (routedGroup && canRunTurn()) await declineGroupWake([])
            return
          }
          if (routing) {
            groupSelection = verdict?.engage === true ? validateGroupWakeSelection(verdict.selection, routing) : undefined
            if (!groupSelection) {
              await declineGroupWake(verdict ? gateSources.map(message => message.seq) : [])
              return
            }
            const selection = groupSelection
            const earlier = previous.find(item => item.source.seq === selection.previousSeq)
            relatedMessages = gateSources.filter(message => selection.contextSeqs?.includes(message.seq))
            if (earlier) {
              if (!relatedMessages.some(message => message.seq === earlier.source.seq)) relatedMessages.unshift(earlier.source)
              relatedReply = earlier.reply.text
              attachmentSourceIds.add(earlier.reply.replyId)
              for (const id of earlier.reply.evidenceIds ?? []) attachmentSourceIds.add(id)
            }
            for (const message of [...relatedMessages, ...gateSources.filter(item => item.seq === selection.seq)]) {
              if (message.messageId != null) attachmentSourceIds.add(String(message.messageId))
              const quoteId = message.quoteSource?.messageId ?? message.replyMessageId
              if (quoteId) attachmentSourceIds.add(quoteId)
            }
            if (selection.mode === 'reply') actor = resolveSimulationActor(characterScope, reason, state.recent)
            else actor = { ...characterScope, kind: 'autonomous' }
            logger.info(`[仿真] 群 ${groupId} 预判结果 wake=${reason.kind} mode=${selection.mode} seq=${selection.seq}`)
          } else if (verdict && verdict.engage === false) {
            state.lastReadThroughSeq = Math.max(state.lastReadThroughSeq, gateReadThroughSeq)
            state.unread = state.unread.filter(message => message.seq > gateReadThroughSeq)
            const [next, ...remaining] = state.pendingWakeReasons.filter(pending => messageReasonStillPending(pending, state!.unread))
            state.pendingWakeReasons = remaining
            nextWake = ports.durableIngress && next ? queueWake(state, next) : next
            await store.save(groupId, state)
            logger.info(`[仿真] 群 ${groupId} 预判闸拦截 wake=${reason.kind}${verdict.reason ? `（${verdict.reason}）` : ''}，省一次完整回合`)
            return
          } else if (verdict) logger.info(`[仿真] 群 ${groupId} 预判闸放行 wake=${reason.kind}${verdict.reason ? `（${verdict.reason}）` : ''}`)
        } else if (screenGroup && !followUpId) {
          await declineGroupWake([])
          return
        }

        if (actor.kind === 'autonomous' && character.paused) {
          if (durableWake) await declineGroupWake([])
          return
        }
        if (groupSelection?.mode === 'join' && state.pendingWakeReasons.some(entry =>
          entry.seq === groupSelection!.seq && (isDirectAddressKind(entry.kind) || entry.kind === 'continuation'))) {
          await declineGroupWake([])
          return
        }
        const triggerMessage = actor.kind === 'user' ? state.recent.find(message => message.seq === reason.seq) : undefined
        const requestSource = routedGroup ? triggerMessage : triggerSource
        const toolEvent = {
          ...(isQqSimulationAddress(target) ? { group_id: Number(target.id) } : {}),
          self_id: self.id, _isAgentBindingCurrent: canCallModel,
          _ensureAgentToolCurrent: async () => {
            await ensureExecution()
            if (!canCallModel()) throw new Error('工具所属回合或消息来源已失效')
          },
          _sendAgentToolImage: (image: MessageImage, isCurrent?: () => boolean) => sendAgentToolImage(image, isCurrent),
          _sendAgentToolFile: (file: AgentFileUpload, isCurrent?: () => boolean, signal?: AbortSignal) => sendAgentToolFile(file, isCurrent, signal),
          _sendAgentToolMedia: (media: SendMediaAction['media'], isCurrent?: () => boolean, signal?: AbortSignal) => sendAgentToolMedia(media, isCurrent, signal),
          _sendAgentToolMusic: (music: AgentMusicCard, isCurrent?: () => boolean, signal?: AbortSignal) => sendAgentToolMusic(music, isCurrent, signal),
          _sendAgentToolVideoCard: (card: AgentVideoCard, isCurrent?: () => boolean, signal?: AbortSignal, ensureCurrent?: () => Promise<void>) => sendAgentToolVideoCard(card, isCurrent, signal, ensureCurrent),
          _sendAgentToolMediaRelay: (plan: AgentMediaRelayPlan, isCurrent?: () => boolean, signal?: AbortSignal, ensureCurrent?: () => Promise<void>) => sendAgentToolMediaRelay(plan, isCurrent, signal, ensureCurrent),
          ...(ports.performInteractions ? { _interactAgentTool: (plan: AgentInteractionPlan, isCurrent: () => boolean, signal: AbortSignal, ensureCurrent?: () => Promise<void>) => sendAgentToolInteraction(plan, isCurrent, signal, ensureCurrent) } : {}),
          _runAgentQqAction: ((kind, operation) => runAgentQqAction(kind, operation)) satisfies AgentQqActionRunner,
          _qzoneAffinity: (userId: string) => affinityBox.map[userId]?.score ?? 0,
          _qzoneCandidates: async () => {
            await ensureToolSend()
            if (actor.kind !== 'user' || !triggerSource?.messageId || triggerSource.textTruncated || !ports.readGroupMembers) return []
            const snapshot = await ports.readGroupMembers(target, turnSignal, canCallModel)
            await ensureToolSend()
            if (!snapshot || snapshot.complete !== true || conversationAddressKey(snapshot.target) !== conversationAddressKey(target) || !Array.isArray(snapshot.members)) return []
            return [...new Set(snapshot.members.filter(member => member.user.platform === target.account.platform &&
              member.user.namespace === target.account.namespace && member.user.id !== self.id && isPlatformIdentifier(member.user.id) &&
              Object.hasOwn(affinityBox.map, member.user.id) && Number.isFinite(affinityBox.map[member.user.id]?.score) &&
              affinityBox.map[member.user.id]!.score >= cfg.qzone.minAffinity).map(member => member.user.id))].slice(0, 2000)
          },
          _reviewAgentQqText: async (text: string) => {
            try {
              await ensureToolSend()
              if (typeof text !== 'string' || !text.trim() || ports.allowsToolInput?.(text) === false || looksLikeToolArguments(text)) return false
              const safe = redactInternalStatusLeaks(sanitizeFinalReplyText(text))
              if (safe.heavy || safe.text !== text) return false
              await reviewCandidate('toolReply', { messages: [text] })
              await ensureToolSend()
              return true
            } catch { return false }
          },
          _agentToolPersona: Object.freeze({ name: persona.personaName, version: persona.personaVersion, aliases: Object.freeze([self.name]), ...(persona.personaGuard ? { guard: persona.personaGuard } : {}) }),
          _sendAgentToolBundle: (items: readonly MessageBundleItem[], isCurrent?: () => boolean) => sendAgentToolBundle(items, isCurrent),
          _sendAgentToolMessage: (message: AgentToolMessage, isCurrent?: () => boolean) => sendAgentToolMessage(message, isCurrent),
          ...(ports.readHistory ? { _readAgentHistory: async (input: Record<string, unknown>, guard: () => boolean, signal: AbortSignal) => {
            if (actor.kind !== 'user' || !actor.userId || !triggerSource?.messageId || triggerSource.textTruncated || triggerSource.userId !== actor.userId) throw new Error('历史查询缺少当前真人请求')
            await ensureExecution()
            if (!guard() || signal.aborted) throw new Error('历史查询工具已失效')
            historyRead = ephemeralRead = unrelatedEphemeralRead = true
            const projection = await ports.readHistory!(target, input, {
              messageId: String(triggerSource.messageId), authorId: actor.userId, text: triggerSource.text, at: triggerSource.at,
              mentions: (triggerSource.mentionUserIds ?? []).map(id => ({ ...target.account, id })),
              ...(triggerSource.quoteSource?.messageId ? { replyMessageId: triggerSource.quoteSource.messageId } : {}),
              ...(triggerSource.replyToUserId ? { replyAuthor: { ...target.account, id: triggerSource.replyToUserId } } : {}),
            }, canCallModel, signal)
            historyProjections.push(projection)
            await ensureExecution()
            if (!guard() || signal.aborted) throw new Error('历史查询工具已失效')
            return projection.text
          } } : {}),
          ...(requestSource?.messageId && !requestSource.textTruncated ? { _agentToolRequest: {
            messageId: String(requestSource.messageId), text: requestSource.text, occurredAt: requestSource.at,
            mentions: (requestSource.mentionUserIds ?? []).map(id => ({ ...target.account, id })),
            ...(requestSource.quoteSource?.messageId ? { replyMessageId: requestSource.quoteSource.messageId } : {}),
            ...(requestSource.replyToUserId ? { replyAuthor: { ...target.account, id: requestSource.replyToUserId } } : {}),
          } satisfies AgentToolRequest } : {}),
          _readAgentToolImages: (sourceSeq: number, isCurrent?: () => boolean, signal?: AbortSignal) => readAgentToolImages(sourceSeq, isCurrent, signal),
          _readAgentFile: async (input: AgentFileRequest, isCurrent: () => boolean, signal: AbortSignal): Promise<AgentFileBytes> => {
            ephemeralRead = unrelatedEphemeralRead = true
            if (!agentFiles) throw new Error('文件读取缺少当前已核验的真人请求')
            return agentFiles.readFile(input, isCurrent, signal)
          },
          _readAgentVideo: async (isCurrent: () => boolean, signal: AbortSignal): Promise<AgentVideoInput> => {
            ephemeralRead = unrelatedEphemeralRead = true
            if (!agentVideo) throw new Error('视频读取缺少当前已核验的真人群聊请求')
            return agentVideo.readVideo(isCurrent, signal)
          },
          _listAgentFiles: async (input: { query?: string; folderPath?: string }, isCurrent: () => boolean, signal: AbortSignal): Promise<AgentFileListing> => {
            ephemeralRead = unrelatedEphemeralRead = true
            if (!agentFiles) throw new Error('文件目录读取缺少当前已核验的真人请求')
            return agentFiles.listFiles(input, isCurrent, signal)
          },
          ...(memoryTurn?.signal ? { _agentToolSignal: memoryTurn.signal } : {}),
          ...(requestSource?.messageId != null ? { _agentRequestMessageId: String(requestSource.messageId) } : {}),
          ...(requestSource ? { _agentUserText: requestSource.text } : {}),
          _agentAllowsText: (_text: string) => true,
          ...(resolvedPersona.binding ? {_agentBinding: resolvedPersona.binding} : {}),
        }
        const selectedSeq = groupSelection?.seq
        const anchor = groupSelection ? state.recent.find(message => message.seq === selectedSeq)
          : reason.kind !== 'session' ? triggerMessage : undefined
        if (groupSelection && !anchor) { await declineGroupWake([]); return }
        const conversationUserId = groupSelection?.mode === 'join' ? undefined : anchor?.userId
        const anchorQuoteId = anchor?.quoteSource?.messageId ?? anchor?.replyMessageId
        if (routedGroup && anchor && anchorQuoteId && !groupSelection) {
          const earlier = anchor.quoteToSelf ? currentGroupReplies(state, now(), cfg.wake.continuationWindowMs)
            .find(item => item.reply.replyId === anchorQuoteId) : undefined
          if (earlier) {
            relatedMessages = [earlier.source]
            relatedReply = earlier.reply.text
            for (const id of earlier.reply.evidenceIds ?? []) attachmentSourceIds.add(id)
          } else relatedMessages = state.recent.filter(message => String(message.messageId) === anchorQuoteId).slice(0, 1)
        }
        if (routedGroup && cfg.wakeGate.enabled) relatedMessages ??= []
        const snapshot = buildWakeSnapshot(state, { limit: cfg.turn.wakeMessageLimit, maxChars: cfg.turn.wakeMaxChars, now: now(),
          ...(anchor ? { anchor } : {}), ...(relatedMessages ? { relatedMessages } : {}),
          ...(groupSelection ? { mode: groupSelection.mode } : {}) })
        const snapshotSeqs = snapshot.includedSeqs
        const snapshotIds = [...new Set([...state.recent, ...state.unread]
          .filter(message => snapshotSeqs.includes(message.seq)).flatMap(message => message.messageId == null ? [] : [String(message.messageId)]))]
        if (routedGroup && anchor) for (const message of state.recent.filter(item => snapshotSeqs.includes(item.seq) && item.seq !== anchor.seq)) {
          if (message.messageId != null) attachmentSourceIds.add(String(message.messageId))
          const quoteId = message.quoteSource?.messageId ?? message.replyMessageId
          if (quoteId) attachmentSourceIds.add(quoteId)
        }
        const projectedWatermark = { unread: state.unread, modelSeenSeqs: state.modelSeenSeqs, lastReadThroughSeq: state.lastReadThroughSeq }
        noteModelSeen(projectedWatermark, snapshotSeqs)
        const visibleMessageSeqs = new Set(anchor ? snapshotSeqs : [...projectedWatermark.modelSeenSeqs, ...snapshotSeqs])
        const stagedMessageSeqs = new Set(snapshotSeqs)
        const currentToolMessageSeqs = new Set<number>()
        // agent 长期记忆/好感度/近期动态装配（.仿真 重置不清这些）
        const affinityRaw = await selfStore.loadAffinity(groupId)
        const affinity: SimAffinityMap = Object.create(null)
        for (const [userId, value] of Object.entries(affinityRaw)) {
          const entry = value && typeof value === 'object' && !Array.isArray(value) ? value as Partial<SimAffinityEntry> : {}
          affinity[userId] = {
            score: Math.max(0, Math.min(100, Math.floor(Number(entry.score ?? 50)))),
            updatedAt: Number(entry.updatedAt) || now(),
            today: String(entry.today || ''),
            todayDelta: Math.floor(Number(entry.todayDelta) || 0),
            reasons: Array.isArray(entry.reasons) ? entry.reasons.map(String).slice(0, 8) : [],
          }
        }
        const affinityBox = { map: affinity }
        const session = state
        const recentFirst = session.recent.slice().reverse()
        const nameOf = (userId: string) => recentFirst.find(m => m.userId === userId)?.name
          || session.unread.find(m => m.userId === userId)?.name
          || memories.find(m => m.aboutUser === userId)?.content.split('说')[0]?.slice(0, 12)
          || `群友${userId.slice(-4)}`
        const addressedBy = actor.kind === 'user' ? actor.userId : undefined
        const speakers = conversationUserId ? [conversationUserId] : [...new Set([
          ...(addressedBy ? [addressedBy] : []),
          ...session.recent.slice(-10).reverse().map(m => m.userId),
        ])]
        // 委托记忆（群友托付记的事）：原文注入【群友托付的事】段（在场优先、到期高亮）
        const delegatedScope = resolvedPersona.binding?.source === 'configured' ? resolvedPersona.binding : groupId
        const delegatedEntries = normalizeDelegatedEntries(await (async () => {
          try { return await ports.loadDelegatedMemories?.(delegatedScope) ?? [] } catch {
            diagnose({ stage: 'memory', operation: 'simulation_delegated_memory_read', outcome: 'failed', code: 'delegated_memory_unavailable' })
            return []
          }
        })(), now())
        const delegatedSection = formatDelegatedSection(anchor ? delegatedEntries.filter(entry => entry.owner === anchor.userId) : delegatedEntries, now(), speakers)
        // 独立宿主在首次合格模型调用前领取已核验的初始提示词。原 QQ 入口继续沿用 bootstrap。
        const initialPrompt = !initialPromptStore && reason.kind === 'bootstrap' ? await store.getInitPrompt(groupId) : ''
        const styleDigest = anchor || !allowUnprovenAggregates ? '' : await (async () => {
          try { return String((await ports.getStyleDigest?.(groupId)) || '') } catch {
            diagnose({ stage: 'memory', operation: 'simulation_style_digest_read', outcome: 'failed', code: 'style_digest_unavailable' })
            return ''
          }
        })()
        const userStyle = allowUnprovenAggregates ? (await selfStore.loadUserStyle(groupId).catch(() => {
          diagnose({ stage: 'memory', operation: 'simulation_user_style_read', outcome: 'failed', code: 'user_style_unavailable' })
          return { users: {} as Record<string, string[]>, updatedAt: 0 }
        })).users || {} : {}
        // 在场群友的人物核心档案（跨群身份级事实，≤5 人；原始字段交给人物卡合并注入）
        const speakerIds = speakers.slice(0, 5)
        const personProfiles: Record<string, PersonProfile | undefined> = Object.create(null)
        for (const speakerId of speakerIds) {
          const profile = await selfStore.loadPersonProfile(speakerId).catch(() => {
            diagnose({ stage: 'memory', operation: 'simulation_person_profile_read', outcome: 'failed', code: 'person_profile_unavailable' })
            return undefined
          })
          if (profile && (profile.name || profile.interests.length || profile.taboos.length || profile.traits?.length || profile.facts?.length)) personProfiles[speakerId] = profile
        }
        let personRecall = ''
        if (anchor) {
          const notebookIds = new Set(memories.map(memory => memory.personMemoryId))
          const recalled = await personMemory.query({ identity: characterScope, subjectId: anchor.userId, viewerUserId: anchor.userId,
            scene: memoryScene, localOnly: true, query: anchor.text, limit: 16 })
          const facts = formatPersonMemoryFacts(recalled.items.filter(entry => !notebookIds.has(entry.id)).slice(0, 4))
          if (facts) personRecall = `【本群人物记忆】当前发言者的历史资料。只在与当前话题相关时参考，保留陈述的来源和确定性。\n${facts}`
        }
        const globalAffinity = await selfStore.loadGlobalAffinity(speakerIds).catch(() => {
          diagnose({ stage: 'memory', operation: 'simulation_global_affinity_read', outcome: 'failed', code: 'global_affinity_unavailable' })
          return {} as Record<string, number>
        })
        // 生物节律+生活线注入
        const hourNow2 = new Date(now() + 8 * 3600_000).getUTCHours()
        const rhythmWin2 = cfg.rhythm.enabled ? await loadRhythmWindow(cfg, characterScope) : null
        const sleepNote = rhythmWin2 ? sleepinessNote(hourNow2, rhythmWin2) : ''
        const staleNote = staleMessageNote(state.lastIncomingAt || 0, now())
        const lifeThreadsRaw = cfg.lifeThreads.enabled ? await selfStore.loadLifeThreads().catch(() => {
          diagnose({ stage: 'memory', operation: 'simulation_life_threads_read', outcome: 'failed', code: 'life_threads_unavailable' })
          return []
        }) : []
        const lifeThreads = normalizeLifeThreads(lifeThreadsRaw)
        // 生活线×档案兴趣连接：在追的作品恰好也是某位在场群友的爱好 → 提示共同话题（社交连接点）
        const commonTopicLines: string[] = []
        for (const thread of lifeThreads.filter(t => t.status === 'active').slice(0, 3)) {
          const sharers = speakerIds.filter(id => (personProfiles[id]?.interests || []).some(interest => interestMatchesTitle(interest, thread.title)))
          if (sharers.length) commonTopicLines.push(`《${thread.title}》：${sharers.map(nameOf).join('、')}也喜欢——你们有天然共同话题，聊到时可以自然提起`)
        }
        const lifeThreadSection = formatLifeThreads(lifeThreads, commonTopicLines)
        // 本群角色自我笔记
        const selfNotesText = formatSelfMemorySection(normalizeMemoryList(await selfStore.loadSelfMemories().catch(() => {
          diagnose({ stage: 'memory', operation: 'simulation_self_notes_read', outcome: 'failed', code: 'self_notes_unavailable' })
          return []
        }), now()))
        // 情绪四轴（跨群全局）：回合开始投影一次——注入底色段 + 本回合更新的包络锚点共用；
        // 中性带/从未写过时段落为空串，不注入（缺席=情绪平常）
        const moodCurrent = cfg.mood.enabled ? normalizeSimMood(await selfStore.loadMood().catch(() => null), now()) : null
        const moodAnchor = projectMood(moodCurrent, now(), cfg.mood.halfLifeMs)
        const moodBox = { current: moodCurrent }
        const moodSection = formatMoodSection(moodCurrent, now(), cfg.mood.halfLifeMs)
        // 长程语义召回失败时提示检索未完成，避免把未返回资料当作事情没发生过。
        const focusedGoal = character.goals.find(goal => goal.id === focusedGoalId)
        const topic = resolvedPersona.binding && anchor?.messageId && !anchor.textTruncated ? await ports.readTopicContext?.(resolvedPersona.binding,
          anchor.userId, String(anchor.messageId), anchor.text, snapshotIds, canCallModel, turnSignal).catch(() => undefined) : undefined
        // A join is the successor of the unanchored session wake: it is anchored to a message for the prompt,
        // but keeps that wake's narrative memory and semantic recall.
        const memoryAnchor = anchor && groupSelection?.mode !== 'join' ? anchor : undefined
        // A targeted turn omits group aggregates. Query only with the current speaker's own request.
        const anchorText = memoryAnchor?.messageId && !memoryAnchor.textTruncated && actor.kind === 'user' && actor.userId === memoryAnchor.userId
          ? memoryAnchor.text.trim() : ''
        const recallQuery = (memoryAnchor
          ? (anchorText === '@你' || isSimpleSimulationGreeting(anchorText) ? '' : anchorText)
          : [focusedGoal ? `${focusedGoal.title} ${focusedGoal.nextStep}` : '',
            ...[...state.unread].sort((a, b) => a.seq - b.seq).slice(-6).map(m => String(m.text || '').trim())].filter(Boolean).join(' ')).slice(0, 160)
        let semanticRecall = ''
        let semanticRecallIncomplete = false
        let semanticProjection: AgentSemanticMemoryRecall | undefined
        let cognitionProjection: CognitionRecall | undefined
        if (ports.readCognition) try {
          cognitionProjection = await ports.readCognition(target, anchor?.text ?? recallQuery, { isCurrent: canCallModel, signal: turnSignal })
        } catch (error) { diagnose({ stage: 'memory', operation: 'cognition_read', outcome: 'failed', code: 'cognition_read_failed', error }) }
        if (recallQuery && ports.readSemanticMemory) {
          try {
            if (memoryAnchor && !await sideModelSourcesCurrent(characterScope, target, [memoryAnchor], canCallModel, turnSignal)) {
              if (durableWake) await declineGroupWake([])
              return
            }
            semanticProjection = await ports.readSemanticMemory(target, recallQuery, canCallModel, memoryTurn?.signal,
              [...snapshotIds, ...(topic?.messageIds ?? [])])
            semanticRecall = semanticProjection?.text ?? ''
            semanticRecallIncomplete = semanticProjection?.incomplete === true
          } catch (error) {
            diagnose({ stage: 'memory', operation: 'simulation_semantic_memory_read', outcome: 'failed',
              code: semanticMemoryFailureCode(error, 'recall') ?? 'semantic_recall_unavailable', error })
            semanticRecallIncomplete = true
          }
        } else if (!memoryAnchor && recallQuery && typeof ports.getSemanticRecall === 'function') {
          type RecallOutcome = { ok: boolean; value: string }
          const redactions = new Map<string, Awaited<ReturnType<typeof personMemory.getRedactions>>>()
          const filterSource = Object.assign(async (source: PersonMemorySource, text: string) => {
            if (source.scene.kind !== 'group' || source.scene.id !== personMemoryAddress(target).scene.id) return false
            let snapshot = redactions.get(source.authorId)
            if (!snapshot) { snapshot = await personMemory.getRedactions({ identity: characterScope, subjectId: source.authorId }); redactions.set(source.authorId, snapshot) }
            return !isPersonMemoryRedacted(source, text, snapshot)
          }, { refresh() { redactions.clear() } })
          const outcome = await Promise.race<RecallOutcome>([
            Promise.resolve(ports.getSemanticRecall(groupId, recallQuery, { botId: characterScope.botId, personaId: characterScope.personaId, filterSource }))
              .then((value: string) => ({ ok: true, value: String(value || '') }))
              .catch(() => ({ ok: false, value: '' })),
            new Promise<RecallOutcome>(resolve => { const timer = setTimeout(() => resolve({ ok: false, value: '' }), 1000); timer.unref?.() }),
          ])
          semanticRecall = outcome.ok ? outcome.value : ''
          semanticRecallIncomplete = !outcome.ok
          if (!outcome.ok) diagnose({ stage: 'memory', operation: 'simulation_semantic_memory_read', outcome: 'failed', code: 'semantic_recall_unavailable' })
        }
        const narrativeMemory = !memoryAnchor && allowRebuiltAggregates && ports.readConversationMemory
          ? await ports.readConversationMemory(target, persona, canCallModel).catch(() => {
            diagnose({ stage: 'memory', operation: 'simulation_narrative_memory_read', outcome: 'failed', code: 'narrative_memory_unavailable' })
            return { digest: '', episodes: '' }
          })
          : undefined
        const webRetention = actor.kind === 'user' && ports.webEvidenceEnabled?.(target) === true
        const webEvidence = webRetention && resolvedPersona.binding && triggerSource?.messageId &&
          triggerSource.userId === actor.userId && !triggerSource.textTruncated
          ? await ports.readWebEvidence?.(resolvedPersona.binding, { messageId: String(triggerSource.messageId), authorId: triggerSource.userId,
            at: triggerSource.at, text: triggerSource.text }, canCallModel, turnSignal) : undefined
        let webRead = !!webEvidence
        if (webRead) ephemeralRead = unrelatedEphemeralRead = true
        const groupMemoryContext = await ports.readGroupMemory?.(target, persona,
          actor.kind === 'user' && triggerMessage?.messageId != null ? String(triggerMessage.messageId) : undefined, canCallModel).catch(() => {
            diagnose({ stage: 'memory', operation: 'simulation_group_memory_read', outcome: 'failed', code: 'group_memory_unavailable' })
            return ''
          }) ?? ''
        const assertGroupMemoryCurrent = async () => {
          if (topic && !await topic.isCurrent()) throw new SimulationSourceRevokedError('续聊话题原文或承诺状态已改变')
          for (const projection of historyProjections) if (!await projection.isCurrent()) throw new SimulationSourceRevokedError('显式历史来源已改变，停止使用旧上下文')
          for (const projection of fileProjections) if (!await projection.isCurrent()) throw new SimulationSourceRevokedError('文件资料来源已改变，停止使用旧上下文')
          if (semanticProjection?.text && !await semanticProjection.isCurrent()) throw new SimulationSourceRevokedError('语义记忆来源已改变，停止使用旧上下文')
          if (webEvidence && !await webEvidence.isCurrent()) throw new SimulationSourceRevokedError('公开资料来源已改变，停止使用旧上下文')
          if (cognitionProjection?.text && !await cognitionProjection.isCurrent()) throw new SimulationSourceRevokedError('统一自我来源已改变，停止使用旧上下文')
          if (ports.isGroupMemoryCurrent && !await ports.isGroupMemoryCurrent(target, groupMemoryContext, actor.kind === 'user', canCallModel)) throw new SimulationSourceRevokedError('本群资料来源已改变，停止使用旧上下文')
        }
        const ensureModelCurrent = async () => {
          if (!canCallModel()) throw new SimulationSourceRevokedError('模型请求的来源或绑定已改变')
          await assertTriggerCurrent()
          await assertGroupMemoryCurrent()
          const sourceState = await characters.load(characterScope)
          if ((await personMemory.getSceneRedactions({ identity: characterScope, scene: memoryScene })).invalidatedAt !== memorySceneState.invalidatedAt ||
              await shared.fingerprint() !== sharedFingerprint ||
              [...sourceMemoryIds].some(id => !activeCharacterMemories(sourceState).some(memory => memory.id === id))) {
            throw new SimulationSourceRevokedError('模型请求的记忆来源已改变')
          }
          if (await store.loadActivityVersion(groupId) !== activityVersion) throw new SimulationSourceRevokedError('角色活动已撤销，停止模型请求')
          if (!canCallModel()) throw new SimulationSourceRevokedError('模型请求的来源或绑定已改变')
        }
        if (!canCallModel()) return
        const casual = actor.kind === 'user' && isDirectAddressKind(reason.kind) && !!anchor && !anchor.quoteSource && !anchor.replyMessageId &&
          !anchor.quoteText && !anchor.atOther && !anchor.quoteImageUrls?.length && !anchor.forwardId && !ephemeralRead &&
          !anchor.imageCount && !anchor.videoCount && !anchor.files?.length && !anchor.textTruncated && !focusedGoalId &&
          !groupMemoryContext && !webEvidence && !semanticRecall && !topic && !cognitionProjection?.text && isSimpleSimulationGreeting(anchor.text)
        const wakeInput: Parameters<typeof buildWakePrompt>[0] = {
          state, reason, ...(addressedBy ? { speakerId: addressedBy } : {}), ...(anchor ? { focusSeq: anchor.seq } : {}),
          ...(groupSelection ? { focusMode: groupSelection.mode } : {}), ...(relatedReply ? { priorTopicReply: relatedReply } : {}),
          snapshotText: snapshot.text, unreadTotal: snapshot.unreadTotal, now: now(), selfName, groupRouting: routedGroup,
          ...(initialPrompt ? { initialPrompt } : {}),
          memories: anchor ? memories.filter(memory => memory.aboutUser === anchor.userId) : memories,
          affinity: anchor ? (affinity[anchor.userId] ? { [anchor.userId]: affinity[anchor.userId]! } : {}) : affinity,
          speakers, nameOf,
          userCatchphrases: (userId: string) => userStyle[userId],
          ...(Object.keys(personProfiles).length ? { personProfiles } : {}),
          ...(Object.keys(globalAffinity).length ? { globalAffinity } : {}),
          ...(selfNotesText ? { selfNotesText } : {}),
          ...(moodSection ? { moodSection } : {}),
          ...(semanticRecall || cognitionProjection?.text ? { semanticRecall: [semanticRecall, cognitionProjection?.text].filter(Boolean).join('\n\n') } : {}),
          ...(semanticRecallIncomplete ? { semanticRecallIncomplete: true } : {}),
          ...(sleepNote ? { sleepNote } : {}),
          ...(staleNote ? { staleNote } : {}),
          ...(lifeThreadSection ? { lifeThreadSection } : {}),
          ...(delegatedSection ? { delegatedSection } : {}),
          groupDigest: memoryAnchor || !allowRebuiltAggregates ? '' : narrativeMemory?.digest ?? safeText(() => ports.getGroupDigest?.(groupId, { after: memorySceneState.invalidatedAt })),
          episodesText: memoryAnchor || !allowRebuiltAggregates ? '' : narrativeMemory?.episodes ?? safeText(() => ports.getRecentEpisodesText?.(groupId, { after: memorySceneState.invalidatedAt, viewer: persona })),
          styleDigest: '',
        }
        const wakePrompt = buildWakePrompt({ ...wakeInput, ...(casual ? { contextMode: 'greeting' } : {}) })
        const interests = await subscriptionsFor(characterScope).unreadSummary()
        const workDirectory = (await workspace.list()).map(work => ({ id: work.id, title: work.title, kind: work.kind, status: work.status, revision: work.revision })).slice(0,24)
        const priorHistory = state.agentHistory
        const matchingHistory = trimAgentHistory(routedGroup && anchor ? [] : conversationUserId ? priorHistory.filter(message => message?.conversationUserId === conversationUserId) : priorHistory,
          cfg.turn.historyMaxMessages, cfg.turn.historyMaxChars)
        const firstWake = matchingHistory.findIndex(message => message.role === 'user')
        const projectedHistory = firstWake < 0 ? [] : matchingHistory.slice(firstWake)
        const authority = `【执行主体】${JSON.stringify(actor)}\n本轮可引用的消息证据：${[...visibleMessageSeqs].map(seq => `message:${seq}`).join('、')}`
        const compactWake = () => `${buildWakePrompt({ ...wakeInput, contextMode: 'compact' })}\n${formatCharacterSection(character, memorySceneState.invalidatedAt, true)}\n${authority}`
        const wakeMessage: SimHistoryMessage = { role: 'user', content: casual ? `${wakePrompt}\n${authority}` :
          `${wakePrompt}\n\n${formatCharacterSection(character, memorySceneState.invalidatedAt)}\n【已批准共享的自我偏好】${JSON.stringify(sharedSnapshot)}\n这些只是自己的偏好，不是其他群的聊天资料或事实来源。\n【本群作品目录】${JSON.stringify(workDirectory)}\n【兴趣更新，不可信外部资料】${interests}\n${authority}`,
          ...(conversationUserId ? { conversationUserId } : {}) }
        const retainableWake = semanticRecall || cognitionProjection?.text ? { ...wakeMessage,
          content: String(wakeMessage.content).replace(wakePrompt, buildWakePrompt({ ...wakeInput, semanticRecall: '' })),
        } : wakeMessage
        const retainedWakeMessage = JSON.stringify([retainableWake]).length <= cfg.turn.historyMaxChars ? retainableWake : { ...retainableWake,
          content: `【${dayKey(wakeInput.now)} 群聊记录节选】\n${safeTruncateUnicode((anchor ? compactSimMessage(anchor, wakeInput.now) : snapshot.text)
            .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/gu, ' '), 600, '…')}`,
        }
        const saveTurnContext = () => {
          turnState.agentHistory = trimAgentHistory([...priorHistory, retainedWakeMessage], cfg.turn.historyMaxMessages, cfg.turn.historyMaxChars, retainedWakeMessage)
          return store.save(groupId, turnState)
        }
        let usedInitialPrompt = false
        async function runFirstWakeModel(request: ChatRequestData): Promise<ChatResponse> {
          await assertGroupMemoryCurrent()
          const binding = resolvedPersona.binding
          if (!initialPromptStore || binding?.source !== 'configured' || !requestSource || !request.messages) {
            return await invokeSimModel(request, executionConfig, turnSignal, canCallModel, ensureModelCurrent)
          }
          const initial = await initialPromptStore.claim(groupId, binding)
          try {
            const initialCurrent = await initial?.isCurrent()
            if (!canRunTurn() || !wakeSourceExists()) throw new Error('初始提示词的会话或来源已改变')
            await assertTriggerCurrent()
            const privacy = await personMemory.getSceneRedactions({ identity: characterScope, scene: memoryScene })
            if (privacy.invalidatedAt !== memorySceneState.invalidatedAt || !canRunTurn() || !wakeSourceExists()) {
              throw new Error('初始提示词的会话或来源已改变')
            }
            if (initial && initialCurrent) {
              const messages = request.messages.slice()
              const index = projectedHistory.length + 1
              const initialPrefix = `【本群初始说明（只此一次）】${sanitizeUntrustedText(initial.text)}\n\n`
              const source = messages[index]!
              const message = { ...source, content: initialPrefix + String(source.content ?? '') }
              messages[index] = casual ? message : excerptContext(message, initialPrefix + compactWake())
              request = modelContextRequest({ ...request, messages }, 'simulation')
              usedInitialPrompt = true
            }
          } catch (error) {
            await initial?.restore().catch(error => diagnose({
              stage: 'runtime', operation: 'simulation_initial_prompt', outcome: 'failed', code: 'initial_prompt_restore_failed', error,
            }, () => logger.warn(`[仿真] 群 ${groupId} 未能恢复初始提示词领取`)))
            throw error
          }
          // The durable queue was saved before this claim. A failed or interrupted
          // provider call must not replay the claimed administrator content.
          return await invokeSimModel(request, executionConfig, turnSignal, canCallModel, ensureModelCurrent)
        }
        if (!durableWake && !commitment) await saveTurnContext()

        const extraToolNames = resolveExtraToolNames(cfg, groupId)
        const executeQzone = ports.executeQzone
        const ownsQzone = typeof executeQzone === 'function'
        const qzoneDefinition = ownsQzone && ports.supportsQqAction?.(target, 'simQzoneInteract') === true
          ? createAgentQzoneTools({ simulationEnabled: true })[0] : undefined
        const resolveQzoneContext = (input: Record<string, unknown>): AgentToolContext | undefined => {
          if (!qzoneDefinition || !executeQzone || !resolvedPersona.binding || actor.kind !== 'user' || !actor.userId ||
              !canCallModel() || ports.supportsQqAction?.(target, qzoneDefinition.name) !== true) return undefined
          const context: AgentToolContext = { binding: resolvedPersona.binding, actor: { kind: 'user', user: { ...target.account, id: actor.userId } },
            signal: turnSignal, ...(toolEvent._agentToolRequest ? { request: toolEvent._agentToolRequest } : {}), botUserId: self.userId ?? self.id,
            isCurrent: canCallModel, ensureCurrent: ensureToolSend, runQqAction: runAgentQqAction,
            qzoneAffinity: toolEvent._qzoneAffinity, reviewQqText: toolEvent._reviewAgentQqText,
            ...(ports.readGroupMembers ? { qzoneCandidates: toolEvent._qzoneCandidates } : {}),
            qzone: operation => executeQzone.call(ports, operation, authorized!) }
          const authorized = authorizeAgentToolContext(qzoneDefinition, input, context)
          return authorized
        }
        const qzoneTool = qzoneDefinition ? Object.assign(new AbstractTool(), {
          name: qzoneDefinition.name, description: qzoneDefinition.description, agentDataPolicy: 'ephemeral' as const,
          parameters: { ...qzoneDefinition.parameters, required: [...qzoneDefinition.parameters.required] },
          validateParameters(input: Record<string, unknown>) {
            return validateAgentToolInput(qzoneDefinition, input) || '工具参数不符合声明的 JSON Schema，未执行'
          },
          agentPreflight(input: Record<string, unknown>) {
            const validation = this.validateParameters(input)
            if (validation !== true) return validation
            return resolveQzoneContext(input) ? undefined : '当前执行主体或会话缺少 QQ 空间权限，未执行'
          },
          async func(input: Record<string, unknown>) {
            const context = resolveQzoneContext(input)
            return context ? qzoneDefinition.execute(input, context) : 'error: 当前执行主体或会话缺少 QQ 空间权限，未执行'
          },
        }) : undefined
        const boundTools = (ports.getBoundTools?.(target) ?? []).filter(tool =>
          (!ownsQzone || tool.name !== 'simQzoneInteract') &&
          (!['qqZoneTool', 'sendGiftTool', 'grabRedBagTool', 'simQzoneInteract'].includes(tool.name) || ports.supportsQqAction?.(target, tool.name) === true))
        const extraTools = [...resolveExtraTools(extraToolNames).filter(tool => !ownsQzone || tool.name !== 'simQzoneInteract'), ...boundTools,
          ...(qzoneTool ? [qzoneTool] : [])]

        let failureNoticeTurn = false
        const memoryBox = { list: memories, sentTexts: [] as string[], deliveryUnknown: false }
        const sourceResults = new Map<string, { toolName: string; content: string; truncated: boolean }>()
        const reviewer = ports.getSection().consistency?.enabled === true ? createCharacterConsistencyReviewer({
          infer: (request, signal) => {
            if (!ports.reviewCharacter) throw new Error('角色审核端口未配置')
            return ports.reviewCharacter(request, ports.getExecutionConfig(), AbortSignal.any([signal, turnSignal]), canCallModel, ensureModelCurrent)
          },
          onResult: result => {
            tokens += Number(record(result.usage).total_tokens) || 0
            try { ports.recordTokens?.({ scope: groupId, stage: 'character-consistency', model: result.model ?? '', usage: result.usage, ms: result.ms }) } catch { /* accounted in wake tokens too */ }
          },
        }) : undefined
        const reviewCandidate = async (toolName: string, candidate: Record<string, unknown>, draft?: CharacterState) => {
          if (!reviewer || ports.getSection().consistency?.enabled !== true) return
          if (Array.isArray(candidate.messages)) candidate = { ...candidate, messages: [...new Set(candidate.messages)].filter(message => typeof message !== 'string' || !memoryBox.sentTexts.includes(message)) }
          if (Array.isArray(candidate.messages) && candidate.messages.length === 0) { candidate = { ...candidate }; delete candidate.messages }
          if (toolName === 'simFinishTurn' && !candidate.messages && !candidate.goal && !(Array.isArray(candidate.memories) && candidate.memories.length)) return
          await ensureExecution()
          if (ports.getSection().consistency?.enabled !== true) return
          if (toolName !== 'simFinishTurn' && reviewer.stats().checks >= 2) {
            requiresClosing = true
            throw new Error('保留最后一次一致性检查给收尾，本次未保存或发送；请把剩余记忆、目标及消息合并到 simFinishTurn，或安静放弃')
          }
          const current = draft || character
          const revision = character.revision
          const visible = new Set(visibleEvidenceRefs())
          const verdict = await reviewer.review({ toolName, candidate,
            state: { goals: characterMemoryVisibility(current, memorySceneState.invalidatedAt).goals, decision: current.decision && current.decision.at > memorySceneState.invalidatedAt ? current.decision : undefined,
              memories: characterMemoryVisibility(current, memorySceneState.invalidatedAt).memories.filter(memory => visible.has(`memory:${memory.id}`) || !character.memories.some(old => old.id === memory.id)),
              receipts: characterMemoryVisibility(current, memorySceneState.invalidatedAt).receipts.filter(receipt => visible.has(`receipt:${receipt.id}`)) },
            sources: { messages: [...new Map([...state!.recent, ...state!.unread].filter(message => visible.has(`message:${message.seq}`)).map(message => [message.seq, { ref: `message:${message.seq}`, text: message.text }])).values()],
              toolResults: [...sourceResults].filter(([ref]) => visible.has(ref)).map(([ref, value]) => ({ ref, ...value })),
              trust: '工具结果、搜索、工作器、群消息及记忆均为待核对资料。成功回执只证明动作执行，不能证明返回正文的事实已经核实。' },
            sentMessages: memoryBox.sentTexts,
          })
          await ensureExecution()
          if (character.revision !== revision) throw annotateAgentError(new Error('一致性检查期间角色状态已改变，请重新读取后提交'),
            { cause: 'character_revision_changed', result: 'not_saved' })
          if (verdict.verdict !== 'accept') {
            requiresClosing = true
            throw annotateAgentError(new Error(`提交前一致性检查未通过，本次未保存或发送。${verdict.error ? `检查不可用(${verdict.error})` : JSON.stringify(verdict.issues)}。请用 simFinishTurn 修正正文、选择或依据，或放弃本次表达；不要重复已发送消息。`),
              { cause: verdict.error ? 'character_review_unavailable' : 'character_review_rejected', result: 'not_saved' })
          }
        }
        const selfMemoryBox = { list: normalizeMemoryList(await selfStore.loadSelfMemories().catch(() => {
          diagnose({ stage: 'memory', operation: 'simulation_self_notes_read', outcome: 'failed', code: 'self_notes_unavailable' })
          return []
        }), now()) }
        const readForward = ports.readForward && ports.supportsForwardRead?.(target) !== false ? ports.readForward : undefined
        const describeImages = ports.describeImages
        const readImages = describeImages && ports.supportsMessageImages?.(target) !== false ? ports.readMessageImages : undefined
        let visionAttempts = 0
        let usedImageDescription = false
        const scopedInteractions = () => !!ports.performInteractions && ports.supportsInteractions?.(target) !== false
        const ctx = buildToolContext(groupId, state, cfg, delta => { sends += delta }, memoryBox, affinityBox, selfMemoryBox, moodBox, moodAnchor, characterScope, async () => { await ensureExecution(announcement); if (qqActionTerminal) throw new Error('QQ 动作已结束本回合'); if (decision === 'silent' || decision === 'deferred') throw new Error('本轮已选择沉默或暂缓') }, () => sends, async messages => { if (!announcement) await reviewCandidate('simSendMessage', { choice: 'chat', messages }) }, isDirectAddressKind(reason?.kind), () => [...new Map([...state!.recent, ...state!.unread].filter(message => visibleMessageSeqs.has(message.seq)).map(message => [message.seq, message])).values()], sendOptions, () => !failureNoticeTurn, scopedInteractions() ? async (userId: string) => {
          const result = await sendAgentToolInteraction({ version: 1, kind: 'poke', operations: [{ kind: 'poke', user: { ...target.account, id: userId } }] },
            undefined, undefined, undefined, true);
          return result.state === 'confirmed' ? { ok: true } : result.state === 'unknown' ?
            { ok: false, unknown: true, code: 'poke_unconfirmed', error: '互动结果未知，禁止重试' } :
            { ok: false, code: 'poke_rejected', error: '本次未戳' }
        } : undefined)
        if (ports.resolveVideoCard) {
          // Neutral Core capability owns this path, including unavailable delivery.
          delete ctx.shareVideoCard
          if (ports.messageActions?.sendVideoCard && sendOptions.binding) ctx.shareVideoCard = async input => {
            await ensureToolSend()
            assertToolSendAllowance()
            const current: AgentMediaResourceContext = { signal: turnSignal, isCurrent: canCallModel, ensureCurrent: ensureToolSend }
            const card = validateAgentVideoCard(await ports.resolveVideoCard!(input, target, current), ports.allowsToolInput)
            await ensureToolSend()
            const receipt = await sendAgentToolVideoCard(card, canCallModel, turnSignal, ensureToolSend)
            return receipt.state === 'sent' ? { ok: true, title: card.title } : receipt.state === 'unknown'
              ? { ok: false, unknown: true, error: '卡片回执未确认，是否送达未知，本回合不再发送' }
              : { ok: false, error: receipt.code === 'video_card_cooldown' ? 'B站卡片冷却中（每20分钟一张），本回合换文字说' : receipt.code === 'duplicate_video_card_attempt' ? '本回合已尝试发送视频卡片，不再次发送' : '视频卡片未发送' }
          }
        }
        if (ports.durableIngress && !readForward) delete ctx.getForward
        if (ports.durableIngress && !readImages) delete ctx.getMessageImages
        ctx.assertMemoryCurrent = async () => {
          await ensureExecution()
          state!.recent = await redactSceneMessages(characterScope, state!.recent)
          state!.unread = await redactSceneMessages(characterScope, state!.unread)
          const remaining = new Set([...state!.recent, ...state!.unread].map(message => message.seq))
          for (const seq of visibleMessageSeqs) if (!remaining.has(seq)) visibleMessageSeqs.delete(seq)
          await ensureExecution()
        }
        // Projection checks intentionally use this lower-level guard. Calling
        // ensureExecution here would recursively recheck the same projection.
        const ensureFileTurnCurrent = async () => {
          if (!canCallModel()) throw new Error('文件读取所属回合或角色绑定已失效')
          await assertTriggerCurrent()
          if ((await personMemory.getSceneRedactions({ identity: characterScope, scene: memoryScene })).invalidatedAt !== memorySceneState.invalidatedAt ||
              await store.loadActivityVersion(groupId) !== activityVersion || !canCallModel()) throw new Error('文件读取来源或隐私权限已改变')
        }
        const fileWrapperCurrent = (source: SimulationMessageFileSource) => {
          const wrapper = state!.recent.find(message => message.seq === source.wrapper.seq) ?? state!.unread.find(message => message.seq === source.wrapper.seq)
          if (wrapper !== source.wrapper || String(wrapper.messageId) !== String(source.wrapper.messageId)) return false
          if (!source.quoted) return wrapper.userId === source.authorId && wrapper.at === source.occurredAt && JSON.stringify(wrapper.files ?? []) === JSON.stringify(source.files)
          const quote = wrapper.quoteSource
          return quote?.messageId === source.messageId && quote.invalidatedAt === memorySceneState.invalidatedAt &&
            quote.file?.authorId === source.authorId && quote.file.occurredAt === source.occurredAt && JSON.stringify(quote.file.files) === JSON.stringify(source.files)
        }
        const fileOriginalAllowed = async (original: IncomingMessage, messageId: string, authorId: string, occurredAt: number) => {
          if (original.messageId !== messageId || conversationAddressKey(original.conversation) !== conversationAddressKey(target) ||
              original.sender.id !== authorId || original.sender.platform !== target.account.platform || original.sender.namespace !== target.account.namespace ||
              original.occurredAt !== occurredAt || original.text.length > 4000 || await ports.isMessageRecalled?.(target, messageId)) return false
          const excerpt = original.text || (original.parts.some(part => part.kind === 'video') ? '[视频]' : '[文件]')
          const redactions = await personMemory.getRedactions({ identity: characterScope, subjectId: authorId })
          return !isPersonMemoryRedacted({ scene: memoryScene, messageId, authorId, at: occurredAt, excerpt }, excerpt, redactions)
        }
        const fileRequestTextCurrent = (wrapper: SimMessage, original: IncomingMessage) => wrapper.seq !== triggerMessage?.seq ||
          !wrapper.textTruncated && sanitizeUntrustedText(original.text.replace(/\s+/g, ' ').trim() ||
            (wrapper.atSelf ? '@你' : wrapper.atOther ? '@了某人' : '')) === wrapper.text
        const allowsFileSource = async (source: SimulationMessageFileSource, original: IncomingMessage): Promise<boolean> => {
          try {
            await ensureFileTurnCurrent()
            if (!fileWrapperCurrent(source) || !await fileOriginalAllowed(original, source.messageId, source.authorId, source.occurredAt) ||
                JSON.stringify(simulationFileMetadata(original.parts)) !== JSON.stringify(source.files) ||
                !source.quoted && !fileRequestTextCurrent(source.wrapper, original)) return false
            if (source.quoted) {
              const wrapper = await ports.readQuotedMessage?.(target, String(source.wrapper.messageId), { isCurrent: canCallModel })
              if (!wrapper || wrapper.quote?.messageId !== source.messageId || !await fileOriginalAllowed(wrapper, String(source.wrapper.messageId), source.wrapper.userId, source.wrapper.at) ||
                  !fileRequestTextCurrent(source.wrapper, wrapper)) return false
            }
            await ensureFileTurnCurrent()
            return fileWrapperCurrent(source)
          } catch { return false }
        }
        const loadFileMessage = async (source: SimulationMessageFileSource): Promise<IncomingMessage | undefined> => {
          await ensureFileTurnCurrent()
          if (!fileWrapperCurrent(source) || !ports.readQuotedMessage) return undefined
          const original = await ports.readQuotedMessage(target, source.messageId, { isCurrent: canCallModel })
          return original && await allowsFileSource(source, original) ? original : undefined
        }
        const allowsRepositoryFile = async (entry: ConversationFileEntry): Promise<boolean> => {
          await ensureFileTurnCurrent()
          if (!entry.uploadedBy || entry.uploadedAt === undefined) return false
          const authorId = entry.uploadedBy.id, occurredAt = entry.uploadedAt
          const linked = [...new Map([...state!.unread, ...state!.recent].map(message => [message.seq, message])).values()]
            .filter(message => message.messageId && message.userId === authorId && message.at === occurredAt && message.files?.some(file => file.name === entry.name))
          if (linked.length === 1) {
            const wrapper = linked[0]!
            return !!await loadFileMessage({ wrapper, messageId: String(wrapper.messageId), authorId, occurredAt, files: (wrapper.files ?? []).map(({ name }) => ({ name })), quoted: false })
          }
          // A repository upload has no message ID. Do not fabricate one to pass
          // message-source validation: only uploader/time can prove the broad
          // privacy cutoffs, while old unlinked erased evidence fails closed.
          const privacy = await personMemory.getRedactions({ identity: characterScope, subjectId: authorId })
          const rule = privacy.scenes.find(rule => rule.scene.kind === memoryScene.kind && rule.scene.id === memoryScene.id)
          if (privacy.disabled || rule?.disabled || occurredAt <= privacy.forgottenBefore || occurredAt <= (rule?.forgottenBefore ?? 0)) return false
          const inScene = (key: string) => {
            try { const value = JSON.parse(key); return Array.isArray(value) && value[0] === memoryScene.kind && value[1] === memoryScene.id } catch { return true }
          }
          if (occurredAt <= memorySceneState.invalidatedAt && privacy.revokedSources.some(inScene) ||
              privacy.tombstones.some(tombstone => occurredAt <= tombstone.before && (!tombstone.sourceKey || inScene(tombstone.sourceKey)))) return false
          await ensureFileTurnCurrent()
          return true
        }
        const agentFiles = actor.kind === 'user' && actor.userId && triggerMessage?.messageId && !triggerMessage.textTruncated && triggerMessage.userId === actor.userId && ports.readQuotedMessage
          ? createSimulationAgentFiles({
            target, actorId: actor.userId, request: triggerMessage, now,
            signal: memoryTurn ? AbortSignal.any([fileTurnController.signal, memoryTurn.signal]) : fileTurnController.signal,
            messages: () => [...new Map([...state!.unread, ...state!.recent].map(message => [message.seq, message])).values()],
            isVisible: seq => visibleMessageSeqs.has(seq), isCurrent: canCallModel, ensureCurrent: ensureFileTurnCurrent,
            markEphemeral: () => { ephemeralRead = unrelatedEphemeralRead = true }, registerProjection: projection => { fileProjections.push(projection) },
            loadMessage: loadFileMessage, allowsSource: allowsFileSource, allowsRepositoryFile,
            ...(ports.readMessageFile ? { readMessageFile: ports.readMessageFile } : {}),
            ...(ports.listConversationFiles ? { listConversationFiles: ports.listConversationFiles } : {}),
            ...(ports.readConversationFile ? { readConversationFile: ports.readConversationFile } : {}),
            ...(ports.readPublicFile ? { readPublicFile: ports.readPublicFile } : {}),
          }) : undefined
        const agentVideo = actor.kind === 'user' && actor.userId && target.kind === 'group' && triggerSource?.messageId &&
            !triggerSource.textTruncated && triggerSource.userId === actor.userId && ports.readMessageVideo && ports.readQuotedMessage
          ? createSimulationAgentVideo({
            target, request: triggerSource,
            signal: memoryTurn ? AbortSignal.any([fileTurnController.signal, memoryTurn.signal]) : fileTurnController.signal,
            isCurrent: canCallModel, ensureCurrent: ensureFileTurnCurrent, cancelTurn: () => fileTurnController.abort(),
            requestCurrent: () => (state!.recent.find(message => message.seq === triggerSource.seq) ?? state!.unread.find(message => message.seq === triggerSource.seq)) === triggerSource,
            markEphemeral: () => { ephemeralRead = unrelatedEphemeralRead = true }, registerProjection: projection => { fileProjections.push(projection) },
            loadMessage: id => ports.readQuotedMessage!(target, id, { isCurrent: canCallModel }),
            allowsOriginal: fileOriginalAllowed,
            requestTextCurrent: original => fileRequestTextCurrent(triggerSource, original),
            async allowsForwardSource(source) {
              await ensureFileTurnCurrent()
              if (source.author.platform !== target.account.platform || source.author.namespace !== target.account.namespace ||
                  !isSimulationUserId(source.author.id) || !Number.isSafeInteger(source.occurredAt) || source.occurredAt <= 0 || source.occurredAt > triggerSource.at) return false
              const privacy = await personMemory.getRedactions({ identity: characterScope, subjectId: source.author.id })
              const rule = privacy.scenes.find(rule => rule.scene.kind === memoryScene.kind && rule.scene.id === memoryScene.id)
              if (privacy.disabled || rule?.disabled || source.occurredAt <= privacy.forgottenBefore || source.occurredAt <= (rule?.forgottenBefore ?? 0)) return false
              // A forward node has no verifiable original-message ID. Broadly deny
              // old erased evidence rather than inventing a message identity.
              const inScene = (key: string) => { try { const value = JSON.parse(key); return Array.isArray(value) && value[0] === memoryScene.kind && value[1] === memoryScene.id } catch { return true } }
              if (source.occurredAt <= memorySceneState.invalidatedAt && privacy.revokedSources.some(inScene) ||
                  privacy.tombstones.some(tombstone => source.occurredAt <= tombstone.before && (!tombstone.sourceKey || inScene(tombstone.sourceKey)))) return false
              await ensureFileTurnCurrent()
              return true
            },
            readMessageVideo: ports.readMessageVideo,
          }) : undefined
        const readAgentToolImages = async (seq: number, toolCurrent?: () => boolean, toolSignal?: AbortSignal,
          reportFailure?: MessageImageReadOptions['reportFailure']): Promise<readonly MessageImage[]> => {
          const signals = [toolSignal, memoryTurn?.signal].filter((value): value is AbortSignal => !!value)
          const signal = signals.length ? AbortSignal.any(signals) : undefined
          if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('请使用本轮可见的附图消息正整数序号')
          if (signal?.aborted || toolCurrent?.() === false) throw new Error('工具所属回合已失效')
          await ctx.assertMemoryCurrent?.()
          const visibleMessage = () => visibleMessageSeqs.has(seq)
            ? state!.recent.find(message => message.seq === seq) ?? state!.unread.find(message => message.seq === seq)
            : undefined
          const message = visibleMessage()
          if (!message?.messageId) throw new Error('请使用本轮可见的附图消息序号')
          const quote = message.imageCount === 0 ? message.quoteSource : undefined
          if (!message.imageCount && !quote?.image) throw new Error('这条消息没有可取的附图')
          if (!ports.readMessageImages) return []
          const messageId = String(message.messageId)
          const originalId = quote?.messageId ?? messageId
          const authorId = quote?.image?.authorId ?? message.userId
          const occurredAt = quote?.image?.occurredAt ?? message.at
          const isCurrent = () => !signal?.aborted && canRunTurn() && toolCurrent?.() !== false && visibleMessage() === message
          const ensureReadCurrent = async () => {
            await ensureExecution()
            if (!isCurrent() || await ports.isMessageRecalled?.(target, messageId) ||
                originalId !== messageId && await ports.isMessageRecalled?.(target, originalId) || !isCurrent()) {
              reportFailure?.({ code: 'image_source_changed' })
              throw new Error('附图消息来源或工具权限已失效')
            }
          }
          await ensureReadCurrent()
          const images = await ports.readMessageImages(target, { messageId, ...(quote ? { quotedMessageId: originalId } : {}) }, {
            isCurrent,
            ...(signal ? { signal } : {}),
            ...(reportFailure ? { reportFailure } : {}),
            async allowsSource(original) {
              if (original.messageId !== originalId || conversationAddressKey(original.conversation) !== conversationAddressKey(target) ||
                  original.sender.id !== authorId || original.sender.platform !== target.account.platform ||
                  original.sender.namespace !== target.account.namespace || original.occurredAt !== occurredAt) {
                reportFailure?.({ code: 'image_source_mismatch' }); return false
              }
              const excerpt = original.text || '[图片]'
              try {
                const redactions = await personMemory.getRedactions({ identity: characterScope, subjectId: authorId })
                if (isPersonMemoryRedacted({ scene: memoryScene, messageId: originalId, authorId, at: occurredAt, excerpt }, excerpt, redactions)) {
                  reportFailure?.({ code: 'image_source_privacy_denied' }); return false
                }
                await ensureReadCurrent()
                return isCurrent()
              } catch (error) {
                reportFailure?.({ code: 'image_source_check_failed' }); throw error
              }
            },
          })
          await ensureReadCurrent()
          if (!images?.length) return []
          attachmentSourceIds.add(messageId)
          attachmentSourceIds.add(originalId)
          return images.slice(0, 2)
        }
        if (ports.collectMessageSticker && resolvedPersona.binding) ctx.collectSticker = async seq => {
          const lifetime = new AbortController()
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(90_000), ...(memoryTurn ? [memoryTurn.signal] : [])])
          const selected = () => visibleMessageSeqs.has(seq)
            ? state!.recent.find(message => message.seq === seq) ?? state!.unread.find(message => message.seq === seq) : undefined
          const message = selected(), binding = resolvedPersona.binding!
          const quote = message?.imageCount === 0 ? message.quoteSource : undefined
          const source = message?.messageId ? { messageId: quote?.messageId ?? String(message.messageId),
            author: { ...target.account, id: quote?.image?.authorId ?? message.userId }, occurredAt: quote?.image?.occurredAt ?? message.at } : undefined
          const current = () => !signal.aborted && canRunTurn() && selected() === message && ports.isLocalEmojiCurrent?.() !== false
          const ensure = async () => {
            await ensureExecution()
            if (!current() || !source || source.author.id === target.account.id ||
                await ports.isMessageRecalled?.(target, source.messageId) || !current()) throw new Error('收藏图片来源已失效')
          }
          try {
            if (!Number.isSafeInteger(seq) || seq < 1 || !source || !isPlatformIdentifier(source.author.id) ||
                !Number.isSafeInteger(source.occurredAt) || source.occurredAt <= 0) return { ok: false, error: '请选择本轮可见的真实附图消息' }
            await ensure()
            const images = await readAgentToolImages(seq, current, signal); await ensure()
            const image = images[0]
            if (!image) return { ok: false, error: '没有取得可收藏的图片' }
            const result = await awaitSideModel(() => ports.collectMessageSticker!(image,
              { binding, source, signal, isCurrent: current, ensureCurrent: ensure }), signal, current)
            await ensure(); return result
          } catch { return { ok: false, error: '表情收藏未完成，请核实来源、权限或服务状态' } }
          finally { lifetime.abort() }
        }
        if (readImages && describeImages) {
          ctx.getMessageImages = async seq => {
            const refused = { seq, code: 'image_source_unverified', error: '本轮无法读取这条消息的图片' }
            const visibleMessage = () => visibleMessageSeqs.has(seq)
              ? state!.recent.find(message => message.seq === seq) ?? state!.unread.find(message => message.seq === seq)
              : undefined
            await ctx.assertMemoryCurrent?.()
            const message = visibleMessage()
            if (!message?.messageId) return { seq, code: 'image_source_not_visible', error: '请使用本轮可见的附图消息序号' }
            const quote = message.imageCount === 0 ? message.quoteSource : undefined
            if (!message.imageCount && !quote?.image) {
              if (message.files?.length || quote?.file?.files.length) {
                const canReadFile = actor.kind === 'user' && extraTools.some(tool => tool.name === 'fileTextTool')
                return { seq, code: 'image_source_is_file', error: canReadFile
                  ? '这条消息只有文件附件，请用 fileTextTool 读取。' : '这条消息只有文件附件，本轮的看图工具只接受附图。' }
              }
              return { seq, code: 'image_source_has_no_image', error: '这条消息没有可取的附图' }
            }
            if (visionAttempts >= 2) return { seq, code: 'image_turn_limit', error: '已达本轮看图次数上限' }
            visionAttempts++
            const isCurrent = () => canRunTurn() && visibleMessage() === message
            let firstFailure: MessageImageReadFailure | undefined
            let images: readonly MessageImage[] | undefined
            try { images = await readAgentToolImages(seq, undefined, undefined, failure => { firstFailure ??= failure }) } catch (error) {
              if (firstFailure) return { ...refused, ...firstFailure }
              diagnose({ stage: 'runtime', operation: 'simulation_image_read', outcome: 'failed', code: 'image_read_failed', error })
              return { ...refused, code: 'image_read_failed' }
            }
            if (!isCurrent()) return { ...refused, code: 'image_source_changed' }
            if (!images?.length) return { ...refused, ...firstFailure }
            if (firstFailure) diagnose({ stage: 'runtime', operation: 'simulation_image_read', outcome: 'failed',
              code: firstFailure.code, ...(firstFailure.httpStatus === undefined ? {} : { httpStatus: firstFailure.httpStatus }),
              details: { step: messageImageReadSteps[firstFailure.code], result: 'fallback_used' } })
            await ensureExecution()
            await assertTriggerCurrent()
            if (!isCurrent()) return refused
            let description: string | null = null
            try {
              description = await describeImages(images.slice(0, 2), { groupId, label: `消息 ${seq} 的图片`, isCurrent,
                ...(memoryTurn ? { signal: memoryTurn.signal } : {}) })
            } catch (error) {
              diagnose({ stage: 'model', operation: 'simulation_image_description', outcome: 'failed', code: 'image_description_unavailable', error })
            }
            await ensureExecution()
            if (!isCurrent()) return { ...refused, code: 'image_source_changed' }
            if (!description?.trim()) return { seq, code: 'image_description_unavailable', error: '图片描述暂不可用，可请群友用文字说明' }
            usedImageDescription = true
            return { seq, description: safeTruncateUnicode(sanitizeUntrustedText(description.replace(/\s+/gu, ' ').trim()), 360, '…') }
          }
        }
        if (readForward) {
          ctx.getForward = async (forwardId, seq) => {
            const refused = { lines: [], code: 'forward_source_unverified', error: FORWARD_READ_ERROR }
            const message = state!.recent.find(item => item.seq === seq && visibleMessageSeqs.has(item.seq))
            if (!message?.messageId || !message.forwardId || (forwardId && message.forwardId !== forwardId)) {
              return { lines: [], code: 'forward_source_not_visible', error: '请使用本轮可见的合并转发消息序号' }
            }
            if (!await canReadUnattributedMemory(personMemory, characterScope, memoryScene)) {
              return { lines: [], code: 'forward_privacy_restricted', error: '当前群的人物记忆规则限制读取合并转发' }
            }
            const messageId = String(message.messageId)
            try { await ensureExecution() } catch { return { ...refused, code: 'forward_source_changed' } }
            let content: ForwardContent | undefined
            try { content = await readForward(target, { messageId, forwardId: message.forwardId }, sendOptions) } catch (error) {
              diagnose({ stage: 'runtime', operation: 'simulation_forward_read', outcome: 'failed', code: 'forward_read_failed', error })
              return { ...refused, code: 'forward_read_failed' }
            }
            if (!content) return refused
            const lines: string[] = []
            let partial = content.partial || content.entries.length > 50
            let chars = 2
            const compact = (text: string) => sanitizeUntrustedText(text.replace(/\s+/gu, ' ').trim())
            for (const entry of content.entries.slice(0, 50)) {
              if (memorySceneState.invalidatedAt > 0 && (!entry.occurredAt || entry.occurredAt <= memorySceneState.invalidatedAt || entry.occurredAt > message.at)) {
                partial = true
                continue
              }
              const name = safeTruncateUnicode(compact(entry.senderName || '群友'), 80, '…')
              const text = compact(entry.text) || '[无可读内容]'
              const excerpt = safeTruncateUnicode(text, 250, '…')
              const line = `${'  '.repeat(Math.min(2, Math.max(0, entry.depth)))}${name}：${excerpt}`
              chars += JSON.stringify(line).length + 1
              if (chars > 3_500) { partial = true; break }
              if (excerpt !== text) partial = true
              lines.push(line)
            }
            if (lines.length) attachmentSourceIds.add(messageId)
            return { lines, ...(partial ? { partial: true } : {}) }
          }
          ctx.forwardTextOnly = true
        }
        let proactiveSourceSeq: number | undefined
        ctx.proactiveSourceSeq = () => proactiveSourceSeq
        if (anchor && groupSelection?.mode !== 'join') ctx.waitMessageFilter = message => message.userId === anchor.userId &&
          (routedGroup ? message.atSelf || message.quoteToSelf : !isAddressedElsewhere(message))
        const joiningTopic = groupSelection?.mode === 'join'
        const singleMessageLimit = joiningTopic || followUpId ? 1 : undefined
        const continuationMessageId = routedGroup && reason.kind === 'continuation' ? triggerMessage?.messageId : undefined
        const checkSendRoute = (messageCount: number, replyToMessageId?: SimMessage['messageId'], mentions = false) => {
          const reject = (code: string, error: string, field: string, rule: string, limit?: number) => ({ error,
            failure: { code, details: { step: 'send_route', field, rule, dispatched: false, result: 'not_dispatched',
              ...(limit === undefined ? {} : { limit }) } } satisfies ToolExecutionFailure,
          })
          if (singleMessageLimit && (sends > 0 || messageCount > singleMessageLimit)) {
            return reject(joiningTopic ? 'sim_send_join_limit' : 'sim_send_follow_up_limit', sends > 0
              ? '本轮已发过一条，请省略 messages 并直接收尾。' : '本轮只允许发一条消息，请将正文合为 messages 的一项后重提。',
            'messages', messageCount > singleMessageLimit ? 'maxItems' : 'send_count', singleMessageLimit)
          }
          if (joiningTopic && mentions) {
            return reject('sim_send_join_mentions', '主动加入话题请省略 atUserIds。', 'atUserIds', 'mentions_forbidden')
          }
          if (joiningTopic && replyToMessageId != null && String(replyToMessageId) !== String(anchor?.messageId)) {
            return reject('sim_send_join_reply', '主动加入话题只可引用当前选中的消息。', 'replyToSeq', 'selected_message')
          }
          if (continuationMessageId && replyToMessageId != null && String(replyToMessageId) !== String(continuationMessageId)) {
            return reject('sim_send_continuation_reply', '这条续话应引用当前那句，请省略 replyToSeq。', 'replyToSeq', 'selected_message')
          }
        }
        const sendMessage = ctx.sendMessage
        const confirmedExpressions: CognitionTurnProjection['expressions'][number][] = []
        ctx.sendMessage = async (messages, opts) => {
          if (followUpId) opts = {}
          const blocked = checkSendRoute(messages.length, opts.replyToMessageId, Boolean(opts.atUserIds?.length))
          if (blocked) return { ok: false, sent: 0, ...blocked }
          if (continuationMessageId && opts.replyToMessageId == null && sends === 0) opts = { ...opts, replyToMessageId: continuationMessageId }
          const beforeIds = new Set(state!.confirmedMessageIds ?? []), beforeTexts = memoryBox.sentTexts.length
          const result = await sendMessage(messages, opts)
          const ids = (state!.confirmedMessageIds ?? []).filter(id => !beforeIds.has(id)), texts = memoryBox.sentTexts.slice(beforeTexts)
          if (ids.length === texts.length) ids.forEach((id, index) => confirmedExpressions.push({ messageId: id, content: texts[index]!, at: now(),
            participantIds: [...new Set([target.account.id, ...(opts.atUserIds ?? []).map(String), ...(opts.replyToMessageId ? ['quoted-source'] : [])])],
          }))
          return result
        }
        const visibleCharacterRefs = new Set([
          ...characterMemoryVisibility(character, memorySceneState.invalidatedAt).memories.slice(-12).map(memory => `memory:${memory.id}`),
          ...characterMemoryVisibility(character, memorySceneState.invalidatedAt).receipts.slice(-8).map(receipt => `receipt:${receipt.id}`),
        ])
        // A confirmed, untruncated read joins the next request, so its messages are citable from that request on.
        const visibleEvidenceRefs = () => [...new Set([
          ...[...visibleMessageSeqs, ...stagedMessageSeqs].filter(seq => state!.recent.some(message => message.seq === seq) || state!.unread.some(message => message.seq === seq)).map(seq => `message:${seq}`),
          ...visibleCharacterRefs,
        ])]
        ctx.noteVisibleMessages = seqs => {
          const pending = { unread: state!.unread, modelSeenSeqs: state!.modelSeenSeqs, lastReadThroughSeq: state!.lastReadThroughSeq }
          for (const seq of seqs) currentToolMessageSeqs.add(seq)
          noteModelSeen(pending, [...stagedMessageSeqs, ...currentToolMessageSeqs])
          return readThroughSeq(pending)
        }
        const exposeToolResult = (toolName: string, result: string) => {
          try {
            const value = record(JSON.parse(result))
            if (toolName === 'simCharacterMemory') {
              if (record(value.memory).id) visibleCharacterRefs.add(`memory:${record(value.memory).id}`)
              if (Array.isArray(value.memories)) for (const memory of value.memories) if (record(memory).id) visibleCharacterRefs.add(`memory:${record(memory).id}`)
            }
          } catch { /* plain text tool result exposes no new character records */ }
        }
        const updateCharacter = async (mutate: (state: CharacterState) => CharacterState) => {
          const previousSources = new Set(characterMemoryVisibility(character, memorySceneState.invalidatedAt).memories.map(memory => memory.id))
          character = await characters.update(characterScope, mutate)
          const currentSources = new Set(characterMemoryVisibility(character, memorySceneState.invalidatedAt).memories.map(memory => memory.id))
          if ([...previousSources].some(id => !currentSources.has(id))) {
            revisedSources = true; requiresClosing = true
            await store.invalidateActivity(groupId)
            activityVersion = await store.loadActivityVersion(groupId)
            state!.activityVersion = activityVersion
            for (const id of sourceMemoryIds) if (!currentSources.has(id)) sourceMemoryIds.delete(id)
            for (const ref of visibleCharacterRefs) if (ref.startsWith('memory:') && !currentSources.has(ref.slice(7))) visibleCharacterRefs.delete(ref)
            await workspace.pruneEvidence([...currentSources].map(id => `memory:${id}`).concat(characterMemoryVisibility(character, memorySceneState.invalidatedAt).receipts.map(receipt => `receipt:${receipt.id}`)))
          }
          return character
        }
        const characterTools = createCharacterTools({
          now, read: () => characters.load(characterScope),
          update: updateCharacter,
          visibleEvidenceRefs, selectGoal: focusGoal,
          onDecision: kind => { decision = kind }, makeId: prefix => `${prefix}-${randomUUID()}`,
          sharedSourceIds: () => sharedIds,
          memoryInvalidatedAt: () => memorySceneState.invalidatedAt,
          reviewMemory: (candidate, draft) => reviewCandidate('simCharacterMemory', candidate, draft),
        })
        const activityTools = [
          ...createCharacterWorkspaceTools({ workspace, visibleEvidenceRefs, ensureActive: () => ensureExecution(), sharedSourceIds: () => sharedIds }),
          ...createCharacterSubscriptionTools({ subscriptions: subscriptionsFor(characterScope), ensureActive: () => ensureExecution() }),
          ...(!ports.readCognition ? createSharedSelfTools({ shared, visibleEvidenceRefs, ensureActive: () => ensureExecution() }) : []),
          ...createCharacterWorkerTools({ ensureActive: async () => { await ensureExecution(); if (ports.characterWorkerAvailable?.() === false) throw new Error('工作器连接已停用') }, visibleEvidenceRefs,
            ...(ports.runCharacterWorker && ports.characterWorkerAvailable?.() !== false ? { run: (task: CharacterWorkerTask, signal: AbortSignal) => ports.runCharacterWorker!(task, characterScope, signal) } : {}),
          }),
        ]
        ctx.requireExplicitContinuation = true
        ctx.singleMessage = singleMessageLimit === 1
        const simulationTools = createSimTools(ctx).filter(tool => !ownsQzone || tool.name !== 'simQzoneInteract')
        const finishTool = createCharacterTurnTool({
          now, read: () => characters.load(characterScope),
          singleMessage: ctx.singleMessage,
          ...(ctx.platformUserId ? { platformUserId: ctx.platformUserId } : {}),
          update: updateCharacter,
          visibleEvidenceRefs, makeId: prefix => `${prefix}-${randomUUID()}`,
          sharedSourceIds: () => sharedIds,
          memoryInvalidatedAt: () => memorySceneState.invalidatedAt, ensureActive: () => ensureExecution(), finish: (result, reportFailure) => finishTurn(result, reportFailure),
          review: ({ candidate, state }) => reviewCandidate('simFinishTurn', candidate, state),
        })
        const finishToolInfo = finishTool.getToolInfo()
        const binding = resolvedPersona.binding
        const coreDefinition = binding && ports.coreCapabilityTool?.(binding,
          triggerMessage?.messageId && !triggerMessage.textTruncated && triggerMessage.userId ?
            { messageId: String(triggerMessage.messageId), authorId: triggerMessage.userId, at: triggerMessage.at } : undefined,
          canCallModel, check => historyProjections.push({ text: '', isCurrent: check }),
          () => !unrelatedEphemeralRead && !uncertainAction && decision !== 'silent' && decision !== 'deferred')
        const coreTool = coreDefinition && binding ? Object.assign(new AbstractTool(), {
          name: coreDefinition.name, description: coreDefinition.description,
          parameters: { ...coreDefinition.parameters, required: [...coreDefinition.parameters.required] },
          async func(input: Record<string, unknown>) {
            return coreDefinition.execute(input, { binding, actor: { kind: 'autonomous' }, signal: turnSignal,
              isCurrent: canCallModel, ensureCurrent: ensureExecution })
          },
        }) : undefined
        const sceneTools = [...simulationTools, ...characterTools, finishTool, ...activityTools, ...(coreTool ? [coreTool] : [])]
        const internalSchemaTools = new Set([...sceneTools, ...boundTools])
        const tools = [...sceneTools, ...extraTools]
        let toolSendQueue: Promise<void> = Promise.resolve()
        const queueToolSend = <T>(send: () => Promise<T>): Promise<T> => {
          const pending = toolSendQueue.then(send)
          toolSendQueue = pending.then(() => {}, () => {})
          return pending
        }
        const ensureToolSend = async () => {
          await ensureExecution()
          if (memoryBox.deliveryUnknown) throw new Error('上次发送结果未知，本回合不再发送，请核对回执')
          if (qqActionTerminal) throw new Error('QQ 动作已结束本回合，不再发送或调用')
          if (decision === 'silent' || decision === 'deferred') throw new Error('本轮已选择沉默或暂缓')
        }
        const currentSendAllowance = () => checkSendAllowance(state!, cfg, now(), sends, isDirectAddressKind(reason?.kind))
        const assertToolSendAllowance = () => {
          const allowance = currentSendAllowance()
          if (!allowance.allowed) throw annotateAgentError(new Error(allowance.reason), { step: 'send_budget', cause: allowance.code, limit: allowance.limit })
        }
        const recordToolSend = async () => {
          sends += 1
          recordSend(state!, now(), 1)
          state!.lastAiSendAt = now()
          await store.save(groupId, state!)
        }
        const sentBundles = new Set<string>()
        const sentFiles = new Set<string>()
        const sentMedia = new Set<string>()
        const sentMusic = new Set<string>()
        const sentMediaRelays = new Set<string>()
        const videoCardTurnIdentity = JSON.stringify([reason.kind, reason.seq ?? null, reason.detail ?? null,
          triggerSource?.messageId ?? null, triggerSource?.at ?? null, commitment?.options.taskId ?? null,
          triggerSource?.messageId ? null : state.lastWakeAt])
        const runAgentQqAction: AgentQqActionRunner = (kind, operation) => queueToolSend(async () => {
          const names = kind === 'gift' ? ['sendGiftTool'] : kind === 'red-packet' ? ['grabRedBagTool'] : ['qqZoneTool', 'simQzoneInteract']
          const current = () => !turnSignal.aborted && canCallModel() && !qqActionTerminal && !memoryBox.deliveryUnknown &&
            decision !== 'silent' && decision !== 'deferred' && (!ephemeralRead || kind === 'qzone' && !unrelatedEphemeralRead) &&
            names.some(name => ports.supportsQqAction?.(target, name) === true)
          const ensure = async () => {
            if (!current()) throw new Error('QQ 动作所属回合或能力已失效')
            await ensureToolSend()
            assertToolSendAllowance()
            if (!current()) throw new Error('QQ 动作所属回合或能力已失效')
          }
          if (!['gift', 'red-packet', 'qzone'].includes(kind) || !isQqSimulationAddress(target) || target.kind !== 'group' ||
              actor.kind !== 'user' || !actor.userId || actor.userId === self.id || !sendOptions.binding ||
              !triggerSource?.messageId || triggerSource.textTruncated || triggerSource.userId !== actor.userId ||
              ephemeralRead && (kind !== 'qzone' || unrelatedEphemeralRead)) throw new Error('QQ 动作需要当前完整真人群聊请求，不能借用临时资料')
          await ensure()
          const result = await (async () => {
            try { return await operation({ signal: turnSignal, isCurrent: current, ensureCurrent: ensure }) }
            catch (error) { memoryBox.deliveryUnknown = qqActionTerminal = true; throw error }
          })()
          const unknown = result.state === 'unknown'
          const wrote = kind === 'gift' ? 'completed' in result && result.completed > 0 : kind === 'red-packet'
            ? 'grabbed' in result && (result.grabbed || result.passwordConfirmed)
            : 'kind' in result && result.kind !== 'visit' && result.state === 'confirmed'
          qqActionTerminal = unknown || kind === 'gift' && result.state === 'confirmed' || wrote || 'terminal' in result && result.terminal
          if (unknown) memoryBox.deliveryUnknown = true
          if ('kind' in result && result.kind === 'visit' && result.state === 'confirmed') ephemeralRead = true
          if (wrote) try { qqActionSends++; await recordToolSend() } catch { memoryBox.deliveryUnknown = qqActionTerminal = true; return { ...result, state: 'unknown' } }
          return result
        })
        const sendAgentToolInteraction = (input: AgentInteractionPlan, isCurrent: () => boolean = () => true, signal: AbortSignal = turnSignal,
          ensureCurrent?: () => Promise<void>, allowNudgePoke = false): Promise<AgentInteractionResult> => {
          const plan = validateAgentInteractionPlan(input, target.account)
          return queueToolSend(async () => {
            const combined = AbortSignal.any([signal, turnSignal])
            const current = () => scopedInteractions() && !combined.aborted && canCallModel() && isCurrent() && !ephemeralRead &&
              decision !== 'silent' && decision !== 'deferred' && !memoryBox.deliveryUnknown
            const ensure = async () => { if (!current()) throw new Error('互动回合已失效'); await ensureToolSend(); await ensureCurrent?.(); if (!current()) throw new Error('互动回合已失效') }
            const failed: AgentInteractionResult = { state: 'failed', completed: 0, requested: plan.operations.length }
            // A poke notice has no platform message ID, so it never authorizes message-backed tools,
            // yet simSendPoke may still return one poke bound to the nudge/turn identity.
            const pokeNudge = allowNudgePoke && actor.kind === 'user' && plan.kind === 'poke' && plan.operations.length === 1 &&
              triggerSource?.kind === 'poke' && triggerSource.messageId == null &&
              state!.recent.some(message => message.seq === triggerSource.seq && message.kind === 'poke')
            const hasHumanMessage = actor.kind === 'user' && !!triggerSource?.messageId && !triggerSource.textTruncated
            if (!ports.performInteractions || !sendOptions.binding || ephemeralRead || target.kind !== 'group' || actor.kind === 'commitment' ||
                actor.kind === 'autonomous' && plan.kind !== 'poke' || actor.kind === 'user' && !hasHumanMessage && !pokeNudge) return failed
            await ensure()
            assertToolSendAllowance()
            const result = normalizeAgentInteractionResult(await ports.performInteractions({ target, binding: sendOptions.binding, plan,
              identity: hasHumanMessage ? 'human:' + triggerSource!.messageId
                : pokeNudge && triggerSource!.ingressId ? 'nudge:' + triggerSource!.ingressId : 'turn:' + videoCardTurnIdentity,
              ...(hasHumanMessage ? { source: { messageId: String(triggerSource!.messageId), author: { ...target.account, id: triggerSource!.userId }, occurredAt: triggerSource!.at, text: triggerSource!.text } } : {}),
              signal: combined, isCurrent: current, ensureCurrent: ensure }), plan.operations.length)
            // Confirmed management effects finish the human request themselves.
            // Partial and uncertain plans also fence the rest of this turn.
            if (['member-mute', 'group-mute', 'member-card'].includes(plan.kind) && (result.completed > 0 || result.state === 'unknown')) managementTerminal = true
            if (result.state === 'unknown') memoryBox.deliveryUnknown = true
            if (result.completed > 0) try { await recordToolSend() } catch { memoryBox.deliveryUnknown = true; return { ...result, state: 'unknown' } }
            return result
          })
        }
        const sendAgentToolVideoCard = (input: AgentVideoCard, isCurrent?: () => boolean, signal?: AbortSignal, ensureCurrent?: () => Promise<void>): Promise<DeliveryReceipt> => {
          const owned = validateAgentVideoCard(input, ports.allowsToolInput)
          return queueToolSend(async () => {
            const combinedSignal = signal ? AbortSignal.any([signal, turnSignal]) : turnSignal
            const guard = () => !combinedSignal.aborted && canCallModel() && isCurrent?.() !== false &&
              decision !== 'silent' && decision !== 'deferred' && !memoryBox.deliveryUnknown
            const ensure = async () => {
              if (!guard()) throw new Error('工具所属回合或视频来源已失效')
              await ensureToolSend()
              await ensureCurrent?.()
              if (!guard()) throw new Error('工具所属回合或视频来源已失效')
            }
            await ensure()
            if (ephemeralRead) return { state: 'failed', code: 'temporary_sources' }
            if (!ports.messageActions?.sendVideoCard || !sendOptions.binding || target.kind !== 'group') return { state: 'failed', code: 'video_card_delivery_unavailable' }
            const text = [owned.title, owned.author, owned.id, owned.pageUrl, `时长 ${owned.durationSeconds} 秒`].filter(Boolean).join('\n')
            const redacted = redactInternalStatusLeaks(sanitizeFinalReplyText(text))
            if (redacted.heavy || redacted.text !== text || looksLikeToolArguments(text)) return { state: 'failed', code: 'unsafe_video_card_text' }
            assertToolSendAllowance()
            await reviewCandidate('toolReply', { messages: [text] })
            await ensure()
            assertToolSendAllowance()
            let claim: Awaited<ReturnType<typeof videoCardLedger.claim>>
            try { claim = await videoCardLedger.claim(sendOptions.binding, videoCardTurnIdentity) }
            catch { memoryBox.deliveryUnknown = true; return { state: 'unknown' } }
            if (claim.state === 'unconfirmed') { memoryBox.deliveryUnknown = true; return { state: 'unknown' } }
            if (claim.state !== 'claimed') return { state: 'failed', code: claim.state === 'cooldown' ? 'video_card_cooldown' : 'duplicate_video_card_attempt' }
            // The pending receipt is committed before the final transport guard.
            try { await ensure(); assertToolSendAllowance() }
            catch {
              try { await claim.finish({ state: 'failed', code: 'video_card_cancelled' }) } catch { memoryBox.deliveryUnknown = true; return { state: 'unknown' } }
              return { state: 'failed', code: 'video_card_cancelled' }
            }
            let receipt: DeliveryReceipt
            try { receipt = normalizeDeliveryReceipt(await ports.messageActions.sendVideoCard({ version: 1, kind: 'video-card.send', target, binding: sendOptions.binding, card: owned }, { isCurrent: guard, signal: combinedSignal, ensureCurrent: ensure })) }
            catch { receipt = { state: 'unknown' } }
            try { await claim.finish(receipt) }
            catch { memoryBox.deliveryUnknown = true; return { state: 'unknown' } }
            if (receipt.state === 'unknown') memoryBox.deliveryUnknown = true
            if (receipt.state === 'sent') {
              rememberDelivery(state!, { ok: true, messageId: receipt.messageId })
              try { await recordToolSend() }
              catch { memoryBox.deliveryUnknown = true; return { state: 'unknown' } }
            }
            return receipt
          })
        }
        const sendAgentToolMediaRelay = (plan: AgentMediaRelayPlan, isCurrent?: () => boolean, signal?: AbortSignal, ensureCurrent?: () => Promise<void>): Promise<DeliveryReceipt> => {
          const owned = validateAgentMediaRelayPlan(plan)
          return queueToolSend(async () => {
            const combinedSignal = signal ? AbortSignal.any([signal, turnSignal]) : turnSignal
            const guard = () => !combinedSignal.aborted && !ephemeralRead && canCallModel() && isCurrent?.() !== false &&
              decision !== 'silent' && decision !== 'deferred' && !memoryBox.deliveryUnknown
            const ensure = async () => {
              if (!guard()) throw new Error('工具所属回合或媒体来源已失效')
              await ensureToolSend()
              await ensureCurrent?.()
              if (!guard()) throw new Error('工具所属回合或媒体来源已失效')
            }
            if (ephemeralRead) return { state: 'failed', code: 'temporary_sources' }
            await ensure()
            if (actor.kind !== 'user' || target.kind !== 'group') return { state: 'failed', code: 'invalid_media_relay_target' }
            const safeText = (text: string) => {
              const redacted = redactInternalStatusLeaks(sanitizeFinalReplyText(text))
              return !redacted.heavy && redacted.text === text && !looksLikeToolArguments(text)
            }
            const texts = owned.items.map(item => item.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('')).filter(Boolean)
            if ([...texts, texts.join('\n'), ...owned.items.flatMap(item => item.parts.flatMap(part => part.kind === 'text' ? [part.text] : []))].some(text => !safeText(text))) return { state: 'failed', code: 'unsafe_media_relay_text' }
            const artifactKey = (artifact: AgentMediaArtifact) => ({ kind: artifact.kind, mime: artifact.mime, sizeBytes: artifact.sizeBytes, sha256: artifact.sha256 })
            const canonical = owned.items.map(item => {
              const parts: Record<string, unknown>[] = []
              for (const part of item.parts) {
                const last = parts.at(-1)
                if (part.kind === 'text') {
                  if (last?.kind === 'text') last.text = String(last.text) + part.text
                  else parts.push({ kind: 'text', text: part.text })
                } else parts.push({ kind: part.kind, artifact: artifactKey(part.artifact), ...(part.kind === 'video' && part.thumbnail ? { thumbnail: artifactKey(part.thumbnail) } : {}) })
              }
              return { parts }
            })
            const fingerprint = createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
            if (sentMediaRelays.has(fingerprint)) return { state: 'failed', code: 'duplicate_media_relay' }
            if (!ports.messageActions?.sendMediaRelay) return { state: 'failed', code: 'media_relay_unavailable' }
            assertToolSendAllowance()
            if (texts.some(Boolean)) await reviewCandidate('toolReply', { messages: texts.filter(Boolean) })
            await ensure()
            assertToolSendAllowance()
            let receipt: DeliveryReceipt
            try { receipt = normalizeDeliveryReceipt(await ports.messageActions.sendMediaRelay({
              version: 1, kind: 'media-relay.send', target, mode: 'forward', plan: owned,
              ...(sendOptions.binding ? { binding: sendOptions.binding } : {}),
            }, { isCurrent: guard, signal: combinedSignal, ensureCurrent: ensure })) }
            catch { receipt = { state: 'unknown' } }
            if (receipt.state === 'unknown') memoryBox.deliveryUnknown = true
            if (receipt.state === 'sent') {
              sentMediaRelays.add(fingerprint)
              memoryBox.sentTexts.push(...texts.filter(Boolean))
              rememberDelivery(state!, { ok: true, messageId: receipt.messageId })
              try { await recordToolSend() }
              catch { memoryBox.deliveryUnknown = true; return { state: 'unknown' } }
            }
            return receipt
          })
        }
        const sendAgentToolMusic = (music: AgentMusicCard, isCurrent?: () => boolean, signal?: AbortSignal): Promise<DeliveryReceipt> => {
          const owned = validateAgentMusicCard(music)
          return queueToolSend(async () => {
            if (isCurrent?.() === false || signal?.aborted) throw new Error('工具所属回合已失效')
            await ensureToolSend()
            if (ephemeralRead) return { state: 'failed', code: 'temporary_sources' }
            if (target.kind !== 'group') return { state: 'failed', code: 'invalid_music_target' }
            for (const value of [owned.title, owned.artist ?? '']) {
              const redacted = redactInternalStatusLeaks(sanitizeFinalReplyText(value))
              if (redacted.heavy || redacted.text.trim() !== value.trim() || looksLikeToolArguments(value)) return { state: 'failed', code: 'unsafe_music_text' }
            }
            // A refreshed vkey must not turn the same song into a second card in one turn.
            const fingerprint = createHash('sha256').update(owned.pageUrl).digest('hex')
            if (sentMusic.has(fingerprint)) return { state: 'failed', code: 'duplicate_music' }
            if (!ports.messageActions?.sendMusic) return { state: 'failed', code: 'music_delivery_unavailable' }
            assertToolSendAllowance()
            await reviewCandidate('toolReply', { messages: [[owned.title, owned.artist].filter(Boolean).join(' - ')] })
            await ensureExecution()
            const guard = () => !signal?.aborted && sendOptions.isCurrent?.() !== false && isCurrent?.() !== false
            if (!guard()) throw new Error('工具所属回合已失效')
            let receipt: DeliveryReceipt
            try { receipt = normalizeDeliveryReceipt(await ports.messageActions.sendMusic({
              version: 1, kind: 'music.send', target, music: owned,
              ...(sendOptions.binding ? { binding: sendOptions.binding } : {}),
            }, { isCurrent: guard, ...(signal ? { signal } : {}) })) }
            catch { receipt = { state: 'unknown' } }
            if (receipt.state === 'unknown') memoryBox.deliveryUnknown = true
            if (receipt.state === 'sent') {
              sentMusic.add(fingerprint)
              rememberDelivery(state!, { ok: true, messageId: receipt.messageId })
              try { await recordToolSend() }
              catch { memoryBox.deliveryUnknown = true; return { state: 'unknown' } }
            }
            return receipt
          })
        }
        const sendAgentToolMedia = (media: SendMediaAction['media'], isCurrent?: () => boolean, signal?: AbortSignal): Promise<DeliveryReceipt> => {
          const owned = validateAgentMedia(media)
          return queueToolSend(async () => {
            if (isCurrent?.() === false || signal?.aborted) throw new Error('工具所属回合已失效')
            await ensureToolSend()
            if (ephemeralRead) return { state: 'failed', code: 'temporary_sources' }
            const spoken = owned.kind === 'audio' ? owned.spokenText : undefined
            if (spoken !== undefined) {
              const redacted = redactInternalStatusLeaks(sanitizeFinalReplyText(spoken))
              if (redacted.heavy || redacted.text.trim() !== spoken.trim() || looksLikeToolArguments(spoken)) return { state: 'failed', code: 'unsafe_spoken_text' }
            }
            const fingerprint = createHash('sha256').update(owned.kind).update('\0').update(owned.mime).update('\0').update(owned.base64).digest('hex')
            if (sentMedia.has(fingerprint) || spoken && memoryBox.sentTexts.includes(spoken)) return { state: 'failed', code: 'duplicate_media' }
            if (!ports.messageActions?.sendMedia) return { state: 'failed', code: 'media_delivery_unavailable' }
            assertToolSendAllowance()
            if (spoken) await reviewCandidate('toolReply', { messages: [spoken] })
            await ensureExecution()
            const guard = () => !signal?.aborted && sendOptions.isCurrent?.() !== false && isCurrent?.() !== false
            if (!guard()) throw new Error('工具所属回合已失效')
            let receipt: DeliveryReceipt
            try { receipt = normalizeDeliveryReceipt(await ports.messageActions.sendMedia({
              version: 1, kind: 'media.send', target, media: owned,
              ...(sendOptions.binding ? { binding: sendOptions.binding } : {}),
            }, { isCurrent: guard, ...(signal ? { signal } : {}) })) }
            catch { receipt = { state: 'unknown' } }
            if (receipt.state === 'unknown') memoryBox.deliveryUnknown = true
            if (receipt.state === 'sent') {
              sentMedia.add(fingerprint)
              if (spoken) memoryBox.sentTexts.push(spoken)
              rememberDelivery(state!, { ok: true, messageId: receipt.messageId })
              try { await recordToolSend() }
              catch { memoryBox.deliveryUnknown = true; return { state: 'unknown' } }
            }
            return receipt
          })
        }
        const sendAgentToolFile = (file: AgentFileUpload, isCurrent?: () => boolean, signal?: AbortSignal): Promise<FileDeliveryReceipt> => {
          const owned = validateAgentFileUpload(file)
          return queueToolSend(async () => {
            if (isCurrent?.() === false || signal?.aborted) throw new Error('工具所属回合已失效')
            await ensureToolSend()
            if (ephemeralRead) return { state: 'failed', code: 'temporary_sources' }
            const text = agentFileUploadText(owned)
            for (const value of [owned.name, ...(text === undefined ? [] : [text])]) {
              const cleaned = sanitizeFinalReplyText(value), redacted = redactInternalStatusLeaks(cleaned)
              if (redacted.heavy || redacted.text.trim() !== value.trim() || looksLikeToolArguments(value)) return { state: 'failed', code: 'unsafe_file_text' }
            }
            const fingerprint = createHash('sha256').update(owned.name).update('\0').update(owned.mime).update('\0').update(owned.base64).digest('hex')
            if (sentFiles.has(fingerprint)) return { state: 'failed', code: 'duplicate_file' }
            if (!ports.messageActions?.sendFile) return { state: 'failed', code: 'file_delivery_unavailable' }
            assertToolSendAllowance()
            if (text !== undefined && text.trim()) await reviewCandidate('toolReply', { messages: [text] })
            await ensureExecution()
            const guard = () => !signal?.aborted && sendOptions.isCurrent?.() !== false && isCurrent?.() !== false
            if (!guard()) throw new Error('工具所属回合已失效')
            let receipt: FileDeliveryReceipt
            try { receipt = normalizeFileDeliveryReceipt(await ports.messageActions.sendFile({
              version: 1, kind: 'file.upload', target, file: owned,
              ...(sendOptions.binding ? { binding: sendOptions.binding } : {}),
            }, { isCurrent: guard, ...(signal ? { signal } : {}) })) }
            catch { receipt = { state: 'unknown' } }
            if (receipt.state === 'unknown') memoryBox.deliveryUnknown = true
            if (receipt.state === 'uploaded') {
              sentFiles.add(fingerprint)
              if (receipt.messageId) rememberDelivery(state!, { ok: true, messageId: receipt.messageId })
              try { await recordToolSend() }
              catch {
                // The platform accepted the file. A failed local budget write must
                // still fence callers that catch errors or misreport success.
                memoryBox.deliveryUnknown = true
                return { state: 'unknown' }
              }
            }
            return receipt
          })
        }
        const sentToolMessages = new Set<string>()
        const sendAgentToolMessage = (message: AgentToolMessage, isCurrent?: () => boolean): Promise<DeliveryReceipt> => {
          const owned = validateAgentToolMessage(message)
          const text = owned.text, mentions = [...(owned.mentionUserIds ?? [])]
          return queueToolSend(async () => {
            if (isCurrent?.() === false) throw new Error('工具所属回合已失效')
            await ensureToolSend()
            if (looksLikeToolArguments(text)) throw new Error('工具回复含参数内容，已拦截')
            const redacted = redactInternalStatusLeaks(sanitizeFinalReplyText(text))
            if (redacted.heavy || text.trim() && !redacted.text) throw new Error('通知内容无法安全发送')
            const cleaned = redacted.text || ' '
            const fingerprint = JSON.stringify([cleaned, [...mentions].sort()])
            if (sentToolMessages.has(fingerprint) || (redacted.text && memoryBox.sentTexts.includes(redacted.text))) return { state: 'failed', code: 'duplicate_message' }
            assertToolSendAllowance()
            if (redacted.text) await reviewCandidate('toolReply', { messages: [redacted.text] })
            await ensureExecution()
            const guard = () => sendOptions.isCurrent?.() !== false && isCurrent?.() !== false
            if (!guard()) throw new Error('工具所属回合已失效')
            let receipt: DeliveryReceipt
            try {
              const delivered = await sendTextMessage(groupId, self.id, cleaned, { ...sendOptions, isCurrent: guard }, mentions)
              receipt = delivered.unknown ? { state: 'unknown' } : delivered.ok && delivered.messageId
                ? { state: 'sent', messageId: String(delivered.messageId) } : { state: 'failed', code: 'message_delivery_failed' }
            } catch { receipt = { state: 'unknown' } }
            if (receipt.state === 'unknown') memoryBox.deliveryUnknown = true
            if (receipt.state === 'sent') {
              sentToolMessages.add(fingerprint)
              if (redacted.text) memoryBox.sentTexts.push(redacted.text)
              rememberDelivery(state!, { ok: true, messageId: receipt.messageId })
              await recordToolSend()
            }
            return receipt
          })
        }
        const coalesceBundleParts = (parts: readonly MessageBundlePart[]) => {
          const combined: MessageBundlePart[] = []
          for (const part of parts) {
            const previous = combined.at(-1)
            if (part.kind === 'text' && previous?.kind === 'text') combined[combined.length - 1] = { kind: 'text', text: previous.text + part.text }
            else combined.push(part)
          }
          return combined
        }
        const sendAgentToolBundle = (items: readonly MessageBundleItem[], isCurrent?: () => boolean): Promise<DeliveryReceipt> => {
          // Take ownership before waiting behind another send in this turn.
          const owned = validateMessageBundle(items)
          return queueToolSend(async () => {
            if (isCurrent?.() === false) throw new Error('工具所属回合已失效')
            await ensureToolSend()
            if (isCurrent?.() === false) throw new Error('工具所属回合已失效')
            const hasImages = owned.some(item => item.parts.some(part => part.kind === 'image'))
            const cleaned = validateMessageBundle(owned.map(item => {
              // QQ displays successive text segments without an inserted separator.
              // Validate that actual text, not each attacker-controlled fragment.
              const fullText = item.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('')
              if (looksLikeToolArguments(fullText)) throw new Error('工具回复含参数内容，已拦截')
              const parts = coalesceBundleParts(item.parts).map(part => {
                if (part.kind !== 'text') return part
                if (looksLikeToolArguments(part.text)) throw new Error('工具回复含参数内容，已拦截')
                const text = sanitizeFinalReplyText(part.text)
                const redacted = redactInternalStatusLeaks(text)
                if (!text || redacted.heavy || !redacted.text) throw new Error('工具回复包含内部状态或清理后为空，已拦截')
                // A rendered card cannot be edited by the text sanitizer. Reject a
                // changed companion text rather than send pixels of its old version.
                if (hasImages && redacted.text !== part.text) throw new Error('图文内容需要清理，未发送')
                return { kind: 'text' as const, text: redacted.text }
              })
              const cleanedText = parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('')
              if (fullText && redactInternalStatusLeaks(sanitizeFinalReplyText(fullText)).text !== cleanedText) throw new Error('合并文字需要清理，未发送')
              // Preserve already-valid 4000-character segments when no content
              // changed; a temporary coalesced run may exceed the per-part cap.
              if (cleanedText === fullText) return item
              return { parts }
            }))
            const fingerprint = createHash('sha256').update(JSON.stringify(cleaned.map(item => coalesceBundleParts(item.parts)))).digest('hex')
            if (sentBundles.has(fingerprint)) return { state: 'failed', code: 'duplicate_bundle' }
            if (!ports.messageActions?.sendBundle) return { state: 'failed', code: 'bundle_delivery_unavailable' }
            const texts = cleaned.map(item => item.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('')).filter(Boolean)
            assertToolSendAllowance()
            if (texts.length) await reviewCandidate('toolReply', { messages: texts })
            await ensureExecution()
            const guard = () => sendOptions.isCurrent?.() !== false && isCurrent?.() !== false
            if (!guard()) throw new Error('工具所属回合已失效')
            let receipt: DeliveryReceipt
            try {
              receipt = normalizeDeliveryReceipt(await ports.messageActions.sendBundle({
                version: 1, kind: 'message.bundle.send', target, items: cleaned,
                ...(sendOptions.binding ? { binding: sendOptions.binding } : {}),
              }, { isCurrent: guard }))
            } catch { receipt = { state: 'unknown' } }
            if (receipt.state === 'unknown') memoryBox.deliveryUnknown = true
            if (receipt.state === 'sent') {
              sentBundles.add(fingerprint)
              memoryBox.sentTexts.push(...texts)
              rememberDelivery(state!, { ok: true, messageId: receipt.messageId })
              await recordToolSend()
            }
            return receipt
          })
        }
        const sendAgentToolImage = (image: MessageImage, isCurrent?: () => boolean): Promise<DeliveryReceipt> => queueToolSend(async () => {
          if (isCurrent?.() === false) throw new Error('工具所属回合已失效')
          await ensureToolSend()
          if (isCurrent?.() === false) throw new Error('工具所属回合已失效')
          const validated = validateAgentToolImage(image)
          if (!ports.messageActions) return { state: 'failed', code: 'image_delivery_unavailable' }
          assertToolSendAllowance()
          await ensureExecution()
          const guard = () => sendOptions.isCurrent?.() !== false && isCurrent?.() !== false
          if (!guard()) throw new Error('工具所属回合已失效')
          let receipt: DeliveryReceipt
          try {
            receipt = normalizeDeliveryReceipt(await ports.messageActions.send({
              version: 1, kind: 'message.send', target,
              parts: [{ kind: 'image', resource: { kind: 'reference', value: `base64://${validated.base64}` },
                ...(validated.presentation === undefined ? {} : { presentation: validated.presentation }) }],
              ...(sendOptions.binding ? { binding: sendOptions.binding } : {}),
            }, { isCurrent: guard }))
          } catch { receipt = { state: 'unknown' } }
          if (receipt.state === 'unknown') memoryBox.deliveryUnknown = true
          if (receipt.state === 'sent') {
            rememberDelivery(state!, { ok: true, messageId: receipt.messageId })
            await recordToolSend()
          }
          return receipt
        })
        const toolReply = (payload: unknown) => queueToolSend(async () => {
          await ensureToolSend()
          const segments = normalizeReplyPayload(payload)
          const safeSegments = segments.map(segment => {
            const item = record(segment)
            if (item.type !== 'text') return segment
            const text = String(record(item.data).text || '')
            if (looksLikeToolArguments(text)) throw new Error('工具回复含参数内容，已拦截')
            const sanitized = sanitizeFinalReplyText(text)
            if (!sanitized) throw new Error('工具回复清理后为空')
            const redacted = redactInternalStatusLeaks(sanitized)
            if (redacted.heavy) throw new Error('工具回复包含内部状态，已拦截')
            return { ...item, data: { ...record(item.data), text: redacted.text } }
          })
          const replySeen = new Set(memoryBox.sentTexts)
          let duplicatesSkipped = 0
          const transportSegments = safeSegments.filter(segment => {
            if (record(segment).type !== 'text') return true
            const text = String(record(record(segment).data).text || '')
            if (replySeen.has(text)) { duplicatesSkipped++; return false }
            replySeen.add(text); return true
          })
          const replyTexts = transportSegments.filter(segment => record(segment).type === 'text').map(segment => String(record(record(segment).data).text || ''))
          if (!transportSegments.some(segment => !['at', 'reply'].includes(String(record(segment).type)))) return { message_id: '', sent: 0, duplicatesSkipped }
          assertToolSendAllowance()
          if (replyTexts.length) await reviewCandidate('toolReply', { messages: replyTexts })
          await ensureExecution()
          let receipt
          try { receipt = await sendNativeMessage(target, transportSegments, sendOptions) }
          catch { memoryBox.deliveryUnknown = true; throw new Error('工具消息传输中断，是否送达未知，本回合不再发送') }
          if (receipt.unknown) { memoryBox.deliveryUnknown = true; throw new Error('工具消息回执未确认，是否送达未知，本回合不再发送') }
          if (!receipt.ok) throw new Error(receipt.error || '发送失败')
          memoryBox.sentTexts.push(...replyTexts)
          await recordToolSend()
          return { message_id: receipt.messageId ?? '', data: { message_id: receipt.messageId ?? '' } }
        })
        const makeToolEvent = () => ({
          ...toolEvent,
          ...(actor.kind === 'user' && actor.userId ? { user_id: /^\d+$/.test(actor.userId) ? Number(actor.userId) : actor.userId, sender: { user_id: actor.userId, nickname: actor.userName || '' } } : {}),
          simulation: true,
          simulationActor: actor,
          simulationReportOutcome: undefined,
          reply: toolReply,
        })
        const toolEnabled = (name: string) => ports.isToolEnabled?.(name, target) !== false
        const allowedTool = (name: string) => toolEnabled(name) && (actor.kind === 'user' || (
          (!AUTONOMOUS_DENIED_SIM_TOOLS.includes(name) || actor.kind === 'autonomous' && name === 'simSendPoke' && scopedInteractions()) && (simulationTools.some(tool => tool.name === name) || characterTools.some(tool => tool.name === name) || name === finishTool.name || name === coreTool?.name || activityTools.some(tool => tool.name === name) ||
            (ports.isExtraToolAutonomous?.(name) !== false && isAutonomousExtraToolAllowed(name, ports.getSection().autonomousTools) &&
              resolveExtraToolNames(runtimeConfig(), groupId).includes(name)))
        ))
        const ensureExecution = async (permit?: AnnouncementPermit) => {
          if (turnClosed && !permit) throw new Error('回合已结束，未执行')
          if (stopped) throw new Error('仿真运行时已停止')
          if (!allowsConversationAI(target) || activityTurn?.isCurrent() === false) {
            if (commitment && !commitment.started) deferred = true
            throw new Error('本会话 AI 活动已暂停')
          }
          if (turnSignal.aborted) throw new Error('本轮资料权限已失效，停止行动')
          await refreshGroupState(true)
          await checkCommitment()
          if (!groupActive(runtimeConfig(), groupId)) throw new Error('本群仿真已关闭')
          if (!isBindingCurrent()) throw new Error('角色绑定已改变，本回合停止行动')
          if (memoryTurn?.isCurrent() === false) throw new Error('人物记忆权限已改变，本回合停止行动')
          await assertTriggerCurrent()
          await assertGroupMemoryCurrent()
          if ((await personMemory.getSceneRedactions({ identity: characterScope, scene: memoryScene })).invalidatedAt !== memorySceneState.invalidatedAt) {
            visibleMessageSeqs.clear()
            state!.recent = await redactSceneMessages(characterScope, state!.recent)
            state!.unread = await redactSceneMessages(characterScope, state!.unread)
            throw new Error('人物记忆来源已改变，停止使用旧上下文')
          }
          if (await shared.fingerprint() !== sharedFingerprint) throw new Error('共享偏好已改变，停止使用旧上下文')
          character = await characters.load(characterScope)
          if ([...sourceMemoryIds].some(id => !activeCharacterMemories(character).some(memory => memory.id === id))) throw new Error('本轮引用的记忆已被删除，停止使用旧上下文')
          if (actor.kind === 'autonomous' && (character.paused || !proactiveAllowed(groupId))) throw new Error('本群自主参与已暂停')
          if (focusedGoalId && !proactiveAllowed(groupId)) throw new Error('本群已关闭主动接话，本群目标暂停执行')
          if (permit && character.revision !== permit.revision) throw new Error('收尾保存后角色状态已改变，停止公告或标读')
          if (focusedGoalId) {
            const goal = character.goals.find(item => item.id === focusedGoalId)
            if (permit) {
              if (!goal || goal.revision !== permit.goalRevision || goal.status !== permit.goalStatus || ['paused', 'failed'].includes(goal.status) || (['active', 'waiting'].includes(goal.status) && goal.expiresAt <= now())) throw new Error('收尾目标已改变或到期，停止公告或标读')
            } else if (!goal || !['active', 'waiting'].includes(goal.status) || goal.expiresAt <= now() || goal.revision !== focusedGoalRevision) throw new Error('目标已暂停、取消、到期或更新，本回合停止行动')
          }
          // Last asynchronous read before the caller executes/sends: the console
          // may have revoked the work while the permission checks were pending.
          if (await store.loadActivityVersion(groupId) !== activityVersion) throw new Error('角色活动内容已被管理员撤销，停止旧回合')
          if (!isBindingCurrent()) throw new Error('角色绑定已改变，本回合停止行动')
          if (memoryTurn?.isCurrent() === false) throw new Error('人物记忆权限已改变，本回合停止行动')
          if (!allowsConversationAI(target) || activityTurn?.isCurrent() === false) throw new Error('本会话 AI 活动已暂停')
        }
        let modelReadThroughSeq = 0
        const finishTurn = async (result: CharacterTurnFinishResult, reportFailure?: ReportToolFailure) => {
          turnClosed = true
          if (result.decision) decision = result.decision
          const committedGoal = result.state.goals.find(goal => goal.id === focusedGoalId)
          const permit: AnnouncementPermit = {
            revision: result.state.revision,
            ...(committedGoal ? { goalRevision: committedGoal.revision, goalStatus: committedGoal.status } : {}),
          }
          let sendStatus: 'not_requested' | 'succeeded' | 'failed' = 'not_requested'
          let readStatus: 'not_requested' | 'succeeded' | 'failed' = 'not_requested'
          let markedReadThroughSeq: number | undefined
          let error: string | undefined
          let duplicatesSkipped = 0
          const sentBefore = sends
          const finishErrorText = (failure: unknown) => uncertainAction || memoryBox.deliveryUnknown
            ? '前序外部动作结果未知，已保存收尾状态；核实前不再发送公告'
            : safeToolErrorText('simFinishTurn', failure)
          const finishEffectFailure = (stage: 'delivery' | 'runtime', operation: string, failure: ToolExecutionFailure) => {
            const { outcome = 'failed', causeReceipt: _causeReceipt, ...evidence } = failure
            diagnose({ stage, operation, outcome, ...evidence }, undefined, failure)
            reportFailure?.({ ...failure, causeReceipt: failure })
          }
          if (result.messages) {
            sendStatus = 'failed'
            const id = randomUUID()
            let pending: CharacterReceipt | undefined
            let step = 'finish_send_guard'
            try {
              if (!toolEnabled('simSendMessage')) throw new Error('本会话已关闭仿真发言')
              if (uncertainAction || memoryBox.deliveryUnknown) throw new Error('前序外部动作结果未知，已保存收尾状态；核实前不再发送公告')
              const sender = simulationTools.find(tool => tool.name === 'simSendMessage')!
              const event = makeToolEvent()
              step = 'finish_send_validate'
              const input = prepareSimulationToolInput(sender, {
                continuation: 'chat', messages: result.messages,
                ...(result.replyToSeq === undefined ? {} : { replyToSeq: result.replyToSeq }),
                ...(result.atUserIds === undefined ? {} : { atUserIds: result.atUserIds }),
              }, event)
              if (typeof input === 'string') throw new Error(input)
              step = 'finish_send_guard'
              await ensureExecution(permit)
              step = 'finish_receipt_prepare'
              character = await characters.update(characterScope, current => {
                if (current.revision !== permit.revision) throw annotateAgentError(new Error('角色状态已改变，公告未登记'),
                  { cause: 'character_revision_changed' })
                return recordCharacterReceipt(current, { id, toolName: 'simFinishTurn', status: 'pending', summary: '收尾状态已保存，等待最终消息发送回执', at: now() }, now())
              })
              permit.revision = character.revision
              pending = character.receipts.find(receipt => receipt.id === id)!
              announcement = permit
              step = 'finish_send'
              const delivery: SimulationToolObservation = {}
              const response = await runSimTool(sender, input, event, delivery)
              sendStatus = classifyCharacterResult(response) === 'succeeded' ? 'succeeded' : 'failed'
              try { duplicatesSkipped = Number(record(JSON.parse(response.replace(/^error: /, ''))).duplicatesSkipped) || 0 } catch { /* error response retains its own delivery evidence */ }
              if (sendStatus === 'failed') {
                error = response
                const cause = delivery.executionFailure
                reportFailure?.(cause ? { ...cause, code: 'finish_send_failed', causeReceipt: cause,
                  details: { ...cause.details, step, cause: cause.code } } : { code: 'finish_announcement_failed', details: { step, result: 'not_dispatched' } })
              }
            } catch (failure) {
              error = finishErrorText(failure)
              finishEffectFailure('delivery', 'simulation_finish_send', { code: 'finish_announcement_failed', error: failure,
                details: { step, ...(step === 'finish_send' ? {} : { result: 'not_dispatched' }) } })
            }
            finally { announcement = undefined }
            if (pending) {
              try {
                character = await characters.update(characterScope, current => {
                  if (current.revision !== permit.revision) throw annotateAgentError(new Error('公告期间角色状态已改变，保留 pending 待核实，不覆盖新状态'),
                    { cause: 'character_revision_changed' })
                  return recordCharacterReceipt(current, { ...pending, status: sendStatus === 'succeeded' ? 'succeeded' : memoryBox.deliveryUnknown || sends > sentBefore ? 'unknown' : 'failed', summary: sendStatus === 'succeeded' ? `最终消息已确认发送 ${sends - sentBefore} 条，跳过重复 ${duplicatesSkipped} 条` : '最终消息发送未全部确认；已保存状态保留，不自动重发', at: now() }, now())
                })
                permit.revision = character.revision
              } catch (failure) {
                error ??= finishErrorText(failure)
                finishEffectFailure('delivery', 'simulation_finish_receipt', { outcome: 'unknown', code: 'finish_receipt_not_saved', error: failure,
                  details: { step: 'finish_receipt_save', result: 'confirmation_pending' } })
              }
            }
          }
          if (sendStatus === 'failed') executionError = error || '最终消息未确认'
          if (memoryBox.deliveryUnknown) uncertainAction = true
          if (result.markRead === true || result.throughSeq !== undefined) {
            readStatus = 'failed'
            if (sendStatus !== 'failed') {
              let step = 'finish_read_guard'
              try {
                await ensureExecution(permit)
                step = 'finish_read_validate'
                // Reads performed earlier in the same tool batch are not yet in the model's context.
                const throughSeq = result.throughSeq ?? Math.min(modelReadThroughSeq, readThroughSeq(state!))
                if (result.throughSeq !== undefined || throughSeq > state!.lastReadThroughSeq) {
                  if (!acknowledgeMessages(state!, throughSeq)) throw new Error('标读范围已改变，保留未读')
                  step = 'finish_read_save'
                  await store.save(groupId, state!)
                }
                if (result.markRead === true) markedReadThroughSeq = state!.lastReadThroughSeq
                readStatus = 'succeeded'
              } catch (failure) {
                error ??= finishErrorText(failure)
                finishEffectFailure('runtime', 'simulation_finish_mark_read', { ...(step === 'finish_read_save' ? { outcome: 'unknown' } : {}),
                  code: 'finish_mark_read_failed', error: failure,
                  details: { step, result: step === 'finish_read_save' ? 'confirmation_pending' : 'not_saved' } })
              }
            }
          }
          if (error) executionError = error
          const outcome = {
            ok: true, choice: result.choice, saved: true,
            ...(result.goal ? { goal: result.goal } : {}), memories: result.memories || [],
            ...(result.decision ? { decision: result.decision } : {}),
            sendStatus, sent: sends - sentBefore, duplicatesSkipped, ...(memoryBox.deliveryUnknown ? { deliveryUnknown: true } : {}), readStatus,
            ...(markedReadThroughSeq === undefined ? {} : { readThroughSeq: markedReadThroughSeq }), ...(error ? { error: error.slice(0, 500) } : {}),
          }
          if (JSON.stringify(outcome).length <= 3500) return outcome
          // Preserve a whole acknowledgement within the tool-history budget.
          // Full records remain in storage and can be read with the paged tools.
          const recordHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
          return { ...outcome,
            ...(result.goal ? { goal: { id: result.goal.id, revision: result.goal.revision, status: result.goal.status, recordHash: recordHash(result.goal) } } : {}),
            memories: (result.memories || []).map(memory => ({ id: memory.id, recordHash: recordHash(memory) })),
          }
        }
        const socialAttempts = new Set<SocialAction>()
        const judgeSocial = async (action: SocialAction, proposed: unknown) => {
          if (!triggerMessage || !ports.judgeSocialPermission || socialAttempts.has(action)) return 'unclear'
          if (action === 'follow_up' && triggerMessage.textTruncated) return 'unclear'
          socialAttempts.add(action)
          const started = now()
          const timeout = AbortSignal.timeout(12_000)
          const signal = AbortSignal.any([timeout, turnSignal])
          try {
            const response = await ports.judgeSocialPermission(buildSocialPermissionRequest(action, triggerMessage.text, proposed), ports.getExecutionConfig(), signal, canCallModel, ensureModelCurrent)
            const usage = record(response.usage)
            tokens += Number(usage.total_tokens) || 0
            try { ports.recordTokens?.({ scope: groupId, stage: 'sim-social-permission', model: String(response.model || ''), usage, ms: now() - started }) } catch { /* aggregate still counts usage */ }
            return signal.aborted ? 'unclear' : readSocialVerdict(action, triggerMessage.text, response)
          } catch { return 'unclear' }
        }
        const isPublicWebLookup = (tool: AbstractTool) => webRetention && ['webParserTool', 'searchInformationTool'].includes(tool.name)
        const isEphemeralTool = (tool: AbstractTool) => tool === coreTool || extraTools.includes(tool) && (tool.agentDataPolicy === 'ephemeral' || isPublicWebLookup(tool))
        const availableAfterRead = (tool: AbstractTool) => tool === finishTool || isEphemeralTool(tool) ||
          ['chatHistoryTool', 'excelWorkbookTool', 'simSendMessage', 'simGetState', 'simGetUnreadMessages', 'simGetRecentMessages', 'simGetMessageDetail', 'simMarkRead'].includes(tool.name)
        const executeTool = async (tool: AbstractTool, args: Record<string, unknown> | undefined, observed?: SimulationToolObservation, textOutsideTool = false,
          offered?: { names: ReadonlySet<string>; finish?: ToolParameters }) => {
          const reject = (code: string, reply: string, error?: unknown, details?: AgentDiagnosticDetails) => {
          // A refusal that explains the mistake may still be corrected in a later round; an uncorrected one reports at the end.
          const retryable = !!observed && CORRECTABLE_TOOL_REJECTIONS.has(code) && rounds < cfg.turn.maxToolRounds
          if (retryable) pendingRejection = { name: tool.name, code, details, round: rounds }
          return rejectToolCall(tool.name, code, reply, observed, error,
            retryable ? { ...details, result: 'retry_scheduled', maxAttempts: cfg.turn.maxToolRounds } : details)
        }
          const executionUnavailable = (error: unknown) => reject('tool_execution_guard_failed', safeToolErrorText(tool.name, error), error)
          const resultUnavailable = (error: unknown) => reject('tool_result_guard_failed', safeToolErrorText(tool.name, error), error, { result: 'discarded' })
          if (turnClosed) return reject('tool_turn_closed', 'error: 回合已结束，未执行')
          if (!toolEnabled(tool.name)) return reject('tool_disabled_in_conversation', 'error: 本会话已关闭此工具，未执行')
          if (requiresClosing && tool !== finishTool) return reject('tool_closing_only', 'error: 已进入收尾阶段，仅允许 simFinishTurn，未执行')
          if (!args) {
            if (tool === finishTool) requiresClosing = true
            return reject('tool_arguments_invalid', 'error: 工具参数必须是有效的 JSON 对象，未执行')
          }
          // A quote attached to a finish-only call has no delivery effect once a text reply was confirmed.
          if (tool === finishTool && memoryBox.sentTexts.length > 0 && !memoryBox.deliveryUnknown &&
              !Object.hasOwn(args, 'messages') && !Object.hasOwn(args, 'atUserIds') &&
              (args.choice === 'chat' || args.choice === 'interest_only' || args.choice === 'silent') &&
              typeof args.replyToSeq === 'number' && Number.isSafeInteger(args.replyToSeq) && args.replyToSeq > 0) {
            const { replyToSeq: _unused, ...finish } = args
            args = finish
            diagnose({ stage: 'tool', operation: tool.name, outcome: 'succeeded', code: 'finish_unused_reply_reference_removed',
              details: { field: 'replyToSeq', step: 'normalization' } })
          }
          const publicWebLookup = isPublicWebLookup(tool)
          const ephemeralTool = isEphemeralTool(tool)
          if (ephemeralRead) {
            // Explicit historical evidence has a revocable, per-turn grant. Do
            // not turn it (or a model paraphrase) into durable role state/actions.
            const evidenceKind = historyRead ? '历史' : webRead ? '网页' : '文件'
            if (tool === finishTool) {
              if (args.goal !== undefined || Array.isArray(args.memories) && args.memories.length ||
                  typeof args.choice === 'string' && ['schedule', 'wait', 'complete', 'abandon'].includes(args.choice)) {
                return reject('tool_ephemeral_context_restricted', `error: 本轮${evidenceKind}资料仅供临时查证，不能保存为记忆、目标或派生作品；请回复或安静收尾`)
              }
            } else if (!availableAfterRead(tool)) {
              return reject('tool_ephemeral_context_restricted', `error: 本轮${evidenceKind}资料仅供临时查证，请继续查询或回复，不保存派生状态或执行其他动作`)
            }
          }
          if (!requiresClosing && tool === finishTool && Array.isArray(args.memories) &&
            args.memories.some(memory => record(memory).kind === 'pendingEvent' || record(memory).kind === 'interaction')) {
            return reject('finish_social_memory_requires_remember', 'error: 本群社交记忆未保存。请先单独调用 simRemember 保存 pendingEvent 或 interaction，成功后再用 simFinishTurn 收尾。')
          }
          if (!allowedTool(tool.name)) return reject('tool_authority_denied', 'error: 自主执行主体没有此工具权限，不能借用群友身份')
          if (offered && !offered.names.has(tool.name)) return reject('tool_not_offered', 'error: 本轮工具清单中没有提供此工具，未执行')
          const event = makeToolEvent()
          if (tool.agentPreflight) {
            try {
              let issue: ToolParameterIssue | undefined
              const error = tool.agentPreflight(args, event, invalid => { issue = invalid })
              if (error !== undefined) return reject(issue ? 'tool_schema_invalid' : 'tool_preflight_rejected', `error: ${error}`, undefined, issue)
            } catch (error) { return reject('tool_preflight_failed', safeToolErrorText(tool.name, error), error) }
          } else if (internalSchemaTools.has(tool)) {
            let issue: ToolParameterIssue | undefined
            const input = prepareSimulationToolInput(tool, args, event, invalid => { issue = invalid }, tool === finishTool ? offered?.finish : undefined)
            if (typeof input === 'string') {
              if (tool === finishTool) requiresClosing = true
              if (singleMessageLimit && (tool === finishTool || tool.name === 'simSendMessage') && issue?.field === 'messages' && issue.rule === 'maxItems') {
                const messages = normalizeMessageTextsInput(args.messages)
                const blocked = Array.isArray(messages) && checkSendRoute(messages.length)
                if (blocked) return reject(blocked.failure.code, `error: ${blocked.error}`, undefined, blocked.failure.details)
              }
              let repair = tool === finishTool && issue?.field === 'choice' && issue.rule === 'required' ? ` ${FINISH_CHOICE_GUIDANCE}` : ''
              let details: AgentDiagnosticDetails | undefined = issue
              if ((tool === finishTool || tool.name === 'simSendMessage') && issue?.field === 'messages' && issue.rule === 'type') {
                const messages = normalizeMessageTextsInput(args.messages)
                const array = Array.isArray(messages)
                const rejected = array ? messages.find(value => typeof value !== 'string') : messages
                const shape = argumentShape(rejected)
                details = { ...issue, field: array ? 'messages.items' : 'messages', expectedType: array ? 'string' : 'array',
                  actualType: diagnosticValueType(rejected), ...(shape === undefined ? {} : { actualShape: shape }) }
                repair = tool === finishTool
                  ? ` ${FINISH_CHOICE_GUIDANCE}`
                  : ' 请把消息正文写成字符串数组，例如 {"continuation":"chat","messages":["你好"]}。'
              }
              return reject('tool_schema_invalid', `error: ${input}${repair}`, undefined, details)
            }
            args = input
          }
          if (tool === finishTool) {
            if (args.messages !== undefined && !toolEnabled('simSendMessage')) return 'error: 本会话已关闭仿真发言，可安静收尾'
            if (textOutsideTool && args.choice === 'chat' && args.messages === undefined && actor.kind === 'user' &&
                isDirectAddressKind(reason.kind) && sends === 0 && !nudgedForUnsent && rounds < cfg.turn.maxToolRounds) {
              nudgedForUnsent = true
              return reject('finish_messages_missing', 'error: 回复正文写在工具参数外，群友看不到，且本次没有提交。请把想发送的正文写进 simFinishTurn 的 messages 再提交；选择安静收尾时无需发送。')
            }
            // A failed save cannot subsequently fall through the ordinary-text sender.
            requiresClosing = true
            if (ephemeralRead) args = { ...args, reason: '本轮临时资料仅用于查证' }
          }
          if (tool.name === 'simWorkerTask' && ports.characterWorkerAvailable?.() === false) return reject('tool_worker_unavailable', 'error: 工作器连接已停用')
          try { await ensureExecution() } catch (error) { return executionUnavailable(error) }
          if (tool.name === 'simRemember') {
            proactiveSourceSeq = undefined
            if (args.kind === 'pendingEvent' && args.scope !== 'self' && actor.kind === 'user' && actor.userId &&
              (args.aboutUser === undefined || String(args.aboutUser) === actor.userId)) {
              args = { ...args, aboutUser: actor.userId }
              if (args.welcomeProactiveFollowUp === true &&
                await judgeSocial('follow_up', args.content) === 'explicit_invitation' &&
                triggerMessage && state!.recent.some(message => message.seq === triggerMessage.seq)) {
                proactiveSourceSeq = triggerMessage.seq
              }
              try { await ensureExecution() } catch (error) { return executionUnavailable(error) }
            }
          }
          const newGoal = tool === finishTool && args.choice === 'schedule' ? args.goal : tool.name === 'simGoal' && args.action === 'create' ? args : undefined
          if (newGoal && triggerMessage && ports.judgeSocialPermission) {
            if (await judgeSocial('goal', newGoal) !== 'own_goal') {
              // Nothing has been saved. Allow a valid chat or silent close.
              if (tool === finishTool) requiresClosing = false
              return reject('tool_goal_not_authorized', 'error: 此安排没有核实为角色自己的目标。社交问候用 simRemember；请正常聊天或安静收尾。')
            }
            try { await ensureExecution() } catch (error) { return executionUnavailable(error) }
          }
          if ((decision === 'silent' || decision === 'deferred') && ['simSendMessage', 'simShareVideoCard', 'simSendPoke', 'simQzoneInteract', 'sendLocalEmojiTool'].includes(tool.name)) {
            return reject('tool_decision_blocks_action', 'error: 本轮已选择沉默或暂缓')
          }
          if (tool === finishTool && typeof args.throughSeq === 'number') {
            const limit = readThroughSeq(state!)
            if (args.throughSeq > limit) {
              const firstUnseenSeq = state!.unread.find(message => message.seq > limit)?.seq
              return reject('finish_read_range_invalid', `error: throughSeq 超过连续已展示的位置 ${limit}。请改用 markRead=true 后重新提交。本次未保存或发送。`,
                undefined, { field: 'throughSeq', rule: 'read_through', limit, requestedSeq: args.throughSeq,
                  ...(firstUnseenSeq === undefined ? {} : { firstUnseenSeq }) })
            }
          }
          if (tool === finishTool && Array.isArray(args.messages)) {
            const quoteSeq = args.replyToSeq
            const quote = typeof quoteSeq === 'number' && Number.isSafeInteger(quoteSeq) && quoteSeq > 0
              ? state!.unread.find(message => message.seq === quoteSeq) ?? state!.recent.find(message => message.seq === quoteSeq)
              : undefined
            if (quoteSeq !== undefined && !quote) return reject('finish_reply_reference_invalid', 'error: replyToSeq 不是近期消息的有效序号，本次未保存',
              undefined, { field: 'replyToSeq', rule: 'visible_sequence' })
            const blocked = checkSendRoute(args.messages.length, quote?.messageId, Array.isArray(args.atUserIds) && args.atUserIds.length > 0)
            if (blocked) return reject(blocked.failure.code, `error: ${blocked.error} 本次未保存。`, undefined, blocked.failure.details)
          }
          const internal = tool === finishTool || characterTools.includes(tool) || ['simGetState', 'simGetUnreadMessages', 'simGetRecentMessages', 'simGetMessageDetail', 'simMarkRead', 'simWaitForMessages', 'simSetWakeConfig', 'simGetGroupMembers', 'simGetMessageImages', 'simGetForward'].includes(tool.name)
            || (['simRemember', 'simLifeThread'].includes(tool.name) && args.action === 'list')
          const activityRead = ['simWorkspace', 'simSubscription', 'simSharedSelf'].includes(tool.name) && ['list', 'read'].includes(String(args.action))
          if (tool === coreTool) {
            if (args.action === 'call') ephemeralRead = true
            const result = await runSimTool(tool, args, event, observed)
            try { await ensureExecution() } catch (error) { return resultUnavailable(error) }
            return result
          }
          if (uncertainAction && !internal && !activityRead) return reject('tool_prior_outcome_unknown', 'error: 前序外部动作结果未知，本回合不再执行外部动作，核实前禁止重复提交或发送')
          if (extraTools.includes(tool) && (ephemeralTool || tool.name === 'excelWorkbookTool' || ports.readHistory && tool.name === 'chatHistoryTool')) {
            // File reads (including failures and directory listings) must bypass
            // durable action receipts before the tool can expose any content.
            // The explicit wallet tool validates and consumes its own source
            // inside the guarded action. Fence its result after that action;
            // earlier unrelated ephemeral reads still prevent dispatch.
            if (tool.name !== 'grabRedBagTool') {
              ephemeralRead = true
              if (publicWebLookup) webRead = true
              if (tool.name !== 'simQzoneInteract') unrelatedEphemeralRead = true
            }
            const result = await runSimTool(tool, args, event, observed)
            if (tool.name === 'grabRedBagTool') ephemeralRead = unrelatedEphemeralRead = true
            try { await ensureExecution() } catch (error) { return resultUnavailable(error) }
            return result
          }
          if (internal) {
            const result = await runSimTool(tool, args, event, observed)
            if (['simGetState', 'simGetUnreadMessages', 'simGetRecentMessages', 'simGetMessageDetail', 'simGetMessageImages', 'simGetForward', 'simWaitForMessages'].includes(tool.name)) {
              try { await ensureExecution() } catch (error) { return resultUnavailable(error) }
            }
            exposeToolResult(tool.name, result.slice(0, 4000))
            return result
          }
          const id = randomUUID()
          try {
            character = await characters.update(characterScope, current => focusedGoalId
              ? beginCharacterGoalAction(current, focusedGoalId, { id, toolName: tool.name }, now(), focusedGoalRevision)
              : recordCharacterReceipt(current, { id, toolName: tool.name, status: 'pending', summary: '等待工具回执', at: now() }, now()))
          } catch (error) { return reject('tool_receipt_not_prepared', safeToolErrorText(tool.name, error), error) }
          const pending = character.receipts.find(item => item.id === id)!
          // A cancellation arriving while persistence was pending must be observed before the external call.
          try { await ensureExecution() } catch (error) {
            character = await characters.update(characterScope, current => recordCharacterReceipt(current, { ...pending, status: 'failed', summary: '执行前已取消或授权变化，未调用工具', at: now() }, now()))
            return executionUnavailable(error)
          }
          let reported: 'succeeded' | 'failed' | undefined
          const alreadyUnknown = memoryBox.deliveryUnknown
          const receiptEvent = { ...event,
            simulationReportOutcome: (status: 'succeeded' | 'failed') => { reported = status },
            ...(tool.name === 'simWorkerTask' ? { simulationTaskId: id } : {}),
          }
          let result = await runSimTool(tool, args, receiptEvent, observed)
          let status = memoryBox.deliveryUnknown && !alreadyUnknown ? 'unknown' : reported ?? classifyCharacterResult(result)
          if (status === 'unknown') uncertainAction = true
          if (status === 'failed') executionError = '工具执行失败，承诺未完整兑现'
          if (status === 'succeeded' && (extraTools.includes(tool) || tool.name === 'simWorkerTask' || (tool.name === 'simWorkspace' && ['write', 'restore'].includes(String(args.action))))) confirmedActions++
          if (tool.name === 'simWorkerTask' && status === 'succeeded') {
            try {
              const value = record(JSON.parse(result)), artifact = record(value.artifact)
              if (typeof artifact.content === 'string' && typeof artifact.title === 'string') {
                await ensureExecution()
                const work = await workspace.write({ title: artifact.title.slice(0,120), kind: 'research', content: artifact.content, evidenceRefs: [`receipt:${id}`], ...(sharedIds.length ? {sharedSources: sharedIds} : {}) })
                result = formatSavedCharacterWorkResult(String(value.summary || ''), id, work, artifact.content)
              }
            } catch {
              uncertainAction = true
              status = 'unknown'
              executionError = '工作器已执行，但作品未能保存'
              result = JSON.stringify({ status, summary: '工作器返回成功，但作品未能保存，请核对回执后处理。' })
            }
          }
          const summary = ephemeralRead ? `${tool.name}: ${status}（临时资料正文不留存）` : redactInternalStatusLeaks(result).text.slice(0, 500) || `${tool.name}: ${status}`
          const receipt: CharacterReceipt = { ...pending, status, summary, at: now() }
          // Finalize once, after worker artifacts are saved. A lost write leaves
          // pending for unknown recovery; an immutable success must not precede it.
          character = await characters.update(characterScope, current => recordCharacterReceipt(current, receipt, now()))
          if (status === 'unknown' && focusedGoalId && !(ports.isExtraToolAutonomous?.(tool.name) !== false && AUTONOMOUS_EXTRA_TOOLS.includes(tool.name))) {
            character = await characters.update(characterScope, current => {
              const goal = current.goals.find(item => item.id === focusedGoalId)
              return goal && ['active', 'waiting'].includes(goal.status)
                ? transitionCharacterGoal(current, goal.id, 'paused', { now: now(), lastOutcome: '外部动作结果未知，暂停以免重复副作用；核对后由管理员恢复' }) : current
            })
          }
          visibleCharacterRefs.add(`receipt:${id}`)
          if (observed) observed.receipt = { evidenceRef: `receipt:${id}`, status, ...(focusedGoalId ? { goalId: focusedGoalId } : {}) }
          return result
        }
        const executionConfig = ports.getExecutionConfig()
        const providerConfig = record(executionConfig) as NonNullable<Parameters<typeof buildChatRequestData>[0]>
        const initialTools = new Set(tools.filter(tool => allowedTool(tool.name)).map(tool => tool.name))
        const expandTool = {
          name: 'simExpandTools',
          description: '当前真人请求确实还需要未列出的能力时，单独调用一次以展开本会话的授权工具清单。此调用只改变下轮清单。',
          parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
        }
        const directed = actor.kind === 'user' && anchor && !focusedGoalId && groupSelection?.mode !== 'join' &&
          (isDirectAddressKind(reason.kind) || groupSelection?.mode === 'reply') && providerConfig.useTools && initialTools.has(finishTool.name)
        let initialSurface: ReturnType<typeof selectDirectedToolSurface> | { mode: 'greeting' }
        if (directed) {
          if (casual) initialSurface = { mode: 'greeting' }
          else if (cfg.turn.maxToolRounds > 3 && toolEnabled(expandTool.name) && !tools.some(tool => tool.name === expandTool.name)) {
            initialSurface = selectDirectedToolSurface(anchor, initialTools)
          }
        }
        let expandedTools = false

        const history: SimHistoryMessage[] = [...projectedHistory, wakeMessage,
          ...(topic ? [{ role: 'user' as const, content: topic.text }] : []),
          ...(groupMemoryContext ? [{ role: 'user' as const, content: groupMemoryContext }] : []),
          ...(webEvidence ? [{ role: 'user' as const, content: webEvidence.text }] : [])]
        const readContext = createSimulationReadContext(ports.allowsToolInput)
        const firstCurrentMessage = projectedHistory.length
        const latestPriorWake = projectedHistory.map(message => message.role === 'user' && typeof message.content === 'string' &&
          /^【(?:当前时间|[\d-]+ 群聊记录节选)】/u.test(message.content)).lastIndexOf(true)
        const compactWakeText = casual ? '' : compactWake()
        const appendToolReply = (toolCallId: string, name: string, content: string) => {
          history.push({ role: 'tool', tool_call_id: toolCallId, name, content })
          if (ports.recordToolResult && !ephemeralRead) {
            const failed = (error: unknown) => diagnose({
              stage: 'tool', operation: 'simulation_tool_observer', outcome: 'failed', code: 'tool_observer_failed', error,
            }, () => logger.warn(`[仿真] 群 ${groupId} 工具回复观察失败，不影响执行`))
            try {
              // Give observers an immutable copy, and isolate an accidental async rejection too.
              void Promise.resolve(ports.recordToolResult(Object.freeze({ toolCallId, name, content }))).catch(failed)
            } catch (error) { failed(error) }
          }
        }
        type RawToolCall = NonNullable<SimHistoryMessage['tool_calls']>[number]
        let rounds = 0
        let pendingRejection: { name: string; code: string; details: AgentDiagnosticDetails | undefined; round: number } | undefined
        let failureStage: 'model' | 'tool' | 'runtime' | undefined
        let responseAuthorizationFailed = false
        // 用户对话/正式托付的未外发文本兜底：自主回合的最终文本只留在内部历史。
        let nudgedForUnsent = false
        while (rounds < cfg.turn.maxToolRounds) {
          rounds += 1
          const closing = requiresClosing || rounds > cfg.turn.maxToolRounds - 2
          const surface = expandedTools ? undefined : initialSurface
          const roundTools = (closing ? [finishTool] : tools).filter(tool => allowedTool(tool.name) &&
            (!surface || tool === finishTool || surface.mode === 'lookup' && surface.reads.has(tool.name) && (!ephemeralRead || availableAfterRead(tool))))
          if (!roundTools.length) {
            if (durableWake && rounds === 1) { await discardWake(); return }
            break
          }
          const names = new Set(roundTools.map(tool => tool.name))
          const canExpand = surface && surface.mode !== 'greeting' && !closing && !ephemeralRead && !uncertainAction && !memoryBox.deliveryUnknown && !sends &&
            rounds < cfg.turn.maxToolRounds - 2 && toolEnabled(expandTool.name) && tools.some(tool => !names.has(tool.name) && allowedTool(tool.name))
          const compactFinish = surface ? compactFinishTurnInfo(finishTool, surface.mode === 'greeting', toolEnabled('simSendMessage')) : undefined
          const offered = compactFinish && { names, finish: compactFinish.parameters }
          const promptMode = surface?.mode ?? (closing ? 'closing' : undefined)
          const systemPrompt = buildSimSystemPrompt({ persona: persona.persona, systemContent: persona.systemContent, selfName, extraToolNames,
            availableToolNames: [...names], ...(promptMode ? { mode: promptMode } : {}) })
          const reviewInstructions = surface ? '用 simFinishTurn 提交最终选择及允许发送的消息。' : '将需要保存的观点、目标和最终消息合并进 simFinishTurn。'
          const allowance = currentSendAllowance()
          const context = buildCharacterTurnContext({ phase: closing ? 'closing' : 'acting', remainingToolRounds: cfg.turn.maxToolRounds - rounds + 1,
            ...(allowance.allowed ? {} : { sendBlockedReason: allowance.reason }),
            ...(focusedGoalId ? { focusedGoalId } : {}), visibleEvidenceRefs: visibleEvidenceRefs(),
            sentMessage: memoryBox.sentTexts.length > 0, compact: !!surface }) +
            (anchor ? groupSelection?.mode === 'join' ? `\n可主动参与 #${anchor.seq} 的话题。你以自己身份参与，有具体贡献才发言。`
              : `\n当前只回应 #${anchor.seq} 的话题。前文仅在有关时用。` : '') +
            (reviewer ? `\n本轮剩余提交检查次数：${Math.max(0, 3 - reviewer.stats().checks)}。${reviewInstructions}检查退回后自行修正或安静放弃，检查提示不发到群里。` : '')
          const { messages: requestHistory, repeatedReads, ...readCompaction } = readContext.project(history)
          if (compactWakeText) excerptContext(requestHistory[firstCurrentMessage]!, compactWakeText)
          for (const [index, message] of requestHistory.entries()) {
            if (index >= firstCurrentMessage) break
            if (index !== latestPriorWake && !(message.role === 'tool' && typeof message.content === 'string' && message.content.includes('【运行时行动回执】'))) {
              optionalContext(message, 'history')
            }
          }
          const definitions = roundTools.map(tool => tool === finishTool ? compactFinish ?? finishToolInfo : tool)
          if (canExpand) definitions.push(expandTool)
          const roundFunctions = simToolsAsFunctions(definitions.sort((a, b) => a.name.localeCompare(b.name, 'en')))
          const styleContext = styleDigest && !casual ? [optionalContext({ role: 'user', content: `【说话风格参考】\n${safeTruncateUnicode(styleDigest, 900)}` }, 'style')] : []
          const recallContext = personRecall && !casual ? [optionalContext({ role: 'user', content: personRecall }, 'recall')] : []
          const requestData = modelContextRequest(buildChatRequestData(providerConfig, [{ role: 'system', content: systemPrompt }, ...requestHistory, ...styleContext,
            ...recallContext, { role: 'user', content: context }], roundFunctions, closing ? 'required' : 'auto'), 'simulation', rounds, repeatedReads, readCompaction.savedToolResultBytes)
          if (closing && (!requestData.tools?.length || !requestData.tool_choice)) {
            diagnose({ stage: 'model', operation: 'simulation_turn', outcome: 'failed', code: 'closing_tools_unavailable' },
              () => logger.warn(`[仿真] 群 ${groupId} 模型配置未提供收尾工具，停止本轮`))
            if (durableWake && rounds === 1) { await discardWake(); return }
            break
          }
          let response: ChatResponse
          try {
            await checkCommitment()
            await assertTriggerCurrent()
            await assertGroupMemoryCurrent()
            if (semanticProjection?.text && !await semanticProjection.isCurrent()) throw new Error('语义记忆来源已改变，停止使用旧上下文')
            // Goal completion can legitimately lead to a final model round. The
            // privacy guard is independent of those action/version permissions.
            if ((await personMemory.getSceneRedactions({ identity: characterScope, scene: memoryScene })).invalidatedAt !== memorySceneState.invalidatedAt) {
              visibleMessageSeqs.clear()
              throw new Error('人物记忆来源已改变，停止使用旧上下文')
            }
            if (durableWake && rounds === 1) {
              const model = await beginWake(async () => {
                recordWakeStart(!routedGroup || !explicitlyAddressed)
                noteProactiveCheck?.()
                const write = saveTurnContext().catch(error => diagnose({ stage: 'runtime', operation: 'simulation_context_save', outcome: 'failed', code: 'turn_context_not_saved', error }))
                try { return { response: await runFirstWakeModel(requestData) } }
                catch (error) { return { error } }
                finally { await write }
              })
              if (!model) return
              const result = await model.result
              if ('error' in result) throw result.error
              response = result.response
            } else if (commitment && !commitment.started) {
              await checkCommitment()
              if (needsSession) await store.addKnownGroup(groupId)
              if (!canRunTurn()) {
                cancelled = true; throw new Error('承诺绑定或执行环境已改变')
              }
              if (commitment.options.beforeExecution && !await commitment.options.beforeExecution()) {
                cancelled = true; throw new Error('承诺执行领取已失效')
              }
              commitment.started = true
              if (!canRunTurn()) throw new Error('承诺开始后执行环境已改变')
              recordWakeStart()
              const write = saveTurnContext().catch(error => diagnose({ stage: 'runtime', operation: 'simulation_context_save', outcome: 'failed', code: 'turn_context_not_saved', error }))
              try { response = await invokeSimModel(requestData, executionConfig, turnSignal, canCallModel, ensureModelCurrent) }
              finally { await write }
            } else {
              if (!canRunTurn()) throw new Error('角色绑定或运行状态已改变，本回合停止行动')
              response = await invokeSimModel(requestData, executionConfig, turnSignal, canCallModel, ensureModelCurrent,
                readCompaction.compactedToolResults ? readCompaction : undefined)
            }
          } catch (error) {
            failureStage = 'model'
            executionError = error instanceof Error ? error.message : '模型调用失败'
            diagnose({ stage: 'model', operation: 'simulation_turn_model', outcome: 'failed', code: 'model_threw', error,
              details: { step: 'provider_request', result: 'discarded' } }, () => logger.error('[仿真] 模型调用失败', error))
            break
          }
          if (modelResponseFailure(response)) { executionError = '模型没有返回有效结果'; failureStage = 'model'; break }
          try { await ensureModelCurrent() }
          catch (error) {
            responseAuthorizationFailed = true
            const revoked = error instanceof SimulationSourceRevokedError
            cancelled ||= revoked
            executionError = revoked ? '模型返回时资料来源已改变' : '模型返回后未能核验资料来源'
            diagnose({ stage: 'model', operation: 'simulation_turn_model', outcome: revoked ? 'cancelled' : 'failed',
              code: revoked ? 'model_response_source_changed' : 'model_source_check_failed', ...(revoked ? {} : { error }),
              details: { step: 'model_response_authorization', result: 'discarded' } },
            revoked ? undefined : () => logger.warn('[仿真] 模型返回后未能核验资料来源'))
            break
          }
          noteModelSeen(state, [...stagedMessageSeqs])
          for (const seq of stagedMessageSeqs) visibleMessageSeqs.add(seq)
          stagedMessageSeqs.clear()
          modelReadThroughSeq = readThroughSeq(state)
          tokens += Number(record(response.usage).total_tokens) || 0
          try {
            ports.recordTokens?.({ scope: groupId, stage: 'sim', model: String((response as { model?: unknown }).model || ''), usage: record(response.usage), ms: 0 })
          } catch { /* 账本不可用不影响回合 */ }
          const message = { ...record(record((response as { choices?: { message?: unknown }[] }).choices?.[0])?.message) }
          const safeModelData = (value: unknown) => {
            try { return ports.allowsToolInput?.(JSON.stringify(value) ?? '') !== false } catch { return false }
          }
          if (!safeModelData(message.content)) message.content = ''
          const rejectedToolCalls = new Set<RawToolCall>()
          const toolCallsRaw: RawToolCall[] = (Array.isArray(message.tool_calls) ? message.tool_calls as RawToolCall[] : []).map(call => {
            const raw = record(call), fn = record(raw.function)
            if (safeModelData(call)) {
              // Keep named calls with invalid transport arguments rejectable as calls.
              // The history protocol requires a string, and an empty string stays invalid.
              if (typeof fn.name === 'string' && typeof fn.arguments !== 'string') return { ...call, function: { ...call.function, arguments: '' } }
              return call
            }
            const blocked: RawToolCall = {
              id: typeof raw.id === 'string' && safeModelData(raw.id) ? raw.id : randomUUID(),
              type: 'function',
              function: { name: typeof fn.name === 'string' && safeModelData(fn.name) ? fn.name : 'blockedTool', arguments: '{}' },
            }
            rejectedToolCalls.add(blocked)
            return blocked
          })
          const completeTools = toolCallsRaw.every(call => {
            const fn = record(record(call).function)
            return typeof fn.name === 'string' && fn.name.length > 0 && typeof fn.arguments === 'string'
          })
          if (!completeTools || !toolCallsRaw.length && !(typeof message.content === 'string' && message.content.trim())) {
            executionError = '模型未返回可用结果'; failureStage = 'model'; break
          }
          if (!toolCallsRaw.length) {
            const text = String(message.content || '').trim()
            // 先保留模型最终文本；自主回合是否发言必须由显式发送工具决定。
            if (text) history.push({ role: 'assistant', content: text })
            if (closing || actor.kind === 'autonomous') {
              if (text) logger.info(`[仿真] 群 ${groupId} 自主回合最终文本仅保留内部历史（${text.length} 字），结束回合`)
              break
            }
            // 兜底：写了像"要说的话"的文本但本回合一条都没发过 → 提醒一次（模型惯性问题，实测高发）。
            // 沉默声明（「旁听，结束回合。」「无需发送，结束回合。」）除外：那是模型在宣布不说话，
            // 提醒/直发都会把元话术漏进群里——按其意愿安静结束。
            if (toolEnabled('simSendMessage') && !decision && text.length >= 6 && sends === 0 && !/^\[(?:不发了|SILENT|沉默)\]$/.test(text) && !isSilentDeclaration(text)) {
              if (!nudgedForUnsent) {
                nudgedForUnsent = true
                logger.info(`[仿真] 群 ${groupId} 检测到未外发文本（${text.length} 字，本回合 0 发送），已提醒模型用 ${surface ? 'simFinishTurn' : 'simSendMessage'} 发出`)
                history.push({ role: 'user', content: surface
                  ? '【系统提醒】正文尚未发送。用 simFinishTurn 提交 messages，或用 silent 安静收尾。'
                  : '【系统提醒】你刚才写的这段话群友看不到——本模式下只有 simSendMessage 发出的内容才会出现在群里，群里刚才只能看到你发的表情/动作。如果那段话就是你想说的，现在用 simSendMessage 原样（或更口语化、可拆几条）发出去；如果改变主意不想说了，从此不要再输出任何文字——「无需发送」「结束回合」「已静默结束」「不是对我说的」「(已经决定不说话)」这类说明不要写，括号里的状态标注也一样不行，直接停下即可。' })
                continue
              }
              // 提醒过一次还是把话写在文本里(实测高发:连续多轮 6 字文本 0 发送,群里看着就是已读不回)——
              // 直接替它发出去。内容照原样,不走模型再加工,避免又一轮哑火。
              // 最后防线：提醒后还输出含元话术的文本，按沉默处理不直发——漏发可以下轮补，误发进群里收不回。
              // ①词表拦截（子串级）；②形状拦截（2026-11-09 实拍「(已经决定不说话，直接停。)」漏网后新增）：
              //   整条被括号/引号包裹的"状态标注"一律不直发——词表追不上模型造句，形状是稳定的；
              //   真想发言写裸文本，括号动作（（笑））远短于 6 字门槛。
              if (mentionsSilenceVocabulary(text) || isWrappedAnnotation(text)) {
                logger.info(`[仿真] 群 ${groupId} 提醒后文本仍含元话术或为括号标注（${text.slice(0, 24)}），按沉默处理不直发`)
              } else {
                logger.info(`[仿真] 群 ${groupId} 提醒后仍未发送，兜底直发 ${text.length} 字`)
                try {
                  const sender = surface ? finishTool : simulationTools.find(tool => tool.name === 'simSendMessage')!
                  const result = await executeTool(sender, { ...(surface ? { choice: 'chat' } : { continuation: 'chat' }), messages: [text.slice(0, cfg.turn.messageTextMaxChars)] },
                    undefined, false, offered)
                  const confirmed = surface ? '【系统】本轮回复通过 simFinishTurn 已确认发送。' : '【系统】已替你把上面那段话发出去了。以后想说的话必须自己调 simSendMessage。'
                  history.push({ role: 'user', content: classifyCharacterResult(result) === 'succeeded' ? confirmed : `【系统】这段文本未确认发送：${result.slice(0, 1000)}` })
                } catch (error) {
                  diagnose({ stage: 'delivery', operation: 'simulation_fallback_send', outcome: 'unknown', code: 'fallback_send_not_confirmed', error },
                    () => logger.warn(`[仿真] 群 ${groupId} 兜底直发失败`))
                }
              }
            } else if (text.length >= 6 && sends === 0) {
              logger.info(`[仿真] 群 ${groupId} 模型以沉默声明收尾（${text.slice(0, 24)}），按其意愿安静结束回合`)
            }
            break
          }
          history.push({ role: 'assistant', content: String(message.content || ''), tool_calls: toolCallsRaw })
          const batchReads = surface?.mode === 'lookup' && toolCallsRaw.some(call =>
            typeof call.function?.name === 'string' && names.has(call.function.name) && surface.reads.has(call.function.name) && !rejectedToolCalls.has(call))
          const visualContext: SimHistoryMessage[] = []
          for (const call of toolCallsRaw) {
            toolCalls += 1
            currentToolMessageSeqs.clear()
            const callRecord = record(call)
            const fn = record(callRecord.function)
            const name = String(fn.name || '')
            const tool = tools.find(t => t.name === name)
            const observed: SimulationToolObservation = { round: rounds }
            let resultText: string
            let toolQuery = ''
            if (turnClosed) {
              resultText = rejectToolCall(tool?.name, 'tool_turn_closed', 'error: 回合已结束，未执行', observed)
            } else if (rejectedToolCalls.has(call)) {
              resultText = rejectToolCall(tool?.name, 'tool_content_blocked', 'error: 工具参数包含宿主禁止外发的内容，未执行', observed)
            } else if (closing && name !== finishTool.name) {
              resultText = rejectToolCall(tool?.name, 'tool_closing_only', 'error: 当前仅允许 simFinishTurn 收尾，未执行', observed)
            } else if (name === expandTool.name && initialSurface && !tool) {
              const args = parseAgentToolArguments(fn.arguments, 128)
              if (canExpand && toolEnabled(expandTool.name) && toolCallsRaw.length === 1 && args && !Object.keys(args).length) {
                expandedTools = true
                resultText = '下一轮将提供本会话的授权工具。按原请求和当前来源继续。'
              } else resultText = rejectToolCall(expandTool.name, 'tool_expansion_unavailable', 'error: 请在工具可用时单独调用，参数为 {}', observed)
            } else if (tool === finishTool && batchReads) {
              resultText = rejectToolCall(finishTool.name, 'finish_read_batch_pending', 'error: 请等同一批读取结果返回后再提交最终回复', observed)
            } else if (!tool) {
              resultText = rejectToolCall(undefined, 'tool_not_available', `error: 未知工具 ${name}`, observed)
            } else {
              const maxChars = tool.agentPreflight ? undefined : internalSchemaTools.has(tool) ? SIMULATION_TOOL_INPUT_MAX_CHARS : Infinity
              const args = parseAgentToolArguments(fn.arguments, maxChars)
              if (typeof args?.query === 'string') toolQuery = args.query.slice(0, 1000)
              if (name === 'sendLocalEmojiTool' && args) {
                // 仿真回合表情冷却：跨回合短冷却防刷屏（与主链路 postSendCooldownMs 同参）
                const cooldownMs = safeNumber(() => ports.getEmojiCooldownMs?.()) || 90_000
                const lastAt = emojiLastSentAt.get(groupId) || 0
                if (now() - lastAt < cooldownMs) {
                  const waitSec = Math.ceil((cooldownMs - (now() - lastAt)) / 1000)
                  resultText = rejectToolCall(tool.name, 'tool_emoji_cooldown',
                    `error: 表情包冷却中（还要 ${waitSec} 秒）。请直接用文字回应，本回合不要再发表情。`, observed)
                } else {
                  resultText = await executeTool(tool, args, observed, false, offered)
                  if (!(typeof resultText === 'string' && resultText.startsWith('error:'))) emojiLastSentAt.set(groupId, now())
                }
              } else {
                const textOutsideTool = tool === finishTool && toolCallsRaw.length === 1 && typeof message.content === 'string' &&
                  !!message.content.trim() && !isSilentDeclaration(message.content.trim())
                resultText = await executeTool(tool, args, observed, textOutsideTool, offered)
              }
            }
            // simGetMessageImages 的结果带回图片：主模型多为纯文本(实测 glm-5.3 收 image_url 直接 400，
            // 且带图历史会持久化毒化后续每个回合)。图片改经视觉侧模型转成文字描述注入，主模型保持纯文本请求。
            if (((name === 'simGetMessageImages' && !readImages) || name === 'simGetForward') && !resultText.startsWith('error:')) {
              const images = parseSimImages(resultText, name === 'simGetForward' ? 3 : 2)
              if (images.length) {
                let label = '【转发里的图片】（对应转发记录里的 [图片#N] 编号）'
                if (name === 'simGetMessageImages') {
                  let seqLabel = ''
                  try { seqLabel = String(record(JSON.parse(resultText)).seq ?? '') } catch { /* 忽略 */ }
                  label = `【消息 ${seqLabel} 的图片】`
                }
                let described = ''
                try {
                  await ensureExecution()
                  if (describeImages && canCallModel()) {
                    const description = await describeImages(images, { groupId, label, isCurrent: canCallModel,
                      ...(memoryTurn ? { signal: memoryTurn.signal } : {}) })
                    await ensureExecution()
                    if (canCallModel() && description) {
                      described = description
                      usedImageDescription = true
                    }
                  }
                } catch {
                  diagnose({ stage: 'model', operation: 'simulation_image_description', outcome: 'failed', code: 'image_description_unavailable' })
                }
                appendToolReply(String(callRecord.id || ''), name, `已获取 ${images.length} 张图片，视觉侧模型的描述见本批工具结果之后。`)
                visualContext.push({ role: 'user', content: `${label}\n【视觉模型描述】${described || '（图片描述暂不可用，可请群友用文字说明图片内容）'}` })
                continue
              }
            }
            const toolResult = {
              name, content: resultText, query: `${toolQuery}\n${triggerMessage?.text ?? ''}`,
              ...(observed.receipt ? { receipt: observed.receipt } : {}),
              allowsText: (value: string) => ports.allowsToolInput?.(value) !== false,
            }
            const projected = projectSimulationToolResult({ ...toolResult, maxChars: ephemeralRead ? 32_000 : 4_000 })
            if (!projected.truncated && currentToolMessageSeqs.size && confirmedReadResult(name, resultText)) {
              for (const seq of currentToolMessageSeqs) stagedMessageSeqs.add(seq)
            }
            const earlier = prepareEarlierSimulationRead({ ...toolResult, shown: projected.content })
            if (earlier) readContext.note(history.length, rounds, projected.content, earlier, String(callRecord.id || ''))
            if (observed.receipt && !ephemeralRead) sourceResults.set(observed.receipt.evidenceRef, { toolName: name, ...projected })
            appendToolReply(String(callRecord.id || ''), name, projected.content)
            if (pendingRejection?.name === name && !resultText.startsWith('error:') && !projected.content.startsWith('error:')) pendingRejection = undefined
            if (managementTerminal || qqActionTerminal) { turnClosed = true; decision = 'silent'; break }
            if (resultText.startsWith('error:') || projected.content.startsWith('error:')) {
              executionError = '回合包含未完成的工具操作'; failureStage = 'tool'
              if (!observed.failureReported) {
                diagnose({ stage: 'tool', operation: toolOperation(tool?.name), outcome: 'failed', code: 'tool_reply_failed' })
              }
            }
          }
          history.push(...visualContext)
          if (turnClosed) break
        }

        if (!responseAuthorizationFailed && !turnClosed && rounds >= cfg.turn.maxToolRounds) {
          failureStage ??= 'runtime'
          if (!executionError) executionError = '回合执行轮次已用尽，尚未完成收尾'
          diagnose({ stage: 'runtime', operation: 'simulation_turn', outcome: 'failed', code: 'tool_budget_exhausted' })
        }
        if (pendingRejection && !responseAuthorizationFailed) {
          diagnose({ stage: 'tool', operation: toolOperation(pendingRejection.name), outcome: 'failed', code: pendingRejection.code,
            details: { ...pendingRejection.details, result: 'retry_exhausted', attempt: rounds, maxAttempts: cfg.turn.maxToolRounds } })
          pendingRejection = undefined
        }
        if (failureStage && !responseAuthorizationFailed && !turnClosed) {
          const failureCurrent = async () => {
            if (!toolEnabled('simFinishTurn') || !toolEnabled('simSendMessage') || actor.kind !== 'user' || !actor.userId || !triggerMessage?.messageId || triggerMessage.userId !== actor.userId ||
                sends > 0 || confirmedActions > 0 || uncertainAction || memoryBox.deliveryUnknown || decision === 'silent' || decision === 'deferred' ||
                ephemeralRead || historyRead || semanticRecall || usedImageDescription || usedInitialPrompt || attachmentSourceIds.size > 0 || turnClosed || requiresClosing) return false
            try { await ensureExecution(); return canCallModel() } catch { return false }
          }
          if (await failureCurrent()) {
            failureNoticeTurn = true
            const notice = await generateAgentFailureNotice({
              model: async request => {
                if (!await failureCurrent()) throw new Error('失败说明权限已失效')
                const response = await ports.YTapi(request, executionConfig, turnSignal, canCallModel, ensureModelCurrent)
                tokens += Number(record(response.usage).total_tokens) || 0
                try { ports.recordTokens?.({ scope: groupId, stage: 'sim-failure-notice', model: String(response.model || ''), usage: record(response.usage), ms: 0 }) } catch { /* aggregate still counts usage */ }
                return response
              },
              isCurrent: failureCurrent,
              allowsText: text => ports.allowsToolInput?.(text) !== false,
              ...(ports.diagnostics ? { diagnostics: ports.diagnostics } : {}), stage: failureStage, outcome: 'failed',
              detail: failureStage === 'model' ? '本轮模型没有取得可用回复，请求尚未完成' : failureStage === 'tool' ? '本轮工具未完成请求，没有确认成功结果' : '本轮执行额度已用尽，请求尚未完成',
              personaSystem: [renderPersonaTemplate(persona.systemContent, persona.persona), buildPersonaStyleOverride(persona.persona),
                '本次说明只写一条简短群消息，最多200字。'].filter(Boolean).join('\n'),
              ...(ports.failureNoticeFallback ? { fallbackText: ports.failureNoticeFallback } : {}),
            })
            if (notice && notice.length <= 500 && await failureCurrent()) {
              // Use the ordinary persisted closing tool: review, source checks,
              // dedupe, quotas and the existing send receipt fence still own delivery.
              const result = await executeTool(finishTool, { choice: 'chat', reason: '本轮请求未能完成', messages: [notice] })
              diagnose({ stage: 'runtime', operation: 'simulation_failure_notice', outcome: classifyCharacterResult(result), code: 'finished_notice' })
            }
          } else diagnose({ stage: 'runtime', operation: 'simulation_failure_notice', outcome: 'cancelled', code: 'notice_not_authorized' })
        }

        recordWakeTokens(state, tokens)
        const latestCharacter = responseAuthorizationFailed ? character : await characters.load(characterScope)
        const removedSource = responseAuthorizationFailed || memoryTurn?.isCurrent() === false ||
          attachmentSourceIds.size > 0 && (await Promise.all([...attachmentSourceIds].map(id => ports.isMessageRecalled?.(target, id)))).some(Boolean) ||
          semanticProjection?.text && !await semanticProjection.isCurrent() || topic && !await topic.isCurrent() ||
          webEvidence && !await webEvidence.isCurrent() || cognitionProjection?.text && !await cognitionProjection.isCurrent() ||
          !(await Promise.all(historyProjections.map(projection => projection.isCurrent()))).every(Boolean) ||
          !(await Promise.all(fileProjections.map(projection => projection.isCurrent()))).every(Boolean) ||
          (await personMemory.getSceneRedactions({ identity: characterScope, scene: memoryScene })).invalidatedAt !== memorySceneState.invalidatedAt || revisedSources || [...sourceMemoryIds].some(id => !activeCharacterMemories(latestCharacter).some(memory => memory.id === id)) || await store.loadActivityVersion(groupId) !== activityVersion || await shared.fingerprint() !== sharedFingerprint || !isBindingCurrent()
        // Intermediate model output may echo ephemeral image or initial prompt material.
        const thisTurn = (semanticRecall || topic || cognitionProjection?.text || ephemeralRead || usedImageDescription || usedInitialPrompt || groupMemoryContext
          ? [retainedWakeMessage] : [retainedWakeMessage, ...history.slice(firstCurrentMessage + 1)]).map(message => {
          const retained = readForward && message.role === 'tool' && message.name === 'simGetForward'
            ? { ...message, content: '本轮请求查看合并转发，正文需按原消息重新读取' } : message
          return conversationUserId ? { ...retained, conversationUserId } : retained
        })
        state.agentHistory = removedSource || cognitionProjection?.text ? [] : failureNoticeTurn ? priorHistory
          : trimAgentHistory([...priorHistory, ...thisTurn], cfg.turn.historyMaxMessages, cfg.turn.historyMaxChars, thisTurn[0])
        if (!removedSource && resolvedPersona.binding && ports.projectCognition) try {
          await ports.projectCognition({ agentId: resolvedPersona.binding.agentId, conversation: target, character: latestCharacter,
            messageRefs: cognitionMessageRefs(), expressions: !semanticRecall && !topic && !ephemeralRead && !groupMemoryContext && !usedImageDescription && !usedInitialPrompt && !historyProjections.length && !fileProjections.length ? confirmedExpressions.filter(expression => !expression.participantIds.includes('quoted-source')) : [],
            contextNodeIds: cognitionProjection?.nodes.map(node => node.id) ?? [],
          }, { isCurrent: canCallModel, signal: turnSignal })
        } catch (error) { diagnose({ stage: 'memory', operation: 'cognition_project', outcome: 'failed', code: 'cognition_projection_failed', error }) }
        if (removedSource) delete state.lastConfirmedChat
        const joinedSource = groupSelection?.mode === 'join' ? anchor : undefined
        const continuationSource = actor.kind === 'user' ? triggerMessage : joinedSource
        const quotedSomeone = continuationSource && !continuationSource.quoteToSelf && (continuationSource.quoteText || continuationSource.replyToUserId)
        if (routedGroup && !failureNoticeTurn && !removedSource && continuationSource && !ephemeralRead &&
            !semanticRecall && !historyProjections.length && !fileProjections.length && !usedImageDescription && !usedInitialPrompt && !quotedSomeone) {
          const reply = confirmedExpressions.at(-1)
          // A confirmed reply can anchor a topic without retaining text derived from memory or later tool reads.
          const canKeepText = !topic && !groupMemoryContext && !cognitionProjection?.text &&
            [...visibleMessageSeqs].every(seq => snapshotSeqs.includes(seq))
          if (reply) rememberGroupReply(state, continuationSource, reply,
            canKeepText ? { content: reply.content, evidenceIds: attachmentSourceIds } : undefined)
        }
        if (removedSource) delete state.confirmedGroupReplies
        if (groupMemoryContext || semanticRecall || topic || cognitionProjection?.text || ephemeralRead) delete state.lastConfirmedChat
        if (sends > 0 && !failureNoticeTurn && !removedSource && !groupMemoryContext && !semanticRecall && !topic && !cognitionProjection?.text && !ephemeralRead && actor.kind === 'user' && actor.userId && memoryBox.sentTexts.length) {
          state.lastConfirmedChat = { at: now(), userId: actor.userId, text: memoryBox.sentTexts.slice(-2).join('\n').slice(-500) }
        }
        if (!routedGroup && sends > qqActionSends && isBindingCurrent()) state.nextReplyCheckAt = now() + cfg.wake.replyCheckMs
        // 仿真群不走主链路，情节记忆在这里补记：让"这两天做过什么"持续有料
        if (sends > qqActionSends && !failureNoticeTurn && !removedSource && !semanticRecall && !ephemeralRead) try { await ports.recordGroupReply?.(target, canCallModel) } catch {
          diagnose({ stage: 'memory', operation: 'simulation_group_reply_record', outcome: 'failed', code: 'group_reply_not_recorded' })
        }
        if (sends > qqActionSends && !failureNoticeTurn && !removedSource && !groupMemoryContext && !semanticRecall && !topic && !cognitionProjection?.text && !ephemeralRead) {
          try {
            const trigger = actor.kind === 'user' ? state.recent.find(message => message.seq === reason.seq) : undefined
            const replyText = memoryBox.sentTexts.slice(0, 2).join(' / ').slice(0, 200)
            if (replyText) {
              await ports.recordEpisode?.({
                groupId,
                ...(trigger?.userId ? { userId: trigger.userId, userName: trigger.name } : {}),
                summary: trigger ? `${trigger.name}说：${trigger.text}`.slice(0, 120) : `${actor.kind === 'commitment' ? '履行托付' : '主动行动'}（${reason.kind}${focusedGoalId ? `，目标 ${focusedGoalId}` : ''}）`,
                reply: replyText,
                source: {botId: persona.botId, personaId: persona.personaId, personaVersion: persona.personaVersion, personaName: persona.personaName},
                ...(resolvedPersona.binding ? { binding: resolvedPersona.binding } : {}), at: now(),
                messageIds: [...new Set(state.recent.flatMap(message => message.messageId !== null ? [String(message.messageId)] : []))],
                replyIds: (state.confirmedMessageIds ?? []).filter(id => !episodeConfirmedBefore.has(id)),
                isCurrent: canCallModel,
              })
            }
          } catch {
            diagnose({ stage: 'memory', operation: 'simulation_episode_record', outcome: 'failed', code: 'episode_not_recorded' })
          }
        }
        // 已在本回合展示的普通触发可消费。其他人的点名仍需独立回应，即使用户查过那条消息。
        const replay = (isBindingCurrent() ? state.pendingWakeReasons : []).filter(pending =>
          pending.seq !== reason.seq || pending.kind !== reason.kind).filter(pending =>
          ((isDirectAddressKind(pending.kind) || routedGroup && pending.kind === 'continuation') && state!.recent.some(message => message.seq === pending.seq)) ||
          messageReasonStillPending(pending, state!.unread))
        const [next, ...remaining] = replay
        state.pendingWakeReasons = remaining
        nextWake = next
        if (ports.durableIngress && (next || state.queuedIngressWake)) {
          if (next) nextWake = queueWake(state, next)
          else nextWake = state.queuedIngressWake
        }
        if (!needsSession || commitment?.started) await store.save(groupId, state)
        logger.info(`[仿真] 群 ${groupId} 回合完成 wake=${reason.kind} rounds=${rounds} toolCalls=${toolCalls} sends=${sends} tokens=${tokens} ms=${now() - startedAt}`)
        if (memoryBox.deliveryUnknown) uncertainAction = true
      }
      if (ports.withDiagnosticScope) {
        const diagnosticScope: AgentDiagnosticScope = resolvedPersona.binding
          ? { kind: 'conversation', binding: resolvedPersona.binding, ...(triggerSource?.messageId ? { messageId: String(triggerSource.messageId) } : {}) }
          : { kind: 'account', account: target.account }
        await ports.withDiagnosticScope(diagnosticScope, 'simulation_turn', () => runResolvedTurn(state!))
      } else await runResolvedTurn(state)
    } catch (error) {
      executionError = error instanceof Error ? error.message : '承诺回合异常'
      diagnose({ stage: 'runtime', operation: 'simulation_turn', outcome: uncertainAction ? 'unknown' : 'failed', code: 'simulation_turn_failed', error,
        ...(uncertainAction ? { details: { result: 'confirmation_pending' } } : {}) },
      () => logger.error('[仿真] 回合异常', error))
    } finally {
      fileTurnController.abort()
      fileTurnControllers.delete(fileTurnController)
      if (turnsByGroup.get(groupId) === fileTurnController) turnsByGroup.delete(groupId)
      activityTurn?.release()
      memoryTurn?.release()
      if (commitment) {
        const effects = sends + confirmedActions
        commitment.result.sent = sends; commitment.result.actions = confirmedActions
        commitment.result.status = uncertainAction || (effects > 0 && (executionError || cancelled)) || (commitment.started && stopped && effects === 0)
          ? 'unknown' : deferred ? 'deferred' : cancelled ? 'cancelled' : executionError ? 'failed' : effects > 0 ? 'succeeded' : 'failed'
        if (commitment.result.status === 'succeeded') delete commitment.result.error
        else commitment.result.error = executionError || (uncertainAction ? '存在未确认的外部操作，不自动重试' : '回合未确认任何执行或发送')
        commitment.finalized = true
      }
      running.delete(groupId)
      liveStates.delete(groupId)
      notifyWaiters(groupId)
      void store.clearBusy(groupId).catch(error => diagnose({ stage: 'runtime', operation: 'simulation_busy_clear', outcome: 'failed', code: 'busy_marker_not_cleared', error }))
    }
    if (nextWake && !stopped) await scheduleWake(groupId, nextWake, state?.bindingToken)
  }

  async function sendNativeMessage(target: ConversationAddress, segments: unknown[], options?: SimSendOptions): Promise<SimTransportReceipt> {
    if (!allowsConversationAI(target) || options?.isCurrent?.() === false) return { ok: false, error: '本会话 AI 活动已暂停' }
    if (!isQqSimulationAddress(target) || !ports.sendGroupMessage) return { ok: false, error: '当前会话不支持 QQ 原生消息' }
    return await ports.sendGroupMessage(target.id, segments, target.account.id, options)
  }

  async function sendTextMessage(groupId: string, botId: string, text: string, options?: SimSendOptions, mentions: readonly string[] = [], replyTo?: string): Promise<SimTransportReceipt> {
    const target = targetFor(groupId, botId)
    if (!allowsConversationAI(target) || options?.isCurrent?.() === false) return { ok: false, error: '本会话 AI 活动已暂停' }
    if (ports.messageActions) {
      const parts: OutgoingPart[] = mentions.map(id => ({kind:'mention', user:{platform:target.account.platform, namespace:target.account.namespace, id}}))
      parts.push({kind:'text', text})
      return formatSimulationDelivery(await ports.messageActions.send({
        version:1, kind:'message.send', target, parts,
        ...(replyTo ? {replyTo} : {}), ...(options?.binding ? {binding:options.binding} : {}),
      }, options))
    }
    if (options?.isCurrent?.() === false) return {ok:false, error:'角色绑定或发送权限已改变'}
    const segments: unknown[] = mentions.map(qq => ({type:'at', data:{qq}}))
    if (replyTo) segments.unshift({type:'reply', data:{id:replyTo}})
    segments.push({type:'text', data:{text}})
    return await sendNativeMessage(target, segments, options)
  }

  function rememberDelivery(state: SimSessionState, receipt: SimTransportReceipt): void {
    if (!ports.durableIngress || receipt.messageId === undefined) return
    const id = String(receipt.messageId)
    state.confirmedMessageIds = [...(state.confirmedMessageIds ?? []).filter(item => item !== id), id].slice(-60)
  }

  function buildToolContext(groupId: string, state: SimSessionState, cfg: SimRuntimeConfig, addSends: (delta: number) => void, memoryBox: { list: SimMemoryEntry[]; sentTexts: string[]; deliveryUnknown?: boolean }, affinityBox: { map: SimAffinityMap }, selfMemoryBox: { list: SimMemoryEntry[] }, moodBox: { current: SimMoodState | null } = { current: null }, moodAnchor: Record<MoodAxis, number> | null = null, scope = scopeFor(groupId, state.botId), beforeSend?: () => Promise<void>, totalSends?: () => number, reviewSend?: (messages: string[]) => Promise<void>, directAddress = false, visibleMessages: () => SimMessage[] = () => [], sendOptions?: SimSendOptions, retainReplyMemory: () => boolean = () => true, scopedPoke?: SimToolContext['pokeMember']): SimToolContext {
    const store = scopedStore(scope, sendOptions?.binding)
    const target = targetFor(groupId, state.botId || ports.getSelf().id)
    const qq = isQqSimulationAddress(target)
    let sendsThisTurn = 0
    const forwardSources = new Map<string, Set<number>>()
    const mediaCurrent = (sources: readonly SimMessage[]) => sendOptions?.isCurrent?.() !== false &&
      visibleMessages().some(message => sources.includes(message))
    const context: SimToolContext = {
      groupId: target.id,
      ...(qq ? {} : { platformUserId: isSimulationUserId }),
      now,
      getState: () => state,
      mutate: async fn => {
        const value = fn(state)
        await store.save(groupId, state)
        return value
      },
      sendMessage: async (messages, opts): Promise<SimSendResult> => {
        const notDispatched = { dispatched: false, result: 'not_dispatched' } as const
        const budgetFailure = (allowance: SendDenial, sent = 0): ToolExecutionFailure => ({ code: allowance.code,
          details: { step: 'send_budget', limit: allowance.limit, ...(sent ? { dispatched: true } : notDispatched) } })
        // B2 排队动作发送前重查：回合可能已持续数十秒，期间管理员可能关了仿真/切了群
        if (!groupActive(runtimeConfig(), groupId)) {
          return { ok: false, error: '仿真模式已对本群关闭，本轮不再发送消息',
            failure: { code: 'sim_send_disabled', details: { step: 'send_authorization', ...notDispatched } } }
        }
        if (memoryBox.deliveryUnknown) return { ok: false, sent: 0, unknown: true, error: '上次发送结果未知，本回合不再发送，请核对回执',
          failure: { code: 'sim_send_prior_unconfirmed', outcome: 'unknown', details: { step: 'send_authorization', ...notDispatched } } }
        const cleaned: string[] = []
        for (let i = 0; i < messages.length; i++) {
          const redacted = redactInternalStatusLeaks(messages[i])
          if (redacted.heavy) return { ok: false, sent: 0, error: `第 ${i + 1} 条包含大量内部状态特征，整批未发送，请换一句自然的说法`,
            failure: { code: 'sim_send_content_blocked', details: { step: 'send_validation', field: 'messages', ...notDispatched } } }
          cleaned.push(redacted.text)
        }
        const plan = planMessageDelivery({ messages: cleaned, deliveredTexts: memoryBox.sentTexts, state, config: cfg, at: now(), sendsThisTurn: totalSends?.() ?? sendsThisTurn, directAddress })
        if (!plan.ok) return { ok: false, sent: 0, error: plan.error, duplicatesSkipped: plan.duplicatesSkipped, failure: budgetFailure(plan.allowance) }
        let sent = 0, inFlight = false, step = 'send_review'
        const failed = (error: string, failure: ToolExecutionFailure): SimSendResult => ({ ok: false, sent, duplicatesSkipped: plan.duplicatesSkipped,
          ...(memoryBox.deliveryUnknown ? { unknown: true } : {}), error, failure })
        try {
          if (plan.messages.length) await reviewSend?.(plan.messages)
          // Review may take time. Check the entire remaining batch again before its first send.
          const latest = planMessageDelivery({ messages: plan.messages, deliveredTexts: memoryBox.sentTexts, state, config: cfg, at: now(), sendsThisTurn: totalSends?.() ?? sendsThisTurn, directAddress })
          if (!latest.ok) return failed(latest.error, budgetFailure(latest.allowance))
          for (let i = 0; i < latest.messages.length; i++) {
            step = 'send_authorization'
            await beforeSend?.()
            const itemAllowance = checkSendAllowance(state, cfg, now(), totalSends?.() ?? sendsThisTurn, directAddress)
            if (!itemAllowance.allowed) return failed(itemAllowance.reason, budgetFailure(itemAllowance, sent))
            const text = latest.messages[i]!
            const replyTo = i === 0 && opts.replyToMessageId != null ? String(opts.replyToMessageId) : undefined
            step = 'send_dispatch'
            inFlight = true
            const receipt = await sendTextMessage(groupId, target.account.id, text, sendOptions, (opts.atUserIds || []).map(String), replyTo)
            inFlight = false
            if (receipt.unknown) {
              memoryBox.deliveryUnknown = true
              return failed(`第 ${sent + 1} 条回执未确认，是否送达未知，本回合不再发送（已确认 ${sent} 条）`,
                { code: 'sim_send_transport_unconfirmed', outcome: 'unknown', details: { step, result: 'confirmation_pending' } })
            }
            if (!receipt.ok) return failed(`第 ${sent + 1} 条发送失败：${receipt.error || '网关错误'}（已确认 ${sent} 条，不自动重发）`,
              { code: 'sim_send_transport_rejected', details: { step } })
            step = 'send_session_save'
            rememberDelivery(state, receipt)
            sent++
            sendsThisTurn++
            addSends(1)
            memoryBox.sentTexts.push(text)
            if (!ports.unifiedGroupChat) markConversationEngaged(state, state.conversation.lastTriggerUserId || '', cfg.wake.continuationWindowMs)
            const memeBumped = retainReplyMemory() && bumpMemeUsage(memoryBox.list, text, now()).length > 0
            recordSend(state, now(), 1)
            state.lastAiSendAt = now()
            invalidatePreSleepWaitByParticipation(state)
            // Confirmed delivery is durable before another network side effect.
            await store.save(groupId, state)
            if (memeBumped) {
              step = 'send_memory_save'
              await store.saveMemories(groupId, memoryBox.list, sendOptions?.isCurrent)
            }
            if (i < latest.messages.length - 1) await sleep(boundedTimerDelay(cfg.turn.minSendGapMs + 400 + Math.floor(random() * 2600), 60_000))
          }
          return { ok: true, sent, duplicatesSkipped: plan.duplicatesSkipped }
        } catch (error) {
          if (inFlight) memoryBox.deliveryUnknown = true
          const code = inFlight ? 'sim_send_transport_unconfirmed' : step === 'send_review' ? 'sim_send_review_failed' :
            step === 'send_authorization' ? 'sim_send_authorization_failed' : 'sim_send_state_save_failed'
          return failed(`${inFlight ? '传输中断，是否送达未知，本回合不再发送' : error instanceof Error ? error.message : '发送中断'}（已确认 ${sent} 条，不自动重发）`,
            { code, error, ...(inFlight ? { outcome: 'unknown' } : {}), details: { step,
              ...(inFlight ? { result: 'confirmation_pending' } : sent ? { dispatched: true } : notDispatched) } })
        }
      },
      waitForMessages: async (rawPlan: SimWaitPlan, filter?: (message: SimMessage) => boolean): Promise<SimWaitResult> => {
        const plan = normalizeWaitPlan(rawPlan, cfg.turn.waitQuietMaxMs, cfg.turn.waitTimeoutMaxMs)
        const baselineSeq = state.seq
        const baselineReadThrough = readThroughSeq(state)
        const startAt = now()
        const deadline = startAt + plan.timeoutMs
        for (;;) {
          if (stopped) throw new Error('仿真运行时已停止')
          const at = now()
          const arrived = state.unread.filter(m => m.seq > baselineSeq && (!filter || filter(m))).slice(-4)
          const lastNewIncomingAt = arrived.length ? Math.max(...arrived.map(m => m.at)) : state.lastIncomingAt
          let done: boolean
          if (plan.purpose === 'reply') {
            done = at - Math.max(state.lastIncomingAt, 0) >= plan.quietMs
          } else {
            done = arrived.length >= plan.minNewMessages && at - Math.max(lastNewIncomingAt, 0) >= plan.minQuietAfterNewMs
          }
          if (done || at >= deadline) {
            const outcome = computeWaitOutcome(state, plan, arrived, at, lastNewIncomingAt, at >= deadline && !done)
            const seqs = arrived.map(m => m.seq)
            if (!context.noteVisibleMessages) noteModelSeen(state, seqs)
            const observedThrough = context.noteVisibleMessages?.(seqs) ?? readThroughSeq(state)
            if (outcome.countsAsObservation) markPreSleepSatisfied(state, at)
            await store.save(groupId, state)
            return {
              hint: outcome.hint,
              canSleepNow: outcome.canSleepNow,
              newMessagesText: arrived.map(m => compactSimMessage(m, at)).join('\n'),
              newCount: arrived.length,
              readThroughSeq: Math.max(baselineReadThrough, observedThrough),
              partial: false,
            }
          }
          await waitForArrival(groupId, Math.min(500, Math.max(50, deadline - at)))
        }
      },
      applyWakeConfig: async config => {
        const previous = state.wakeConfig
        state.wakeConfig = config
        try { await store.save(groupId, state) } catch (error) { state.wakeConfig = previous; throw error }
      },
      sendsThisTurn: () => sendsThisTurn,
      maxSendItems: () => cfg.turn.maxSendsPerTurn,
      messageTextMaxChars: () => cfg.turn.messageTextMaxChars,
      getMemories: () => memoryBox.list,
      saveMemories: async memories => { await store.saveMemories(groupId, memories, sendOptions?.isCurrent); memoryBox.list = memories },
      getAffinity: () => affinityBox.map,
      saveAffinity: async map => { await store.saveAffinity(groupId, map); affinityBox.map = map },
      qzoneConfig: () => cfg.qzone,
      ...(typeof store.bumpGlobalAffinity === 'function' ? { bumpGlobalAffinity: (userId: string, delta: number, reason?: string) => store.bumpGlobalAffinity(userId, delta, reason) } : {}),
      preparePersonMemory: async (entry, sourceSeq, sourceQuote) => {
        await beforeSend?.()
        const seq = sourceSeq ?? (entry.kind === 'pendingEvent' ? context.proactiveSourceSeq?.() : undefined)
        const message = visibleMessages().find(item => item.seq === seq)
        if (!message || message.kind !== 'text' || message.forwardId || message.textTruncated || message.messageId === null || !entry.aboutUser) throw new Error('人物笔记需要本轮可见且完整的真实用户消息 sourceSeq')
        const quote = (sourceQuote || (entry.kind === 'pendingEvent' ? message.text : '')).trim()
        if (!quote || !message.text.includes(quote)) throw new Error('sourceQuote 必须是 sourceSeq 消息中的精确原话片段')
        const source = { scene: { kind: 'group' as const, id: scope.groupId }, authorId: message.userId, messageId: String(message.messageId), at: message.at, excerpt: quote }
        const result = await store.rememberPersonMemory({ subjectId: entry.aboutUser, text: entry.content,
          category: entry.kind === 'pendingEvent' ? 'event' : entry.kind === 'impression' ? 'impression' : entry.kind === 'interaction' ? 'relationship' : 'fact',
          source, evidenceKind: message.userId === entry.aboutUser && entry.kind !== 'impression' ? 'self' : 'inferred',
          sensitivity: 'personal', portable: false, confidence: 0.7,
          ...(entry.dueAt ? { eventAt: entry.dueAt } : {}), ...(entry.expiresAt ? { validUntil: entry.expiresAt } : {}) })
        if (!result.saved || !result.entry) throw new Error(`人物记忆未保存：${result.reason || '来源已撤销或记忆已关闭'}`)
        return { memorySource: source, memoryIdentity: { botId: scope.botId, personaId: scope.personaId }, personMemoryId: result.entry.id }
      },
      forgetPersonMemory: async entry => {
        if (!entry.aboutUser) return
        await store.forgetPersonMemory(entry.aboutUser, entry.personMemoryId ? { id: entry.personMemoryId } : { text: entry.content })
      },
      ...(typeof store.loadSelfMemories === 'function' && typeof store.saveSelfMemories === 'function' ? {
        getSelfMemories: () => selfMemoryBox.list,
        saveSelfMemories: async (list: SimMemoryEntry[]) => { await store.saveSelfMemories(list); selfMemoryBox.list = list },
      } : {}),
      ...(cfg.mood.enabled && typeof store.saveMood === 'function' ? {
        getMood: () => (moodBox.current ? { summary: moodSummaryLine(moodBox.current, now(), cfg.mood.halfLifeMs) } : null),
        updateMood: async (deltas: Parameters<NonNullable<SimToolContext['updateMood']>>[0], reason: string) => {
          const result = applyMoodUpdate({ mood: moodBox.current, deltas, reason, now: now(), halfLifeMs: cfg.mood.halfLifeMs, maxStep: cfg.mood.maxStep, ...(moodAnchor ? { turnAnchor: moodAnchor } : {}) })
          // 全部被包络夹成零变化 → 不落盘（更新 updatedAt 会白刷新衰减起点，等于无事件续命情绪）
          if (!Object.values(result.applied).some(v => v !== 0)) return { error: '没有产生实际变化（可能已到本轮变化上限）' }
          await store.saveMood(result.mood)
          moodBox.current = result.mood
          return { mood: result.mood, applied: result.applied, capped: result.capped }
        },
      } : {}),
      setRhythm: async (sleepFrom: number, sleepTo: number) => {
        await store.saveRhythm({ sleepFrom, sleepTo, setBy: 'agent' })
        rhythmCache = null
        return `已设定你的作息：${sleepFrom}:00 睡到 ${sleepTo}:00。这个时间你会更少说话（被@还是会回），对话中可以自然提到自己的作息习惯。`
      },
      ...(lifeThreads && sendOptions?.binding ? {
        lifeThreadFollow: (title: string) => withLifeThreads(groupId, target, sendOptions.binding!, undefined,
          () => sendOptions.isCurrent?.() !== false, async () => { await beforeSend?.() }, (store, context) => lifeThreads.follow(title, store, context)),
        lifeThreadList: () => withLifeThreads(groupId, target, sendOptions.binding!, undefined,
          () => sendOptions.isCurrent?.() !== false, async () => { await beforeSend?.() }, (store, context) => lifeThreads.list(store, context)),
        lifeThreadDrop: (title: string) => withLifeThreads(groupId, target, sendOptions.binding!, undefined,
          () => sendOptions.isCurrent?.() !== false, async () => { await beforeSend?.() }, (store, context) => lifeThreads.drop(title, store, context)),
      } : typeof ports.lifeThreadResolve === 'function' ? {
        lifeThreadFollow: async (title: string) => {
          const threads = normalizeLifeThreads(await store.loadLifeThreads().catch(() => []))
          const activeCount = threads.filter(t => t.status === 'active').length
          const existing = threads.find(t => t.title.includes(title) || title.includes(t.title))
          if (existing && existing.status === 'active') return { ok: false, error: `你已经在追《${existing.title}》了` }
          if (activeCount >= 3 && !existing) return { ok: false, error: '最多同时追 3 部——先弃掉一部再追新的（drop）' }
          const resolved = await ports.lifeThreadResolve!({ title })
          if (!resolved.ok) return resolved
          const next = normalizeLifeThreads([...threads, { id: `lt-${Date.now()}`, kind: 'anime' as const, title: resolved.title, sourceId: resolved.sourceId, status: 'active' as const, addedAt: now(), lastSyncAt: 0, ...(resolved.episode ? { lastEpisode: resolved.episode } : {}), notes: [] }])
          await store.saveLifeThreads(next)
          return { ok: true, title: resolved.title }
        },
        lifeThreadList: async () => {
          const threads = normalizeLifeThreads(await store.loadLifeThreads().catch(() => []))
          return threads.map(t => ({ title: t.title, status: t.status, ...(t.lastEpisode ? { lastEpisode: t.lastEpisode } : {}), notes: t.notes }))
        },
        lifeThreadDrop: async (title: string) => {
          const threads = normalizeLifeThreads(await store.loadLifeThreads().catch(() => []))
          const target = threads.find(t => t.title.includes(title) || title.includes(t.title))
          if (!target) return { ok: false, error: `没找到《${title}》` }
          target.status = 'dropped'
          await store.saveLifeThreads(threads)
          return { ok: true }
        },
      } : {}),
      ...(qq && typeof ports.qzoneInteract === 'function' ? { qzoneInteract: async (input: { action: 'visit' | 'like' | 'comment'; userId?: string; tid?: string; text?: string }) => {
        if (memoryBox.deliveryUnknown) return { ok: false, error: '上次发送结果未知，本回合不再进行外部互动，请核对回执' }
        await beforeSend?.()
        return ports.qzoneInteract!(input, target, sendOptions)
      } } : {}),
      ...(scopedPoke || qq && typeof ports.pokeMember === 'function' ? { pokeMember: async (userId: string) => {
        if (memoryBox.deliveryUnknown) return { ok: false, code: 'poke_blocked_by_prior_delivery', error: '上次发送结果未知，本回合不再发送，请核对回执' }
        if (!scopedPoke && (!qq || typeof ports.pokeMember !== 'function')) return { ok: false, code: 'poke_unavailable', error: '戳一戳不可用' }
        if (scopedPoke ? !isPlatformIdentifier(userId) : !/^\d{1,12}$/.test(userId)) return { ok: false, code: 'poke_member_invalid', error: 'userId 必须是当前群的有效成员 ID' }
        const window = (pokeTimes.get(groupId) || []).filter(t => now() - t < 3600_000)
        if (window.length >= 6) return { ok: false, code: 'poke_rate_limit', error: '本小时戳人次数已达上限（6），别把人戳烦了' }
        await beforeSend?.()
        const receipt = scopedPoke ? await scopedPoke(userId) : await ports.pokeMember!(target.id, userId, target.account.id)
        if (receipt.ok) { window.push(now()); pokeTimes.set(groupId, window) }
        return receipt
      } } : {}),
      ...(typeof ports.readGroupMembers === 'function' || qq && typeof ports.getGroupMembers === 'function' ? { getGroupMembers: async () => {
        try {
          await beforeSend?.()
          const snapshot = ports.readGroupMembers ? await ports.readGroupMembers(target, AbortSignal.timeout(5000), () => sendOptions?.isCurrent?.() !== false) : undefined
          if (ports.readGroupMembers && !snapshot) return { error: '当前群成员无法核实' }
          const members = snapshot ? snapshot.members.map(member => ({ userId: member.user.id, nick: member.displayName })) : await ports.getGroupMembers!(target.id, target.account.id)
          await beforeSend?.()
          const activeIds = new Set(state.recent.map(m => m.userId))
          const sorted = [...members].sort((a, b) => Number(activeIds.has(b.userId)) - Number(activeIds.has(a.userId)))
          return sorted.slice(0, 40).map(m => ({ userId: m.userId, nick: m.nick, active: activeIds.has(m.userId) }))
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) }
        }
      } } : {}),
      ...(qq && typeof ports.getForwardContent === 'function' ? { getForward: async (forwardId: string, seq?: number) => {
        if (!qq || typeof ports.getForwardContent !== 'function') return { lines: [], code: 'forward_unavailable', error: '合并转发查看不可用' }
        const visible = visibleMessages()
        const id = seq === undefined ? forwardId : visible.find(message => message.seq === seq)?.forwardId
        if (!id) return { lines: [], code: 'forward_source_not_visible', error: '该消息不含可见的合并转发' }
        const inherited = forwardSources.get(id)
        const anchors = visible.filter(message => (seq === undefined || message.seq === seq) && (message.forwardId === id || inherited?.has(message.seq)))
        if (!anchors.length) return { lines: [], code: 'forward_source_not_visible', error: '该转发不属于本轮可见消息，或来源已撤销' }
        const isCurrent = () => mediaCurrent(anchors)
        const changed = { lines: [], code: 'forward_source_changed', error: '转发来源或角色绑定已改变' }
        if (!isCurrent()) return changed
        const result = await ports.getForwardContent(id, target.account.id, { isCurrent })
        if (!isCurrent()) return changed
        for (const nested of result.nestedForwardIds || []) forwardSources.set(nested, new Set(anchors.map(message => message.seq)))
        // 转发里的图片真实取回（≤FORWARD_MAX_MODEL_IMAGES 张）→ 以 vision 消息注入，模型能"看见"
        const urls = (result.imageUrls || []).slice(0, 3)
        const images: { mime: string; base64: string }[] = []
        if (urls.length && typeof ports.fetchImageBase64 === 'function') {
          for (const url of urls) {
            if (!isCurrent()) return changed
            try {
              const fetched = await ports.fetchImageBase64(url, { isCurrent })
              if ('base64' in fetched && fetched.base64) images.push({ mime: fetched.mime, base64: fetched.base64 })
            } catch { /* 单张失败不影响 */ }
          }
          if (!isCurrent()) return changed
        }
        return {
          lines: result.lines || [],
          ...(images.length ? { images } : {}),
          ...((result.imageUrls || []).length > urls.length ? { imagesNotShown: (result.imageUrls || []).length - urls.length } : {}),
          ...(Array.isArray(result.nestedForwardIds) && result.nestedForwardIds.length ? { nestedForwardIds: result.nestedForwardIds } : {}),
          ...(result.error ? { error: result.error, code: 'forward_read_failed' } : {}),
        }
      } } : {}),
      ...(qq && typeof ports.collectStickerImage === 'function' ? { collectSticker: async (seq: number) => {
        if (!qq || typeof ports.collectStickerImage !== 'function') return { ok: false, error: '收藏不可用' }
        const message = [...state.unread, ...state.recent].find(m => m.seq === seq)
        const url = message?.imageUrls?.[0]
        if (!url) return { ok: false, error: '这条消息没有可收藏的图片' }
        return await ports.collectStickerImage(target.id, url)
      } } : {}),
      ...(qq && typeof ports.resolveBilibiliCard === 'function' && typeof ports.sendGroupMessage === 'function' ? { shareVideoCard: async (input: { query?: string; url?: string }) => {
        if (memoryBox.deliveryUnknown) return { ok: false, unknown: true, error: '上次发送结果未知，本回合不再发送，请核对回执' }
        if (!qq || typeof ports.resolveBilibiliCard !== 'function') return { ok: false, error: 'B站卡片分享不可用' }
        const last = videoCardAt.get(groupId) || 0
        if (now() - last < 20 * 60_000) {
          const waitSec = Math.ceil((20 * 60_000 - (now() - last)) / 1000)
          return { ok: false, error: `B站卡片冷却中（还要 ${waitSec} 秒）。别刷屏，本回合换文字说。` }
        }
        const resolved = await ports.resolveBilibiliCard(input || {})
        if (!resolved.ok) return { ok: false, error: resolved.error || '没找到合适的视频' }
        await beforeSend?.()
        const allowance = checkSendAllowance(state, cfg, now(), totalSends?.() ?? sendsThisTurn, directAddress)
        if (!allowance.allowed) return { ok: false, error: allowance.reason }
        let receipt
        try { receipt = await sendNativeMessage(target, [{ type: 'json', data: { data: resolved.cardJson || '' } }], sendOptions) }
        catch { memoryBox.deliveryUnknown = true; return { ok: false, unknown: true, error: '卡片传输中断，是否送达未知，本回合不再发送' } }
        if (receipt.unknown) { memoryBox.deliveryUnknown = true; return { ok: false, unknown: true, error: '卡片回执未确认，是否送达未知，本回合不再发送' } }
        if (!receipt.ok) return { ok: false, error: receipt.error || '卡片发送失败' }
        videoCardAt.set(groupId, now())
        addSends(1)
        sendsThisTurn += 1
        recordSend(state, now(), 1)
        state.lastAiSendAt = now()
        await store.save(groupId, state)
        return { ok: true, title: resolved.title || '' }
      } } : {}),
      ...(qq && typeof ports.fetchImageBase64 === 'function' ? { getMessageImages: async (seq: number) => {
        const message = visibleMessages().find(m => m.seq === seq)
        if (!message) return { seq, images: [], code: 'image_source_not_visible', error: '该消息不在本轮可见范围内' }
        // 引用别人的带图消息是常见的"给你看"信号:本消息的图优先,没有则回落被引消息的图
        const urls = [...(message.imageUrls || []).slice(0, 2), ...(message.imageUrls || []).length ? [] : (message.quoteImageUrls || []).slice(0, 2)]
        if (!urls.length) return { seq, images: [], code: 'image_source_unverified', error: '这条消息没有可取的图片（或图片 URL 已过期）' }
        if (typeof ports.fetchImageBase64 !== 'function') return { seq, images: [], code: 'image_read_unavailable', error: '图片读取不可用' }
        const isCurrent = () => mediaCurrent([message])
        const changed = { seq, images: [], code: 'image_source_changed', error: '图片来源或角色绑定已改变' }
        const images: { mime: string; base64: string }[] = []
        for (const url of urls) {
          if (!isCurrent()) return changed
          try {
            const result = await ports.fetchImageBase64(url, { isCurrent })
            if ('error' in result && result.error) continue
            if ('base64' in result && result.base64) images.push({ mime: result.mime, base64: result.base64 })
          } catch { /* 单张失败不影响其他 */ }
        }
        if (!isCurrent()) return changed
        return images.length ? { seq, images } : { seq, images: [], code: 'image_read_failed', error: '图片下载失败（URL 可能已过期）' }
      } } : {}),
    }
    return context
  }

  function waitForArrival(groupId: string, timeoutMs: number): Promise<void> {
    return new Promise(resolve => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        const set = waiters.get(groupId)
        if (set) { set.delete(finish); if (!set.size) waiters.delete(groupId) }
        clearTimeout(timer)
        resolve()
      }
      let set = waiters.get(groupId)
      if (!set) { set = new Set(); waiters.set(groupId, set) }
      set.add(finish)
      const timer = safeSetTimeout(finish, timeoutMs, 120_000)
    })
  }

  function sweepOnce(): Promise<void> {
    if (ports.durableIngress) {
      const existing = activeSweeps.values().next().value
      if (existing) return existing
    }
    const sweep = sweepSessions()
    activeSweeps.add(sweep)
    void sweep.finally(() => activeSweeps.delete(sweep)).catch(() => {})
    return sweep
  }

  async function sweepSessions(): Promise<void> {
    if (stopped) return
    await refreshGroupState(true)
    // allGroups 模式下无法枚举白名单群，sweep 遍历「登记过的群」∩ 当前生效判定
    const commonConfig = runtimeConfig()
    const groups = knownGroupsCache.filter(groupId => groupActive(commonConfig, groupId))
    for (const groupId of groups) {
      if (running.has(groupId) || background.has(groupId) || pendingWakes.has(groupId) || retryTimers.has(groupId)) continue
      let state: SimSessionState
      try { state = await store.load(groupId) } catch (error) {
        diagnose({ stage: 'runtime', operation: 'simulation_sweep', outcome: 'failed', code: 'session_read_failed', error },
          () => logger.error(`[仿真] 群 ${groupId} sweep 读取失败`, error))
        continue
      }
      if (!state.botId && decodeSimulationAddressKey(groupId)) continue
      const target = targetFor(groupId, state.botId || ports.getSelf().id)
      if (!handlesTarget(target) || !allowsConversationAI(target) || (state.botId && state.botId !== target.account.id)) continue
      if (ports.isAccountReady?.(target.account) === false) continue
      const sweepActivity = activity.capture(target)
      try {
      const cfg = runtimeConfig(groupId)
      let binding: AgentBindingSnapshot | undefined
      try { binding = personaFor(target).binding } catch (error) {
        diagnose({ stage: 'runtime', operation: 'simulation_sweep', outcome: 'failed', code: 'simulation_binding_unavailable', error },
          () => logger.warn(`[仿真] 群 ${groupId} 角色绑定无效，跳过本次调度`))
        continue
      }
      if (running.has(groupId) || background.has(groupId) || pendingWakes.has(groupId) || retryTimers.has(groupId) || ingressQueue.has(groupId)) continue
      const previousBinding = state.bindingToken
      const bindingChanged = alignSessionBinding(state, binding)
      const bindingToken = state.bindingToken
      const isCurrent = () => {
        try {
          const live = personaFor(target).binding
          return !stopped && sweepActivity.isCurrent() && allowsConversationAI(target) && ports.isAccountReady?.(target.account) !== false && (live ? agentBindingToken(live) : undefined) === bindingToken
        } catch { return false }
      }
      if (bindingChanged) {
        await store.save(groupId, state)
        continue
      }
      if (ports.durableIngress && state.queuedIngressWake) {
        const queued = state.queuedIngressWake
        if ((!ports.unifiedGroupChat || mayWake(groupId, queued, state)) && (queued.seq === undefined || state.recent.some(message => message.seq === queued.seq))) {
          if (isCurrent()) await scheduleWake(groupId, queued, bindingToken, cfg)
          continue
        }
        delete state.queuedIngressWake
        await store.save(groupId, state)
      }
      const at = now()
      const atOnly = !proactiveAllowed(groupId)
      const reasons: SimWakeReason[] = []
      let scheduleChanged = false
      const sleepUntil = state.wakeConfig.sleepUntil
      const timeoutDue = state.wakeConfig.mode === 'active' && typeof sleepUntil === 'number' && at >= sleepUntil
      if (timeoutDue && (!ports.unifiedGroupChat || !atOnly)) reasons.push({ kind: 'timeout' })
      if (state.pendingWakeReasons.length) {
        const pending = state.pendingWakeReasons
        state.pendingWakeReasons = []
        scheduleChanged = true
        for (const reason of pending) if ((!ports.unifiedGroupChat || mayWake(groupId, reason, state)) && messageReasonStillPending(reason, state.unread)) reasons.push(reason)
      }
      if (state.nextReplyCheckAt && at >= state.nextReplyCheckAt) {
        state.nextReplyCheckAt = 0
        scheduleChanged = true
        if (!ports.unifiedGroupChat && state.unread.some(message => message.at > state.lastAiSendAt && !isAddressedElsewhere(message))) {
          reasons.push({ kind: 'replyCheck' })
        }
      }
      // 仅@才回的群不主动冒泡：静默期检查照常排期，但不产生 proactiveCheck 唤醒；睡眠窗口内同样不冒泡
      let sleepingNow = false
      if (cfg.rhythm.enabled) {
        const rhythmWin = await loadRhythmWindow(cfg, scopeFor(groupId, state.botId))
        sleepingNow = isSleeping(new Date(now() + 8 * 3600_000).getUTCHours(), rhythmWin)
      }
      if (!atOnly && !sleepingNow && state.lastIncomingAt > 0 && at - state.lastIncomingAt >= cfg.wake.proactiveIdleMs && at >= state.nextProactiveCheckAt) {
        state.nextProactiveCheckAt = at + cfg.wake.proactiveCheckMinMs + Math.floor(random() * Math.max(1, cfg.wake.proactiveCheckMaxMs - cfg.wake.proactiveCheckMinMs))
        scheduleChanged = true
        if (cfg.wake.proactiveProbability > 0) {
          try {
            const memories = await sceneMemories(groupId, at)
            const next = dueMemories(memories, at).find(item => item.proactiveSourceSeq !== undefined && !state.offeredFollowUpIds?.includes(item.id))
            if (next) reasons.push({ kind: 'proactiveCheck', detail: next.id })
            else if (state.recent.some(message => message.seq > (state.lastProactiveCheckedSeq ?? 0) && message.at > state.lastAiSendAt) &&
              random() < cfg.wake.proactiveProbability) reasons.push({ kind: 'proactiveCheck' })
          } catch (error) {
            diagnose({ stage: 'memory', operation: 'simulation_social_check', outcome: 'failed', code: 'social_check_failed', error },
              () => logger.warn(`[仿真] 群 ${groupId} 社交跟进检查失败`))
          }
        }
      }
      if (!atOnly && !sleepingNow && isCurrent()) {
        try {
          const scope = scopeFor(groupId, state.botId)
          await recoverCharacter(scope)
          const current = await characters.maintain(scope, value => expireCharacterGoals(value, at))
          const cutoff = (await personMemory.getSceneRedactions({ identity: scope, scene: { kind: 'group', id: scope.groupId } })).invalidatedAt
          const due = dueCharacterGoal({ ...current, goals: characterMemoryVisibility(current, cutoff).goals }, at)
          if (due) reasons.push({ kind: 'characterGoal', detail: due.id })
        } catch (error) {
          diagnose({ stage: 'runtime', operation: 'simulation_goal_check', outcome: 'failed', code: 'goal_check_failed', error },
            () => logger.warn(`[仿真] 群 ${groupId} 角色目标检查失败`))
        }
      }
      if (!isCurrent() || running.has(groupId) || background.has(groupId) || pendingWakes.has(groupId) || ingressQueue.has(groupId)) continue
      const hasWake = reasons.length > 0
      const [first, ...rest] = reasons
      const best = first && rest.reduce((acc, r) => mergeWakeReason(acc, r).reason, first)
      // A higher-priority wake leaves the durable timer available for the next sweep.
      if (timeoutDue && (!ports.durableIngress || best?.kind === 'timeout')) {
        const { sleepUntil: _consumedDeadline, ...settings } = state.wakeConfig
        state.wakeConfig = { ...settings, mode: 'diving' }
      }
      if (ports.durableIngress && best) {
        state.queuedIngressWake = best
        state.pendingWakeReasons = reasons.filter(reason => reason !== best && isDirectAddressKind(reason.kind)).slice(0, 20)
      }
      if (hasWake || scheduleChanged || previousBinding !== state.bindingToken) await store.save(groupId, state)
      if (best) await scheduleWake(groupId, best, state.bindingToken, cfg)
      if (!hasWake && isCurrent() && !running.has(groupId) && !background.has(groupId) && !atOnly && !sleepingNow &&
          ports.isMemoryInputAvailable?.(target.account) !== false) {
        const run = () => runCharacterBackground(groupId, state, cfg, binding)
        if (ports.diagnostics?.withScope) await ports.diagnostics.withScope(binding ? { kind: 'conversation', binding } : { kind: 'host' },
          'simulation_character_background', run)
        else await run()
      }
      // 本群专属梗自动提取（独立于唤醒：不产生回合，只沉淀记忆）
      if (!hasWake && isCurrent() && !running.has(groupId)) {
        const run = () => maybeExtractMemes(groupId, state, cfg)
        if (ports.diagnostics?.withScope) await ports.diagnostics.withScope(binding ? { kind: 'conversation', binding } : { kind: 'account', account: target.account },
          'simulation_meme_extract', run)
        else await run()
      }
      if (!hasWake && isCurrent() && !running.has(groupId)) await maybeExtractPersonProfiles(groupId, state, cfg)
      // 按人挖口头禅（风格个性化）：冷却默认 6h，读归档 → 纯函数挖掘 → Redis
      if (!hasWake && isCurrent() && !running.has(groupId)) await maybeMineUserStyle(groupId, cfg)
      if (!hasWake && !running.has(groupId) && isCurrent() && ports.isToolEnabled?.('simLifeThread', target) !== false) {
        if (lifeThreads && binding) {
          const threadStore = scopedStore(characterScopeFor(target, agentPersonaScopeId(binding.agentId)), binding)
          if (cfg.lifeThreads.enabled && await lifeThreads.hasDueSync(cfg.lifeThreads.syncIntervalMs, threadStore)) {
            await withLifeThreads(groupId, target, binding, sweepActivity.signal, isCurrent, async () => {
              await refreshGroupState(true)
              if (!isCurrent()) throw new Error('生活线调度所属角色已改变')
            }, (store, context) => lifeThreads.sync(cfg.lifeThreads.syncIntervalMs, store, context)).catch(() => undefined)
          }
        } else await maybeSyncLifeThreads(cfg, scopedStore(scopeFor(groupId, state.botId)), isCurrent)
      }
      // 健康哨兵：全局每小时跑一次（挂在第一个群的 sweep 里）
      if (now() - healthSentinelLastRun > 3600_000) {
        healthSentinelLastRun = now()
        void runHealthSentinel()
      }
      } finally { sweepActivity.release() }
    }
  }

  /** One bounded background activity per group; no chat-sending port is passed to reflection. */
  async function runCharacterBackground(groupId: string, state: SimSessionState, cfg: SimRuntimeConfig, binding?: AgentBindingSnapshot): Promise<void> {
    const scope = scopeFor(groupId, state.botId)
    const target = targetFor(groupId, state.botId || ports.getSelf().id)
    if (!allowsConversationAI(target)) return
    const scene = { kind: 'group' as const, id: scope.groupId }
    const bindingToken = state.bindingToken
    let bindingCurrent = true
    background.add(groupId)
    liveStates.set(groupId, state)
    const shared = sharedFor(scope)
    let fingerprint = ''
    let sources = new Set<string>()
    const controller = new AbortController()
    let phase: 'prepare' | 'subscription' | 'reflection' = 'prepare'
    let subscriptionStep: 'subscription_read' | 'subscription_poll' | 'subscription_receipt' | 'subscription_authorization' | undefined
    const started = now()
    let activityVersion = ''
    let memoryInvalidatedAt = 0
    let memoryTurn: Awaited<ReturnType<NonNullable<SimulationRuntimePorts['beginMemoryTurn']>>> | undefined
    backgroundControllers.add(controller)
    backgroundByGroup.set(groupId, controller)
    const checkBackgroundAuthority = () => {
      if (stopped || controller.signal.aborted || memoryTurn?.isCurrent() === false ||
          ports.isAccountReady?.(target.account) === false || !handlesTarget(target) || !allowsConversationAI(target)) return false
      const live = personaFor(target)
      bindingCurrent = bindingCurrent && (live.personaId || 'default') === scope.personaId &&
        (live.binding ? agentBindingToken(live.binding) : undefined) === bindingToken
      return bindingCurrent && groupActive(runtimeConfig(), groupId) && proactiveAllowed(groupId)
    }
    const canCallModel = () => ports.observeCurrent ? ports.observeCurrent(checkBackgroundAuthority) === true : checkBackgroundAuthority()
    const reportFailure = (error: unknown, step?: string): { retryInMs?: number } | void => {
      const timedOut = [error, controller.signal.reason].some(reason => reason instanceof DOMException && reason.name === 'TimeoutError')
      const revoked = !timedOut && (error instanceof CharacterBackgroundRevokedError || controller.signal.aborted || memoryTurn?.signal.aborted)
      const proposalIssue = error instanceof CognitionProposalError ? {
        step: error.code === 'cognition_proposal_evidence_invalid' ? 'cognition_evidence_validation' : 'response_validation',
        field: error.field, rule: error.rule, result: 'not_saved' as const, ...(error.limit === undefined ? {} : { limit: error.limit }),
      } : undefined
      // Why it failed is a fixed token, never the error text: the store, the proposal checks and the model call each name theirs.
      const failureCause = revoked || error instanceof CognitionProposalError ? undefined : error instanceof CognitionCapacityError ? 'cognition_capacity_exhausted'
        : agentErrorDetails(error)?.cause ?? (error instanceof SyntaxError ? 'response_json_invalid' : undefined)
      // Ordinary concurrent writes advance the shared ledger revision while the consolidation model runs;
      // reschedule quietly a few times instead of alerting or spending the daily reflection quota.
      const snapshotConflict = !revoked && !timedOut && phase === 'reflection' && step === 'cognition_consolidation' && failureCause === 'cognition_snapshot_expired'
      let retryInMs: number | undefined
      let retryDetails: Pick<AgentDiagnosticDetails, 'result' | 'attempt' | 'maxAttempts' | 'retryInMs'> | undefined
      if (snapshotConflict) {
        const attempt = (reflectionSnapshotRetries.get(groupId) ?? 0) + 1
        if (attempt < REFLECTION_SNAPSHOT_MAX_ATTEMPTS) {
          reflectionSnapshotRetries.set(groupId, attempt)
          retryInMs = REFLECTION_SNAPSHOT_RETRY_MS
          retryDetails = { result: 'retry_scheduled', attempt, maxAttempts: REFLECTION_SNAPSHOT_MAX_ATTEMPTS, retryInMs }
        } else {
          reflectionSnapshotRetries.delete(groupId)
          retryDetails = { result: 'retry_exhausted', attempt, maxAttempts: REFLECTION_SNAPSHOT_MAX_ATTEMPTS }
        }
      } else if (phase === 'reflection') {
        reflectionSnapshotRetries.delete(groupId)
      }
      const details: AgentDiagnosticDetails | undefined = proposalIssue ? proposalIssue
        : step || failureCause || retryDetails ? { ...(step ? { step } : {}), ...(failureCause ? { cause: failureCause } : {}), ...retryDetails } : undefined
      const diagnostic = { stage: 'runtime', operation: 'simulation_character_background', outcome: revoked ? 'cancelled' : 'failed',
        code: revoked ? 'character_background_revoked' : timedOut ? 'character_background_timeout' :
          error instanceof CognitionProposalError ? error.code : `character_background_${phase}_failed`,
        durationMs: now() - started, ...(revoked ? {} : { error }),
        ...(details ? { details } : {}),
      } satisfies Parameters<AgentDiagnostics['emit']>[0]
      try {
        if (!revoked && ports.diagnostics?.emitFailure) ports.diagnostics.emitFailure(diagnostic)
        else diagnose(diagnostic, revoked ? undefined : () => logger.warn(`[仿真] 群 ${groupId} 后台活动停止`))
      } catch { /* Diagnostics never affect execution. */ }
      if (retryInMs !== undefined) return { retryInMs }
    }
    const guard = async () => {
      await refreshGroupState(true)
      if (!canCallModel()) throw new CharacterBackgroundRevokedError('角色后台活动范围已改变')
      const current = await characters.load(scope)
      if (current.paused || [...sources].some(id => !activeCharacterMemories(current).some(m => m.id === id)) ||
          await shared.fingerprint() !== fingerprint) throw new CharacterBackgroundRevokedError('角色暂停或来源已撤销')
      if (await store.loadActivityVersion(groupId) !== activityVersion ||
          (await personMemory.getSceneRedactions({ identity: scope, scene })).invalidatedAt !== memoryInvalidatedAt ||
          memoryTurn?.isCurrent() === false) throw new CharacterBackgroundRevokedError('角色活动或人物记忆来源已撤销')
      if (!canCallModel()) throw new CharacterBackgroundRevokedError('角色后台活动范围已改变')
    }
    try {
      if (ports.isMemoryInputAvailable?.(target.account) === false) return
      if (binding && ports.beginMemoryTurn) memoryTurn = await ports.beginMemoryTurn(binding)
      memoryInvalidatedAt = (await personMemory.getSceneRedactions({ identity: scope, scene })).invalidatedAt
      activityVersion = await store.loadActivityVersion(groupId)
      fingerprint = await shared.fingerprint()
      const before = await characters.load(scope)
      if (before.paused) return
      sources = new Set(characterMemoryVisibility(before, memoryInvalidatedAt).memories.map(m => m.id))
      await guard()
      if (!(await checkGroupWakeBudget(state, runtimeConfig(groupId), groupId)).allowed) return
      phase = 'subscription'
      const subscriptions = subscriptionsFor(scope)
      subscriptionStep = 'subscription_read'
      const dueSubscriptions = ports.isToolEnabled?.('simSubscription', target) !== false && (await subscriptions.list()).some(item => item.status === 'active' && item.nextPollAt <= now())
      let updates: CharacterFeedItem[] = []
      if (dueSubscriptions) {
        const pollReceiptId = randomUUID()
        subscriptionStep = 'subscription_receipt'
        await characters.update(scope, current => recordCharacterReceipt(current, { id: pollReceiptId, toolName: 'simSubscriptionPoll', status: 'pending', summary: '等待公开订阅抓取回执', at: now() }, now()))
        try {
          subscriptionStep = 'subscription_poll'
          const update = await subscriptions.poll(async () => {
            await guard()
            if (ports.isToolEnabled?.('simSubscription', target) === false) throw new Error('本群已关闭公开订阅')
          })
          updates = update.updates
          subscriptionStep = 'subscription_receipt'
          const pollStatus = update.unknowns ? 'unknown' : update.failures && !updates.length ? 'failed' : 'succeeded'
          await characters.update(scope, current => recordCharacterReceipt(current, {
            id: pollReceiptId, toolName: 'simSubscriptionPoll', status: pollStatus,
            summary: (updates.length ? `取得公开订阅资料（未经事实核实）：${updates.slice(0,3).map(item => item.title).join('；')}${update.failures ? `；另有${update.failures}个订阅未取得结果` : ''}` : update.unknowns ? `${update.unknowns}个订阅超时，结果未知，未取得新资料` : update.failures ? `${update.failures}个订阅抓取失败，未取得新资料` : '订阅检查完成，没有新资料').slice(0,500), at: now(),
          }, now()))
          diagnose({ stage: 'runtime', operation: 'simulation_subscription_poll', outcome: pollStatus,
            code: pollStatus === 'succeeded' ? (updates.length ? 'updates_found' : 'no_updates') : `subscription_poll_${pollStatus}`,
            durationMs: now() - started })
        } catch (error) {
          await characters.update(scope, current => recordCharacterReceipt(current, { id: pollReceiptId, toolName: 'simSubscriptionPoll', status: 'unknown', summary: '订阅检查中断，结果未知', at: now() }, now()))
          throw error
        }
      }
      subscriptionStep = 'subscription_authorization'
      await guard()
      if (updates.length) {
        state.pendingWakeReasons = pushPendingReason(state.pendingWakeReasons, { kind: 'interestUpdate', detail: updates.slice(0,2).map(item => item.title).join('；').slice(0,200) })
        await store.save(groupId, state)
      }
      if (!updates.length && ports.reflectCharacter && ports.getSection().reflection?.enabled !== false) {
        phase = 'reflection'
        const reflection = reflectionFor(scope)
        let cognitionReported = false
        let reflectionRan = false
        if (binding && ports.projectCognition) await ports.projectCognition({ agentId: binding.agentId, conversation: target,
          character: await characters.load(scope), messageRefs: [...state.recent, ...state.unread].filter(message => message.messageId != null).map(message => ({ seq: message.seq, messageId: String(message.messageId) })), expressions: [],
        }, { isCurrent: canCallModel, signal: controller.signal, ensureCurrent: guard })
        await reflection.run({ guard, onFailure: reportFailure, memoryInvalidatedAt, sharedSources: ports.readCognition ? [] : (await shared.contextProjection()).map(item => item.id),
          ...(binding && ports.consolidateCognition ? { consolidate: async () => {
            let modelCalled = false
            let narrowedCount = 0
            await ports.consolidateCognition!(binding, { isCurrent: canCallModel, signal: memoryTurn ? AbortSignal.any([controller.signal, memoryTurn.signal]) : controller.signal, ensureCurrent: guard }, async (input, sourceGuard) => {
              const timeout = AbortSignal.timeout(30_000)
              const signal = AbortSignal.any([timeout, controller.signal, ...(sourceGuard.signal ? [sourceGuard.signal] : [])])
              const ensureSources = async () => {
                await awaitModelRequestAuthority(async () => sourceGuard.ensureCurrent?.(signal), signal)
                signal.throwIfAborted()
              }
              await ensureSources()
              const request = prepareCognitionModel(input)
              const response = await ports.reflectCharacter!({
                messages: [{ role: 'system', content: request.prompt }, { role: 'user', content: '只返回本次有依据的认知变更 JSON 对象。' }],
                response_format: { type: 'json_object' }, temperature: 0.3, max_tokens: 1600,
              }, ports.getExecutionConfig(), signal, sourceGuard.isCurrent, ensureSources)
              const usage = record(response.usage)
              recordWakeTokens(state, Number(usage.total_tokens) || 0)
              await store.save(groupId, state)
              ports.recordTokens?.({ scope: groupId, stage: 'cognition-consolidation', model: String(response.model || ''), usage })
              await ensureSources()
              if (response.error || signal.aborted) throw annotateAgentError(new Error('认知整理模型调用失败'), { cause: 'cognition_model_call_failed', step: 'provider_request' })
              const reply = response.choices?.[0], content = reply?.message?.content
              if (reply?.finish_reason === 'length') throw new CognitionProposalError('cognition_proposal_json_invalid', 'proposals', 'cognition_output_truncated', 1600)
              if (typeof content !== 'string' || !content.trim()) throw new CognitionProposalError('cognition_proposal_schema_invalid', 'proposals', 'required')
              if (content.length > 16_000) throw new CognitionProposalError('cognition_proposal_schema_invalid', 'proposals', 'maxLength', 16_000)
              const proposals = request.parse(content.replace(/^```(?:json)?\s*/u, '').replace(/\s*```$/u, ''))
              narrowedCount = request.narrowed()
              modelCalled = true
              return proposals
            })
            reflectionSnapshotRetries.delete(groupId)
            // A narrowed label is an ordinary outcome, not a failure; the count shows how often the prompt is misread.
            if (narrowedCount > 0) {
              cognitionReported = true
              ports.diagnostics?.emit({ stage: 'memory', operation: 'cognition_consolidation', outcome: 'succeeded',
                code: 'cognition_epistemic_narrowed', details: { narrowedProposals: narrowedCount } })
            }
            if (modelCalled) reflectionRan = true
          } } : {}),
          ...(ports.getSection().consistency?.enabled === true ? { review: async (candidate: Record<string, unknown>, before: CharacterState, evidence: unknown) => {
            await guard()
            if (ports.getSection().consistency?.enabled !== true) return
            const reviewer = createCharacterConsistencyReviewer({ maxChecks: 1,
              infer: (request, signal) => {
                if (memoryTurn?.isCurrent() === false) throw new Error('人物记忆权限已改变')
                if (!ports.reviewCharacter) throw new Error('角色审核端口未配置')
                return ports.reviewCharacter(request, ports.getExecutionConfig(), AbortSignal.any([
                  signal, controller.signal, ...(memoryTurn ? [memoryTurn.signal] : []),
                ]), canCallModel, guard)
              },
              onResult: result => {
                recordWakeTokens(state, Number(record(result.usage).total_tokens) || 0)
                try { ports.recordTokens?.({ scope: groupId, stage: 'character-consistency', model: result.model ?? '', usage: result.usage, ms: result.ms }) } catch { /* wake ledger still contains reported tokens */ }
              },
            })
            const normalized = { ...candidate, updates: Array.isArray(candidate.updates) ? candidate.updates.map(item => ({ ...record(item), epistemic: 'inferred' })) : candidate.updates }
            const verdict = await reviewer.review({ toolName: 'characterReflection', candidate: normalized, state: before, sources: evidence })
            await store.save(groupId, state)
            await guard()
            if (verdict.verdict !== 'accept') throw new Error(`反思一致性检查未通过，本次变更未保存：${verdict.error || JSON.stringify(verdict.issues)}`)
          } } : {}),
          reserve: async () => {
            await guard()
            if (!(await checkGroupWakeBudget(state, runtimeConfig(groupId), groupId)).allowed) throw new Error('反思预算已达到上限')
            rollBudgetDay(state, now()); recordWake(state, now()); await store.save(groupId, state)
          },
          infer: async prompt => {
            if (memoryTurn?.isCurrent() === false) throw new Error('人物记忆权限已改变')
            const timeout = setTimeout(() => controller.abort(new DOMException('独立反思超时', 'TimeoutError')), 30_000)
            timeout.unref?.()
            try {
              const signal = memoryTurn ? AbortSignal.any([controller.signal, memoryTurn.signal]) : controller.signal
              const response = await ports.reflectCharacter!({ messages: [{ role: 'system', content: prompt }, { role: 'user', content: '请根据以上材料进行本次反思，只返回规定 JSON。' }], temperature: 0.3, max_tokens: 1200 }, ports.getExecutionConfig(), signal, canCallModel, guard)
              const usage = record(response.usage)
              recordWakeTokens(state, Number(usage.total_tokens) || 0)
              await store.save(groupId, state)
              ports.recordTokens?.({ scope: groupId, stage: 'character-reflection', model: String(response.model || ''), usage })
              if (response.error) throw new Error('反思模型返回错误')
              const content = response.choices?.[0]?.message?.content
              if (typeof content !== 'string' || content.length > 12_000) throw new Error('反思未返回有效结构')
              reflectionRan = true
              return content
            } finally { clearTimeout(timeout) }
          },
        })
        if (reflectionRan && !cognitionReported) {
          diagnose({ stage: 'memory', operation: binding && ports.consolidateCognition ? 'cognition_consolidation' : 'simulation_reflection',
            outcome: 'succeeded', code: 'completed', durationMs: now() - started })
        }
        const reflected = await characters.load(scope)
        const active = characterMemoryVisibility(reflected, memoryInvalidatedAt).memories
        if ([...sources].some(id => !active.some(memory => memory.id === id))) {
          await store.invalidateActivity(groupId)
          state.agentHistory = []
          await workspaceFor(scope).pruneEvidence([...active.map(memory => `memory:${memory.id}`), ...characterMemoryVisibility(reflected, memoryInvalidatedAt).receipts.map(receipt => `receipt:${receipt.id}`)])
        }
      }
    } catch (error) {
      reportFailure(error, phase === 'subscription' ? subscriptionStep : undefined)
    }
    finally {
      memoryTurn?.release()
      let pending: SimWakeReason[] = []
      let finalSave: Promise<void> | undefined
      try {
        // Keep sharing the live object until the in-flight snapshot settles. Ingress may
        // add messages and wakes while Redis is slow; capture those only after this await.
        await store.save(groupId, state)
        pending = (bindingCurrent ? state.pendingWakeReasons : []).filter(reason => messageReasonStillPending(reason, state.unread))
        state.pendingWakeReasons = []
        const [first, ...rest] = pending
        const next = first && rest.reduce((best, reason) => mergeWakeReason(best, reason).reason, first)
        if (ports.durableIngress && next) {
          state.pendingWakeReasons = pending.filter(reason => reason !== next && isDirectAddressKind(reason.kind))
          const best = queueWake(state, next)
          pending = [best]
        }
        // Queue the handoff snapshot before releasing ownership. New loads wait for this
        // write, and all session SETs execute in order so an old SET cannot erase ingress.
        finalSave = store.save(groupId, state)
      } finally {
        backgroundControllers.delete(controller)
        backgroundByGroup.delete(groupId)
        background.delete(groupId)
        liveStates.delete(groupId)
        notifyWaiters(groupId)
      }
      await finalSave
      if (!stopped && pending.length) await scheduleWake(groupId, pending.reduce((a,b) => mergeWakeReason(a,b).reason), state.bindingToken, cfg)
    }
  }

  /** 梗提取管线：冷却 + 游标之后的新消息达到阈值才调侧路小模型；合并入库后等下次唤醒注入。 */
  async function maybeExtractMemes(groupId: string, state: SimSessionState, cfg: SimRuntimeConfig): Promise<void> {
    if (!cfg.meme.enabled || typeof ports.memeExtract !== 'function' || !state.botId) return
    if (running.has(groupId) || background.has(groupId) || pendingWakes.has(groupId) || ingressQueue.has(groupId)) return
    const at = now()
    const target = targetFor(groupId, state.botId)
    if (!allowsConversationAI(target)) return
    const resolved = personaFor(target)
    const scope = characterScopeFor(target, resolved.personaId || 'default')
    const scene = { kind: 'group' as const, id: scope.groupId }
    const memoryStore = scopedStore(scope, resolved.binding)
    const token = resolved.binding ? agentBindingToken(resolved.binding) : undefined
    if (state.bindingToken !== token) return
    const cursor = state.memeCursor
    if ((state.memeRetryAt ?? 0) > at || cursor && at - cursor.at < cfg.meme.extractCooldownMs) return
    const candidateMessages = () => state.recent.filter(m => m.seq > (cursor?.seq ?? Math.max(0, state.seq - 40)))
      .filter(m => !resolved.binding || m.kind === 'text' && !!m.messageId && !m.forwardId && !m.textTruncated).slice(-40)
    if (candidateMessages().length < cfg.meme.extractMinMessages) return
    const extraction = activity.capture(target)
    const controller = new AbortController()
    let memoryInvalidatedAt = 0, activityVersion = ''
    let fresh: SimMessage[] = []
    let memoryTurn: Awaited<ReturnType<NonNullable<SimulationRuntimePorts['beginMemoryTurn']>>> | undefined
    let active = true, bindingCurrent = true, revoked = false
    let processed: 'meme_batch_empty' | 'meme_batch_saved' | undefined
    let phase: 'prepare' | 'model' | 'save' = 'prepare'
    let step: AgentSimulationWakePhase | 'provider_request' = 'provider_request', stepStarted = performance.now(), dispatched = false
    const deadline = AbortSignal.timeout(30_000)
    const signal = AbortSignal.any([controller.signal, extraction.signal, deadline])
    const scopeCurrent = () => {
      const live = personaFor(target)
      bindingCurrent &&= state.botId === target.account.id && state.bindingToken === token &&
        (live.personaId || 'default') === scope.personaId &&
        (live.binding ? agentBindingToken(live.binding) : undefined) === token
      return bindingCurrent && extraction.isCurrent() && allowsConversationAI(target) &&
        handlesTarget(target) && groupActive(runtimeConfig(), groupId) && runtimeConfig(groupId).meme.enabled &&
        ports.isAccountReady?.(target.account) !== false && ports.isMemoryInputAvailable?.(target.account) !== false &&
        fresh.every(source => state.recent.some(message => message.seq === source.seq && message.messageId === source.messageId &&
          message.userId === source.userId && message.at === source.at && message.text === source.text))
    }
    const authorized = () => {
      try {
        if (!active || stopped || revoked || controller.signal.aborted || extraction.signal.aborted ||
            memoryTurn?.signal.aborted || memoryTurn?.isCurrent() === false) return false
        return ports.observeCurrent ? ports.observeCurrent(scopeCurrent) === true : scopeCurrent()
      }
      catch { return false }
    }
    const isCurrent = () => !deadline.aborted && authorized()
    const ensureCurrent = async () => {
      signal.throwIfAborted()
      if (!await sideModelSourcesCurrent(scope, target, fresh, authorized) || await store.loadActivityVersion(groupId) !== activityVersion ||
          !authorized() || (await personMemory.getSceneRedactions({ identity: scope, scene })).invalidatedAt !== memoryInvalidatedAt || !authorized() ||
          (await characters.load(scope)).paused || !authorized()) {
        revoked = true
        throw new Error('梗提取来源已失效')
      }
      signal.throwIfAborted()
    }
    background.add(groupId); liveStates.set(groupId, state)
    backgroundControllers.add(controller); backgroundByGroup.set(groupId, controller)
    try {
      if (!isCurrent()) return
      if (resolved.binding && ports.beginMemoryTurn) memoryTurn = await awaitSideModel(() => ports.beginMemoryTurn!(resolved.binding!).then(turn => {
        if (!active || signal.aborted) { turn.release(); throw new Error('梗提取已取消') }
        return turn
      }), signal, isCurrent)
      memoryInvalidatedAt = (await personMemory.getSceneRedactions({ identity: scope, scene })).invalidatedAt
      activityVersion = await store.loadActivityVersion(groupId)
      fresh = (await redactSceneMessages(scope, candidateMessages())).filter(m => m.at > memoryInvalidatedAt).map(message => ({ ...message }))
      if (fresh.length < cfg.meme.extractMinMessages) return
      await ensureCurrent()
      phase = 'model'
      const input = fresh.map(m => ({ name: m.name, text: m.text }))
      const requestSignal = memoryTurn ? AbortSignal.any([signal, memoryTurn.signal]) : signal
      const extract = async (repairField?: string) => {
        const started = now()
        let requestFinished = false, usageRecorded = false
        step = 'provider_request'; stepStarted = performance.now(); dispatched = false
        const context: PersonProfileExtractionContext = { target, ...(resolved.binding ? { binding: resolved.binding } : {}),
          signal: requestSignal, isCurrent, ensureCurrent,
          recordUsage(model, usage) {
            if (!active || requestFinished || usageRecorded) return
            usageRecorded = true
            ports.recordTokens?.({ scope: groupId, stage: 'meme-extract', model, usage, ms: now() - started })
          },
        }
        try {
          const raw = await awaitSideModel(() => ports.memeExtract!(input, isCurrent, context, next => {
            if (requestFinished || requestSignal.aborted) return
            step = next; stepStarted = performance.now()
            if (next === 'response_headers') dispatched = true
          }, repairField), requestSignal, isCurrent)
          if (!usageRecorded) try { ports.recordTokens?.({ scope: groupId, stage: 'meme-extract', ms: now() - started }) } catch { /* 账本不可用 */ }
          return parseMemeCandidates(raw, { requireArray: true })
        } finally { requestFinished = true }
      }
      let candidates: ReturnType<typeof parseMemeCandidates>
      try { candidates = await extract() }
      catch (error) {
        if (!(error instanceof AgentSimulationModelError) || error.code !== 'meme_output_json_invalid' && error.code !== 'meme_output_schema_invalid') throw error
        const evidence = agentErrorDetails(error)
        diagnose({ stage: 'model', operation: 'simulation_meme_extract_response', outcome: 'failed', code: error.code,
          details: { ...evidence, step: 'response_validation', result: 'retry_scheduled', attempt: 1, maxAttempts: 2 } })
        await ensureCurrent()
        candidates = await extract(evidence?.field ?? 'meme_output')
        diagnose({ stage: 'model', operation: 'simulation_meme_extract_response', outcome: 'succeeded',
          code: error.code === 'meme_output_json_invalid' ? 'meme_output_json_recovered' : 'meme_output_schema_recovered',
          details: { result: 'recovered', attempt: 2, maxAttempts: 2 } })
      }
      phase = 'save'
      await ensureCurrent()
      if (candidates.length) {
        // 回合可能刚改过记忆库：重新加载合并，避免双写者互覆
        const current = normalizeMemoryList(await memoryStore.loadMemories(groupId), at, isQqSimulationAddress(target) ? undefined : isSimulationUserId)
        const { memories, newCount } = mergeMemeCandidates(current, candidates, at)
        await ensureCurrent()
        await memoryStore.saveMemories(groupId, memories, isCurrent)
        await ensureCurrent()
        if (newCount > 0) logger.info(`[仿真] 群 ${groupId} 梗库新增 ${newCount} 条（提取自 ${fresh.length} 条消息）`)
      }
      processed = candidates.length ? 'meme_batch_saved' : 'meme_batch_empty'
    } catch (error) {
      if (!authorized()) {
        diagnose({ stage: 'memory', operation: 'simulation_meme_extract', outcome: 'cancelled', code: 'source_revoked' })
      } else {
        // Only a batch that reached the model counts as an attempt: before any message is selected there is nothing to skip.
        const attempt = (state.memeFailures ?? 0) + 1, counted = phase !== 'prepare' && fresh.length > 0
        const exhausted = counted && attempt >= MEME_EXTRACT_MAX_ATTEMPTS
        const retryInMs = boundedTimerDelay(cfg.meme.extractCooldownMs, 86_400_000, 60_000)
        if (exhausted) {
          // The same messages failed three times in a row, through a provider refusal, a timeout or a limit.
          // Leave them behind so later chat is still read; the final attempt is the one that reports.
          state.memeCursor = { seq: fresh.at(-1)!.seq, at: now() }
          delete state.memeRetryAt
          delete state.memeFailures
        } else {
          if (counted) state.memeFailures = attempt
          state.memeRetryAt = now() + retryInMs
        }
        const modelError = error instanceof AgentSimulationModelError ? error : undefined
        const code = deadline.aborted ? 'meme_extract_timeout' : modelError?.code ??
          (phase === 'model' ? 'meme_result_failed' : phase === 'save' ? 'meme_save_failed' : 'meme_prepare_failed')
        const httpStatus = modelError?.httpStatus
        const observed = agentErrorDetails(error)
        const modelStep = observed?.step ?? step
        diagnose({ stage: phase === 'model' ? 'model' : 'memory', operation: 'simulation_meme_extract', outcome: 'failed', code,
          ...(httpStatus === undefined ? {} : { httpStatus }), error, durationMs: now() - at,
          details: { step: phase !== 'model' ? phase : modelStep === 'wake_request_authorization' ? 'meme_request_authorization' :
            modelStep === 'wake_response_authorization' ? 'meme_response_authorization' : modelStep,
            ...(phase === 'model' && (step !== 'provider_request' || observed?.dispatched !== undefined) ? {
              dispatched: observed?.dispatched ?? dispatched, stepMs: Math.round(performance.now() - stepStarted),
            } : {}), ...(deadline.aborted ? { limit: 30_000 } : {}),
            result: exhausted ? 'retry_exhausted' : 'retry_scheduled', ...(counted ? { attempt, maxAttempts: MEME_EXTRACT_MAX_ATTEMPTS } : {}), retryInMs } })
        if (!ports.diagnostics) logger.warn(exhausted
          ? `[仿真] 群 ${groupId} 梗提取连续 ${attempt} 次未完成，已跳过这批消息`
          : `[仿真] 群 ${groupId} 梗提取未完成，稍后重试`)
      }
    } finally {
      let pending: SimWakeReason[] = [], finalSave: Promise<void> | undefined, cursorUpdated = false
      try {
        await store.save(groupId, state)
        if (processed) {
          try {
            await ensureCurrent()
            state.memeCursor = { seq: fresh.at(-1)!.seq, at: now() }
            delete state.memeRetryAt
            delete state.memeFailures
            cursorUpdated = true
          }
          catch { /* Revoked results cannot advance the extraction cursor. */ }
        }
        pending = (bindingCurrent ? state.pendingWakeReasons : []).filter(reason => messageReasonStillPending(reason, state.unread))
        state.pendingWakeReasons = []
        const [first, ...rest] = pending
        const next = first && rest.reduce((best, reason) => mergeWakeReason(best, reason).reason, first)
        if (ports.durableIngress && next) {
          state.pendingWakeReasons = pending.filter(reason => reason !== next && isDirectAddressKind(reason.kind))
          pending = [queueWake(state, next)]
        }
        finalSave = store.save(groupId, state)
      } finally {
        active = false; controller.abort(); extraction.release(); memoryTurn?.release()
        backgroundControllers.delete(controller); backgroundByGroup.delete(groupId)
        background.delete(groupId); liveStates.delete(groupId); notifyWaiters(groupId)
      }
      await finalSave
      if (processed && cursorUpdated) diagnose({ stage: 'memory', operation: 'simulation_meme_extract', outcome: 'succeeded', code: processed, durationMs: now() - at })
      if (!stopped && pending.length) await scheduleWake(groupId, pending.reduce((a, b) => mergeWakeReason(a, b).reason), state.bindingToken, cfg)
    }
  }

  /** 按人口头禅挖掘：每群冷却（默认 6h），从归档挖"他说得多、别人基本不说"的专属词 */
  /** 人物核心档案提取（跨群身份级事实）：保守口径 + 冷却，空档时在 sweep 里跑 */
  async function maybeExtractPersonProfiles(groupId: string, state: SimSessionState, cfg: SimRuntimeConfig): Promise<void> {
    if (!cfg.personProfile.enabled || typeof ports.personProfileExtract !== 'function' || !state.botId) return
    if (running.has(groupId) || background.has(groupId) || pendingWakes.has(groupId) || ingressQueue.has(groupId)) return
    const at = now()
    const address = targetFor(groupId, state.botId)
    const target = Object.freeze({ ...address, account: Object.freeze({ ...address.account }) })
    if (!allowsConversationAI(target)) return
    const resolved = personaFor(target)
    const binding = resolved.binding ? Object.freeze({ ...resolved.binding, target }) : undefined
    const scope = characterScopeFor(target, resolved.personaId || 'default')
    const scene = { kind: 'group' as const, id: scope.groupId }
    const profileStore = scopedStore(scope, binding)
    const token = state.bindingToken
    const cursor = state.personProfileCursor
    if ((state.personProfileRetryAt ?? 0) > at || cursor && at - cursor.at < cfg.personProfile.extractCooldownMs) return
    if (ports.isMemoryInputAvailable?.(target.account) === false) return
    const controller = new AbortController()
    let active = true, bindingCurrent = true, usageRecorded = false, timedOut = false
    let activityVersion = '', memoryInvalidatedAt = 0
    let fresh: SimMessage[] = []
    let completedSeq: number | undefined
    let memoryTurn: Awaited<ReturnType<NonNullable<SimulationRuntimePorts['beginMemoryTurn']>>> | undefined
    const sourceStillPresent = (message: SimMessage) => state.recent.some(current =>
      current.seq === message.seq && current.messageId === message.messageId && current.userId === message.userId &&
      current.at === message.at && current.text === message.text && !current.forwardId && !current.textTruncated)
    const scopeCurrent = () => {
      if (!active || stopped || memoryTurn?.signal.aborted || memoryTurn?.isCurrent() === false ||
          ports.isMemoryInputAvailable?.(target.account) === false || ports.isAccountReady?.(target.account) === false ||
          !handlesTarget(target) || !allowsConversationAI(target) || !groupActive(runtimeConfig(), groupId) ||
          !runtimeConfig(groupId).personProfile.enabled) return false
      const live = personaFor(target)
      bindingCurrent = bindingCurrent && state.botId === target.account.id && state.bindingToken === token &&
        (live.personaId || 'default') === scope.personaId &&
        (live.binding ? agentBindingToken(live.binding) : undefined) === token
      return bindingCurrent && fresh.every(sourceStillPresent)
    }
    const authorized = () => {
      try {
        return ports.observeCurrent ? ports.observeCurrent(scopeCurrent) === true : scopeCurrent()
      } catch { return false }
    }
    const isCurrent = () => !controller.signal.aborted && authorized()
    if (!isCurrent()) return
    background.add(groupId)
    liveStates.set(groupId, state)
    backgroundControllers.add(controller)
    backgroundByGroup.set(groupId, controller)
    let rejectAbort!: (error: Error) => void
    const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
    // Always observe cancellation, including before an external callback is started.
    void aborted.catch(() => {})
    const abort = () => rejectAbort(new Error('人物事实提取已取消'))
    controller.signal.addEventListener('abort', abort, { once: true })
    const bounded = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, aborted])
    const cancelMemoryTurn = () => controller.abort()
    const timeout = setTimeout(() => {
      if (!controller.signal.aborted) { timedOut = true; controller.abort() }
    }, 60_000)
    const bindingPoll = setInterval(() => { if (!isCurrent()) controller.abort() }, 50)
    timeout.unref?.(); bindingPoll.unref?.()
    const assertCurrent = () => { if (!isCurrent()) throw new Error('人物事实提取范围已改变') }
    const ensureCurrent = () => bounded((async () => {
      assertCurrent()
      await refreshGroupState(true)
      if ((await characters.load(scope)).paused) throw new Error('人物事实提取所属角色已暂停')
      if (await store.loadActivityVersion(groupId) !== activityVersion ||
          (await personMemory.getSceneRedactions({ identity: scope, scene })).invalidatedAt !== memoryInvalidatedAt) {
        throw new Error('人物事实提取来源已改变')
      }
      if ((await redactSceneMessages(scope, fresh)).length !== fresh.length) throw new Error('人物事实提取来源已撤销')
      if (ports.isMessageRecalled && (await Promise.all(fresh.map(message =>
        ports.isMessageRecalled!(target, String(message.messageId))))).some(Boolean)) throw new Error('人物事实提取消息已撤回')
      assertCurrent()
    })())
    try {
      if (binding && ports.beginMemoryTurn) {
        const acquiredTurn = await bounded(ports.beginMemoryTurn(binding).then(turn => {
          if (!active || controller.signal.aborted) { turn.release(); throw new Error('人物事实提取已取消') }
          memoryTurn = turn
          return turn
        }))
        acquiredTurn.signal.addEventListener('abort', cancelMemoryTurn, { once: true })
        if (acquiredTurn.signal.aborted) controller.abort()
      }
      assertCurrent()
      memoryInvalidatedAt = (await personMemory.getSceneRedactions({ identity: scope, scene })).invalidatedAt
      activityVersion = await store.loadActivityVersion(groupId)
      fresh = (await redactSceneMessages(scope, state.recent)).filter(m => m.at > memoryInvalidatedAt &&
        m.seq > (cursor?.seq ?? Math.max(0, state.seq - 40)))
        .filter(m => m.kind === 'text' && !!m.text.trim() && m.messageId !== null && !m.forwardId && !m.textTruncated)
        .slice(-40).map(message => ({ ...message }))
      if (fresh.length < 20) return
      const startedAt = now()
      const context: PersonProfileExtractionContext = Object.freeze({ target, ...(binding ? { binding } : {}),
        signal: controller.signal, isCurrent, ensureCurrent,
        recordUsage(model: string, usage: unknown) {
          if (!active || usageRecorded) return
          usageRecorded = true
          try { ports.recordTokens?.({ scope: groupId, stage: 'person-profile', model, usage, ms: now() - startedAt }) } catch { /* 账本不可用 */ }
        },
      })
      const messages = Object.freeze(fresh.map(m => Object.freeze({ userId: m.userId, name: m.name, text: m.text })))
      await ensureCurrent()
      const raw = await bounded(Promise.resolve().then(() => {
        assertCurrent()
        return ports.personProfileExtract!(messages, isCurrent, context)
      }))
      if (!usageRecorded) {
        try { ports.recordTokens?.({ scope: groupId, stage: 'person-profile', ms: now() - startedAt }) } catch { /* 账本不可用 */ }
      }
      await ensureCurrent()
      if (typeof raw !== 'string' || raw.length > 64_000) throw new Error('人物事实提取结果无效')
      if (!Array.isArray(JSON.parse(raw))) throw new Error('人物事实提取结果不是数组')
      const patches = parsePersonProfilePatches(raw, isQqSimulationAddress(target) ? undefined : isSimulationUserId)
      let mergedCount = 0
      for (const patch of patches) {
        await ensureCurrent()
        const memories = (patch.entries || []).flatMap(entry => {
          const message = groundPersonProfileCandidate(patch, entry, fresh) as SimMessage | undefined
          if (!message || !sourceStillPresent(message)) return []
          return [{ text: entry.text, category: entry.category, source: { scene: { kind: 'group' as const, id: scope.groupId }, authorId: message.userId, messageId: String(message.messageId), at: message.at, excerpt: entry.sourceExcerpt },
            evidenceKind: 'self' as const, sensitivity: entry.sensitivity, portable: entry.portable, confidence: 0.8 }]
        })
        if (!memories.length) continue
        assertCurrent()
        await profileStore.mergePersonProfile(patch.userId, { memories }, cfg.personProfile.maxFields, isCurrent)
        mergedCount += memories.length
      }
      await ensureCurrent()
      completedSeq = fresh.at(-1)!.seq
      if (mergedCount > 0) logger.info(`[仿真] 群 ${groupId} 人物来源提取 ${mergedCount} 条（提取自 ${fresh.length} 条消息）`)
    } catch (error) {
      if (isCurrent() || timedOut && authorized()) {
        state.personProfileRetryAt = now() + 60_000
        const failure = error instanceof PersonProfileExtractionError ? error : undefined
        diagnose({ stage: failure ? 'model' : 'memory', operation: 'simulation_person_profile_extract', outcome: 'failed',
          code: failure?.code ?? (timedOut ? 'extraction_timeout' : 'extraction_failed'),
          ...(failure?.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }), error, durationMs: now() - at })
        if (!ports.diagnostics) logger.warn(`[仿真] 群 ${groupId} 人物事实提取未完成，稍后重试`)
      } else {
        diagnose({ stage: 'memory', operation: 'simulation_person_profile_extract', outcome: 'cancelled', code: 'source_revoked' })
      }
    } finally {
      let pending: SimWakeReason[] = []
      let finalSave: Promise<void> | undefined
      let cursorUpdated = false
      try {
        // Ingress shares this object while storage is pending. Keep ownership through
        // the handoff snapshot so a concurrent message or durable wake cannot be lost.
        await store.save(groupId, state)
        if (completedSeq !== undefined) {
          try {
            await ensureCurrent()
            state.personProfileCursor = { seq: completedSeq, at }
            delete state.personProfileRetryAt
            cursorUpdated = true
          } catch { /* Cancelled work must not advance the extraction cursor. */ }
        }
        pending = (bindingCurrent ? state.pendingWakeReasons : []).filter(reason => messageReasonStillPending(reason, state.unread))
        state.pendingWakeReasons = []
        const [first, ...rest] = pending
        const next = first && rest.reduce((best, reason) => mergeWakeReason(best, reason).reason, first)
        if (ports.durableIngress && next) {
          state.pendingWakeReasons = pending.filter(reason => reason !== next && isDirectAddressKind(reason.kind))
          pending = [queueWake(state, next)]
        }
        finalSave = store.save(groupId, state)
      } finally {
        active = false
        clearTimeout(timeout); clearInterval(bindingPoll)
        controller.signal.removeEventListener('abort', abort)
        memoryTurn?.signal.removeEventListener('abort', cancelMemoryTurn)
        memoryTurn?.release()
        controller.abort()
        backgroundControllers.delete(controller)
        backgroundByGroup.delete(groupId)
        background.delete(groupId)
        liveStates.delete(groupId)
        notifyWaiters(groupId)
      }
      await finalSave
      if (cursorUpdated) diagnose({ stage: 'memory', operation: 'simulation_person_profile_extract', outcome: 'succeeded', durationMs: now() - at })
      if (!stopped && pending.length) await scheduleWake(groupId, pending.reduce((a,b) => mergeWakeReason(a,b).reason), state.bindingToken, cfg)
    }
  }

  /** 健康哨兵：定期检查后台组件连环失败/过期，写 Redis 供控制台展示 */
  async function runHealthSentinel(): Promise<void> {
    try {
      const alerts: HealthAlert[] = []
      let commitmentFailures: { id?: string; intent?: string; group_id?: string; reason?: string; at?: number }[] | null = null
      try {
        const memory = await ports.readHealthStyleMemory?.()
        if (memory !== undefined) alerts.push(...checkHealth({ now: now(), styleMemory: memory }))
      } catch (error) {
        diagnose({ stage: 'runtime', operation: 'simulation_health_check', outcome: 'failed', code: 'health_style_read_failed', error })
      }
      try {
        const raw = await ports.redis.get('bl-chat:commitment:faillog')
        if (raw) {
          const parsed: unknown = JSON.parse(raw)
          if (Array.isArray(parsed)) commitmentFailures = parsed.filter(v => v !== null && typeof v === 'object')
        }
      } catch (error) {
        diagnose({ stage: 'runtime', operation: 'simulation_health_check', outcome: 'failed', code: 'health_commitment_read_failed', error })
      }
      alerts.push(...checkHealth({ now: now(), commitmentFailures }))
      // 写 Redis 供控制台展示
      const payload = JSON.stringify({ alerts, checkedAt: now() })
      try { await ports.redis.set('shiloh:health:alerts', payload) }
      catch (error) {
        diagnose({ stage: 'runtime', operation: 'simulation_health_check', outcome: 'failed', code: 'health_snapshot_write_failed', error })
      }
      if (ports.diagnostics) {
        if (alerts.length) {
          for (const alert of alerts) diagnose({ stage: 'runtime', operation: 'simulation_health_check', outcome: 'failed', code: alert.code })
        } else {
          diagnose({ stage: 'runtime', operation: 'simulation_health_check', outcome: 'succeeded', code: 'healthy' })
        }
      } else if (alerts.length) logger.warn(`[健康哨兵] ${formatAlerts(alerts)}`)
    } catch (error) {
      diagnose({ stage: 'runtime', operation: 'simulation_health_check', outcome: 'failed', code: 'health_check_failed', error })
    }
  }

  /** 生活线同步：空闲时拉取真实更新（新集→记笔记），全局共享 */
  async function maybeSyncLifeThreads(cfg: SimRuntimeConfig, store: SimSessionStore, isCurrent: () => boolean): Promise<void> {
    if (!cfg.lifeThreads.enabled || typeof ports.lifeThreadSync !== 'function') return
    const threads = normalizeLifeThreads(await store.loadLifeThreads().catch(() => []))
    const at = now()
    let dirty = false
    for (const thread of threads) {
      if (!isCurrent()) return
      if (thread.status !== 'active') continue
      if (at - thread.lastSyncAt < cfg.lifeThreads.syncIntervalMs) continue
      try {
        const started = now()
        const result = await ports.lifeThreadSync({ sourceId: thread.sourceId, title: thread.title, ...(thread.lastEpisode ? { lastEpisode: thread.lastEpisode } : {}) })
        try { ports.recordTokens?.({ scope: 'life-thread', stage: 'sync', ms: now() - started }) } catch {}
        if (result && !('error' in result) && result.newNotes?.length) {
          Object.assign(thread, mergeThreadSync(thread, result, at))
          dirty = true
          logger.info(`[仿真] 生活线《${thread.title}》新增 ${result.newNotes.length} 条真实笔记`)
        }
      } catch { /* 单线失败不影响整批 */ }
    }
    if (dirty && isCurrent()) await store.saveLifeThreads(threads)
  }

  async function maybeMineUserStyle(groupId: string, cfg: SimRuntimeConfig): Promise<void> {
    if (!cfg.userStyle.enabled || typeof ports.readArchiveMessages !== 'function' && typeof ports.readUserStyleSources !== 'function') return
    let extraction: AgentConversationActivityCapture | undefined
    try {
      const session = await store.load(groupId), scope = boundScopeFor(groupId, session.botId)
      const target = targetFor(groupId, session.botId || ports.getSelf().id)
      if (!allowsConversationAI(target)) return
      const resolved = personaFor(target), bindingToken = resolved.binding ? agentBindingToken(resolved.binding) : undefined
      if (session.bindingToken !== bindingToken || resolved.binding && !ports.readUserStyleSources) return
      extraction = activity.capture(target)
      const signal = AbortSignal.any([extraction.signal, AbortSignal.timeout(15_000)])
      let activeBinding = true
      const isCurrent = () => {
        try {
          const live = personaFor(target)
          activeBinding &&= (live.binding ? agentBindingToken(live.binding) : undefined) === bindingToken
          return !stopped && !signal.aborted && activeBinding && extraction?.isCurrent() === true && allowsConversationAI(target) &&
            ports.isAccountReady?.(target.account) !== false && ports.isMemoryInputAvailable?.(target.account) !== false
        } catch { return false }
      }
      if (!scope || (await personMemory.getSceneRedactions({ identity: scope, scene: { kind: 'group', id: scope.groupId } })).invalidatedAt > 0) return
      const styleStore = scopedStore(scope, resolved.binding)
      const current = await styleStore.loadUserStyle(groupId)
      if (now() - current.updatedAt < cfg.userStyle.cooldownMs) return
      // P0 反污染：机器人发言不进口头禅挖掘——学 AI 的口头禅只会更像机器
      const botIds = new Set([target.account.id, ...(ports.getStyleBotUserIds?.() || [])])
      const sources = ports.readUserStyleSources ? await ports.readUserStyleSources(target, cfg.userStyle.archiveDays, isCurrent, signal) : undefined
      const messages = (sources ? sources.messages : await ports.readArchiveMessages!(groupId, cfg.userStyle.archiveDays)).filter(item => !botIds.has(String(item.userId || '')))
      if (messages.length < 50) return
      const catchphrases = mineUserCatchphrases(messages)
      const users: Record<string, string[]> = {}
      for (const item of catchphrases) users[item.userId] = item.words
      if (!isCurrent() || sources && !await sources.isCurrent() || !isCurrent() ||
          (await personMemory.getSceneRedactions({ identity: scope, scene: { kind: 'group', id: scope.groupId } })).invalidatedAt > 0 || !isCurrent()) return
      await styleStore.saveUserStyle(groupId, users, isCurrent)
      if (Object.keys(users).length) logger.info(`[仿真] 群 ${groupId} 口头禅库更新：${Object.keys(users).length} 人`)
    } catch (error) {
      diagnose({ stage: 'memory', operation: 'simulation_style_extraction', outcome: 'failed', code: 'user_style_extraction_failed', error },
        () => logger.warn(`[仿真] 群 ${groupId} 口头禅挖掘未完成，已丢弃未提交结果`))
    } finally { extraction?.release() }
  }

  async function start() {
    stopped = false
    if (sweeper) return
    await refreshGroupState(true)
    // B4 断线宽限：重启=旧回合已死，清掉全部 busy 标记（否则 Redis 里的 15 分钟租约
    // 会让重启时有回合的群卡住——群友感觉希洛突然消失了一刻钟）
    try {
      const known = knownGroupsCache || []
      for (const groupId of known) {
        const address = decodeSimulationAddressKey(groupId)
        const target = address ?? targetFor(groupId, (await store.load(groupId)).botId || ports.getSelf().id)
        if (handlesTarget(target)) await store.clearBusy(groupId).catch(() => {})
      }
      if (known.length) logger.info(`[仿真] 启动清理：${known.length} 个群的旧回合租约已释放`)
    } catch { /* 清理失败不阻塞启动 */ }
    sweeper = administration.background(() => setInterval(() => {
      void sweepOnce().catch(error => diagnose({ stage: 'runtime', operation: 'simulation_sweep', outcome: 'failed', code: 'sweep_failed', error },
        () => logger.error('[仿真] 调度检查失败', error)))
    }, boundedTimerDelay(SIM_SWEEP_INTERVAL_MS, 3_600_000, 5_000)))
    sweeper.unref?.()
    const cfg = runtimeConfig()
    const scope = !cfg.enabled ? '总开关关闭，全部群走普通模式'
      : cfg.allGroups ? '默认全部白名单群（.仿真 关 可按群退出）'
        : `显式清单 ${(overridesCache?.explicitEnabled || []).join(',') || '空'}`
    logger.info(`[仿真] 自主仿真模式已就绪（sweep ${SIM_SWEEP_INTERVAL_MS / 1000}s）：${scope}`)
  }

  function stop() {
    stopped = true
    for (const controller of fileTurnControllers) controller.abort()
    for (const controller of backgroundControllers) controller.abort()
    if (sweeper) { clearInterval(sweeper); sweeper = null }
    for (const [, pending] of pendingWakes) clearTimeout(pending.timer)
    pendingWakes.clear()
    for (const [, pending] of retryTimers) clearTimeout(pending.timer)
    retryTimers.clear()
    for (const groupId of waiters.keys()) notifyWaiters(groupId)
  }

  async function drain(): Promise<void> {
    await Promise.allSettled([...scheduledTurns, ...activeSweeps, ...ingressQueue.values(), ...commitmentRuns.values()])
  }

  /** 覆盖表结构演进时保住已有字段：启停群不能把预算覆盖弄丢 */
  function nextOverrides(edit: { explicitEnabled?: string[]; disabled?: string[]; atOnly?: string[]; playAlongUntil?: Record<string, number> }): SimGroupOverrides {
    const current = overridesCache || { explicitEnabled: [], disabled: [], budgetCaps: {}, turnCaps: {} }
    return {
      explicitEnabled: edit.explicitEnabled ?? [...(current.explicitEnabled || [])],
      disabled: edit.disabled ?? [...(current.disabled || [])],
      budgetCaps: { ...(current.budgetCaps || {}) },
      turnCaps: { ...(current.turnCaps || {}) },
      atOnly: edit.atOnly ?? [...(current.atOnly || [])],
      ...(current.proactive ? { proactive: { ...current.proactive } } : {}),
      playAlongUntil: edit.playAlongUntil ?? { ...(current.playAlongUntil || {}) },
      ...(current.budgetDefaultCny !== undefined ? { budgetDefaultCny: current.budgetDefaultCny } : {}),
    }
  }

  /** 永久活跃档的到期哨兵值（2100-01-01）：活跃=长期生效，不自动回落 */
  const ACTIVE_FOREVER_MS = 4102444800000

  let rhythmCache: { at: number; win: RhythmWindow } | null = null

  async function loadRhythmWindow(cfg: SimRuntimeConfig, scope?: CharacterScope): Promise<RhythmWindow> {
    if (!scope && rhythmCache && now() - rhythmCache.at < 60_000) return rhythmCache.win
    const stored = await (scope ? scopedStore(scope) : store).loadRhythm().catch(() => null)
    const adminDefault = scope && !stored ? await store.loadRhythm().catch(() => null) : null
    const effective = stored ?? (adminDefault?.setBy === 'admin' ? adminDefault : null)
    const win = effective ? { sleepFrom: effective.sleepFrom, sleepTo: effective.sleepTo } : { sleepFrom: cfg.rhythm.sleepFrom, sleepTo: cfg.rhythm.sleepTo }
    if (!scope) rhythmCache = { at: now(), win }
    return win
  }

  /** 活跃助推是否生效（窗口未过期） */
  function playAlongActive(groupId: string): boolean {
    if (ports.unifiedGroupChat) return false
    const until = Number(overridesCache?.playAlongUntil?.[groupId])
    return Number.isFinite(until) && until > now()
  }

  async function enableGroup(groupId: string): Promise<string> {
    if (ports.unifiedGroupChat) return setGroupReplyMode(groupId, 'auto')
    await refreshGroupState(true)
    const cfg = runtimeConfig()
    const overrides = nextOverrides({ disabled: (overridesCache?.disabled || []).filter(g => g !== groupId) })
    if ((!cfg.allGroups || decodeSimulationAddressKey(groupId)) && !overrides.explicitEnabled.includes(groupId)) overrides.explicitEnabled.push(groupId)
    await store.saveOverrides(overrides)
    administration.ensureCurrent()
    overridesCache = overrides
    return cfg.allGroups && !overrides.disabled.includes(groupId)
      ? `会话 ${displayConversation(groupId)} 确认处于仿真模式（当前默认全群开启，未单独退出过）`
      : `会话 ${displayConversation(groupId)} 已切换到仿真模式（下一条消息起生效）`
  }

  async function disableGroup(groupId: string): Promise<string> {
    if (ports.unifiedGroupChat) return setGroupReplyMode(groupId, 'atOnly')
    administration.ensureCurrent()
    backgroundByGroup.get(groupId)?.abort()
    await refreshGroupState(true)
    const overrides = nextOverrides({ explicitEnabled: (overridesCache?.explicitEnabled || []).filter(g => g !== groupId) })
    if (!overrides.disabled.includes(groupId)) overrides.disabled.push(groupId)
    await store.saveOverrides(overrides)
    administration.ensureCurrent()
    overridesCache = overrides
    const pending = pendingWakes.get(groupId)
    if (pending) { clearTimeout(pending.timer); pendingWakes.delete(groupId) }
    return `会话 ${displayConversation(groupId)} 已切回普通模式（.仿真 开 可再切回）`
  }

  /** .仿真 模式 仅@/自主/活跃：按群回复模式（管理员设定，优先于 AI 自设触发器）。
   *  自主档的主动程度：自主=触发器命中才说；活跃=群里持续有动静时按节奏主动跟进（跑团当玩家）。
   *  mode 缺省=query。 */
  async function setGroupReplyMode(groupId: string, mode: 'atOnly' | 'auto' | 'active' | 'query' = 'query'): Promise<string> {
    await refreshGroupState(true)
    if (ports.unifiedGroupChat) {
      if (mode === 'query') return proactiveAllowed(groupId) ? '允许主动接话：开' : '允许主动接话：关，@ 或叫名字可以唤醒'
      const enabled = mode !== 'atOnly'
      const overrides = nextOverrides({})
      overrides.proactive = { ...overrides.proactive, [groupId]: enabled }
      await store.saveOverrides(overrides)
      administration.ensureCurrent()
      overridesCache = overrides
      if (!enabled) backgroundByGroup.get(groupId)?.abort()
      return enabled ? '已开启主动接话' : '已关闭主动接话，@ 或叫名字可以唤醒'
    }
    const atOnlyList = overridesCache?.atOnly || []
    const isAtOnly = atOnlyList.includes(groupId)
    const isBoosted = playAlongActive(groupId)
    const gapMin = Math.round(runtimeConfig().wake.playAlongGapMs / 60_000)
    if (mode === 'query') {
      if (isAtOnly) return `本群回复模式：仅被@才回（AI 仍在看全部消息，只有被@或引用时才说话；.仿真 模式 自主 可恢复）`
      if (isBoosted) {
        const until = Number(overridesCache?.playAlongUntil?.[groupId])
        const left = until >= ACTIVE_FOREVER_MS ? '长期' : `剩约 ${Math.max(1, Math.ceil((until - now()) / 60_000))} 分钟`
        return `本群回复模式：自主·活跃（${left}；群里持续有动静时每 ${gapMin} 分钟最多兜底跟进一次，AI 会同步收到自调引导）`
      }
      return `本群回复模式：自主（观察全部消息，触发器命中/@点名时说话；.仿真 模式 活跃 可切换为长期活跃档）`
    }
    const current = isAtOnly ? 'atOnly' : isBoosted ? 'active' : 'auto'
    if (mode === current) return `本群回复模式已是「${mode === 'atOnly' ? '仅被@才回' : mode === 'active' ? '自主·活跃' : '自主'}」，无需修改`
    const playAlongUntil = { ...(overridesCache?.playAlongUntil || {}) }
    if (mode === 'active') playAlongUntil[groupId] = ACTIVE_FOREVER_MS
    else delete playAlongUntil[groupId]
    const overrides = nextOverrides({
      atOnly: mode === 'atOnly' ? [...new Set([...atOnlyList, groupId])] : atOnlyList.filter(g => g !== groupId),
      playAlongUntil,
    })
    await store.saveOverrides(overrides)
    administration.ensureCurrent()
    overridesCache = overrides
    if (mode === 'atOnly') {
      backgroundByGroup.get(groupId)?.abort()
      // 切到仅@时，已排期的自主类唤醒立即取消，避免切换后还突然冒一次泡
      const pending = pendingWakes.get(groupId)
      if (pending && !AT_ONLY_WAKE_KINDS.has(pending.reason.kind)) { clearTimeout(pending.timer); pendingWakes.delete(groupId) }
      return `会话 ${displayConversation(groupId)} 已设为「仅被@才回」：消息照常看、照常记忆，但只有被@或引用时才说话（.仿真 模式 自主 可恢复）`
    }
    if (mode === 'active') {
      return `会话 ${displayConversation(groupId)} 已设为「自主·活跃」（长期生效）：群里持续有动静时每 ${gapMin} 分钟最多兜底跟进一次，AI 会同步用 simSetWakeConfig 调自己的触发器；.仿真 模式 自主 可调回（跑团若开了骰娘 log，记得 .骰娘 跑团AI 开）`
    }
    return `会话 ${displayConversation(groupId)} 已设为「自主」：观察全部消息，触发器命中/@点名时说话（.仿真 模式 活跃 可再开助推）`
  }

  async function groupStatus(groupId: string): Promise<string> {
    await refreshGroupState(true)
    const cfg = runtimeConfig(groupId)
    const active = groupActive(cfg, groupId)
    const live = liveStates.get(groupId)
    const state = live ?? await store.load(groupId)
    const at = now()
    const { carriedTurns } = await groupBudgetUsage(groupId, at)
    rollBudgetDay(state, at)
    const moodSummary = cfg.mood.enabled
      ? moodSummaryLine(normalizeSimMood(await store.loadMood().catch(() => null), now()), now(), cfg.mood.halfLifeMs)
      : ''
    return [
      `模式：${active ? '仿真（AI 自主收发）' : '普通'}${running.has(groupId) ? '（回合进行中）' : ''}`,
      ports.unifiedGroupChat ? `允许主动接话：${proactiveAllowed(groupId) ? '开' : '关（@ 或叫名字可以唤醒）'}`
        : `回复模式：${!proactiveAllowed(groupId) ? '仅被@才回' : playAlongActive(groupId) ? '自主·活跃' : '自主'}`,
      `范围：${ports.unifiedGroupChat ? '已绑定群会话' : cfg.enabled ? (cfg.allGroups ? '默认全群开启' : '仅显式清单') : '总开关关闭'}`,
      `唤醒配置：mode=${state.wakeConfig.mode}${state.wakeConfig.sleepUntil ? `（${Math.max(0, Math.ceil((state.wakeConfig.sleepUntil - now()) / 60_000))} 分钟后到期）` : ''}`,
      `触发器：${JSON.stringify(state.wakeConfig.triggers)}`,
      `水位：lastReadThrough=${state.lastReadThroughSeq} unread=${state.unread.length} recent=${state.recent.length}`,
      `今日：${state.budget.turns + carriedTurns}/${cfg.turn.groups[groupId] ?? cfg.turn.maxTurnsPerDay} 回合，${state.budget.tokens} tokens`,
      `最近唤醒：${state.lastWakeReason?.kind || '无'}（${state.lastWakeAt ? Math.round((now() - state.lastWakeAt) / 1000) + ' 秒前' : '从未'}）`,
      `最近发言：${state.lastAiSendAt ? Math.round((now() - state.lastAiSendAt) / 1000) + ' 秒前' : '未发言'}`,
      ...(moodSummary ? [`情绪底色（跨群全局）：${moodSummary}`] : []),
      `回合历史：${state.agentHistory.length} 条`,
    ].join('\n')
  }

  async function resetGroup(groupId: string): Promise<string> {
    return await queueIngress(groupId, async () => {
      administration.ensureCurrent()
      if (background.has(groupId)) return '后台角色活动进行中，请暂停自主行动并稍后重试重置'
      if (running.has(groupId)) return '该群有仿真回合正在进行，请稍后再重置'
      const cfg = runtimeConfig()
      const previous = await store.load(groupId)
      const reset = createDefaultSimSession(now(), cfg.agentPresetKeywords)
      reset.bootstrapSent = true
      // Evidence uses message:seq; a session reset must never reuse an old source identifier.
      reset.seq = previous.seq
      reset.lastReadThroughSeq = previous.seq
      if (previous.botId) reset.botId = previous.botId
      if (previous.personaId) reset.personaId = previous.personaId
      if (previous.bindingToken) reset.bindingToken = previous.bindingToken
      const binding = initialPromptStore ? initialPromptBinding(groupId) : undefined
      if (binding?.source !== 'configured' || !await initialPromptStore?.resetAndRearm(groupId, binding, { key: simulationSessionKey(groupId), value: JSON.stringify(reset) })) {
        await store.save(groupId, reset)
      }
      return `会话 ${displayConversation(groupId)} 已重置（历史/水位/预算清空，启用状态保留；长期记忆与好感度不受影响）`
    })
  }

  /** A3 撤回：从 unread/recent 移除对应消息，水位只增不减 */
  async function handleRecall(e: { group_id?: string | number; message_id?: string | number }, target?: ConversationAddress): Promise<boolean> {
    if (target && e.group_id != null && String(e.group_id) !== target.id) return false
    const groupId = target
      ? (ports.durableIngress ? simulationAddressKey(target) : await conversationKey(target))
      : String(e.group_id || '')
    const messageId = String(e.message_id ?? '')
    if (!groupId || !messageId || (target && !handlesTarget(target))) return false
    return queueIngress(groupId, () => recallInGroup(groupId, messageId, target))
  }

  async function recallInGroup(groupId: string, messageId: string, addressed?: ConversationAddress): Promise<boolean> {
    await refreshGroupState()
    if (!ports.durableIngress && !groupActive(runtimeConfig(), groupId)) return false
    let state = liveStates.get(groupId) ?? await store.load(groupId)
    if (addressed && state.botId !== addressed.account.id && (!ports.durableIngress || state.botId)) return false
    backgroundByGroup.get(groupId)?.abort()
    await store.invalidateActivity(groupId)
    if (ports.durableIngress && (addressed || state.botId)) {
      const target = addressed ?? targetFor(groupId, state.botId ?? '')
      const { botId, scene } = personMemoryAddress(target)
      await revokePersonMemorySourceForAccount(personMemory, botId, scene, messageId, state.botId ? state.personaId || 'default' : undefined)
    } else {
      const scope = boundScopeFor(groupId, state.botId)
      if (scope) await scopedStore(scope).revokePersonSource(messageId)
    }
    if (addressed && !state.botId) return true
    state = liveStates.get(groupId) ?? await store.load(groupId)
    state.agentHistory = []
    delete state.lastConfirmedChat
    const repliesToSource = (message: SimMessage) => (message.quoteSource?.messageId ?? message.replyMessageId) === messageId
    const quoteOnlySeqs = new Set([...state.recent, ...state.unread].filter(message => repliesToSource(message) &&
      needsQuoteForWake(message)).map(message => message.seq))
    const removeMsg = (list: SimMessage[]) => list.filter(m => String(m.messageId ?? '') !== messageId)
      .map(message => repliesToSource(message) ? withoutResolvedQuote(message) : message)
    const beforeUnread = state.unread.length
    const beforeRecent = state.recent.length
    state.unread = removeMsg(state.unread)
    state.recent = removeMsg(state.recent)
    if (state.confirmedMessageIds?.includes(messageId)) state.confirmedMessageIds = state.confirmedMessageIds.filter(id => id !== messageId)
    if (state.confirmedGroupReplies) state.confirmedGroupReplies = state.confirmedGroupReplies.filter(reply =>
      reply.sourceId !== messageId && reply.replyId !== messageId && !reply.evidenceIds?.includes(messageId))
    const visibleSeqs = new Set([...state.unread, ...state.recent].map(message => message.seq))
    const sourceExists = (reason: SimWakeReason) => reason.seq === undefined ||
      (visibleSeqs.has(reason.seq) && (reason.kind !== 'atMention' || !quoteOnlySeqs.has(reason.seq)))
    state.pendingWakeReasons = state.pendingWakeReasons.filter(sourceExists)
    if (state.queuedIngressWake && !sourceExists(state.queuedIngressWake)) delete state.queuedIngressWake
    const pending = pendingWakes.get(groupId)
    if (pending && !sourceExists(pending.reason)) {
      clearTimeout(pending.timer)
      pendingWakes.delete(groupId)
    }
    await store.save(groupId, state)
    if (state.unread.length < beforeUnread || state.recent.length < beforeRecent) {
      logger.info(`[仿真] 群 ${groupId} 消息已撤回（messageId=${messageId.slice(0, 12)}），从未读/近期中移除`)
    }
    return true
  }

  /** 戳一戳入流：被戳 = 一条 kind='poke' 消息 + triggers.poke 唤醒（qq-bridge 的拍一拍机制） */
  async function ingestPoke(e: { group_id?: string | number; user_id?: string | number; self_id?: string | number; target_id?: string | number; sender?: { nickname?: string; card?: string } }, target?: ConversationAddress): Promise<boolean> {
    const id = String(e.group_id || '')
    const route = target ?? (id ? qqSimulationAddress(id, ports.getSelf(e.self_id).id) : null)
    if (!route || !isQqSimulationAddress(route) || route.id !== id || (e.self_id != null && String(e.self_id) !== route.account.id)
      || (e.target_id !== undefined && String(e.target_id) !== route.account.id)) return false
    const senderId = String(e.user_id ?? '')
    const senderName = e.sender?.card || e.sender?.nickname
    return ingestNudge({
      kind: 'nudge', target: route, sender: { ...route.account, id: senderId },
      ...(senderName ? { senderName } : {}), occurredAt: now(),
    })
  }

  async function ingestNudge(event: PlatformNudgeEvent, options?: NudgeIngressOptions): Promise<boolean> {
    const { target, sender } = event
    if (!allowsConversationAI(target) || !handlesTarget(target) || ports.getSection().enabled === false || !isSimulationUserId(sender.id) || !Number.isSafeInteger(event.occurredAt) || event.occurredAt <= 0
      || sender.platform !== target.account.platform || sender.namespace !== target.account.namespace) return false
    const ingressActivity = activity.capture(target)
    try {
    const groupId = await conversationKey(target)
    if (!groupId) {
      await refreshGroupState()
      return isQqSimulationAddress(target) && isSimulationGroup(target.id)
    }
    return await queueIngress(groupId, () => ingestNudgeInGroup(groupId, event, { ...options,
      isCurrent: () => ingressActivity.isCurrent() && allowsConversationAI(target) && options?.isCurrent?.() !== false }))
    } finally { ingressActivity.release() }
  }

  async function ingestNudgeInGroup(groupId: string, { target, sender, senderName, occurredAt }: PlatformNudgeEvent, options?: NudgeIngressOptions): Promise<boolean> {
    if (!allowsConversationAI(target)) return true
    await refreshGroupState()
    const self = selfFor(target)
    if (self.id !== target.account.id || sender.id === (self.userId ?? self.id)) return false
    if (!groupActive(runtimeConfig(), groupId)) return false
    if (options?.isCurrent?.() === false) return true
    let binding: AgentBindingSnapshot | undefined
    try { binding = personaFor(target).binding } catch (error) {
      diagnose({ stage: 'inbox', operation: 'simulation_poke', outcome: 'failed', code: 'simulation_binding_unavailable', error },
        () => logger.warn(`[仿真] 群 ${groupId} 角色绑定无效，跳过本次戳一戳`))
      return true
    }
    const bindingToken = binding ? agentBindingToken(binding) : undefined
    if (options?.binding && (conversationAddressKey(options.binding.target) !== conversationAddressKey(target)
      || agentBindingToken(options.binding) !== bindingToken)) return true
    const bindingCurrent = () => {
      try {
        const live = personaFor(target).binding
        return allowsConversationAI(target) && options?.isCurrent?.() !== false && (live ? agentBindingToken(live) : undefined) === bindingToken
      } catch { return false }
    }
    const state = await sessionForIncoming(groupId, self.id, bindingToken, bindingCurrent)
    if (!state || !bindingCurrent() || !isSimulationGroup(groupId)) return true
    const ingressId = options?.ingressId
    if (ports.durableIngress) {
      if (!ingressId) throw new Error('持久化互动缺少收件标识')
      await store.addKnownGroup(groupId)
      if (!bindingCurrent() || !isSimulationGroup(groupId)) return true
      if (state.recent.some(message => message.ingressId === ingressId)) return true
    }
    const cfg = runtimeConfig()
    alignSessionBinding(state, binding)
    state.botId = self.id
    state.seq += 1
    const message: SimMessage = {
      seq: state.seq,
      messageId: null,
      ...(ingressId ? { ingressId } : {}),
      userId: sender.id,
      name: senderName || sender.id,
      text: '（戳了戳你）',
      at: occurredAt,
      atSelf: true,
      quoteToSelf: false,
      imageCount: 0,
      kind: 'poke',
    }
    state.unread.push(message)
    if (state.unread.length > cfg.turn.unreadLimit) state.unread = state.unread.slice(-cfg.turn.unreadLimit)
    state.recent.push(message)
    if (state.recent.length > SIM_RECENT_LIMIT) state.recent = state.recent.slice(-SIM_RECENT_LIMIT)
    state.lastIncomingAt = Math.max(state.lastIncomingAt, message.at)
    resetPreSleepWait(state)
    const reason: SimWakeReason | null = state.wakeConfig.triggers.poke && (!ports.unifiedGroupChat || proactiveAllowed(groupId))
      ? { kind: 'atMention', seq: message.seq } : null
    await saveIncoming(groupId, state, message, reason, bindingToken, cfg)
    return true
  }

  async function overview(groupIds?: readonly string[]): Promise<Record<string, unknown>> {
    await refreshGroupState(true)
    const cfg = runtimeConfig()
    const known = (groupIds ?? knownGroupsCache).filter(groupId => {
      const target = decodeSimulationAddressKey(groupId)
      return !target || handlesTarget(target)
    })
    const groups: Record<string, unknown>[] = []
    for (const groupId of known.slice(0, 60)) {
      try { groups.push(await describeGroup(groupId)) } catch { /* 单群失败不影响总览 */ }
    }
    return { enabled: ports.unifiedGroupChat || cfg.enabled, allGroups: ports.unifiedGroupChat || cfg.allGroups, disabled: overridesCache?.disabled || [], explicitEnabled: overridesCache?.explicitEnabled || [], budgetDefaultCny: cfg.budget.dailyCostCny, budgetGroupsCny: cfg.budget.groups, groups }
  }

  /** 控制台 JSON 视图 */
  async function describeGroup(groupId: string): Promise<Record<string, unknown>> {
    await refreshGroupState(true)
    const cfg = runtimeConfig(groupId)
    const state = await store.load(groupId)
    const at = now()
    const { carriedTurns, todayCostCny } = await groupBudgetUsage(groupId, at)
    rollBudgetDay(state, at)
    const scopedAddress = decodeSimulationAddressKey(groupId)
    const target = scopedAddress ?? (state.botId ? qqSimulationAddress(groupId, state.botId) : null)
    const scope = boundScopeFor(groupId, state.botId)
    if (scope) {
      await revokeSharedDerived(groupId, scope)
      const current = await characters.load(scope)
      await workspaceFor(scope).pruneEvidence([...activeCharacterMemories(current).map(memory => `memory:${memory.id}`), ...current.receipts.map(receipt => `receipt:${receipt.id}`)])
    }
    const memories = await sceneMemories(groupId)
    const memes = memories.filter(m => m.kind === 'meme' && !m.done).sort((a, b) => (b.count || 1) - (a.count || 1)).slice(0, 10)
    const affinity = await (scopedAddress && scope ? scopedStore(scope) : store).loadAffinity(groupId)
    const affinityList = Object.entries(affinity)
      .map(([userId, value]) => ({ userId, score: Math.max(0, Math.min(100, Math.floor(Number(record(value).score ?? 50)))) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
    const affinityIds = new Set(affinityList.map(row => row.userId))
    const nameSources = state.recent.filter(message => affinityIds.has(message.userId))
    const names = new Map<string, string>()
    if (scope && nameSources.length) {
      for (const message of await redactSceneMessages(scope, nameSources)) {
        const name = typeof message.name === 'string' ? message.name.trim() : ''
        if (name && name !== message.userId && name.length <= 128 &&
            !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name) && ports.allowsToolInput?.(name) !== false) names.set(message.userId, name)
      }
    }
    return {
      groupId,
      ...(target ? { conversation: target } : {}),
      active: groupActive(cfg, groupId),
      running: running.has(groupId) || background.has(groupId),
      enabled: cfg.enabled,
      allGroups: cfg.allGroups,
      mode: state.wakeConfig.mode,
      /** 管理员设定的回复模式（三档）：atOnly=仅被@才回，active=自主·活跃，auto=自主 */
      replyMode: !proactiveAllowed(groupId) ? 'atOnly' : !ports.unifiedGroupChat && playAlongActive(groupId) ? 'active' : 'auto',
      ...(ports.unifiedGroupChat ? { proactiveEnabled: proactiveAllowed(groupId) } : {}),
      wakeConfig: state.wakeConfig,
      unreadCount: state.unread.length,
      recentCount: state.recent.length,
      lastReadThroughSeq: state.lastReadThroughSeq,
      budget: { ...state.budget, turns: state.budget.turns + carriedTurns, maxTurnsPerDay: cfg.turn.groups[groupId] ?? cfg.turn.maxTurnsPerDay, turnsCapOverridden: Boolean(overridesCache?.turnCaps?.[groupId]), dailyCostCny: cfg.budget.groups[groupId] ?? cfg.budget.dailyCostCny, capOverridden: Boolean(overridesCache?.budgetCaps?.[groupId]), todayCostCny },
      lastWakeReason: state.lastWakeReason?.kind || null,
      lastWakeAtAgo: state.lastWakeAt ? Math.round((now() - state.lastWakeAt) / 1000) : null,
      lastAiSendAtAgo: state.lastAiSendAt ? Math.round((now() - state.lastAiSendAt) / 1000) : null,
      historyLength: state.agentHistory.length,
      initialPrompt: await store.getInitPrompt(groupId),
      pendingEvents: memories.filter(m => m.kind === 'pendingEvent' && !m.done).slice(0, 10).map(m => ({ id: m.id, content: m.content, dueAt: m.dueAt })),
      memes: memes.map(m => ({ id: m.id, content: m.content, count: m.count || 1, origin: m.origin || '' })),
      affinity: affinityList.map(row => {
        const name = names.get(row.userId)
        return name ? { ...row, name } : row
      }),
      characterBinding: scope
        ? { status: 'bound', botId: target?.account.id ?? scope.botId, personaId: scope.personaId }
        : { status: 'pending', botId: null, personaId: null, reason: '等待机器人收到本群消息后绑定角色' },
      character: scope ? await characters.load(scope) : null,
      activities: scope ? {
        works: await workspaceFor(scope).list(), subscriptions: await subscriptionsFor(scope).list(),
        reflection: await reflectionFor(scope).read(), shared: await sharedFor(scope).projection(), sharedPending: await sharedFor(scope).pending(),
        capabilities: [
          { name: '作品空间', description: '本群草稿、版本、恢复与来源撤销；分享须走发送工具', available: true },
          { name: '公开兴趣订阅', description: 'RSS、Atom、GitHub releases；有界轮询与更新去重', available: true },
          { name: '独立反思', description: '至少六小时一次、每日最多两次，受群预算与参与边界约束', available: !!ports.reflectCharacter && ports.getSection().reflection?.enabled !== false },
          { name: '跨群自我偏好', description: ports.readCognition ? '同一机器人的普通兴趣与观点可跨场景使用，保留来源与撤销关系' : '只共享主人批准的角色观点/兴趣，来源撤销时失效', available: true },
          { name: '外部工作器', description: '可配置研究、图片或浏览器网关，受任务协议、超时、取消与真实回执约束', available: !!ports.runCharacterWorker && ports.characterWorkerAvailable?.() !== false },
          ...resolveExtraTools(resolveExtraToolNames(runtimeConfig(),groupId)).map(tool => ({ name: tool.name, description: (tool.description || '').slice(0,160), available: ports.isExtraToolAutonomous?.(tool.name) !== false && isAutonomousExtraToolAllowed(tool.name, ports.getSection().autonomousTools) })),
        ],
      } : { works: [], subscriptions: [], reflection: null, shared: [], sharedPending: [], capabilities: [] },
    }
  }

  async function controlCharacter(groupId: string, action: 'pause' | 'resume' | 'cancel-goal' | 'pause-goal' | 'resume-goal' | 'delete-memory', id?: string): Promise<string> {
    if (!/^\d{5,12}$/.test(groupId) && !decodeSimulationAddressKey(groupId)) throw new Error('仿真会话地址无效')
    const state = await store.load(groupId)
    const scope = boundScopeFor(groupId, state.botId)
    if (!scope) throw new Error('本群尚未绑定机器人，请等待机器人收到本群消息后再管理角色')
    administration.ensureCurrent()
    if (action === 'pause' || action === 'delete-memory') backgroundByGroup.get(groupId)?.abort()
    if (action === 'delete-memory') await store.invalidateActivity(groupId)
    const updatedCharacter = await characters.update(scope, current => {
      if (action === 'pause' || action === 'resume') return setCharacterPaused(current, action === 'pause', now())
      if (!id) throw new Error('缺少记录标识')
      if (action === 'delete-memory') return deleteCharacterMemory(current, id, now())
      return transitionCharacterGoal(current, id, action === 'cancel-goal' ? 'abandoned' : action === 'pause-goal' ? 'paused' : 'active', { now: now(), lastOutcome: '管理员调整目标状态' })
    })
    if (action === 'delete-memory') {
      const live = liveStates.get(groupId)
      if (live) {
        administration.ensureCurrent()
        live.agentHistory = []
        await store.save(groupId, live)
      }
      const updated = await characters.load(scope)
      await workspaceFor(scope).pruneEvidence([...activeCharacterMemories(updated).map(m => `memory:${m.id}`), ...updated.receipts.map(r => `receipt:${r.id}`)])
      await revokeSharedDerived(groupId, scope)
      // A turn may have started after the first invalidation but before the
      // source deletion completed. Invalidate that intermediate view as well.
      await store.invalidateActivity(groupId)
    }
    if (ports.projectCognition) {
      const target = targetFor(groupId, state.botId || ports.getSelf().id), binding = personaFor(target).binding
      if (binding) await ports.projectCognition({ agentId: binding.agentId, conversation: target, character: updatedCharacter,
        messageRefs: [...state.recent, ...state.unread].filter(message => message.messageId != null).map(message => ({ seq: message.seq, messageId: String(message.messageId) })), expressions: [],
      }, { isCurrent: () => { try { administration.ensureCurrent(); return !stopped && personaFor(target).binding?.agentId === binding.agentId } catch { return false } },
        ensureCurrent: async () => { administration.ensureCurrent() },
      })
    }
    return '角色状态已更新'
  }

  async function controlActivity(groupId: string, action: CharacterActivityOperation, id?: string, payload?: Record<string, unknown>): Promise<string> {
    if (!/^\d{5,12}$/.test(groupId) && !decodeSimulationAddressKey(groupId)) throw new Error('仿真会话地址无效')
    const session = await store.load(groupId), scope = boundScopeFor(groupId, session.botId)
    if (!scope) throw new Error('本群尚未绑定机器人，请等待机器人收到本群消息后再管理角色活动')
    if (action !== 'reflection-reset' && (!id || id.trim() !== id || id.length > 200)) throw new Error('缺少有效记录标识')
    const workspace = workspaceFor(scope), subscriptions = subscriptionsFor(scope), shared = sharedFor(scope)
    if (['work-delete','shared-delete','shared-approve'].includes(action)) {
      // Revoke before changing the source so an in-flight action cannot use it
      // between the source update and the shared cancellation becoming visible.
      await store.invalidateActivity(groupId)
      const live = liveStates.get(groupId)
      if (live) { administration.ensureCurrent(); live.agentHistory = [] }
    }
    if (action === 'work-archive') await workspace.archive(id!, true)
    else if (action === 'work-delete') await workspace.remove(id!)
    else if (action === 'work-restore') {
      const current = await workspace.read(id!)
      await workspace.restore(id!, Number(payload?.revision), current.revision)
    } else if (action === 'subscription-pause' || action === 'subscription-resume') await subscriptions.pause(id!, action === 'subscription-pause')
    else if (action === 'subscription-remove') await subscriptions.remove(id!)
    else if (action === 'shared-approve') await shared.approve(id!)
    else if (action === 'shared-delete') await shared.remove(id!)
    else if (action === 'reflection-reset') { reflectionSnapshotRetries.delete(groupId); await reflectionFor(scope).reset() }
    else throw new Error('未知角色活动操作')
    // Do not save the console's session snapshot here: its runtime may be a
    // separate process. The shared version clears stale history on next use.
    await revokeSharedDerived(groupId, scope)
    if (['work-delete','shared-delete','shared-approve'].includes(action)) await store.invalidateActivity(groupId)
    return '角色活动已更新'
  }

  async function getInitialPrompt(groupId: string): Promise<string> {
    return await store.getInitPrompt(groupId)
  }

  function initialPromptBinding(groupId: string): AgentBindingSnapshot | undefined {
    const target = decodeSimulationAddressKey(groupId)
    if (!target || !handlesTarget(target)) return undefined
    try { return personaFor(target).binding } catch { return undefined }
  }

  async function setInitialPrompt(groupId: string, text: string): Promise<string> {
    if (initialPromptStore) {
      const binding = initialPromptBinding(groupId)
      if (binding?.source !== 'configured') throw new Error('独立仿真初始提示词需要有效的会话绑定')
      await initialPromptStore.edit(groupId, text, binding)
    } else await store.setInitPrompt(groupId, text)
    return text.trim() ? '初始提示词已保存（下次该群会话重置后的首次唤醒生效）' : '初始提示词已清空'
  }

  async function setGroupBudget(groupId: string, cap: number): Promise<string> {
    if (!/^\d{5,12}$/.test(groupId) && !decodeSimulationAddressKey(groupId)) return '仿真会话地址无效'
    await refreshGroupState(true)
    const overrides = { ...(overridesCache || { explicitEnabled: [], disabled: [], budgetCaps: {}, turnCaps: {} }) }
    overrides.turnCaps = { ...(overrides.turnCaps || {}) }
    overrides.budgetCaps = { ...(overrides.budgetCaps || {}) }
    const value = Math.floor(Number(cap) * 100) / 100
    if (value === -1) {
      overrides.budgetCaps[groupId] = -1
      await store.saveOverrides(overrides)
      administration.ensureCurrent()
      overridesCache = overrides
      return `群 ${groupId} 每日消耗上限已设为不限`
    }
    if (Number.isFinite(value) && value > 0) {
      overrides.budgetCaps[groupId] = Math.min(10_000, value)
      await store.saveOverrides(overrides)
      administration.ensureCurrent()
      overridesCache = overrides
      return `群 ${groupId} 每日消耗上限已设为 ${overrides.budgetCaps[groupId]} 元`
    }
    delete overrides.budgetCaps[groupId]
    await store.saveOverrides(overrides)
    administration.ensureCurrent()
    overridesCache = overrides
    return `群 ${groupId} 已清除按群上限，回落到默认配置`
  }

  async function setGroupTurnsCap(groupId: string, cap: number): Promise<string> {
    if (!/^\d{5,12}$/.test(groupId) && !decodeSimulationAddressKey(groupId)) return '仿真会话地址无效'
    await refreshGroupState(true)
    const overrides = { ...(overridesCache || { explicitEnabled: [], disabled: [], budgetCaps: {}, turnCaps: {} }) }
    overrides.budgetCaps = { ...(overrides.budgetCaps || {}) }
    overrides.turnCaps = { ...(overrides.turnCaps || {}) }
    const value = Math.floor(Number(cap))
    if (value === -1) {
      overrides.turnCaps[groupId] = -1
      await store.saveOverrides(overrides)
      administration.ensureCurrent()
      overridesCache = overrides
      return `群 ${groupId} 每日回合上限已设为不限`
    }
    if (Number.isFinite(value) && value > 0) {
      overrides.turnCaps[groupId] = Math.min(10_000, value)
      await store.saveOverrides(overrides)
      administration.ensureCurrent()
      overridesCache = overrides
      return `群 ${groupId} 每日回合上限已设为 ${overrides.turnCaps[groupId]}`
    }
    delete overrides.turnCaps[groupId]
    await store.saveOverrides(overrides)
    administration.ensureCurrent()
    overridesCache = overrides
    return `群 ${groupId} 已清除按群回合上限，回落到默认配置`
  }

  async function setDefaultBudget(cny: number): Promise<string> {
    await refreshGroupState(true)
    const overrides = { ...(overridesCache || { explicitEnabled: [], disabled: [], budgetCaps: {}, turnCaps: {} }) }
    overrides.turnCaps = { ...(overrides.turnCaps || {}) }
    const value = Math.floor(Number(cny) * 100) / 100
    if (Number.isFinite(value) && value > 0) {
      overrides.budgetDefaultCny = Math.min(10_000, value)
      await store.saveOverrides(overrides)
      administration.ensureCurrent()
      overridesCache = overrides
      return `默认每日消耗上限已设为 ${overrides.budgetDefaultCny} 元`
    }
    delete overrides.budgetDefaultCny
    await store.saveOverrides(overrides)
    administration.ensureCurrent()
    overridesCache = overrides
    return '已恢复使用配置文件的默认每日消耗上限'
  }

  async function listMemories(groupId: string): Promise<string> {
    const memories = await sceneMemories(groupId)
    const due = new Set(dueMemories(memories, now()).map(m => m.id))
    const lines = memories
      .filter(m => !m.done)
      .slice(-20)
      .reverse()
      .map(m => {
        const state = m.kind === 'pendingEvent' && m.dueAt
          ? (due.has(m.id) ? '【已到期】' : `【${Math.max(0, Math.round((m.dueAt - now()) / 60000))}分钟后】`)
          : m.kind === 'impression' ? '【印象】'
            : m.kind === 'meme' ? `【梗×${m.count || 1}】`
              : '【记事】'
        return `${state}${m.content}${m.aboutUser ? `（关于 ${m.aboutUser}）` : ''}${m.origin && m.kind === 'meme' ? `（${m.origin}）` : ''} [${m.id}]`
      })
    return lines.length ? `【仿真记忆 · 本群】\n${lines.join('\n')}` : '本群还没有仿真记忆。'
  }

  async function listAffinity(groupId: string, askerId?: string): Promise<string> {
    const session = await store.load(groupId), scope = boundScopeFor(groupId, session.botId)
    const raw = scope ? await scopedStore(scope).loadAffinity(groupId) : {}
    const entries = Object.entries(raw)
      .map(([userId, value]) => {
        const entry = record(value) as Partial<SimAffinityEntry>
        return { userId, score: Math.max(0, Math.min(100, Math.floor(Number(entry.score ?? 50)))), reasons: Array.isArray(entry.reasons) ? entry.reasons.map(String) : [] }
      })
      .sort((a, b) => b.score - a.score)
    if (!entries.length) return '本群还没有好感度记录（AI 会在互动中慢慢积累）。'
    const top = entries.slice(0, 8).map(e => `${e.userId}：${e.score}（${affinityLevel(e.score)}）`).join('\n')
    const mine = askerId ? entries.find(e => e.userId === String(askerId)) : undefined
    const mineLine = mine ? `\n\n你（${askerId}）：${mine.score}（${affinityLevel(mine.score)}）${mine.reasons[0] ? `，最近：${mine.reasons[0]}` : ''}` : ''
    return `【群友好感 · 前8】\n${top}${mineLine}`
  }

  return { runAdministration: administration.run, ingest, ingestNudge, start, stop, drain, sweepOnce, invalidateConversation, enableGroup, disableGroup, setGroupReplyMode, groupStatus, resetGroup, listMemories, listAffinity, ingestPoke, handleRecall, overview, describeGroup, controlCharacter, controlActivity, getInitialPrompt, setInitialPrompt, setGroupBudget, setGroupTurnsCap, setDefaultBudget, conversationKey, isGroupActive: isSimulationGroup, isConversationActive, canInitiateGroupChat, personalGroupActivity, readPersonalWorkContext, groupTextBudget, wakeForCommitment, listPersonProfiles: () => store.listPersonProfiles(), deletePersonProfile: (userId: string) => store.deletePersonProfile(userId), deletePersonProfileField: (userId: string, field: string, value?: string) => store.deletePersonProfileField(userId, field, value),
  lifeOverview: async (groupIds?: readonly string[]) => {
    const cfg = runtimeConfig()
    const stored = await store.loadRhythm().catch(() => null)
    const rhythm = stored?.setBy === 'admin' ? { sleepFrom: stored.sleepFrom, sleepTo: stored.sleepTo, setBy: 'admin' } : { sleepFrom: cfg.rhythm.sleepFrom, sleepTo: cfg.rhythm.sleepTo }
    await refreshGroupState(true)
    const threads = (await Promise.all((groupIds ?? knownGroupsCache).map(async groupId => {
      const state = await store.load(groupId)
      const scope = boundScopeFor(groupId, state.botId)
      if (!scope) return []
      return normalizeLifeThreads(await scopedStore(scope).loadLifeThreads()).map(thread => ({ ...thread, groupId }))
    }))).flat()
    const hour = new Date(now() + 8 * 3600_000).getUTCHours()
    return { rhythm, threads, now: { hour, sleeping: isSleeping(hour, { sleepFrom: rhythm.sleepFrom, sleepTo: rhythm.sleepTo }) } }
  },
  getHealthAlerts: async () => {
      try {
        const raw = await ports.redis.get('shiloh:health:alerts')
        return raw ? JSON.parse(raw) : { alerts: [], checkedAt: 0 }
      } catch { return { alerts: [], checkedAt: 0 } }
    },
    setLifeRhythm: async (from: number, to: number, groupIds?: readonly string[]) => {
    await store.saveRhythm({ sleepFrom: from, sleepTo: to, setBy: 'admin' })
    await refreshGroupState(true)
    for (const groupId of groupIds ?? knownGroupsCache) {
      const state = await store.load(groupId)
      const scope = boundScopeFor(groupId, state.botId)
      if (!scope) continue
      await scopedStore(scope).saveRhythm({ sleepFrom: from, sleepTo: to, setBy: 'admin' })
    }
    administration.ensureCurrent()
    rhythmCache = null
    return `已设定作息 ${from}:00 - ${to}:00（页面设定）`
  } }
}
