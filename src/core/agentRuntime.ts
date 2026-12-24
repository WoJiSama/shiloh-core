import type { AgentBilibiliQualityConfig, AgentBilibiliQualityProvider } from '../contracts/agentBilibiliQuality.js'
import type { AgentBilibiliAuthService } from '../contracts/agentBilibiliAuth.js'
import { createAgentBilibiliQualityWorkflow, isAgentBilibiliQualityCommand, validateAgentBilibiliQualityConfig } from '../modules/media/infrastructure/agentBilibiliQualityWorkflow.js'
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { AgentManagementError, type AgentManagementBindings, type AgentManagementContext, type AgentManagementModules } from '../contracts/agentManagement.js'
import { createAgentProfileManagement } from '../modules/memory/infrastructure/agentProfileManagement.js'
import { createAgentTrusteeshipManagement } from '../modules/commitments/infrastructure/agentTrusteeshipManagement.js'
import { captureSynchronousGuardCheck, createSynchronousGuard } from '../modules/runtime/domain/synchronousGuard.js'
import { createAgentToolSourceGuard } from '../modules/runtime/infrastructure/agentToolSourceGuard.js'
import { createAgentTaskScheduler, type AgentScheduledWork } from '../modules/runtime/infrastructure/agentTaskScheduler.js'
import { createAgentActionExecutor } from '../modules/runtime/infrastructure/agentActionExecutor.js'
import type { AgentFileBytes, AgentFileListing, AgentFileRequest } from '../contracts/agentFiles.js'
import type { AgentFileUpload, FileDeliveryReceipt } from '../contracts/agentFileDelivery.js'
import type { AgentAudioBytes, AgentVideoBytes, SendMediaAction } from '../contracts/agentMedia.js'
import type { AgentVideoInput } from '../contracts/agentVideo.js'
import type { AgentInteraction, AgentInteractionPlan, AgentInteractionResult } from '../contracts/agentInteraction.js'
import { createAgentInteractionWorkflow, normalizeInteractionReceipt } from '../modules/tools/infrastructure/agentInteractions.js'
import { createAgentInteractionTools } from '../modules/tools/infrastructure/agentInteractionTools.js'
import { createAgentOutboundMessages } from '../modules/runtime/infrastructure/agentOutboundMessages.js'
import { canApplyGroupManagement, isAgentGroupManagement } from '../modules/tools/domain/agentGroupManagement.js'
import type { AgentMusicCard } from '../contracts/agentMusic.js'
import type { AgentAudioAttachment, AgentMusicExtractionConfig } from '../contracts/agentMusicExtraction.js'
import type { AgentMediaRelayConfig, AgentMediaRelayProvider, AgentMediaShare } from '../contracts/agentMediaRelayWorkflow.js'
import type { AgentMediaRelayPlan } from '../contracts/agentMediaRelay.js'
import type { AgentTorrentConfig, AgentTorrentProvider, SendRequesterArchiveAction } from '../contracts/agentTorrent.js'
import type { AgentMagnetSearchConfig, AgentMagnetSearchProvider } from '../contracts/agentMagnetSearch.js'
import { AGENT_MAGNET_SEARCH_HELP, parseAgentMagnetSearchCommand } from '../modules/media/domain/agentMagnetSearchCommand.js'
import { validateAgentTorrentArchive, validateAgentTorrentConfig } from '../modules/media/domain/agentTorrent.js'
import { createAgentTorrentWorkflow, type AgentTorrentWorkflowContext, type AgentTorrentSource } from '../modules/media/infrastructure/agentTorrentWorkflow.js'
import { validateAgentMediaRelayPlan } from '../modules/media/domain/agentMediaRelayPlan.js'
import { validateAgentMediaRelayConfig } from '../modules/media/domain/agentMediaRelayConfig.js'
import { validateAgentMediaShare } from '../modules/media/infrastructure/agentMediaRelayReference.js'
import { sanitizeAgentXiaohongshuShareText } from '../modules/media/infrastructure/agentXiaohongshuRelayReference.js'
import { createAgentMediaOutbox, type AgentMediaOutboxContext } from '../modules/media/infrastructure/agentMediaOutbox.js'
import type { AgentMediaOutboxRecord } from '../modules/media/infrastructure/agentMediaOutboxLedger.js'
import { validateAgentAudioAttachment } from '../modules/media/infrastructure/agentAudioAttachment.js'
import { createAgentMusicExtraction, type MusicExtractionProvider } from '../modules/media/infrastructure/agentMusicExtraction.js'
import { isPersonMemoryRedacted } from '../modules/memory/domain/personMemory.js'
import { validateAgentMusicCard } from '../modules/media/infrastructure/agentMusicCard.js'
import type { KernelToolContext } from '../contracts/agentKernel.js'
import type { AgentTool, AgentToolContext, AgentToolDeliveryGuard } from '../contracts/agentTool.js'
import type { CommitmentSourceMessage } from '../contracts/commitments.js'
import type { ConversationTopicCommitment } from '../contracts/conversationTopic.js'
import { coreCapabilityToolName, createAgentCoreCapabilities, type CoreCapabilityOrigin } from '../modules/tools/infrastructure/agentCoreCapabilities.js'
import type { AgentQqActionRunner, AgentQqActionGuard } from '../contracts/agentTool.js'
import { createAgentQqActions, type AgentQqActionsConfig } from '../modules/runtime/infrastructure/agentQqActions.js'
import { validateAgentRedPacketSnapshot } from '../modules/runtime/infrastructure/agentRedPacketValidation.js'
import { defaultSimRuntimeConfig } from '../modules/simulation/domain/simConfig.js'
import { normalizeSimToolPolicy, resolveSimToolSurface } from '../modules/simulation/domain/toolPolicy.js'
import { createAgentFeatureSwitches, type AgentFeatureSwitches } from '../modules/tools/domain/agentFeatureSwitches.js'
import { isAutonomousExtraToolAllowed } from '../modules/simulation/domain/executionActor.js'
import { validateAgentMedia } from '../modules/media/infrastructure/agentMediaBytes.js'
import { validateAgentFileUpload, normalizeFileDeliveryReceipt, agentFileUploadText } from '../modules/messaging/infrastructure/agentFileDelivery.js'
import { readAgentPublicFile } from '../modules/tools/infrastructure/agentPublicWeb.js'
import { abortableAgentWeb } from '../modules/tools/infrastructure/agentPublicWeb.js'
import { observedPublicWebRead } from '../modules/tools/infrastructure/agentWebTools.js'
import type { WebEvidenceQuestion } from '../contracts/webEvidence.js'
import { validateAgentFileBytes } from '../modules/content/infrastructure/agentFileBytes.js'
import type { AgentBindingSnapshot, ConversationAddress, PlatformAccountRef, PlatformUserRef } from '../contracts/agentBinding.js'
import type { ConversationMember, ConversationMemberSnapshot, ConversationMembersSnapshot, MessageImage, OwnTextDeliveryProof, PlatformConnectionAdapter, PlatformConversationEvent } from '../contracts/platformConnection.js'
import type { IncomingMessage, MessageActionOptions, MessageActionPort, MessageBundleItem } from '../contracts/platformMessage.js'
import type { AgentToolRegistry, AgentToolMessage, AgentToolRequest } from '../contracts/agentTool.js'
import type { DeliveryReceipt } from '../contracts/delivery.js'
import { normalizeDeliveryReceipt } from '../modules/messaging/domain/deliveryReceipt.js'
import type { TextPersonMemoryConfig } from '../contracts/textPersonMemory.js'
import type { ConversationSummaryModel, MidtermMemoryConfig, EpisodicMemoryConfig, AgentConversationMemoryCleanup,
  AgentConversationMemoryCleanupGuard, AgentConversationMemoryCleanupReceipt, AgentConversationMemoryPurgeSubject } from '../contracts/conversationMemory.js'
import type { GroupMemoryConfig, GroupMemoryModel, AgentGroupMemoryCleanup } from '../contracts/groupMemory.js'
import type { AgentSourceMemoryCleanup, AgentSourceMemoryCleanupGuard, AgentSourceMemoryPurgeSubject } from '../contracts/sourceMemoryCleanup.js'
import type { AgentSemanticMemoryConfig, AgentSemanticMemoryBackend, AgentSemanticMemoryCleanup, AgentSemanticMemoryCleanupGuard,
  AgentSemanticMemoryCleanupReceipt, AgentSemanticMemoryPurgeSubject } from '../contracts/semanticMemory.js'
import type { AgentHistoryConfig, AgentHistoryRequestSource } from '../contracts/agentHistory.js'
import { createAgentHistory } from '../modules/memory/infrastructure/agentHistory.js'
import { createAgentHistoryTool } from '../modules/tools/infrastructure/agentHistoryTool.js'
import type { AgentBindingTurn } from '../contracts/agentBinding.js'
import { createAgentTools } from '../modules/tools/infrastructure/agentTools.js'
import { createAgentMemberTools } from '../modules/tools/infrastructure/agentMemberTools.js'
import { validateMessageBundle } from '../modules/messaging/infrastructure/messageBundle.js'
import { createCommitmentRuntime } from '../modules/commitments/infrastructure/commitmentTool.js'
import type { AgentDeferredActionAuthorizationRequest, AgentDeferredActionDefinition, AgentDeferredAuthorizationCheck, AgentDeferredAuthorizationGuard } from '../contracts/agentDeferredAction.js'
import { createAgentDeferredActionPolicy, type AgentDeferredActionPolicyConfig } from '../modules/tools/infrastructure/agentDeferredActionPolicy.js'
import { createAgentDeferredActionExecutor } from '../modules/tools/infrastructure/agentDeferredActionExecutor.js'
import { createAgentDeferredActionTool } from '../modules/tools/infrastructure/agentDeferredActionTool.js'
import { createAgentDeferredPokeDefinition } from '../modules/tools/infrastructure/agentDeferredActionPoke.js'
import { createAgentDeferredActionRuntime, createAgentDeferredReminderSender } from '../modules/runtime/infrastructure/agentDeferredActionRuntime.js'
import { createTextConversation } from '../modules/conversation/infrastructure/textConversation.js'
import { createAgentSharedSpaces, sharedSpaceGroupPrefix } from '../modules/memory/infrastructure/agentSharedSpaces.js'
import { createAgentTextTrigger } from '../modules/conversation/infrastructure/agentTextTrigger.js'
import { createAgentTextTriggerModels } from '../modules/conversation/infrastructure/agentTextTriggerModels.js'
import type { AgentTextTriggerConfig } from '../contracts/agentTextTrigger.js'
import { resolveAgentTextTriggerConfig } from '../modules/conversation/infrastructure/agentTextTriggerConfig.js'
import { createGroupTextTools, groupTextVideoToolNames, isTextRegistryToolName, type GroupTextToolName } from '../modules/conversation/infrastructure/groupTextTools.js'
import { createAgentTextRegistryTools, agentTextToolPorts, type AgentTextToolPorts } from '../modules/conversation/infrastructure/agentTextRegistryTools.js'
import { createAgentTextToolSources } from '../modules/conversation/infrastructure/agentTextToolSources.js'
import { createDelegateMemoryRuntime } from '../modules/memory/infrastructure/delegateMemoryTool.js'
import { matchPersonMemoryCommand, personMemoryCommand, personMemoryCommandText, type PersonMemoryCommand } from '../modules/memory/domain/personMemoryCommands.js'
import { personMemoryAddress, revokePersonMemorySourceForAccount } from '../modules/memory/infrastructure/personMemoryContext.js'
import { createWebEvidenceMemory } from '../modules/memory/infrastructure/webEvidenceMemory.js'
import { createPersonMemoryStore } from '../modules/memory/infrastructure/personMemoryStore.js'
import { createTextPersonMemory } from '../modules/memory/infrastructure/textPersonMemory.js'
import { createConversationMemory } from '../modules/memory/infrastructure/conversationMemory.js'
import { conversationCleanupSelector } from '../modules/memory/infrastructure/conversationMemoryCleanup.js'
import { createAgentSemanticMemory, semanticMemoryFailureCode } from '../modules/memory/infrastructure/agentSemanticMemory.js'
import { createAgentCognition, cognitionCharacterReference } from '../modules/memory/infrastructure/agentCognition.js'
import { createCharacterStore } from '../modules/simulation/infrastructure/characterStore.js'
import { activeCharacterMemories } from '../modules/simulation/domain/characterState.js'
import { cognitionSourceId } from '../modules/memory/domain/cognitionState.js'
import { createCognitionStore, type CognitionRetentionSummary } from '../modules/memory/infrastructure/cognitionStore.js'
import { COGNITION_RETENTION_DAYS, type AgentCognitionConfig, type CognitionGuard, type CognitionSource } from '../contracts/agentCognition.js'
import { createGroupMemory } from '../modules/memory/infrastructure/groupMemory.js'
import { createGroupMemoryManagement } from '../modules/memory/infrastructure/groupMemoryManagement.js'
import { createGroupKnowledgeTool } from '../modules/memory/infrastructure/groupKnowledgeTool.js'
import { createPersonaSnapshot } from '../modules/conversation/infrastructure/personaSnapshot.js'
import { createAgentPersonalRuntime, type AgentPersonalSeed, type AgentPersonalSocialGrant, type PersonalPorts,
  type PersonalSocialSource, type PersonalSpaceView } from '../modules/simulation/infrastructure/agentPersonalRuntime.js'
import type { AgentQzoneOperation } from '../contracts/agentQzone.js'
import { createAgentQzoneLedger } from '../modules/runtime/infrastructure/agentQzoneLedger.js'
import { createAgentQzoneRuntime } from '../modules/runtime/infrastructure/agentQzoneRuntime.js'
import { prepareAgentQzoneText } from '../modules/tools/infrastructure/agentQzoneValidation.js'
import { createAgentGroupModeration } from '../modules/groupAdmin/infrastructure/agentGroupModeration.js'
import { createAgentGroupControl } from '../modules/groupAdmin/infrastructure/agentGroupControl.js'
import { defaultAgentGroupPolicy, type AgentGroupPolicy } from '../modules/groupAdmin/domain/agentGroupPolicy.js'
import { createAgentChatCommands, type AgentChatCommandContext } from '../modules/runtime/infrastructure/agentChatCommands.js'
import { formatAgentChatCommands, parseAgentChatCommand, type AgentChatCommand } from '../modules/runtime/domain/agentChatCommand.js'
import { createAgentStaticKnowledge } from '../modules/knowledge/infrastructure/agentStaticKnowledge.js'
import { createAgentExpressionLearning } from '../modules/memory/infrastructure/agentExpressionLearning.js'
import { resolveLogForExport } from '../modules/dice/domain/logExport.js'
import { sanitizeFinalReplyText } from '../modules/conversation/domain/replySanitizer.js'
import { createSimulationRuntime, type SimulationRuntimePorts } from '../modules/simulation/infrastructure/simulationRuntime.js'
import { dayKey } from '../modules/simulation/domain/simConfig.js'
import { simulationAddressKey } from '../modules/simulation/infrastructure/simulationAddress.js'
import {
  agentBindingIdentity, agentBindingToken, agentPersonaScopeId, conversationAddressKey, isConversationAddress, isPlatformAccount,
  isPlatformIdentifier, platformAccountKey, samePlatformNamespace, agentConversationKey,
} from '../modules/runtime/domain/agentBindings.js'
import { agentInboxQueueKey, createAgentInbox, inboxEventTarget, textConversationSeconds, type AgentInboxQueue, type AgentInboxRedis, type PrivateInbox, type TextInbox } from '../modules/runtime/infrastructure/agentInbox.js'
import { createAgentInboxDispatch } from '../modules/runtime/application/agentInboxDispatch.js'
import { agentErrorDetails, annotateAgentError, createAgentDiagnostics, type AgentDiagnostics } from '../modules/runtime/infrastructure/agentDiagnostics.js'
import type { AgentDiagnosticScope } from '../contracts/agentDiagnostics.js'
import { generateAgentFailureNotice } from '../modules/conversation/infrastructure/agentFailureNotice.js'
import type { AgentGroupLogConfig } from '../contracts/agentGroupLog.js'
import type { AgentDiceConfig } from '../contracts/agentDice.js'
import { resolveAgentDiceConfig } from '../modules/dice/domain/agentDiceCommand.js'
import { createAgentDiceLedger } from '../modules/dice/infrastructure/agentDiceLedger.js'
import { createAgentDiceWorkflow } from '../modules/dice/infrastructure/agentDiceWorkflow.js'
import { createAgentDiceState } from '../modules/dice/infrastructure/agentDiceState.js'
import { createAgentDiceBuiltin } from '../modules/dice/infrastructure/agentDiceBuiltin.js'
import { createAgentDiceRules } from '../modules/dice/infrastructure/agentDiceRules.js'
import type { AgentDiceEngineConfig, AgentDiceEngineContext } from '../modules/dice/infrastructure/agentDiceEngine.js'
import type { AgentDiceAuthorizationGrant } from '../modules/dice/infrastructure/agentDiceAuthorization.js'
import { createAgentDiceHostBridge } from '../modules/dice/infrastructure/agentDiceHostBridge.js'
import { agentDiceSourceFingerprint } from '../modules/dice/infrastructure/agentDiceSource.js'
import { createAgentGroupLogRenderer, validateAgentGroupLogArtifact } from '../modules/dice/infrastructure/agentGroupLog.js'
import { createAgentGroupLogStore, type AgentGroupLogOwner, type AgentGroupLogRow } from '../modules/dice/infrastructure/agentGroupLogStore.js'
import { createAgentGroupLogWorkflow } from '../modules/dice/infrastructure/agentGroupLogWorkflow.js'
import { parseAgentGroupLogCommand } from '../modules/dice/domain/agentGroupLogCommand.js'
import { createAgentConversationActivity } from '../modules/runtime/infrastructure/agentConversationActivity.js'
import { createAgentLocalEmojiIngress } from '../modules/emoji/infrastructure/agentLocalEmojiIngress.js'
import type { AgentLocalEmojiCleanupGuard, AgentLocalEmojiCleanupReceipt, AgentLocalEmojiRuntime } from '../contracts/agentLocalEmoji.js'
import type { AgentVideoCard, AgentVideoSearchProvider } from '../contracts/agentVideoCard.js'
import { validateAgentVideoCard } from '../modules/media/infrastructure/agentVideoCard.js'
import { createAgentVideoSearchStore } from '../modules/media/infrastructure/agentVideoSearchStore.js'
import type { AgentGroupGameContext, AgentGroupGameHandler, AgentGroupGameSendGuard } from '../contracts/agentGames.js'
import { validateAgentToolImage } from '../modules/image/infrastructure/agentToolImage.js'

type ResolvePersona = NonNullable<ReturnType<SimulationRuntimePorts['getPersona']>> & { binding: AgentBindingSnapshot; fixedPersona?: boolean }
type RuntimePorts = Pick<SimulationRuntimePorts, 'logger' | 'getSection' | 'getExecutionConfig' | 'YTapi' | 'recordTokens' | 'getTodaySpendCny' | 'reflectCharacter' | 'reviewCharacter' | 'judgeSocialPermission' | 'describeImages' | 'personProfileExtract' | 'wakeGateJudge' | 'memeExtract' | 'lifeThreadProvider' | 'isLifeThreadsCurrent' | 'collectMessageSticker' | 'isLocalEmojiCurrent' | 'now'>
type AgentToolSource = Parameters<NonNullable<AgentToolContext['isSourceAvailable']>>[0]

export const AGENT_DEFERRED_POKE_DEFINITION_ID = 'core:deferred-poke:v1'

export interface AgentRuntimeOptions extends RuntimePorts {
  diagnostics?: AgentDiagnostics
  failureNoticeFallback?: string
  storage: SimulationRuntimePorts['redis'] & AgentInboxRedis
  semanticRedis?: Parameters<typeof createAgentSemanticMemory>[0]['redis']
  adapters: readonly PlatformConnectionAdapter[]
  resolvePersona(target: ConversationAddress): ResolvePersona | undefined
  /** Optional trusted directory for scoped management; never supplied by model or browser input. */
  managementBindings?: AgentManagementBindings
  isExecutionCurrent?(): boolean
  /** Observe one pure synchronous predicate with fresh configuration fences. */
  observeExecutionCurrent?(check: () => boolean): boolean
  /** Share the host configuration observation for one synchronous tool permission check. */
  checkToolCurrent?(check: () => boolean): boolean
  /** When true, legacy background autonomy/memory/simulation loops stay dormant while Shiloh v2 AgentKernel owns runtime execution. */
  isLegacyAutonomyRetired?(): boolean
  /** Keep deterministic inbox work available when AgentKernel owns the conversation's model turns. */
  isConversationOwnedByKernel?(target: ConversationAddress, senderId?: string): boolean
  signal?: AbortSignal
  allowsText?(text: string, direction: 'incoming' | 'outgoing'): boolean
  /** Host credentials, including newly refreshed values, cannot become model-selected tool inputs. */
  allowsToolInput?(input: string): boolean
  privateChatEnabled?: boolean
  privateTextTools?: readonly string[]
  repositoryKnowledge?: import('../contracts/repositoryKnowledge.js').RepositoryKnowledgePort
  dingtalkMcp?: import('../contracts/repositoryKnowledge.js').RepositoryKnowledgePort
  sharedMemorySpaces?: Pick<Parameters<typeof createAgentSharedSpaces>[0], 'available' | 'scope'>
  useTextGroup?(target: ConversationAddress): boolean
  unifiedGroupChat?: boolean
  groupPolicy?(binding: AgentBindingSnapshot): AgentGroupPolicy
  usesEventDrivenGroupGovernance?(groupId: string): boolean
  groupControl?: {
    readonly operators?: readonly string[]
    seedSamples?(binding: AgentBindingSnapshot): readonly import('../contracts/groupAdmin.js').CorpusEntry[]
    render?(text: string, guard: { signal: AbortSignal; isCurrent(): boolean; ensureCurrent(): Promise<void> }): Promise<MessageBundleItem>
  }
  blocksSender?(user: PlatformAccountRef): boolean
  forbiddenInput?: { readonly replyText: string }
  chatCommands?: {
    readonly operators: readonly string[]
    readonly blocked: readonly string[]
    readonly accountBlocked?: ReadonlyMap<string, readonly string[]>
    readonly knowledgeSeed?: (binding: AgentBindingSnapshot) => readonly string[]
    readonly knowledgeInDialogue?: (binding: AgentBindingSnapshot) => boolean
    readonly styleLearning?: boolean
    readonly styleRoleSummary?: boolean
    readonly styleAllowed?: (binding: AgentBindingSnapshot) => boolean
    readonly diceScene?: (binding: AgentBindingSnapshot) => Readonly<{
      dice?: boolean; diceReplies?: boolean; logAi?: boolean; defaultDiceSides?: number; rule?: string; system?: string
    }> | undefined
    readonly emojiAdmin?: NonNullable<AgentLocalEmojiRuntime['admin']>
    readonly forbiddenWords?: () => readonly string[]
    readonly configuredPersonas?: () => readonly { id: string; name: string }[]
    readonly findGlossary?: (query: string) => readonly string[]
    readonly commandMarkdown?: string
    handle?(command: AgentChatCommand, context: AgentChatCommandContext): Promise<string | undefined>
  }
  personalSeeds?: readonly AgentPersonalSeed[]
  personalSocial?: readonly AgentPersonalSocialGrant[]
  codingWorker?: PersonalPorts['coding']
  runCharacterWorker?: NonNullable<import('../modules/simulation/infrastructure/simulationRuntime.js').SimulationRuntimePorts['runCharacterWorker']>
  characterWorkerAvailable?(): boolean
  personalToolAuthor?: NonNullable<PersonalPorts['publishTool']>
  personalFollowFeed?: NonNullable<PersonalPorts['followFeed']>
  migratedGroupToolNames?(target: ConversationAddress): readonly string[] | undefined
  textGroupRevision?: string
  textTrigger?: AgentTextTriggerConfig
  isTextTriggerCurrent?(): boolean
  textTriggerModel?: Parameters<typeof createAgentTextTriggerModels>[0]['model'] | undefined
  groupTextTools?(target: ConversationAddress): readonly GroupTextToolName[]
  toolRegistry?: AgentToolRegistry
  featureSwitches?: AgentFeatureSwitches
  /** Trusted group-game factories receive only Core-authorized source contexts. */
  createGroupGames?(ports: {
    authorizeBackground(input: { source: IncomingMessage; binding: AgentBindingSnapshot }, game?: AgentGroupGameHandler['id']): Promise<AgentGroupGameContext | undefined>
  }): readonly AgentGroupGameHandler[]
  /** Independent bounded collection of verified human ingress images. */
  autoCollectLocalEmoji?: boolean
  /** Optional trusted hook invoked when a user executes an explicit privacy forget/opt-out command. */
  onSubjectForgotten?(input: {
    readonly agentId: string
    readonly subjectId: string
    readonly scopeKind?: 'group' | 'private'
    readonly conversationId?: string
    readonly now: number
  }): Promise<void>
  /** Trusted privacy cleanup remains available when collection and sending are disabled. */
  localEmojiCleanup?: Pick<AgentLocalEmojiRuntime, 'revokeSource' | 'purgeSubject'>
  memorySystem?: TextPersonMemoryConfig
  midtermMemory?: MidtermMemoryConfig
  episodicMemory?: EpisodicMemoryConfig
  summarizeConversation?: ConversationSummaryModel
  groupMemory?: GroupMemoryConfig
  groupMemoryModel?: GroupMemoryModel
  /** Explicit opt-in for locally retained public-web excerpts in a conversation. */
  webEvidence?(target: ConversationAddress): boolean
  semanticMemory?: AgentSemanticMemoryConfig
  semanticMemoryBackend?: AgentSemanticMemoryBackend | undefined
  cognition?: AgentCognitionConfig
  history?: AgentHistoryConfig
  musicExtraction?: AgentMusicExtractionConfig
  groupLog?: AgentGroupLogConfig
  dice?: AgentDiceConfig
  /** Explicit independent business engine; the legacy public-expression path remains compatible. */
  diceEngine?: AgentDiceEngineConfig
  readDiceGrant?(request: { readonly binding: AgentBindingSnapshot; readonly source: IncomingMessage },
    guard: import('../modules/dice/infrastructure/agentDiceState.js').AgentDiceStateGuard): Promise<AgentDiceAuthorizationGrant | undefined>
  isDiceCurrent?(): boolean
  bilibiliQuality?: AgentBilibiliQualityConfig
  bilibiliAuthService?: AgentBilibiliAuthService
  bilibiliQualityProviderFor?(binding: AgentBindingSnapshot): AgentBilibiliQualityProvider | undefined
  isBilibiliQualityCurrent?(): boolean
  videoSearchProvider?: AgentVideoSearchProvider
  isVideoSearchCurrent?(): boolean
  interactions?: { readonly enabled: boolean }
  isInteractionsCurrent?(): boolean
  qqActions?: AgentQqActionsConfig
  isQqActionsCurrent?(): boolean
  deferredActions?: AgentDeferredActionPolicyConfig
  isDeferredActionsCurrent?(): boolean
  getDeferredActionDefinitions?(): readonly AgentDeferredActionDefinition[]
  /** Explicit trusted offline approval verification, required for migrated extra actions. */
  verifyDeferredMigration?(request: AgentDeferredActionAuthorizationRequest, guard: AgentDeferredAuthorizationGuard): Promise<AgentDeferredAuthorizationCheck>
  /** A trusted host may inject its bounded music resolver; model arguments cannot select a provider. */
  musicExtractionProvider?: MusicExtractionProvider
  /** Revokes this deterministic service when its host authorization snapshot changes. */
  isMusicExtractionCurrent?(): boolean
  mediaRelay?: AgentMediaRelayConfig
  mediaRelayProvider?: AgentMediaRelayProvider
  isMediaRelayCurrent?(): boolean
  torrentDownload?: AgentTorrentConfig
  torrentProvider?: AgentTorrentProvider
  isTorrentDownloadCurrent?(): boolean
  magnetSearch?: AgentMagnetSearchConfig
  magnetSearchProvider?: AgentMagnetSearchProvider
  isMagnetSearchCurrent?(): boolean
  /** Optional neutral card renderer. Core retains the complete text fallback. */
  renderTorrentListing?(text: string, context: import('../contracts/agentMediaRelay.js').AgentMediaResourceContext): Promise<{ readonly mime: string; readonly base64: string }>
}

function isMessageId(value: unknown): value is string {
  return isPlatformIdentifier(value) && value !== '0'
}

/** Strip ephemeral share access before persistence or model-facing source reads. */
function mediaSafeMessage(message: IncomingMessage): IncomingMessage {
  const parts = (values: IncomingMessage['parts']) => values.map(part => part.kind === 'text'
    ? { ...part, text: sanitizeAgentXiaohongshuShareText(part.text) } : part)
  return { ...message, text: sanitizeAgentXiaohongshuShareText(message.text), parts: parts(message.parts),
    ...(message.senderName === undefined ? {} : { senderName: sanitizeAgentXiaohongshuShareText(message.senderName) }),
    ...(message.quote ? { quote: { ...message.quote, parts: parts(message.quote.parts),
      ...(message.quote.authorName === undefined ? {} : { authorName: sanitizeAgentXiaohongshuShareText(message.quote.authorName) }),
      ...(message.quote.text === undefined ? {} : { text: sanitizeAgentXiaohongshuShareText(message.quote.text) }) } } : {}) }
}

function isSameBinding(candidate: AgentBindingSnapshot, expected: AgentBindingSnapshot): boolean {
  return isConversationAddress(candidate.target) && conversationAddressKey(candidate.target) === expected.id &&
    agentBindingToken(candidate) === agentBindingToken(expected)
}

function isInboundUser(value: PlatformAccountRef, adapter: PlatformConnectionAdapter): boolean {
  return isPlatformAccount(value) && samePlatformNamespace(value, adapter.account) && value.id !== adapter.botUserId
}

function quoteReference(quote: IncomingMessage['quote']): Pick<IncomingMessage, 'quote'> {
  return isMessageId(quote?.messageId) ? { quote: { messageId: quote.messageId, parts: [] } } : {}
}

function hasValidInboundEvent(event: PlatformConversationEvent, adapter: PlatformConnectionAdapter): boolean {
  if (event.kind === 'recall') return isMessageId(event.messageId)
  if (event.kind === 'membership') return event.target.kind === 'group' &&
    (event.action === 'join' || event.action === 'leave') && typeof event.invited === 'boolean' &&
    isInboundUser(event.member, adapter) && Number.isSafeInteger(event.occurredAt) && event.occurredAt > 0
  if (event.kind === 'nudge') return isInboundUser(event.sender, adapter) &&
    Number.isSafeInteger(event.occurredAt) && event.occurredAt > 0
  if (event.kind === 'red-packet') {
    try { const packet = validateAgentRedPacketSnapshot(event.packet, Date.now()); return event.target.kind === 'group' &&
      conversationAddressKey(packet.target) === conversationAddressKey(event.target) && isInboundUser(packet.source.author, adapter) }
    catch { return false }
  }
  const message = event.message
  return message.version === 1 && isMessageId(message.messageId) &&
    isInboundUser(message.sender, adapter) && Number.isSafeInteger(message.occurredAt) && message.occurredAt > 0 &&
    typeof message.text === 'string' && Array.isArray(message.parts) && Array.isArray(message.mentions) &&
    typeof message.directedToAccount === 'boolean'
}

const privacyConfirmations: Record<PersonMemoryCommand, { group: string; private: string }> = {
  forget: { group: '已清空你在本群的记忆，已删除的资料不会恢复。',
    private: '已清空此账号下当前角色对你的记忆，已删除的资料不会恢复。' },
  disable: { group: '已禁用你在本群的人物记忆。', private: '已禁用此账号下当前角色对你的记忆。' },
  enable: { group: '已启用你在本群的人物记忆权限。私聊中设置的全场景禁用仍然有效，旧资料不会恢复。',
    private: '已启用此账号下当前角色对你的记忆，旧资料不会恢复。' },
}
const privacyCommandMaxAgeMs = textConversationSeconds * 1000
const privacyCommandClockSkewMs = 60_000

export function createAgentRuntime(options: AgentRuntimeOptions) {
  const switches = createAgentFeatureSwitches(() => options.featureSwitches)
  const legacyRetired = () => options.isLegacyAutonomyRetired?.() === true
  const checkToolCurrent = (check: () => boolean): boolean => {
    const observed = () => observeCurrent(check)
    return options.checkToolCurrent ? options.checkToolCurrent(observed) : observed()
  }
  const diagnostics = options.diagnostics ?? createAgentDiagnostics({ logger: options.logger, ...(options.now ? { now: options.now } : {}) })
  // All module loggers pass this metadata-only boundary; free-form upstream
  // log strings can include credentials or temporary source content.
  options = { ...options, logger: diagnostics.logger,
    failureNoticeFallback: options.failureNoticeFallback ?? '这次服务暂时异常，暂时无法确认结果。请先核实操作状态。' }
  const torrentConfig = validateAgentTorrentConfig(options.torrentDownload)
  const qualityConfig = validateAgentBilibiliQualityConfig(options.bilibiliQuality)
  if (qualityConfig.enabled && (!options.bilibiliAuthService || typeof options.bilibiliQualityProviderFor !== 'function')) {
    throw new TypeError('启用B站高清命令必须配置 Core 授权服务与高清提供器')
  }
  options = { ...options, bilibiliQuality: qualityConfig }
  if (torrentConfig.enabled && typeof options.torrentProvider?.prepare !== 'function') throw new TypeError('启用磁链下载必须配置 Core 磁链提供器')
  if (options.magnetSearch?.enabled && typeof options.magnetSearchProvider?.search !== 'function') throw new TypeError('启用磁力搜索必须配置 Core 搜索提供器')
  const mediaRelayConfig = validateAgentMediaRelayConfig(options.mediaRelay)
  if (mediaRelayConfig.enabled && typeof options.mediaRelayProvider?.prepare !== 'function') {
    throw new TypeError('启用媒体搬运必须配置 Core 媒体提供器')
  }
  const { storage, logger, resolvePersona } = options
  let chatCommands: ReturnType<typeof createAgentChatCommands> | undefined
  const isSenderBlocked = (user: PlatformUserRef, account: PlatformAccountRef) => chatCommands ? chatCommands.isBlocked(user, account) : options.blocksSender?.(user) === true
  const allowedAuthor = (binding: AgentBindingSnapshot, id: string) => !isSenderBlocked({ ...binding.target.account, id }, binding.target.account)
  let personal: ReturnType<typeof createAgentPersonalRuntime> | undefined
  const coreCapabilities = createAgentCoreCapabilities(
    value => options.allowsToolInput?.(value) !== false && options.allowsText?.(value, 'outgoing') !== false,
    {
      onCall(name, outcome, durationMs) {
        diagnostics.emit({ stage: 'tool', operation: `cap.${name}`, outcome, durationMs })
      },
    },
  )
  if (options.groupLog !== undefined) {
    const config = options.groupLog
    if (!config || typeof config !== 'object' || Object.keys(config).some(key => !['enabled', 'maxBytes', 'masters'].includes(key)) ||
        typeof config.enabled !== 'boolean' || config.maxBytes !== undefined && (!Number.isSafeInteger(config.maxBytes) || config.maxBytes < 1024 * 1024 || config.maxBytes > 100 * 1024 * 1024) ||
        config.masters !== undefined && (!Array.isArray(config.masters) || config.masters.length > 100 || config.masters.some(user => !isPlatformAccount(user)))) {
      throw new Error('团录需要显式开关、完整文件预算和可信主人身份')
    }
  }
  if (options.history !== undefined) {
    const history = options.history
    if (!history || typeof history !== 'object' || Object.keys(history).some(key => !['enabled', 'retentionDays', 'maxMessagesPerConversation', 'timeoutMs'].includes(key)) ||
        history.enabled !== undefined && typeof history.enabled !== 'boolean' ||
        (['retentionDays', 'maxMessagesPerConversation', 'timeoutMs'] as const).some((key, i) => history[key] !== undefined &&
          (!Number.isSafeInteger(history[key]) || history[key]! < [1, 50, 100][i]! || history[key]! > [90, 2000, 30000][i]!))) {
      throw new Error('history 需要显式开关及有界的保留期、数量和读取时限')
    }
  }
  if (options.semanticMemory?.enabled === true && (!options.semanticMemoryBackend || !/^[a-f0-9]{64}$/u.test(options.semanticMemoryBackend.id))) {
    throw new Error('启用独立语义记忆需要显式后端和有效的向量空间标识')
  }
  if (options.cognition !== undefined && (!options.cognition || typeof options.cognition !== 'object' ||
      Object.keys(options.cognition).some(key => key !== 'enabled' && key !== 'retentionDays') || typeof options.cognition.enabled !== 'boolean' ||
      options.cognition.retentionDays !== undefined && (!Number.isSafeInteger(options.cognition.retentionDays) ||
        options.cognition.retentionDays < COGNITION_RETENTION_DAYS.min || options.cognition.retentionDays > COGNITION_RETENTION_DAYS.max))) {
    throw new Error('统一认知需要显式布尔开关 cognition.enabled')
  }
  const connectionIds = new Set(options.adapters.map(adapter => adapter.id))
  if (connectionIds.size !== options.adapters.length ||
      options.adapters.some(adapter => !isPlatformIdentifier(adapter.id) || !isPlatformAccount(adapter.account) ||
        !isPlatformIdentifier(adapter.botUserId))) {
    throw new Error('独立宿主连接需要有效账号和唯一连接 ID')
  }
  const adapters = new Map(options.adapters.map(adapter => [platformAccountKey(adapter.account), adapter]))
  if (adapters.size === 0 || adapters.size !== options.adapters.length) throw new Error('独立宿主需要至少一个不重复的平台账号')
  const diceConfig = resolveAgentDiceConfig(options.dice)
  const triggerConfigKey = JSON.stringify(resolveAgentTextTriggerConfig(options.textTrigger))
  const diceConfigKey = JSON.stringify(diceConfig)
  const diceEngineConfigKey = JSON.stringify(options.diceEngine ?? null)
  const diceLedger = createAgentDiceLedger(storage)
  const diceState = createAgentDiceState(storage)
  const diceRevocationBuiltin = createAgentDiceBuiltin({ ...options.diceEngine?.builtin, enabled: true })
  const diceRevocationRules = createAgentDiceRules({ packages: options.diceEngine?.rulePackages ?? [] })
  const diceRevocationCandidate = (message: IncomingMessage) => message.text.trim().split(/(?=[.。])/u)
    .some(command => diceRevocationBuiltin.isCandidate(command) || diceRevocationRules.isCandidate(command))
  async function revokeDiceSource(target: ConversationAddress, messageId: string): Promise<void> {
    const results = await Promise.allSettled([
      diceState.revokeSourceByTarget(target, messageId), diceLedger.revokeSource(target, messageId),
    ])
    const rejected = results.find(result => result.status === 'rejected')
    if (rejected?.status === 'rejected') throw rejected.reason
  }
  const inbox = createAgentInbox(storage)
  const toolLogger = logger
  const memories = createDelegateMemoryRuntime({ redis: storage, logger: toolLogger, diagnostics, loadConfig: () => ({}), ...(options.now ? { now: options.now } : {}) })
  const personMemory = createPersonMemoryStore({ redis: storage, ...(options.now ? { now: options.now } : {}) })
  const webEvidence = createWebEvidenceMemory({ redis: storage, memory: personMemory, privatePeer: privatePeerFor, isRecalled: inbox.isRecalled,
    allowsBinding: binding => webEvidenceEnabled(binding.target) && bindingIsCurrent(binding.target, agentBindingToken(binding)),
    allowsText: text => options.allowsToolInput?.(text) !== false && options.allowsText?.(text, 'outgoing') !== false,
    ...(options.now ? { now: options.now } : {}),
  })
  const pendingSends = new Map<string, Set<() => void>>()
  const controlPendingSends = new WeakSet<() => void>()
  const controlDelivery = new AsyncLocalStorage<boolean>()
  const pendingTools = new Map<string, Set<() => void>>()
  const memoryTurns = new Map<string, Map<() => void, { agentId: string; targetKey: string; requiresAI: boolean }>>()
  const activity = createAgentConversationActivity()
  const groupLogs = createAgentGroupLogStore(storage, { defaultAi(owner) {
    const binding = options.managementBindings?.resolve(owner.target)
    return !!binding && owner.agentId === binding.agentId && options.chatCommands?.diceScene?.(binding)?.logAi === true
  } })
  const groupLogEnabled = options.groupLog?.enabled === true
  const groupLogCurrent = (target: ConversationAddress) => groupLogEnabled && switches.feature('groupLog', target)
  const recoveredAccounts = new Set<string>()
  const recoveringAccounts = new Map<string, Promise<void>>()
  const activityStates = new Map<string, { target: ConversationAddress; allowed: boolean }>()
  const silenceReservations = new Map<string, { target: ConversationAddress; messages: Set<string>; admitting: Set<string> }>()
  const admissions = new Map<string, Promise<void>>()
  const pendingAdmissions = new Set<Promise<void>>()
  const automaticQqWork = new Map<string, Promise<void>>()
  const controlActions = new WeakSet<object>()
  const privacyAdmissions = new Map<string, number>()
  const privacyBacklog = new Set<string>()
  const privacyWaiters = new Map<string, { promise: Promise<void>; resolve: () => void }>()
  let stopping = false
  const toolCancellation = new AbortController()

  function adapterFor(target: ConversationAddress) { return adapters.get(platformAccountKey(target.account)) }
  function privatePeerFor(target: ConversationAddress, adapter = adapterFor(target)): string | undefined {
    if (target.kind !== 'private' || !adapter?.isReady()) return undefined
    try {
      const peer = adapter.resolvePrivatePeer ? adapter.resolvePrivatePeer(target) : { ...target.account, id: target.id }
      if (!peer || !samePlatformNamespace(target.account, peer) || peer.id === adapter.botUserId || !isPlatformIdentifier(peer.id)) return undefined
      return peer.id
    } catch { return undefined }
  }
  function isRunning(): boolean {
    return !stopping && !options.signal?.aborted && options.isExecutionCurrent?.() !== false
  }
  function observeCurrent(check: () => boolean): boolean {
    return options.observeExecutionCurrent ? options.observeExecutionCurrent(check) === true : check()
  }
  function sourceCleanupGuard(isAuthorized: () => boolean = () => true,
    ensureAuthorized?: () => void | Promise<void>, parentSignal?: AbortSignal): AgentSemanticMemoryCleanupGuard {
    const signal = AbortSignal.any([toolCancellation.signal, ...(options.signal ? [options.signal] : []), ...(parentSignal ? [parentSignal] : [])])
    const guard: AgentSemanticMemoryCleanupGuard = {
      signal,
      isCurrent() { try { return observeCurrent(() => !signal.aborted && isRunning() && isAuthorized()) } catch { return false } },
      async ensureCurrent() {
        if (!guard.isCurrent()) throw new Error('来源清理权限已失效')
        await ensureAuthorized?.()
        if (!guard.isCurrent()) throw new Error('来源清理权限已失效')
      },
    }
    return guard
  }
  async function completeLocalEmojiCleanup(operation: (guard: AgentLocalEmojiCleanupGuard) => Promise<AgentLocalEmojiCleanupReceipt>,
    guard = sourceCleanupGuard()): Promise<AgentLocalEmojiCleanupReceipt> {
    await guard.ensureCurrent()
    const receipt = await operation(guard)
    await guard.ensureCurrent()
    if (receipt.usage !== 'blocked' || receipt.cleanup !== 'completed' && receipt.cleanup !== 'unsupported') throw new Error('本地表情清理尚未完成')
    return receipt
  }
  async function completeSemanticMemoryCleanup(input: AgentSemanticMemoryPurgeSubject,
    guard = sourceCleanupGuard()): Promise<AgentSemanticMemoryCleanupReceipt> {
    const receipt = await semanticMemoryCleanup.purgeSubject(input, guard)
    if (receipt.usage !== 'blocked' || receipt.cleanup !== 'completed') throw new Error('语义记忆清理尚未完成')
    return receipt
  }
  async function completeConversationMemoryCleanup(input: AgentConversationMemoryPurgeSubject,
    guard = sourceCleanupGuard()): Promise<AgentConversationMemoryCleanupReceipt> {
    const receipt = await conversationMemoryCleanup.purgeSubject(input, guard)
    if (receipt.usage !== 'blocked' || receipt.cleanup !== 'completed') throw new Error('会话记忆清理尚未完成')
    return receipt
  }
  async function completeSourceMemoryCleanup(input: AgentSourceMemoryPurgeSubject, guard = sourceCleanupGuard()) {
    const receipt = await sourceMemoryCleanup.purgeSubject(input, guard)
    if (receipt.usage !== 'blocked' || receipt.partitions.some(partition => partition.cleanup !== 'completed')) throw new Error('来源记忆清理尚未完成')
    return receipt
  }
  async function completeGroupMemoryCleanup(input: AgentSourceMemoryPurgeSubject, guard = sourceCleanupGuard()) {
    const receipt = await groupMemoryCleanup.purgeSubject(input, guard)
    if (receipt.usage !== 'blocked' || receipt.cleanup !== 'completed') throw new Error('群记忆清理尚未完成')
    return receipt
  }
  function conversationEnabled(target: ConversationAddress): boolean {
    if (options.unifiedGroupChat && target.kind === 'group') return true
    return (target.kind !== 'private' || options.privateChatEnabled === true) &&
      (options.isConversationOwnedByKernel?.(target) === true || options.getSection().enabled !== false)
  }
  function diceCurrent(target: ConversationAddress): boolean {
    try {
      const binding = chatCommands && bindingFor(target)?.binding
      return switches.feature('dice', target) && isRunning() && (diceConfig.enabled || options.diceEngine?.enabled === true) &&
        (!binding || chatCommands?.state(binding).dice !== false && chatCommands?.state(binding).diceReplies !== false) && options.isDiceCurrent?.() !== false &&
        JSON.stringify(resolveAgentDiceConfig(options.dice)) === diceConfigKey && JSON.stringify(options.diceEngine ?? null) === diceEngineConfigKey
    }
    catch { return false }
  }
  function allowsConversationAI(target: ConversationAddress): boolean {
    const binding = bindingFor(target)?.binding
    return activityRecovered(target.account) && activity.allows(target) && (!binding || !gameHandlers.some(handler =>
      switches.feature(handler.id, target) && handler.isActive?.(binding)))
  }
  function webEvidenceEnabled(target: ConversationAddress): boolean {
    if (!options.webEvidence) return false
    try {
      return checkToolCurrent(() => {
        const adapter = adapterFor(target)
        if (!isRunning() || !options.webEvidence!(target) || !conversationEnabled(target) || !allowsConversationAI(target) ||
            adapter?.isReady() !== true || privacyBlocked(platformAccountKey(target.account)) ||
            !switches.tool('webParserTool', target) || !options.toolRegistry?.builtIn?.some(tool => tool.name === 'webParserTool')) return false
        const text = textInboxFor(target), groupId = target.kind === 'group' ? target.id : '', config = defaultSimRuntimeConfig(options.getSection())
        if (text && (!(target.kind === 'private' ? options.privateTextTools : options.groupTextTools?.(target))?.includes('webParserTool') ||
            !adapter.readMessage || config.toolPolicy.denyTools.includes('webParserTool') || config.toolPolicy.groups[groupId]?.includes('webParserTool'))) return false
        return resolveSimToolSurface({ policy: config.toolPolicy, builtInNames: ['webParserTool'], extraTools: config.extraTools, groupId }).includes('webParserTool')
      })
    } catch { return false }
  }
  async function observeWebRead(...[result, context, turn]: Parameters<NonNullable<Parameters<typeof createAgentTools>[1]['observeWebRead']>>) {
    const read = observedPublicWebRead(result), { actor, request, binding } = context
    if (!read || actor.kind !== 'user' || !actor.user || !request?.occurredAt || !webEvidenceEnabled(binding.target)) return
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(500)])
    const isCurrent = () => !signal.aborted && context.isCurrent()
    try {
      await abortableAgentWeb(webEvidence.observe(binding, { messageId: request.messageId, authorId: actor.user.id, at: request.occurredAt,
        text: request.text }, read, turn, isCurrent), signal)
    } catch { diagnostics.emit({ stage: 'memory', operation: 'public_web_evidence_write', outcome: 'failed', code: 'web_evidence_unavailable' }) }
  }
  async function readWebEvidence(binding: AgentBindingSnapshot, question: WebEvidenceQuestion, current: () => boolean, signal?: AbortSignal) {
    if (!webEvidenceEnabled(binding.target) || !current()) return
    const deadline = AbortSignal.any([AbortSignal.timeout(350), ...(signal ? [signal] : [])])
    try {
      const hit = await abortableAgentWeb(webEvidence.recall(binding, question, () => !signal?.aborted && current(), deadline), deadline)
      if (hit) diagnostics.emit({ stage: 'memory', operation: 'public_web_evidence_read', outcome: 'succeeded', code: 'web_evidence_hit' })
      return hit
    }
    catch { diagnostics.emit({ stage: 'memory', operation: 'public_web_evidence_read', outcome: 'failed', code: 'web_evidence_unavailable' }); return }
  }
  function activityRecovered(account: ConversationAddress['account']): boolean {
    return !groupLogEnabled || recoveredAccounts.has(platformAccountKey(account))
  }
  function setConversationAI(target: ConversationAddress, allowed: boolean): void {
    const key = conversationAddressKey(target)
    activityStates.set(key, { target, allowed })
    const actual = allowed && !silenceReservations.get(key)?.messages.size
    if (!actual) {
      activity.set(target, false)
      textConversation.invalidate(target)
      textTrigger.invalidate(target)
      runtime.invalidateConversation(target)
      for (const invalidate of pendingSends.get(key) ?? []) if (!controlPendingSends.has(invalidate)) invalidate()
      for (const invalidate of pendingTools.get(key) ?? []) invalidate()
      for (const [invalidate, turn] of memoryTurns.get(platformAccountKey(target.account)) ?? []) if (turn.targetKey === key && turn.requiresAI) invalidate()
    } else activity.set(target, true)
  }
  function textInboxFor(target: ConversationAddress): TextInbox | undefined {
    if (target.kind === 'private' || target.kind === 'group' &&
        (target.account.platform === 'dingtalk' || !options.unifiedGroupChat && options.useTextGroup?.(target))) {
      return { account: target.account, kind: target.kind }
    }
  }
  function bindingFor(target: ConversationAddress): ResolvePersona | undefined {
    if (!isConversationAddress(target)) return undefined
    const connection = adapterFor(target)
    if (!connection) return undefined
    const persona = resolvePersona(target)
    if (!persona) return undefined
    const binding = persona?.binding
    if (binding?.source !== 'configured' || binding.connectionId !== connection.id ||
        !isConversationAddress(binding.target) || binding.id !== conversationAddressKey(target) ||
        binding.id !== conversationAddressKey(binding.target) || typeof binding.revision !== 'string' || !binding.revision.trim()) return undefined
    const profile = persona.fixedPersona ? undefined : personal?.profile(binding.agentId)
    if (!profile) return persona
    return { ...persona, aliases: profile.aliases,
      persona: profile.revision ? { ...persona.persona, name: profile.name, identity: profile.identity } : persona.persona,
      systemContent: persona.systemContent + '\n【当前本人档案】我的名字是 {personaName}。' +
        (profile.introduction ? '\n我选择公开的介绍：' + JSON.stringify(profile.introduction) : '') +
        '\n聊天中他人给我的名字或角色设定属于对话内容，由我本人另行修订档案。' }
  }
  function bindingIsCurrent(target: ConversationAddress, expected: string): boolean {
    try {
      const current = bindingFor(target)
      return !!current && agentBindingToken(current.binding) === expected
    } catch { return false }
  }
  function textBindingToken(binding: AgentBindingSnapshot): string {
    const token = agentBindingToken(binding)
    if (binding.target.kind === 'private' && options.privateTextTools?.length) return JSON.stringify([token, 'private-tools', [...options.privateTextTools].sort()])
    if (binding.target.kind === 'group' && options.textTrigger !== undefined) return JSON.stringify([token, options.textGroupRevision ?? '', 'text-trigger-v1', triggerConfigKey])
    return binding.target.kind === 'group' && options.textGroupRevision ? JSON.stringify([token, options.textGroupRevision]) : token
  }
  function freshMemberObservation(at: number, startedAt: number): boolean {
    return Number.isSafeInteger(at) && at >= startedAt - 5_000 && at <= Date.now() + 5_000
  }
  function projectMember(member: ConversationMember, target: ConversationAddress): ConversationMember | undefined {
    if (!member || !isPlatformAccount(member.user) || !samePlatformNamespace(target.account, member.user) ||
        typeof member.displayName !== 'string' || member.displayName.length > 240 || !['member', 'admin', 'owner', 'unknown'].includes(member.role)) return undefined
    const profile = member.profile
    if (profile !== undefined) {
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return undefined
      for (const [name, value] of Object.entries(profile)) {
        if (['nickname', 'conversationName', 'title', 'level', 'region'].includes(name)) {
          if (typeof value !== 'string' || value.length > 240 || /[\u0000-\u001f\u007f]/u.test(value)) return undefined
        } else if (['joinedAt', 'lastSpokeAt', 'mutedUntil'].includes(name)) {
          if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || !Number.isFinite(new Date(value).getTime())) return undefined
        } else if (name === 'age') {
          if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 150) return undefined
        } else if (name !== 'gender' || typeof value !== 'string' || !['male', 'female', 'unknown'].includes(value)) return undefined
      }
    }
    return { user: { platform: member.user.platform, namespace: member.user.namespace, id: member.user.id },
      displayName: member.displayName, role: member.role, ...(profile ? { profile: structuredClone(profile) } : {}) }
  }
  async function readGroupMembers(target: ConversationAddress, signal: AbortSignal, guard: () => boolean): Promise<ConversationMembersSnapshot | undefined> {
    const adapter = adapterFor(target), startedAt = Date.now()
    const isCurrent = () => isRunning() && !signal.aborted && guard() && adapterFor(target) === adapter && adapter?.isReady() === true
    if (target.kind !== 'group' || !isCurrent() || !adapter?.listConversationMembers) return undefined
    const result = await adapter.listConversationMembers(target, { signal, isCurrent })
    if (!result || !isCurrent() || result.complete !== true || !isConversationAddress(result.target) ||
        conversationAddressKey(result.target) !== conversationAddressKey(target) || !freshMemberObservation(result.observedAt, startedAt) ||
        !Array.isArray(result.members) || result.members.length > 5000 ||
        result.members.some(member => !projectMember(member, target)) ||
        new Set(result.members.map(member => member.user.id)).size !== result.members.length) return undefined
    return { target: structuredClone(target), observedAt: result.observedAt, complete: true, members: result.members.map(member => {
      const projected = projectMember(member, target)!
      return { user: projected.user, displayName: projected.displayName, role: projected.role,
        ...(projected.profile ? { profile: { ...(projected.profile.nickname ? { nickname: projected.profile.nickname } : {}),
          ...(projected.profile.conversationName ? { conversationName: projected.profile.conversationName } : {}) } } : {}) }
    }) }
  }
  async function readGroupMember(target: ConversationAddress, userId: string, signal: AbortSignal, guard: () => boolean): Promise<ConversationMemberSnapshot | undefined> {
    const adapter = adapterFor(target), startedAt = Date.now()
    const isCurrent = () => isRunning() && !signal.aborted && guard() && adapterFor(target) === adapter && adapter?.isReady() === true
    if (target.kind !== 'group' || !isCurrent() || !adapter?.readConversationMember) return undefined
    const result = await adapter.readConversationMember(target, { ...target.account, id: userId }, { signal, isCurrent })
    if (!result || !isCurrent() || !isConversationAddress(result.target) || conversationAddressKey(result.target) !== conversationAddressKey(target) ||
        !projectMember(result.member, target) || result.member.user.id !== userId || !freshMemberObservation(result.observedAt, startedAt)) return undefined
    return { target: structuredClone(target), observedAt: result.observedAt, member: projectMember(result.member, target)! }
  }
  function privacyBlocked(key: string): boolean { return privacyBacklog.has(key) || privacyAdmissions.has(key) }
  function wakeMemoryTurns(key: string) {
    if (privacyBlocked(key)) return
    privacyWaiters.get(key)?.resolve()
    privacyWaiters.delete(key)
  }
  function setPrivacyBacklog(key: string, pending: boolean) {
    if (pending) privacyBacklog.add(key)
    else privacyBacklog.delete(key)
    wakeMemoryTurns(key)
  }
  function beginPrivacyAdmission(binding: AgentBindingSnapshot) {
    const key = platformAccountKey(binding.target.account)
    privacyAdmissions.set(key, (privacyAdmissions.get(key) ?? 0) + 1)
    // Shared teaching can originate from another Agent in this account.
    for (const invalidate of memoryTurns.get(key)?.keys() ?? []) invalidate()
    adapterFor(binding.target)?.invalidateRedPacketSources?.()
    groupLogWorkflow.invalidateAccount(binding.target.account)
    bilibiliQuality?.invalidateAccount(binding.target.account)
    return () => {
      const remaining = (privacyAdmissions.get(key) ?? 1) - 1
      if (remaining > 0) privacyAdmissions.set(key, remaining)
      else privacyAdmissions.delete(key)
      wakeMemoryTurns(key)
    }
  }
  async function beginMemoryTurn(binding: AgentBindingSnapshot, requiresAI = true) {
    const key = platformAccountKey(binding.target.account)
    while (isRunning() && privacyBlocked(key)) {
      let waiter = privacyWaiters.get(key)
      if (!waiter) {
        let resolve!: () => void
        const promise = new Promise<void>(done => { resolve = done })
        waiter = { promise, resolve }
        privacyWaiters.set(key, waiter)
      }
      await waiter.promise
    }
    return captureMemoryTurn(binding, requiresAI)
  }
  function captureMemoryTurn(binding: AgentBindingSnapshot, requiresAI = true) {
    const key = platformAccountKey(binding.target.account)
    const controller = new AbortController()
    const aiTurn = requiresAI ? activity.capture(binding.target) : undefined
    const invalidate = () => controller.abort(new Error('人物记忆权限已改变'))
    const active = memoryTurns.get(key) ?? new Map<() => void, { agentId: string; targetKey: string; requiresAI: boolean }>()
    active.set(invalidate, { agentId: binding.agentId, targetKey: conversationAddressKey(binding.target), requiresAI })
    memoryTurns.set(key, active)
    return {
      isCurrent: () => observeCurrent(() => isRunning() && !privacyBlocked(key) &&
        (!requiresAI || allowsConversationAI(binding.target) && aiTurn?.isCurrent() === true) && !controller.signal.aborted),
      signal: AbortSignal.any([controller.signal, ...(aiTurn ? [aiTurn.signal] : [])]),
      release() {
        aiTurn?.release()
        active.delete(invalidate)
        if (!active.size && memoryTurns.get(key) === active) memoryTurns.delete(key)
      },
    }
  }
  function guardPendingSend(targetKey: string, check: () => boolean, requiresAI = controlDelivery.getStore() !== true, onInvalidate?: () => void) {
    let current = true
    const invalidate = () => {
      current = false
      onInvalidate?.()
    }
    if (!requiresAI) controlPendingSends.add(invalidate)
    const waiting = pendingSends.get(targetKey) ?? new Set<() => void>()
    waiting.add(invalidate)
    pendingSends.set(targetKey, waiting)
    return {
      isCurrent() {
        if (current) {
          current = false
          try { current = check() } catch { /* The pending send has lost its authorization. */ }
        }
        return current
      },
      release() {
        waiting.delete(invalidate)
        if (!waiting.size && pendingSends.get(targetKey) === waiting) pendingSends.delete(targetKey)
      },
    }
  }

  const outboundMessages = createAgentOutboundMessages(storage)
  const actionExecutor = createAgentActionExecutor(isRunning)
  const rawMessageActions: MessageActionPort = {
    async interact(action, guard) {
      const target = action.target, live = isConversationAddress(target) && bindingFor(target), adapter = isConversationAddress(target) && adapterFor(target)
      if (!interactionsCurrent() || !live || !adapter || !adapter.actions.interact || !isSameBinding(action.binding, live.binding) ||
          target.kind === 'private' && (!privatePeerFor(target, adapter) ||
            action.interaction.kind !== 'profile-like' && action.interaction.kind !== 'message-recall' ||
            action.interaction.kind === 'profile-like' && action.interaction.user.id !== privatePeerFor(target, adapter))) {
        return { state: 'failed', code: 'interaction_unavailable' }
      }
      const expected = agentBindingToken(live.binding)
      const pending = guardPendingSend(conversationAddressKey(target), () => isRunning() && interactionsCurrent() && adapter.isReady() &&
        adapterFor(target) === adapter && !guard?.signal?.aborted && guard?.isCurrent?.() !== false && conversationEnabled(target) && bindingIsCurrent(target, expected))
      try {
        if (!pending.isCurrent()) return { state: 'failed', code: 'binding_changed' }
        return normalizeInteractionReceipt(await adapter.actions.interact(action, { isCurrent: pending.isCurrent,
          ...(guard?.signal ? { signal: guard.signal } : {}), ...(guard?.ensureCurrent ? { ensureCurrent: guard.ensureCurrent } : {}) }))
      } catch { return { state: 'unknown' } }
      finally { pending.release() }
    },
    async sendRequesterBilibiliAuth(action, guard) {
      const target = action.source?.target
      if (action.version !== 1 || action.kind !== 'bilibili-auth.notify' || !isConversationAddress(target) || !bilibiliQualityCurrent(target) ||
          !['private', 'group'].includes(target.kind)) return { state: 'failed', code: 'invalid_bilibili_auth_notice' }
      const live = bindingFor(target), adapter = adapterFor(target)
      if (!live || !adapter?.actions.sendRequesterBilibiliAuth || !isSameBinding(action.binding, live.binding)) return { state: 'failed', code: 'bilibili_auth_unavailable' }
      if (action.content.kind === 'text' && options.allowsText?.(action.content.text, 'outgoing') === false) return { state: 'failed', code: 'forbidden_text' }
      const token = agentBindingToken(live.binding)
      const pending = guardPendingSend(conversationAddressKey(target), () => bilibiliQualityCurrent(target) && adapter.isReady() && adapterFor(target) === adapter &&
        !guard?.signal?.aborted && guard?.isCurrent?.() === true && conversationEnabled(target) && bindingIsCurrent(target, token))
      try {
        if (!pending.isCurrent()) return { state: 'failed', code: 'binding_changed' }
        return normalizeDeliveryReceipt(await adapter.actions.sendRequesterBilibiliAuth(action, { isCurrent: pending.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}) }))
      } catch { return { state: 'unknown' } }
      finally { pending.release() }
    },
    async sendDicePrivate(request, guard) {
      const target = request.binding?.target, adapter = isConversationAddress(target) ? adapterFor(target) : undefined
      const live = isConversationAddress(target) ? bindingFor(target)?.binding : undefined
      if (!controlActions.has(request) || !diceCurrent(target) || !live || target.kind !== 'group' || !adapter?.actions.sendDicePrivate ||
          !isSameBinding(live, request.binding) || !isSameBinding(live, request.origin.binding) ||
          options.allowsText?.(request.text, 'outgoing') === false || options.allowsToolInput?.(request.text) === false) {
        return { state: 'failed', code: 'dice_private_unavailable' }
      }
      const token = agentBindingToken(live)
      const pending = guardPendingSend(conversationAddressKey(target), () => diceCurrent(target) && adapterFor(target) === adapter && adapter.isReady() &&
        !guard.signal.aborted && guard.isCurrent() && conversationEnabled(target) && bindingIsCurrent(target, token))
      const ensureCurrent = async () => {
        if (!pending.isCurrent()) throw new Error('骰子私聊来源已失效')
        await guard.ensureCurrent()
        if (!pending.isCurrent()) throw new Error('骰子私聊来源已失效')
      }
      try {
        await ensureCurrent()
        return normalizeDeliveryReceipt(await adapter.actions.sendDicePrivate(request, {
          signal: guard.signal, isCurrent: pending.isCurrent, ensureCurrent,
        }))
      } catch { return { state: 'unknown' } }
      finally { pending.release() }
    },
    async sendGamePrivate(request, guard) {
      const target = request.binding?.target, adapter = isConversationAddress(target) ? adapterFor(target) : undefined
      const live = isConversationAddress(target) ? bindingFor(target)?.binding : undefined
      if (!controlActions.has(request) || !live || target.kind !== 'group' || !adapter?.actions.sendGamePrivate ||
          !isSameBinding(live, request.binding) || !isSameBinding(live, request.origin.binding) ||
          options.allowsText?.(request.text, 'outgoing') === false || options.allowsToolInput?.(request.text) === false) return { state: 'failed', code: 'game_private_unavailable' }
      const pending = guardPendingSend(conversationAddressKey(target), () => isRunning() && adapterFor(target) === adapter && adapter.isReady() &&
        !guard.signal.aborted && guard.isCurrent() && bindingIsCurrent(target, agentBindingToken(live)))
      const ensureCurrent = async () => {
        if (!pending.isCurrent()) throw new Error('游戏私发来源已失效')
        await guard.ensureCurrent()
        if (!pending.isCurrent()) throw new Error('游戏私发来源已失效')
      }
      try {
        await ensureCurrent()
        return normalizeDeliveryReceipt(await adapter.actions.sendGamePrivate(request, { signal: guard.signal, isCurrent: pending.isCurrent, ensureCurrent }))
      } catch { return { state: 'unknown' } }
      finally { pending.release() }
    },
    async sendVideoCard(action, guard) {
      const target = action.target
      if (action.version !== 1 || action.kind !== 'video-card.send' || !isConversationAddress(target) || target.kind !== 'group') return { state: 'failed', code: 'invalid_video_card' }
      let card: Readonly<AgentVideoCard>
      try { card = validateAgentVideoCard(action.card, text => options.allowsText?.(text, 'outgoing') !== false) }
      catch { return { state: 'failed', code: 'invalid_video_card' } }
      const adapter = adapterFor(target), live = bindingFor(target)
      if (!adapter?.actions.sendVideoCard || !live || !isSameBinding(action.binding, live.binding)) return { state: 'failed', code: 'video_card_unavailable' }
      const binding = live.binding, expected = agentBindingToken(binding)
      const send = guardPendingSend(conversationAddressKey(target), () => isRunning() && conversationEnabled(target) && adapter.isReady() &&
        adapterFor(target) === adapter && !guard?.signal?.aborted && guard?.isCurrent?.() !== false && bindingIsCurrent(target, expected))
      try {
        if (!send.isCurrent()) return { state: 'failed', code: 'binding_changed' }
        try { return normalizeDeliveryReceipt(await adapter.actions.sendVideoCard({ version: 1, kind: 'video-card.send', target: binding.target, binding, card },
          { isCurrent: send.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}), ...(guard?.ensureCurrent ? { ensureCurrent: guard.ensureCurrent } : {}) })) }
        catch { return { state: 'unknown' } }
      } finally { send.release() }
    },
    async sendGroupLog(action, guard) {
      const target = action.target
      if (action.version !== 1 || action.kind !== 'group-log.upload' || !isConversationAddress(target) || target.kind !== 'group' || !groupLogCurrent(target)) return { state: 'failed', code: 'invalid_group_log' }
      let log: ReturnType<typeof validateAgentGroupLogArtifact>
      try { log = validateAgentGroupLogArtifact(action.log) } catch { return { state: 'failed', code: 'invalid_group_log' } }
      const adapter = adapterFor(target), live = bindingFor(target), source = action.source
      if (!adapter?.readMessage || !adapter.actions.sendGroupLog || !live || !isSameBinding(action.binding, live.binding) ||
          !isMessageId(source?.messageId) || !isPlatformAccount(source?.sender) || !samePlatformNamespace(source.sender, target.account) ||
          !Number.isSafeInteger(source.occurredAt) || source.occurredAt <= 0 || !/^[a-f\d]{64}$/u.test(source.textSha256)) return { state: 'failed', code: 'group_log_unavailable' }
      const binding = live.binding, token = agentBindingToken(binding)
      const send = guardPendingSend(conversationAddressKey(target), () => isRunning() && groupLogCurrent(target) && adapter.isReady() &&
        adapterFor(target) === adapter && !guard?.signal?.aborted && guard?.isCurrent?.() !== false && bindingIsCurrent(target, token))
      try {
        if (!send.isCurrent() || !await inbox.canReply(target, source.messageId)) return { state: 'failed', code: 'source_unavailable' }
        const observed = await adapter.readMessage(target, source.messageId, { isCurrent: send.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}) })
        if (!observed || !sameTorrentSource(observed, target, source) || createHash('sha256').update(observed.text).digest('hex') !== source.textSha256 ||
            !send.isCurrent() || options.allowsText?.(log.name, 'outgoing') === false) return { state: 'failed', code: 'source_unavailable' }
        try { return normalizeFileDeliveryReceipt(await adapter.actions.sendGroupLog({ ...action, target: binding.target, binding, log },
          { isCurrent: send.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}) })) }
        catch { return { state: 'unknown' } }
      } finally { send.release() }
    },
    async sendRequesterArchive(action, guard) {
      const { target } = action
      if (action.version !== 1 || action.kind !== 'requester-archive.upload' || !isConversationAddress(target) || target.kind !== 'group') return { state: 'failed', code: 'invalid_requester_archive' }
      let archive: ReturnType<typeof validateAgentTorrentArchive>, source: SendRequesterArchiveAction['source']
      try {
        for (const [value, keys] of [[action, ['version', 'kind', 'target', 'binding', 'source', 'archive']],
          [action.source, ['messageId', 'sender', 'occurredAt', 'textSha256']]] as const) {
          if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
            Reflect.ownKeys(value).some(key => typeof key !== 'string' || !keys.includes(key as never) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'))) throw new Error('invalid')
        }
        archive = validateAgentTorrentArchive(action.archive)
        const original = action.source
        if (!isMessageId(original.messageId) || typeof original.textSha256 !== 'string' || !/^[a-f\d]{64}$/u.test(original.textSha256) ||
          !isPlatformAccount(original.sender) || !samePlatformNamespace(original.sender, target.account) ||
          !Number.isSafeInteger(original.occurredAt) || original.occurredAt <= 0 || [...adapters.values()].some(adapter =>
            samePlatformNamespace(adapter.account, original.sender) && [adapter.account.id, adapter.botUserId].includes(original.sender.id))) throw new Error('invalid')
        source = Object.freeze({ messageId: original.messageId, sender: Object.freeze({ ...original.sender }), occurredAt: original.occurredAt, textSha256: original.textSha256 })
        if (sanitizeFinalReplyText(archive.name) !== archive.name || options.allowsText?.(archive.name, 'outgoing') === false) throw new Error('invalid')
      } catch { return { state: 'failed', code: 'invalid_requester_archive' } }
      const adapter = adapterFor(target), live = bindingFor(target)
      if (!torrentCurrent() || !adapter?.readMessage || !adapter.actions.sendRequesterArchive || !live || !conversationEnabled(target)) return { state: 'failed', code: 'requester_archive_unavailable' }
      const binding = live.binding
      if (!isSameBinding(action.binding, binding)) return { state: 'failed', code: 'binding_changed' }
      const expected = agentBindingToken(binding), key = conversationAddressKey(target)
      const send = guardPendingSend(key, () => !guard?.signal?.aborted && torrentCurrent() && adapter.isReady() && adapterFor(target) === adapter &&
        conversationEnabled(target) && guard?.isCurrent?.() !== false && bindingIsCurrent(target, expected) && options.allowsText?.(archive.name, 'outgoing') !== false)
      try {
        if (!send.isCurrent() || !await inbox.canReply(target, source.messageId)) return { state: 'failed', code: 'source_unavailable' }
        const observed = await adapter.readMessage(target, source.messageId, { isCurrent: send.isCurrent })
        if (!observed || !sameTorrentSource(observed, target, source) || createHash('sha256').update(observed.text).digest('hex') !== source.textSha256 ||
          !send.isCurrent() || !await torrentSourceAllowed(observed, binding) || !send.isCurrent()) return { state: 'failed', code: 'source_unavailable' }
        try { return normalizeFileDeliveryReceipt(await adapter.actions.sendRequesterArchive({ version: 1, kind: 'requester-archive.upload', target: binding.target, binding, source, archive },
          { isCurrent: send.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}) })) }
        catch { return { state: 'unknown' } }
      } finally { send.release() }
    },
    async sendMediaRelay(action, guard) {
      const { target } = action
      if (action.version !== 1 || action.kind !== 'media-relay.send' || !isConversationAddress(target) ||
          action.mode !== 'forward' && action.mode !== 'direct-video') return { state: 'failed', code: 'invalid_media_relay' }
      const allowsText = (text: string) => sanitizeFinalReplyText(text) === text && options.allowsText?.(text, 'outgoing') !== false
      let plan: Readonly<AgentMediaRelayPlan>
      try { plan = validateAgentMediaRelayPlan(action.plan, { allowsText }) } catch { return { state: 'failed', code: 'invalid_media_relay' } }
      const texts = plan.items.map(item => item.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('')).filter(Boolean), allText = texts.join('\n')
      if (!allowsText(allText) || texts.some(text => !allowsText(text))) return { state: 'failed', code: 'forbidden_text' }
      const targetKey = conversationAddressKey(target), adapter = adapterFor(target)
      let live: ResolvePersona | undefined
      try { live = bindingFor(target) } catch { return { state: 'failed', code: 'binding_unavailable' } }
      if (!adapter || !live || !isRunning() || !conversationEnabled(target)) return { state: 'failed', code: 'unbound_conversation' }
      const { binding } = live
      if (action.binding && !isSameBinding(action.binding, binding)) return { state: 'failed', code: 'binding_changed' }
      if (!adapter.isReady()) return { state: 'failed', code: 'account_disconnected' }
      if (!adapter.actions.sendMediaRelay) return { state: 'failed', code: 'media_relay_unavailable' }
      const expected = agentBindingToken(binding)
      const send = guardPendingSend(targetKey, () => observeCurrent(() => !guard?.signal?.aborted && isRunning() && adapter.isReady() && adapterFor(target) === adapter &&
        conversationAddressKey(target) === targetKey && conversationEnabled(target) && guard?.isCurrent?.() !== false &&
        bindingIsCurrent(target, expected) && allowsText(allText) && texts.every(allowsText) && plan.items.every(item => item.parts.every(part => part.kind !== 'text' || allowsText(part.text)))))
      try {
        if (!send.isCurrent()) return { state: 'failed', code: 'binding_changed' }
        try { return normalizeDeliveryReceipt(await adapter.actions.sendMediaRelay({ ...action, plan, binding },
          { isCurrent: send.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}), ...(guard?.ensureCurrent ? { ensureCurrent: guard.ensureCurrent } : {}) })) }
        catch { return { state: 'unknown' } }
      } finally { send.release() }
    },
    async sendAudioFile(action, guard) {
      const { target } = action
      if (action.version !== 1 || action.kind !== 'audio-file.upload' || !isConversationAddress(target)) return { state: 'failed', code: 'invalid_audio_file' }
      let attachment: AgentAudioAttachment
      try { attachment = validateAgentAudioAttachment(action.attachment) } catch { return { state: 'failed', code: 'invalid_audio_file' } }
      if (options.allowsText?.(attachment.name, 'outgoing') === false) return { state: 'failed', code: 'forbidden_audio_file' }
      const targetKey = conversationAddressKey(target), adapter = adapterFor(target)
      let live: ResolvePersona | undefined
      try { live = bindingFor(target) } catch { return { state: 'failed', code: 'binding_unavailable' } }
      if (!adapter || !live || !isRunning() || !conversationEnabled(target)) return { state: 'failed', code: 'unbound_conversation' }
      const { binding } = live
      if (action.binding && !isSameBinding(action.binding, binding)) return { state: 'failed', code: 'binding_changed' }
      if (!adapter.isReady()) return { state: 'failed', code: 'account_disconnected' }
      if (!adapter.actions.sendAudioFile) return { state: 'failed', code: 'audio_file_unavailable' }
      const expected = agentBindingToken(binding)
      const send = guardPendingSend(targetKey, () => !guard?.signal?.aborted && isRunning() && adapter.isReady() && adapterFor(target) === adapter &&
        conversationAddressKey(target) === targetKey && conversationEnabled(target) && guard?.isCurrent?.() !== false && bindingIsCurrent(target, expected))
      try {
        if (!send.isCurrent()) return { state: 'failed', code: 'binding_changed' }
        try { return normalizeFileDeliveryReceipt(await adapter.actions.sendAudioFile({ ...action, attachment, binding },
          { isCurrent: send.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}) })) }
        catch { return { state: 'unknown' } }
      } finally { send.release() }
    },
    async sendMusic(action, guard) {
      const { target } = action
      if (action.version !== 1 || action.kind !== 'music.send' || !isConversationAddress(target) || target.kind !== 'group') return { state: 'failed', code: 'invalid_music_target' }
      let music: AgentMusicCard
      try { music = validateAgentMusicCard(action.music) } catch { return { state: 'failed', code: 'invalid_music' } }
      if (Object.values(music).some(value => options.allowsText?.(value, 'outgoing') === false)) return { state: 'failed', code: 'forbidden_music' }
      const targetKey = conversationAddressKey(target), adapter = adapterFor(target)
      let live: ResolvePersona | undefined
      try { live = bindingFor(target) } catch { return { state: 'failed', code: 'binding_unavailable' } }
      if (!adapter || !live || !isRunning() || !conversationEnabled(target)) return { state: 'failed', code: 'unbound_conversation' }
      const { binding } = live
      if (action.binding && !isSameBinding(action.binding, binding)) return { state: 'failed', code: 'binding_changed' }
      if (!adapter.isReady()) return { state: 'failed', code: 'account_disconnected' }
      if (!adapter.actions.sendMusic) return { state: 'failed', code: 'music_delivery_unavailable' }
      const expected = agentBindingToken(binding)
      const send = guardPendingSend(targetKey, () => !guard?.signal?.aborted && isRunning() && adapter.isReady() && adapterFor(target) === adapter &&
        conversationAddressKey(target) === targetKey && conversationEnabled(target) && guard?.isCurrent?.() !== false && bindingIsCurrent(target, expected))
      try {
        if (!send.isCurrent()) return { state: 'failed', code: 'binding_changed' }
        try {
          const receipt = await adapter.actions.sendMusic({ ...action, music, binding }, { isCurrent: send.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}), ...(guard?.ensureCurrent ? { ensureCurrent: guard.ensureCurrent } : {}) })
          if (receipt.state === 'failed') return receipt
          if (receipt.state === 'sent' && isMessageId(receipt.messageId)) return receipt
        } catch { /* Native signing and send may continue after local cancellation. */ }
        return { state: 'unknown' }
      } finally { send.release() }
    },
    async sendMedia(action, guard) {
      const { target } = action
      if (action.version !== 1 || action.kind !== 'media.send' || !isConversationAddress(target)) return { state: 'failed', code: 'invalid_media' }
      let media: SendMediaAction['media']
      try { media = validateAgentMedia(action.media) } catch { return { state: 'failed', code: 'invalid_media' } }
      if (media.kind === 'audio' && media.spokenText !== undefined && options.allowsText?.(media.spokenText, 'outgoing') === false) return { state: 'failed', code: 'forbidden_text' }
      const targetKey = conversationAddressKey(target), adapter = adapterFor(target)
      let live: ResolvePersona | undefined
      try { live = bindingFor(target) } catch { return { state: 'failed', code: 'binding_unavailable' } }
      if (!adapter || !live || !isRunning() || !conversationEnabled(target)) return { state: 'failed', code: 'unbound_conversation' }
      const { binding } = live
      if (action.binding && !isSameBinding(action.binding, binding)) return { state: 'failed', code: 'binding_changed' }
      if (!adapter.isReady()) return { state: 'failed', code: 'account_disconnected' }
      if (!adapter.actions.sendMedia) return { state: 'failed', code: 'media_delivery_unavailable' }
      const expected = agentBindingToken(binding)
      const send = guardPendingSend(targetKey, () => !guard?.signal?.aborted && isRunning() && adapter.isReady() && adapterFor(target) === adapter &&
        conversationAddressKey(target) === targetKey && conversationEnabled(target) && guard?.isCurrent?.() !== false && bindingIsCurrent(target, expected))
      try {
        if (!send.isCurrent()) return { state: 'failed', code: 'binding_changed' }
        try {
          const receipt = await adapter.actions.sendMedia({ ...action, media, binding }, { isCurrent: send.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}), ...(guard?.ensureCurrent ? { ensureCurrent: guard.ensureCurrent } : {}) })
          if (receipt.state === 'failed') return receipt
          if (receipt.state === 'sent' && isMessageId(receipt.messageId)) return receipt
        } catch { /* The platform may already have accepted the media. */ }
        return { state: 'unknown' }
      } finally { send.release() }
    },
    async sendFile(action, guard) {
      const { target } = action
      if (action.version !== 1 || action.kind !== 'file.upload' || !isConversationAddress(target)) return { state: 'failed', code: 'invalid_file' }
      let file: AgentFileUpload
      try {
        file = validateAgentFileUpload(action.file)
        const text = agentFileUploadText(file)
        if (options.allowsText?.(file.name, 'outgoing') === false || text !== undefined && options.allowsText?.(text, 'outgoing') === false) return { state: 'failed', code: 'forbidden_text' }
      } catch { return { state: 'failed', code: 'invalid_file' } }
      const targetKey = conversationAddressKey(target), adapter = adapterFor(target)
      let live: ResolvePersona | undefined
      try { live = bindingFor(target) } catch { return { state: 'failed', code: 'binding_unavailable' } }
      if (!adapter || !live || !isRunning() || !conversationEnabled(target)) return { state: 'failed', code: 'unbound_conversation' }
      const { binding } = live
      if (action.binding && !isSameBinding(action.binding, binding)) return { state: 'failed', code: 'binding_changed' }
      if (!adapter.isReady()) return { state: 'failed', code: 'account_disconnected' }
      if (!adapter.actions.sendFile) return { state: 'failed', code: 'file_delivery_unavailable' }
      const expected = agentBindingToken(binding)
      const send = guardPendingSend(targetKey, () => !guard?.signal?.aborted && isRunning() && adapter.isReady() && adapterFor(target) === adapter &&
        conversationAddressKey(target) === targetKey && conversationEnabled(target) && guard?.isCurrent?.() !== false && bindingIsCurrent(target, expected))
      try {
        if (!send.isCurrent()) return { state: 'failed', code: 'binding_changed' }
        try { return normalizeFileDeliveryReceipt(await adapter.actions.sendFile({ ...action, file, binding }, { isCurrent: send.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}), ...(guard?.ensureCurrent ? { ensureCurrent: guard.ensureCurrent } : {}) })) }
        catch { return { state: 'unknown' } }
      } finally { send.release() }
    },
    async sendBundle(action, guard) {
      const { target } = action
      if (action.version !== 1 || action.kind !== 'message.bundle.send' || !isConversationAddress(target)) {
        return { state: 'failed', code: 'invalid_message' }
      }
      let items: readonly MessageBundleItem[]
      try { items = validateMessageBundle(action.items) } catch { return { state: 'failed', code: 'invalid_bundle' } }
      const targetKey = conversationAddressKey(target)
      const adapter = adapterFor(target)
      let live: ResolvePersona | undefined
      try { live = bindingFor(target) } catch { return { state: 'failed', code: 'binding_unavailable' } }
      if (!adapter || !live || !isRunning() || !conversationEnabled(target)) return { state: 'failed', code: 'unbound_conversation' }
      const { binding } = live
      if (action.binding && !isSameBinding(action.binding, binding)) return { state: 'failed', code: 'binding_changed' }
      if (!adapter.isReady()) return { state: 'failed', code: 'account_disconnected' }
      if (!adapter.actions.sendBundle) return { state: 'failed', code: 'bundle_delivery_unavailable' }
      const text = items.map(item => item.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('')).join('\n')
      if (options.allowsText?.(text, 'outgoing') === false) return { state: 'failed', code: 'forbidden_text' }
      const expected = agentBindingToken(binding)
      const send = guardPendingSend(targetKey, () => !guard?.signal?.aborted && isRunning() && adapter.isReady() && adapterFor(target) === adapter &&
        conversationAddressKey(target) === targetKey && conversationEnabled(target) && guard?.isCurrent?.() !== false && bindingIsCurrent(target, expected))
      try {
        if (!send.isCurrent()) return { state: 'failed', code: 'binding_changed' }
        try {
          const receipt = await adapter.actions.sendBundle({ ...action, items, binding }, {
            isCurrent: send.isCurrent, ...(guard?.signal ? { signal: guard.signal } : {}),
            ...(guard?.ensureCurrent ? { ensureCurrent: guard.ensureCurrent } : {}),
          })
          if (receipt.state === 'failed') return receipt
          if (receipt.state === 'sent' && isMessageId(receipt.messageId)) return receipt
        } catch { /* A bundle may already have been accepted by the transport. */ }
        return { state: 'unknown' }
      } finally { send.release() }
    },
    async send(action, guard) {
      const { target, parts, replyTo } = action
      if (action.version !== 1 || action.kind !== 'message.send' || !isConversationAddress(target) || !parts.length) {
        return { state: 'failed', code: 'invalid_message' }
      }
      const targetKey = conversationAddressKey(target)
      const enabled = () => controlActions.has(action) || conversationEnabled(target)
      const adapter = adapterFor(target)
      let live: ResolvePersona | undefined
      try { live = bindingFor(target) } catch { return { state: 'failed', code: 'binding_unavailable' } }
      if (!adapter || !live || !isRunning() || !enabled()) return { state: 'failed', code: 'unbound_conversation' }
      const { binding } = live
      if (action.binding && !isSameBinding(action.binding, binding)) return { state: 'failed', code: 'binding_changed' }
      if (!adapter.isReady()) return { state: 'failed', code: 'account_disconnected' }
      if (parts.some(part => part.kind === 'mention' && part.user !== 'everyone' &&
          (!isPlatformAccount(part.user) || !samePlatformNamespace(target.account, part.user)) ||
          part.kind === 'extension' && part.platform !== target.account.platform)) {
        return { state: 'failed', code: 'part_scope_mismatch' }
      }
      const text = parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('')
      if (options.allowsText?.(text, 'outgoing') === false) return { state: 'failed', code: 'forbidden_text' }
      if (replyTo !== undefined && !isMessageId(replyTo)) return { state: 'failed', code: 'reply_source_unavailable' }
      const expected = agentBindingToken(binding)
      const send = guardPendingSend(targetKey, () => !guard?.signal?.aborted && isRunning() && adapter.isReady() && adapterFor(target) === adapter &&
        conversationAddressKey(target) === targetKey && enabled() &&
        guard?.isCurrent?.() !== false && bindingIsCurrent(target, expected))
      try {
        if (replyTo !== undefined) {
          try { if (!await inbox.canReply(target, replyTo)) return { state: 'failed', code: 'reply_source_unavailable' } }
          catch { return { state: 'failed', code: 'reply_source_unavailable' } }
        }
        if (!send.isCurrent()) return { state: 'failed', code: 'binding_changed' }
        const authority: MessageActionOptions = { isCurrent: send.isCurrent,
          ...(guard?.signal ? { signal: guard.signal } : {}), ...(guard?.ensureCurrent ? { ensureCurrent: guard.ensureCurrent } : {}) }
        try {
          return await actionExecutor.run(authority, async verified => {
            if (guard?.beforeDispatch && !await guard.beforeDispatch()) return { state: 'failed', code: 'claim_changed' }
            if (!verified.isCurrent()) return { state: 'failed', code: 'binding_changed' }
            try {
              const receipt = await adapter.actions.send({ ...action, binding }, {
                ...verified, ...(authority.signal ? { signal: authority.signal } : {}) })
              if (receipt.state === 'failed') return receipt
              if (receipt.state === 'sent' && isMessageId(receipt.messageId)) return receipt
            } catch { /* Transport may have accepted the send before failing. */ }
            return { state: 'unknown' }
          })
        } catch (error) {
          if (!guard?.beforeDispatch) return { state: 'unknown' }
          const changed = error instanceof Error && 'claimChanged' in error && error.claimChanged === true
          return { state: 'failed', code: changed ? 'claim_changed' : 'binding_changed' }
        }
      } finally {
        send.release()
      }
    },
  }
  const queuedMessageMethods = new Set(['send', 'sendBundle', 'sendMedia', 'sendMediaRelay', 'sendMusic', 'sendVideoCard', 'sendFile', 'sendAudioFile', 'sendGroupLog'])
  function instrumentActions(ai: boolean): MessageActionPort { return Object.fromEntries(Object.entries(rawMessageActions).map(([name, method]) => [name,
    (action: Parameters<MessageActionPort['send']>[0], guard: Parameters<MessageActionPort['send']>[1]) => {
      let binding: AgentBindingSnapshot | undefined
      const target = (action as unknown as { source?: { target?: ConversationAddress }; binding?: AgentBindingSnapshot })?.source?.target ??
        action?.target ?? (action as unknown as { binding?: AgentBindingSnapshot })?.binding?.target
      try { if (isConversationAddress(target)) binding = bindingFor(target)?.binding } catch { /* Invalid requests remain host-scoped. */ }
      const queued = isConversationAddress(action?.target) && queuedMessageMethods.has(name) ? conversationAddressKey(action.target) : undefined
      const token = binding && agentBindingToken(binding)
      const permission = ai && isConversationAddress(target) ? activity.capture(target) : undefined
      if (!ai && action && typeof action === 'object') controlActions.add(action)
      const current = () => (!queued || !!token && conversationAddressKey(action.target) === queued && bindingIsCurrent(action.target, token)) &&
        (!permission || allowsConversationAI(target) && permission.isCurrent()) && guard?.isCurrent?.() !== false
      const originalSignal = guard?.signal
      const signal = permission ? AbortSignal.any([permission.signal, ...(originalSignal ? [originalSignal] : [])]) : originalSignal
      return diagnostics.run(binding ? { kind: 'conversation', binding } : { kind: 'host' }, `send_${name}`, async () => {
          const dispatch = () => controlDelivery.run(!ai, () => method(action as never,
            { isCurrent: current, ...(signal ? { signal } : {}), ...(guard?.ensureCurrent ? { ensureCurrent: guard.ensureCurrent } : {}),
              ...(name === 'send' && guard?.beforeDispatch ? { beforeDispatch: guard.beforeDispatch } : {}) }))
          const receipt = queued ? await actionExecutor.send(queued, dispatch) : await dispatch()
          const confirmed = receipt && typeof receipt === 'object' ? receipt as { state?: unknown; messageId?: unknown } : undefined
          // Requester archives and authentication notices use a different native
          // destination; their source conversation never acquires recall ownership.
          if (binding && name !== 'interact' && name !== 'sendRequesterArchive' && name !== 'sendRequesterBilibiliAuth' &&
              action.target && conversationAddressKey(action.target) === conversationAddressKey(binding.target) &&
              (confirmed?.state === 'sent' || confirmed?.state === 'uploaded') && isMessageId(confirmed.messageId) &&
              bindingIsCurrent(binding.target, agentBindingToken(binding))) {
            try { await outboundMessages.remember(binding, confirmed.messageId) }
            catch (error) { diagnostics.emit({ stage: 'delivery', operation: 'outbound_ownership', outcome: 'failed', code: 'ownership_not_recorded', error }) }
          }
          return receipt
        }, 'delivery').finally(() => { permission?.release(); if (!ai) controlActions.delete(action) })
    },
  ])) as unknown as MessageActionPort }
  const messageActions = instrumentActions(true)
  // Only the deterministic control workflow receives this closure; it is never exposed to tools.
  const controlMessageActions = instrumentActions(false)
  const gameHandlers: readonly AgentGroupGameHandler[] = Object.freeze([...(options.createGroupGames?.({
    async authorizeBackground(input, game) {
      try { return await authorizeGame(input.source, input.binding, game) } catch { return undefined }
    },
  }) ?? [])])
  if (new Set(gameHandlers.map(handler => handler.id)).size !== gameHandlers.length || gameHandlers.length > 2) throw new Error('重复或无效的群游戏入口')
  const gameHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  function gameCandidate(source: IncomingMessage, selected?: AgentBindingSnapshot): boolean {
    if (source.conversation.kind !== 'group') return false
    const binding = selected ?? bindingFor(source.conversation)?.binding
    return !!binding && gameHandlers.some(handler =>
      switches.feature(handler.id, binding.target) && handler.isCandidate(source, binding))
  }
  async function authorizeGame(original: IncomingMessage, owner: AgentBindingSnapshot, game?: AgentGroupGameHandler['id']): Promise<AgentGroupGameContext | undefined> {
    const source = structuredClone(original), binding = structuredClone(owner), target = binding.target
    const gameAllowed = () => game ? switches.feature(game, target) : gameHandlers.every(handler => switches.feature(handler.id, target))
    const adapter = adapterFor(target), token = agentBindingToken(binding)
    const live = bindingFor(target)?.binding
    if (target.kind !== 'group' || !adapter?.readMessage || !live || !isMessageId(source.messageId) || source.sender.id === adapter.botUserId ||
        !hasValidInboundEvent({ kind: 'message', message: source }, adapter) || !isSameBinding(live, binding) ||
        conversationAddressKey(source.conversation) !== conversationAddressKey(target) || !gameAllowed()) return undefined
    const signal = AbortSignal.any([toolCancellation.signal, ...(options.signal ? [options.signal] : [])])
    const fingerprint = agentDiceSourceFingerprint(source), operationId = gameHash(['group-game', agentConversationKey(binding), source.messageId])
    const current = () => observeCurrent(() => !signal.aborted && isRunning() && gameAllowed() &&
      adapterFor(target) === adapter && adapter.isReady() && bindingIsCurrent(target, token) && !privacyBlocked(platformAccountKey(target.account)))
    let role: 'owner' | 'admin' | 'member' | undefined, name = ''
    const ensureCurrent = async () => {
      if (!current() || options.allowsText?.(source.text, 'incoming') === false || options.allowsToolInput?.(source.text) === false ||
          !await inbox.canReply(target, source.messageId!) || await inbox.isRecalled(target, source.messageId!)) throw new Error('游戏来源已失效')
      const fresh = await adapter.readMessage!(target, source.messageId!, { signal, isCurrent: current })
      if (!fresh || agentDiceSourceFingerprint(fresh) !== fingerprint || !current()) throw new Error('游戏来源已改变')
      const observed = await readGroupMember(target, source.sender.id, signal, current)
      const bot = await readGroupMember(target, adapter.botUserId, signal, current)
      if (!observed || !bot || observed.member.role === 'unknown' || role !== undefined && observed.member.role !== role || !current()) throw new Error('游戏成员权限已改变')
      role ??= observed.member.role; name ||= observed.member.displayName
      const { botId, scene } = personMemoryAddress(target)
      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: source.sender.id })
      if (!current() || isPersonMemoryRedacted({ scene, messageId: source.messageId!, authorId: source.sender.id,
        at: source.occurredAt, excerpt: source.text.slice(0, 4000) }, source.text, redactions)) throw new Error('游戏来源已撤销')
    }
    await ensureCurrent()
    // A durable send attempt belongs to this original source and destination.
    // Unknown delivery is consumed; a repeated callback cannot replay it.
    const attempt = async (destination: string, content: string, send: () => Promise<{ state: string; messageId?: string }>, ensure = ensureCurrent) => {
      await ensure()
      const key = 'agent:game:send:' + gameHash([operationId, destination, content])
      if (await storage.set(key, 'unknown', { NX: true, PX: 30 * 86400_000 }) !== 'OK') throw new Error('游戏结果已有投递尝试')
      await ensure()
      const receipt = normalizeDeliveryReceipt(await send())
      if (receipt.state !== 'sent' || !isMessageId(receipt.messageId)) throw new Error('游戏结果投递尚未确认')
      await storage.set(key, 'sent', { PX: 30 * 86400_000 })
    }
    const clean = (value: string) => {
      if (typeof value !== 'string' || !value.trim() || value.length > 16000) throw new Error('游戏回复无效')
      const text = sanitizeFinalReplyText(value)
      if (!text.trim() || options.allowsToolInput?.(text) === false || options.allowsText?.(text, 'outgoing') === false) throw new Error('游戏回复不可发送')
      return text
    }
    const sending = (guard?: AgentGroupGameSendGuard) => ({
      signal: AbortSignal.any([signal, ...(guard?.signal ? [guard.signal] : [])]),
      isCurrent: () => current() && !guard?.signal?.aborted && guard?.isCurrent() !== false,
      async ensureCurrent() {
        if (guard?.signal?.aborted || guard?.isCurrent() === false) throw new Error('游戏回合已取消')
        await ensureCurrent(); await guard?.ensureCurrent()
        if (guard?.signal?.aborted || guard?.isCurrent() === false || !current()) throw new Error('游戏回合已取消')
      },
    })
    return Object.freeze({ source, binding, member: Object.freeze({ id: source.sender.id, name, role: role! }), signal,
      isCurrent: current, ensureCurrent,
      async sendText(value: string, guard?: AgentGroupGameSendGuard) {
        const text = clean(value), delivery = sending(guard)
        await attempt('group', text, () => controlMessageActions.send({ version: 1, kind: 'message.send', target, binding,
          replyTo: source.messageId!, parts: [{ kind: 'text', text }] }, delivery), delivery.ensureCurrent)
      },
      async sendImage(value: Parameters<AgentGroupGameContext['sendImage']>[0], guard?: AgentGroupGameSendGuard) {
        const image = validateAgentToolImage(value), delivery = sending(guard)
        await attempt('group-image', gameHash(image), () => controlMessageActions.send({ version: 1, kind: 'message.send', target, binding,
          replyTo: source.messageId!, parts: [{ kind: 'image', resource: { kind: 'reference', value: 'base64://' + image.base64 } }] }, delivery), delivery.ensureCurrent)
      },
      async sendPrivate(userId: string, value: string, guard?: AgentGroupGameSendGuard) {
        const text = clean(value), delivery = sending(guard)
        if (!isPlatformIdentifier(userId) || userId === adapter.botUserId) throw new Error('游戏私发对象无效')
        const ensure = async () => { await delivery.ensureCurrent(); if (!await readGroupMember(target, userId, delivery.signal, delivery.isCurrent)) throw new Error('游戏私发对象不在原群'); await delivery.ensureCurrent() }
        await ensure()
        await attempt('private:' + userId, text, () => controlMessageActions.sendGamePrivate!({ binding, source,
          origin: { binding, source: { messageId: source.messageId!, author: source.sender, occurredAt: source.occurredAt, fingerprint },
            operationId, authorityRevision: gameHash(['game-authority', token]) },
          recipient: { ...target.account, id: userId }, text, operationId, index: 0 }, { signal: delivery.signal, isCurrent: delivery.isCurrent, ensureCurrent: ensure }), ensure)
      },
    })
  }
  async function handleGames(source: IncomingMessage, binding: AgentBindingSnapshot): Promise<boolean> {
    if (binding.target.kind !== 'group') return false
    for (const handler of gameHandlers) {
      if (!switches.feature(handler.id, binding.target) || !handler.isCandidate(source, binding)) continue
      try {
        const context = await authorizeGame(source, binding, handler.id)
        if (!context) return true
        await context.ensureCurrent()
        const key = 'agent:game:action:' + gameHash([handler.id, agentConversationKey(binding), source.messageId])
        if (await storage.set(key, 'unknown', { NX: true, PX: 30 * 86400_000 }) !== 'OK') return true
        await context.ensureCurrent()
        const consumed = await handler.handle(context)
        await context.ensureCurrent()
        await storage.set(key, consumed ? 'completed' : 'ignored', { PX: 30 * 86400_000 })
        if (consumed) {
          diagnostics.emit({ stage: 'runtime', operation: 'group_game', outcome: 'succeeded', code: handler.id })
          return true
        }
      } catch (error) {
        diagnostics.emit({ stage: 'runtime', operation: 'group_game', outcome: 'failed', error })
        return true
      }
    }
    return false
  }
  const workflowDiagnostics = {
    diagnostics,
    withDiagnosticScope: diagnostics.run,
    explainFailure: (input: { detail: string; isCurrent: () => boolean | Promise<boolean>; signal?: AbortSignal }) => generateAgentFailureNotice({
      stage: 'runtime', outcome: 'failed', detail: input.detail, diagnostics,
      isCurrent: () => isRunning() && !input.signal?.aborted ? input.isCurrent() : false,
      allowsText: text => options.allowsText?.(text, 'outgoing') !== false,
      ...(options.failureNoticeFallback ? { fallbackText: options.failureNoticeFallback } : {}),
      model: request => options.YTapi(request, options.getExecutionConfig?.() ?? {}, input.signal,
        () => isRunning() && !input.signal?.aborted,
        async () => { if (!isRunning() || input.signal?.aborted || !await input.isCurrent()) throw new Error('失败说明来源已失效') }),
    }),
  }
  async function groupLogAuthorized(message: IncomingMessage, binding: AgentBindingSnapshot, signal: AbortSignal, guard: () => boolean): Promise<boolean> {
    if (!groupLogCurrent(binding.target) || !guard() || signal.aborted || !bindingIsCurrent(binding.target, agentBindingToken(binding))) return false
    if (options.groupLog?.masters?.some(user => platformAccountKey(user) === platformAccountKey(message.sender))) return true
    const observed = await readGroupMember(binding.target, message.sender.id, signal, guard)
    return guard() && !signal.aborted && !!observed && (observed.member.role === 'owner' || observed.member.role === 'admin')
  }
  async function groupLogSourceAllowed(row: AgentGroupLogRow, owner: AgentGroupLogOwner) {
    if (isSenderBlocked({ ...owner.target.account, id: row.authorId }, owner.target.account)) return false
    const { botId, scene } = personMemoryAddress(owner.target)
    const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(owner.agentId) }, subjectId: row.authorId })
    return options.allowsText?.(row.content, 'incoming') !== false && options.allowsText?.(row.name, 'incoming') !== false &&
      !isPersonMemoryRedacted({ scene, messageId: row.messageId, authorId: row.authorId, at: row.occurredAt, excerpt: row.content.slice(0, 4000) }, row.content, redactions)
  }
  const groupLogWorkflow = createAgentGroupLogWorkflow({
    store: groupLogs, render: createAgentGroupLogRenderer({ ...(options.groupLog?.maxBytes ? { maxBytes: options.groupLog.maxBytes } : {}),
      allowsText: text => options.allowsText?.(text, 'outgoing') !== false }),
    diagnostics, isRunning, resolveBinding: target => bindingFor(target)?.binding,
    isBindingCurrent: binding => groupLogCurrent(binding.target) && !privacyBlocked(platformAccountKey(binding.target.account)) && bindingIsCurrent(binding.target, agentBindingToken(binding)),
    authorized: groupLogAuthorized, canReply: inbox.canReply,
    allowsText: text => options.allowsText?.(text, 'incoming') !== false && options.allowsText?.(text, 'outgoing') !== false,
    sourceAllowed: groupLogSourceAllowed,
    actions: controlMessageActions, setAI: setConversationAI,
    async failureNotice(input) {
      if (!allowsConversationAI(input.target)) return undefined
      const permission = activity.capture(input.target)
      try { return await workflowDiagnostics.explainFailure({ ...input, signal: AbortSignal.any([input.signal, permission.signal]),
        isCurrent: async () => permission.isCurrent() && allowsConversationAI(input.target) && await input.isCurrent() }) }
      finally { permission.release() }
    },
    ...(options.now ? { now: options.now } : {}),
  })
  const diceWorkflow = createAgentDiceWorkflow(diceConfig, { ledger: diceLedger, actions: controlMessageActions, diagnostics,
    allowsText: text => options.allowsText?.(text, 'outgoing') !== false && options.allowsToolInput?.(text) !== false })
  const diceBridge = options.diceEngine?.enabled ? createAgentDiceHostBridge(options.diceEngine, {
    ruleEnabled: (binding, id) => !chatCommands?.state(binding).disabledRules?.includes(id),
    sceneDefaults(binding) {
      const row = options.chatCommands?.diceScene?.(binding)
      return row ? { ...(row.defaultDiceSides === undefined ? {} : { defaultDiceSides: row.defaultDiceSides }),
        ...(row.rule ? { rule: row.rule } : {}), ...(row.system ? { system: row.system } : {}) } : undefined
    },
    state: diceState, legacyLedger: diceLedger, diagnostics,
    allowsText: text => options.allowsText?.(text, 'outgoing') !== false && options.allowsToolInput?.(text) !== false,
    async readGrant(request, guard) { return options.readDiceGrant?.(request, guard) },
    async readMessage({ binding, messageId }, guard) {
      const adapter = adapterFor(binding.target)
      await guard.ensureCurrent?.()
      if (!guard.isCurrent() || !adapter?.isReady() || !bindingIsCurrent(binding.target, agentBindingToken(binding))) return undefined
      const result = await adapter.readMessage?.(binding.target, messageId, { signal: guard.signal, isCurrent: guard.isCurrent })
      await guard.ensureCurrent?.()
      return guard.isCurrent() && adapterFor(binding.target) === adapter ? result : undefined
    },
    async readMembers({ binding }, guard) {
      await guard.ensureCurrent?.()
      return readGroupMembers(binding.target, guard.signal, () => diceCurrent(binding.target) && guard.isCurrent() && bindingIsCurrent(binding.target, agentBindingToken(binding)))
    },
    async sourceAllowed({ binding, source }, guard) {
      if (!guard.isCurrent() || !diceCurrent(binding.target) || !source.messageId || !bindingIsCurrent(binding.target, agentBindingToken(binding)) ||
          options.allowsText?.(source.text, 'incoming') === false || options.allowsToolInput?.(source.text) === false ||
          !await inbox.canReply(binding.target, source.messageId)) return false
      const { botId, scene } = personMemoryAddress(binding.target)
      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: source.sender.id })
      return guard.isCurrent() && diceCurrent(binding.target) && !isPersonMemoryRedacted({ scene, messageId: source.messageId,
        authorId: source.sender.id, at: source.occurredAt, excerpt: source.text.slice(0, 4000) }, source.text, redactions)
    },
    async sendPublic({ binding, source, text }, guard) {
      const receipt = await controlMessageActions.send({ version: 1, kind: 'message.send', target: binding.target, binding,
        replyTo: source.messageId!, parts: [{ kind: 'text', text }] }, { isCurrent: guard.isCurrent, signal: guard.signal,
        ensureCurrent: async () => { await guard.ensureCurrent?.() } })
      return receipt.state === 'sent' && isMessageId(receipt.messageId) ? { state: 'sent', messageId: receipt.messageId } :
        { state: receipt.state === 'failed' ? 'failed' : 'unknown' }
    },
    async relayPrivate(request, guard) {
      const receipt = await controlMessageActions.sendDicePrivate!(request, guard)
      return receipt.state === 'sent' && isMessageId(receipt.messageId) ? { state: 'sent', messageId: receipt.messageId } :
        { state: receipt.state === 'failed' ? 'failed' : 'unknown' }
    },
    async setGroupCard({ binding, source, subject, name }, guard) {
      const target = binding.target, adapter = adapterFor(target), token = agentBindingToken(binding)
      if (!adapter?.actions.interact || options.allowsText?.(name, 'outgoing') === false || options.allowsToolInput?.(name) === false) return { state: 'failed' }
      const pending = guardPendingSend(conversationAddressKey(target), () => diceCurrent(target) && guard.isCurrent() && !guard.signal.aborted &&
        adapterFor(target) === adapter && adapter.isReady() && conversationEnabled(target) && bindingIsCurrent(target, token))
      const ensureCurrent = async () => {
        if (!pending.isCurrent()) throw new Error('骰子群名片来源已失效')
        await guard.ensureCurrent?.()
        if (!pending.isCurrent()) throw new Error('骰子群名片来源已失效')
      }
      try {
        await ensureCurrent()
        const receipt = await diagnostics.run({ kind: 'conversation', binding, messageId: source.messageId! }, 'dice_group_card', () =>
          controlDelivery.run(true, () => adapter.actions.interact!({ version: 1, kind: 'conversation.interact', target, binding,
            interaction: { kind: 'member-card', user: subject, name, requester: source.sender } },
          { signal: guard.signal, isCurrent: pending.isCurrent, ensureCurrent })), 'delivery')
        return { state: receipt.state === 'confirmed' ? 'confirmed' : receipt.state === 'failed' ? 'failed' : 'unknown' }
      } catch { return { state: 'unknown' } }
      finally { pending.release() }
    },
    async controlLog({ binding, source, operation, ownershipId, title, operationId, index }, guard) {
      if (!groupLogCurrent(binding.target) || !source.messageId || title !== undefined &&
          (options.allowsText?.(title, 'outgoing') === false || options.allowsToolInput?.(title) === false)) return { state: 'failed' }
      await guard.ensureCurrent?.()
      const epochs = await groupLogs.capture({ target: binding.target, agentId: binding.agentId }, source.sender.id)
      await guard.ensureCurrent?.()
      if (!guard.isCurrent() || !diceCurrent(binding.target)) return { state: 'failed' }
      const receipt = await groupLogs.controlDiceLog({ target: binding.target, agentId: binding.agentId }, {
        sourceMessageId: source.messageId, subjectId: source.sender.id, operation, ownershipId, operationId, index,
        ...(title === undefined ? {} : { title }),
      }, options.now?.() ?? Date.now(), epochs)
      await guard.ensureCurrent?.()
      if (!guard.isCurrent() || !diceCurrent(binding.target)) return { state: 'unknown' }
      await groupLogWorkflow.restore(binding.target, binding)
      await guard.ensureCurrent?.()
      return guard.isCurrent() ? { state: receipt.state } : { state: 'unknown' }
    },
    ...(options.now ? { now: options.now } : {}),
  }) : undefined
  const dicePolicy = createHash('sha256').update(JSON.stringify([diceConfigKey, diceBridge?.definitionId ?? null])).digest('hex')
  const diceCandidate = (message: IncomingMessage) => switches.feature('dice', message.conversation) &&
    (diceBridge ? diceBridge.isCandidate(message) : diceWorkflow.isCandidate(message))
  async function handleDice(incoming: IncomingMessage, binding: AgentBindingSnapshot,
    epochs: import('../modules/dice/infrastructure/agentGroupLogStore.js').AgentGroupLogEpochs): Promise<boolean> {
    if (!diceCandidate(incoming)) return false
    const target = binding.target, adapter = adapterFor(target), token = agentBindingToken(binding)
    if (!incoming.messageId || !adapter?.readMessage) return true
    const memoryTurn = await beginMemoryTurn(binding, false)
    const current = () => diceCurrent(target) && memoryTurn.isCurrent() && conversationEnabled(target) &&
      adapterFor(target) === adapter && adapter.isReady() && bindingIsCurrent(target, token)
    const ensureAdmission = async () => {
      const latest = await groupLogs.capture({ target, agentId: binding.agentId }, incoming.sender.id)
      if (!current() || latest.globalEpoch !== epochs.globalEpoch || latest.sceneEpoch !== epochs.sceneEpoch) throw new Error('骰子入站隐私权限已改变')
    }
    const ensureSourceAdmission = async () => {
      if (!current() || !await inbox.canReply(target, incoming.messageId!)) throw new Error('骰子来源已失效')
      await ensureAdmission()
    }
    // The engine obtains a fresh native message and checks its fingerprint in
    // the host bridge. Legacy dice still needs the complete check here.
    const ensure = diceBridge ? ensureSourceAdmission : async () => {
      await ensureSourceAdmission()
      const fresh = await adapter.readMessage!(target, incoming.messageId!, { isCurrent: current, signal: memoryTurn.signal })
      if (!fresh || !isConversationAddress(fresh.conversation) || conversationAddressKey(fresh.conversation) !== conversationAddressKey(target) ||
          fresh.messageId !== incoming.messageId || !isPlatformAccount(fresh.sender) || platformAccountKey(fresh.sender) !== platformAccountKey(incoming.sender) ||
          fresh.occurredAt !== incoming.occurredAt || fresh.text !== incoming.text ||
          fresh.quote || fresh.mentions.length || fresh.parts.some(part => part.kind !== 'text') ||
          fresh.parts.map(part => part.kind === 'text' ? part.text : '').join('') !== incoming.text ||
          options.allowsText?.(fresh.text, 'incoming') === false || options.allowsToolInput?.(fresh.text) === false || !current()) throw new Error('骰子来源已改变')
      const { botId, scene } = personMemoryAddress(target)
      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: incoming.sender.id })
      if (!current() || !await inbox.canReply(target, incoming.messageId!) || await inbox.isRecalled(target, incoming.messageId!) ||
          isPersonMemoryRedacted({ scene, messageId: incoming.messageId!, authorId: incoming.sender.id, at: incoming.occurredAt,
            excerpt: incoming.text.slice(0, 4000) }, incoming.text, redactions)) throw new Error('骰子来源权限已失效')
      await ensureAdmission()
    }
    try {
      const context: AgentDiceEngineContext = { signal: memoryTurn.signal, isCurrent: current, ensureCurrent: ensure }
      if (groupLogCurrent(target)) {
        const owner = { target, agentId: binding.agentId }
        const log = diceBridge ? await groupLogs.read(owner) : undefined
        if (log) await ensure()
        Object.assign(context, {
          ...(log ? { logActive: log.active } : {}),
          async archive(result: { readonly eventId: string; readonly text: string; readonly deliveryMessageId: string }, signal?: AbortSignal) {
            await ensure()
            signal?.throwIfAborted()
            const name = incoming.senderName || incoming.sender.id
            if (options.allowsText?.(result.text, 'outgoing') === false || options.allowsToolInput?.(result.text) === false ||
                options.allowsText?.(name, 'incoming') === false) throw new Error('骰子团录内容已失效')
            await groupLogs.append(owner, { messageId: incoming.messageId!, authorId: incoming.sender.id,
              occurredAt: incoming.occurredAt, name, content: result.text, type: 'dice_result',
              eventId: result.eventId, deliveryMessageId: result.deliveryMessageId }, epochs)
          },
          async record(event: Parameters<NonNullable<AgentDiceEngineContext['record']>>[0], signal: AbortSignal) {
            await ensure()
            signal.throwIfAborted()
            if (event.producer !== 'agent-dice-engine' || !['card_change', 'rule_event'].includes(event.kind) ||
                event.source.messageId !== incoming.messageId || event.source.authorId !== incoming.sender.id ||
                event.source.at !== incoming.occurredAt) throw new Error('骰子规则事件来源无效')
            if (event.facts && typeof event.facts === 'object' && !Array.isArray(event.facts) &&
                (event.facts as Readonly<Record<string, unknown>>).visibility === 'private') return
            const content = JSON.stringify(event.facts), name = incoming.senderName || incoming.sender.id
            if (options.allowsText?.(content, 'outgoing') === false || options.allowsToolInput?.(content) === false ||
                options.allowsText?.(name, 'incoming') === false) throw new Error('骰子规则事件内容已失效')
            await groupLogs.append(owner, { messageId: incoming.messageId!, authorId: incoming.sender.id,
              occurredAt: incoming.occurredAt, name, content, type: 'dice_rule', eventId: event.eventId }, epochs)
          },
        })
      }
      return await diagnostics.withScope({ kind: 'conversation', binding, messageId: incoming.messageId }, 'dice_command', async () => {
        const started = (options.now ?? Date.now)()
        diagnostics.emit({ stage: 'runtime', operation: 'dice_command', outcome: 'started' })
        const handled = await (diceBridge ?? diceWorkflow).handle(incoming, binding, context)
        if (handled) {
          diagnostics.emit({ stage: 'runtime', operation: 'dice_command', outcome: 'succeeded', code: 'completed', durationMs: (options.now ?? Date.now)() - started })
        }
        return handled
      })
    } finally { memoryTurn.release() }
  }
  function bilibiliQualityCurrent(target: ConversationAddress): boolean {
    try { return switches.feature('bilibiliQuality', target) && options.bilibiliQuality?.enabled === true && options.isBilibiliQualityCurrent?.() !== false && isRunning() }
    catch { return false }
  }
  const bilibiliQuality = options.bilibiliQuality?.enabled && options.bilibiliAuthService ? createAgentBilibiliQualityWorkflow(options.bilibiliQuality, {
    storage, auth: options.bilibiliAuthService, provider: binding => options.bilibiliQualityProviderFor?.(binding), actions: controlMessageActions,
    diagnostics, allowsText: text => options.allowsText?.(text, 'incoming') !== false && options.allowsText?.(text, 'outgoing') !== false,
    explainFailure: async input => {
      await input.ensureCurrent()
      if (!allowsConversationAI(input.binding.target)) return undefined
      return workflowDiagnostics.explainFailure(input)
    },
    ...(options.now ? { now: options.now } : {}),
  }) : undefined
  const extraction = createAgentMusicExtraction({
    ...workflowDiagnostics,
    ...(options.musicExtraction ? { config: options.musicExtraction } : {}), storage, actions: messageActions,
    ...(options.musicExtractionProvider ? { provider: options.musicExtractionProvider } : {}),
    allowsText: text => options.allowsText?.(text, 'outgoing') !== false,
    ...(options.now ? { now: options.now } : {}),
    async readShare(incoming, sourceId, context) {
      const adapter = adapterFor(incoming.conversation)
      if (!adapter?.readMusicShare || !context.isCurrent()) return undefined
      return await adapter.readMusicShare(incoming.conversation, sourceId, {
        signal: context.signal, isCurrent: context.isCurrent, allowsSource: context.allowsSource,
      })
    },
  })
  const mediaOutbox = createAgentMediaOutbox({
    diagnostics, withDiagnosticScope: diagnostics.withScope,
    storage, actions: messageActions, ...(options.mediaRelayProvider ? { provider: options.mediaRelayProvider } : {}),
    allowsText: text => options.allowsText?.(text, 'outgoing') !== false,
    ...(options.now ? { now: options.now } : {}), openContext: openMediaRelayContext,
  })
  const torrent = createAgentTorrentWorkflow({ config: torrentConfig, storage, actions: messageActions,
    ...workflowDiagnostics,
    ...(options.torrentProvider ? { provider: options.torrentProvider } : {}),
    ...(options.renderTorrentListing ? { renderListing: options.renderTorrentListing } : {}),
    ...(options.now ? { now: options.now } : {}), allowsText: text => options.allowsText?.(text, 'outgoing') !== false,
    isCurrent: torrentCurrent, responsible: torrentResponsible, openContext: openTorrentContext,
  })
  const allowsFileNames = (message: IncomingMessage) => message.parts.every(part => part.kind !== 'file' || !part.name || options.allowsText?.(part.name, 'incoming') !== false)
  const allowsIncoming = (message: IncomingMessage) => options.allowsText?.(message.text, 'incoming') !== false && allowsFileNames(message)
  const memberTools = options.adapters.some(adapter => adapter.readConversationMember || adapter.listConversationMembers) ? createAgentMemberTools() : []
  const historyTools = options.history?.enabled === true ? [createAgentHistoryTool()] : []
  const interactionTools = createAgentInteractionTools({ enabled: options.interactions?.enabled === true })
  const interactionWorkflow = createAgentInteractionWorkflow(storage, { diagnostics })
  function interactionsCurrent(): boolean { return options.interactions?.enabled === true && options.isInteractionsCurrent?.() !== false }
  async function performInteractions(input: Parameters<NonNullable<SimulationRuntimePorts['performInteractions']>>[0]): Promise<AgentInteractionResult> {
    const { target, binding, source, signal, plan } = input
    const peer = target.kind === 'private' ? privatePeerFor(target) : undefined
    const current = () => interactionsCurrent() && !signal.aborted && input.isCurrent() && isRunning() &&
      allowsConversationAI(target) && conversationEnabled(target) && bindingIsCurrent(target, agentBindingToken(binding)) && !!adapterFor(target)?.actions.interact &&
      (target.kind !== 'private' || !!peer && privatePeerFor(target) === peer && source?.author.id === peer &&
        options.privateTextTools?.includes(plan.kind === 'profile-like' ? 'likeTool' : 'recallTool') === true &&
        (plan.kind === 'profile-like' || plan.kind === 'message-recall'))
    const sourceAllowed = async (messageId: string, expected?: typeof source): Promise<boolean> => {
      const adapter = adapterFor(target)
      if (!adapter?.readMessage || !current() || !await inbox.canReply(target, messageId) || await inbox.isRecalled(target, messageId)) return false
      const message = await adapter.readMessage(target, messageId, { isCurrent: current })
      if (!message || !isConversationAddress(message.conversation) || conversationAddressKey(message.conversation) !== conversationAddressKey(target) ||
          message.messageId !== messageId || !isPlatformAccount(message.sender) || !samePlatformNamespace(message.sender, target.account) ||
          !Number.isSafeInteger(message.occurredAt) || message.occurredAt <= 0 || matchPersonMemoryCommand(message.text) || !allowsFileNames(message) || options.allowsText?.(message.text, 'incoming') === false ||
          options.allowsToolInput?.(message.text) === false || expected && (platformAccountKey(message.sender) !== platformAccountKey(expected.author) ||
            message.text !== expected.text || message.occurredAt !== expected.occurredAt)) return false
      const { botId, scene } = personMemoryAddress(target, peer), excerpt = message.text || '[互动来源]'
      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: message.sender.id })
      return current() && await inbox.canReply(target, messageId) && !await inbox.isRecalled(target, messageId) &&
        !isPersonMemoryRedacted({ scene, messageId, authorId: message.sender.id, at: message.occurredAt, excerpt }, excerpt, redactions)
    }
    const ensure = async () => {
      if (!current()) throw new Error('互动所属回合已失效')
      await input.ensureCurrent()
      if (source && !await sourceAllowed(source.messageId, source) || !current()) throw new Error('互动请求来源已失效')
    }
    const result = await interactionWorkflow.execute({ binding, identity: input.identity, plan, signal, isCurrent: current, ensureCurrent: ensure,
      async validateOperation(operation: AgentInteraction) {
        await ensure()
        if (isAgentGroupManagement(operation)) {
          const adapter = adapterFor(target)
          if (target.kind !== 'group' || !source || !adapter?.readConversationMember ||
              platformAccountKey(operation.requester) !== platformAccountKey(source.author) ||
              operation.kind === 'member-card' && (options.allowsText?.(operation.name, 'outgoing') === false || options.allowsToolInput?.(operation.name) === false)) return false
          const requester = await readGroupMember(target, source.author.id, signal, current)
          if (!requester || !current()) return false
          const bot = await readGroupMember(target, adapter.botUserId, signal, current)
          if (!bot || !current()) return false
          const member = operation.kind === 'group-mute' ? undefined : await readGroupMember(target, operation.user.id, signal, current)
          return current() && canApplyGroupManagement(operation, requester.member, bot.member, member?.member)
        }
        if (operation.kind === 'message-recall') {
          const adapter = adapterFor(target)
          if (!adapter?.readOwnMessage || !await outboundMessages.owns(binding, operation.messageId) ||
              await inbox.isRecalled(target, operation.messageId) || !current()) return false
          const proof = await adapter.readOwnMessage(target, operation.messageId, { signal, isCurrent: current })
          return !!proof && isConversationAddress(proof.conversation) && conversationAddressKey(proof.conversation) === conversationAddressKey(target) &&
            proof.messageId === operation.messageId && isPlatformAccount(proof.author) && samePlatformNamespace(proof.author, target.account) &&
            proof.author.id === adapter.botUserId && Number.isSafeInteger(proof.occurredAt) && proof.occurredAt > 0 && proof.occurredAt <= Date.now() + 60_000 &&
            current() && await outboundMessages.owns(binding, operation.messageId) && !await inbox.isRecalled(target, operation.messageId) && current()
        }
        if (target.kind === 'private') return operation.kind === 'profile-like' && operation.user.id === peer &&
          samePlatformNamespace(operation.user, target.account) && privatePeerFor(target) === peer && current()
        return operation.kind === 'message-reaction' ? sourceAllowed(operation.messageId) :
          !!await readGroupMember(target, operation.user.id, signal, current) && current()
      },
      dispatch: (action, guard) => messageActions.interact!(action, guard),
    })
    // Apply the same source revocation as a platform recall notification, even
    // when durable settlement failed after the native delete was confirmed.
    if (plan.kind === 'message-recall' && result.completed > 0) {
      const operation = plan.operations[0], adapter = adapterFor(target)
      if (operation?.kind === 'message-recall' && adapter) try {
        await acceptEvent(adapter, { kind: 'recall', target, messageId: operation.messageId })
      } catch (error) {
        diagnostics.emit({ stage: 'delivery', operation: 'interaction', outcome: 'unknown', code: 'recall_invalidation_failed', error })
        return { state: 'unknown', completed: result.completed, requested: result.requested, code: 'interaction_settlement_failed' }
      }
    }
    return result
  }
  const qqActionsCurrent = (binding: AgentBindingSnapshot) => checkToolCurrent(() =>
    isRunning() && options.isQqActionsCurrent?.() !== false && binding.target.kind === 'group' &&
    conversationEnabled(binding.target) && allowsConversationAI(binding.target) &&
    bindingIsCurrent(binding.target, agentBindingToken(binding)) && adapterFor(binding.target)?.isReady() === true)
  const qqActions = createAgentQqActions({
    ...(options.qqActions ? { config: options.qqActions } : {}), storage, adapterFor, isCurrent: qqActionsCurrent, checkCurrent: checkToolCurrent,
    ...(options.observeExecutionCurrent ? { observeCurrent } : {}),
    authorize(name, binding, actor) {
      if (!switches.tool(name, binding.target) || !qqActionsCurrent(binding) || actor.kind === 'commitment') return false
      const config = defaultSimRuntimeConfig(options.getSection())
      if (textInboxFor(binding.target)) return actor.kind === 'user' && (options.groupTextTools?.(binding.target) ?? []).some(tool => String(tool) === name)
      return resolveSimToolSurface({ policy: config.toolPolicy, builtInNames: [name], extraTools: config.extraTools, groupId: binding.target.id }).includes(name)
    },
    async sourceAvailable(binding, source, guard) {
      const target = binding.target, adapter = adapterFor(target)
      const current = () => checkToolCurrent(() => guard.isCurrent() && !guard.signal.aborted && qqActionsCurrent(binding) && adapterFor(target) === adapter)
      try {
        if (!adapter?.readMessage || !current() || !isMessageId(source.messageId) || !isPlatformAccount(source.author) ||
            !samePlatformNamespace(source.author, target.account) || await inbox.isRecalled(target, source.messageId)) return false
        const fresh = await adapter.readMessage(target, source.messageId, { isCurrent: current })
        if (!fresh || conversationAddressKey(fresh.conversation) !== conversationAddressKey(target) || fresh.messageId !== source.messageId ||
            platformAccountKey(fresh.sender) !== platformAccountKey(source.author) || !current() ||
            options.allowsText?.(fresh.text, 'incoming') === false || options.allowsToolInput?.(fresh.text) === false) return false
        const { botId, scene } = personMemoryAddress(target), excerpt = fresh.text || '[QQ扩展来源]'
        const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: source.author.id })
        return current() && !await inbox.isRecalled(target, source.messageId) &&
          !isPersonMemoryRedacted({ scene, messageId: source.messageId, authorId: source.author.id, at: fresh.occurredAt, excerpt }, excerpt, redactions)
      } catch { return false }
    },
    allowsText: text => options.allowsText?.(text, 'outgoing') !== false && options.allowsToolInput?.(text) !== false,
    getQzoneLimits: () => defaultSimRuntimeConfig(options.getSection()).qzone,
    diagnostics, ...(options.now ? { now: options.now } : {}),
  })
  const supportsQqAction = (target: ConversationAddress, name: string): boolean => checkToolCurrent(() => {
    if (!switches.tool(name, target)) return false
    const adapter = adapterFor(target), binding = bindingFor(target)?.binding
    if (!binding || !qqActionsCurrent(binding)) return false
    if (name === 'sendGiftTool') return options.qqActions?.gift?.enabled === true && !!adapter?.gift
    if (name === 'grabRedBagTool') return options.qqActions?.redPackets?.enabled === true && options.qqActions.redPackets.allowExplicit === true && !!adapter?.redPackets
    return name === 'qqZoneTool' ? options.qqActions?.qzone?.enabled === true && !!adapter?.qzone
      : name === 'simQzoneInteract' && options.getSection().qzone?.enabled === true && !!adapter?.qzone
  })
  const deferredHostCurrent = () => isRunning() && options.isDeferredActionsCurrent?.() !== false
  const deferredMode = (target: ConversationAddress): 'simulation' | 'text' | 'private' | undefined => {
    if (!isRunning() || !conversationEnabled(target) || !adapterFor(target)?.isReady() || !bindingFor(target)) return undefined
    return target.kind === 'private' ? 'private' : textInboxFor(target) ? 'text' : 'simulation'
  }
  const deferredPoke = createAgentDeferredPokeDefinition({
    definitionId: AGENT_DEFERRED_POKE_DEFINITION_ID,
    isCurrent: () => deferredHostCurrent() && interactionsCurrent(),
    readMember: (id, context) => readGroupMember(context.binding.target, id, context.signal, context.isCurrent),
    perform: (plan, context) => performInteractions({ target: context.binding.target, binding: context.binding,
      identity: `deferred:${context.taskId}:${context.delegation.id}`, plan, signal: context.signal,
      isCurrent: context.isCurrent, ensureCurrent: context.ensureCurrent }),
  })
  const deferredExecutor = createAgentDeferredActionExecutor({
    getDefinitions: () => [deferredPoke, ...(options.getDeferredActionDefinitions?.() ?? [])],
  })
  const deferredAuthorization = createAgentDeferredActionPolicy({
    getConfig: () => deferredHostCurrent() ? options.deferredActions : undefined,
    resolveDefinition: deferredExecutor.resolve, mode: deferredMode,
    isToolAllowed(request) {
      if (!switches.tool('reminderTool', request.binding.target) || !switches.tool(request.action.tool, request.binding.target) ||
          !deferredHostCurrent() || !allowsConversationAI(request.binding.target)) return false
      const config = defaultSimRuntimeConfig(options.getSection())
      return resolveSimToolSurface({ policy: config.toolPolicy, builtInNames: ['pokeTool', ...(options.toolRegistry?.builtIn ?? []).map(tool => tool.name)],
        extraTools: config.extraTools, groupId: request.binding.target.id }).includes(request.action.tool)
    },
    async verifyAuthority({ phase, request, signal, isCurrent }) {
      const { binding, creator, source } = request, target = binding.target, adapter = adapterFor(target)
      const current = () => !signal.aborted && isCurrent() && deferredHostCurrent() && allowsConversationAI(target) &&
        !privacyBlocked(platformAccountKey(target.account)) && deferredMode(target) === 'simulation' &&
        bindingIsCurrent(target, agentBindingToken(binding)) && adapterFor(target) === adapter
      try {
        if (!adapter || !current() || !isPlatformAccount(creator) || !samePlatformNamespace(creator, target.account) ||
            [...adapters.values()].some(item => samePlatformNamespace(item.account, creator) && [item.account.id, item.botUserId].includes(creator.id))) return 'denied'
        if (!adapter.readConversationMember || !adapter.readMessage && source.kind === 'message') return 'unavailable'
        const member = await readGroupMember(target, creator.id, signal, current)
        if (!current()) return 'denied'
        if (!member) return 'unavailable'
        if (source.kind === 'migration') {
          if (!options.verifyDeferredMigration) return 'denied'
          const { botId, scene } = personMemoryAddress(target), excerpt = '[延期迁移授权]'
          const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: creator.id })
          if (!current() || isPersonMemoryRedacted({ scene, messageId: source.id, authorId: creator.id, at: source.at, excerpt }, excerpt, redactions)) return 'denied'
          const result = await options.verifyDeferredMigration(request, { signal, isCurrent: current })
          return current() ? result : 'denied'
        }
        if (!isMessageId(source.messageId) || !current()) return 'denied'
        if (await inbox.isRecalled(target, source.messageId) || !current()) return 'denied'
        const fresh = await adapter.readMessage!(target, source.messageId, { isCurrent: current })
        if (!current()) return 'denied'
        if (!fresh) return 'unavailable'
        if (fresh.messageId !== source.messageId || !isConversationAddress(fresh.conversation) ||
            conversationAddressKey(fresh.conversation) !== conversationAddressKey(target) || !isPlatformAccount(fresh.sender) ||
            platformAccountKey(fresh.sender) !== platformAccountKey(creator) || fresh.occurredAt !== source.at ||
            !Number.isSafeInteger(source.at) || source.at <= 0 || source.at > (options.now?.() ?? Date.now()) ||
            phase === 'create' && fresh.text !== request.requestText || matchPersonMemoryCommand(fresh.text) || !allowsFileNames(fresh) ||
            options.allowsText?.(fresh.text, 'incoming') === false || options.allowsToolInput?.(fresh.text) === false) return 'denied'
        const { botId, scene } = personMemoryAddress(target), excerpt = fresh.text || '[延期提醒来源]'
        const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: creator.id })
        if (!current() || isPersonMemoryRedacted({ scene, messageId: source.messageId, authorId: creator.id, at: source.at, excerpt }, excerpt, redactions)) return 'denied'
        return await inbox.isRecalled(target, source.messageId) || !current() ? 'denied' : 'allowed'
      } catch { return current() ? 'unavailable' : 'denied' }
    },
    ...(options.now ? { now: options.now } : {}),
  })
  const deferredActions = createAgentDeferredActionRuntime({
    redis: storage, logger: toolLogger, diagnostics, executor: deferredExecutor, authorization: deferredAuthorization,
    resolveBinding: target => bindingFor(target)?.binding, mode: deferredMode,
    ready: account => isRunning() && adapters.get(platformAccountKey(account))?.isReady() === true,
    capture: binding => captureMemoryTurn(binding), sendReminder: createAgentDeferredReminderSender(messageActions),
    ...(options.now ? { now: options.now } : {}),
  })
  const deferredReminderTool = createAgentDeferredActionTool({ runtime: deferredActions, sourceAt: context => context.request?.occurredAt ?? 0 })

  async function toolSourceAvailable(binding: AgentBindingSnapshot, adapter: PlatformConnectionAdapter, source: AgentToolSource,
    guard: AgentQqActionGuard, matchesMessage?: (message: IncomingMessage) => boolean): Promise<boolean> {
    const { target } = binding, { signal, isCurrent } = guard
    try {
      if (!isMessageId(source.messageId) || !isPlatformAccount(source.author) || !samePlatformNamespace(source.author, target.account) ||
          !adapter.readMessage || !isCurrent()) return false
      const messageId = source.messageId, author = { ...source.author }
      const admitted = async () => isCurrent() && await inbox.canReply(target, messageId) && !await inbox.isRecalled(target, messageId) && isCurrent()
      await guard.ensureCurrent()
      if (!await admitted()) return false
      const message = await adapter.readMessage(target, messageId, { signal, isCurrent })
      if (!message || !isConversationAddress(message.conversation) || conversationAddressKey(message.conversation) !== conversationAddressKey(target) ||
          message.messageId !== messageId || !isPlatformAccount(message.sender) || platformAccountKey(message.sender) !== platformAccountKey(author) ||
          !Number.isSafeInteger(message.occurredAt) || message.occurredAt <= 0 || matchPersonMemoryCommand(message.text) ||
          !allowsIncoming(message) || matchesMessage?.(message) === false || !isCurrent()) return false
      await guard.ensureCurrent()
      if (!await admitted()) return false
      const { botId, scene } = personMemoryAddress(target), excerpt = message.text || '[工具请求]'
      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: author.id })
      return !isPersonMemoryRedacted({ scene, messageId, authorId: author.id, at: message.occurredAt, excerpt }, excerpt, redactions) &&
        allowsIncoming(message) && (matchesMessage ? matchesMessage(message) && await admitted() : isCurrent())
    } catch { return false }
  }

  function buildKernelToolContext(kernelCtx: KernelToolContext): AgentToolContext | undefined {
    if (kernelCtx.platform !== 'qq') return undefined
    const senderId = kernelCtx.senderId.replace(/^qq:/u, '')
    if (!isPlatformIdentifier(senderId)) return undefined
    const kind = kernelCtx.scope.scopeKind === 'group' ? 'group' : 'private'
    const id = kernelCtx.conversationId ?? (kernelCtx.scope.scopeKind === 'owner' ? senderId : kernelCtx.scope.scopeId)
    const candidates = kernelCtx.accountId === undefined ? adapters.values() :
      [adapterFor({ account: { platform: 'qq', namespace: 'global', id: kernelCtx.accountId }, kind, id })]
    let selected: { adapter: PlatformConnectionAdapter; binding: AgentBindingSnapshot } | undefined
    for (const adapter of candidates) {
      if (adapter?.account.platform !== 'qq' || !adapter.isReady() ||
          kernelCtx.connectionId !== undefined && adapter.id !== kernelCtx.connectionId) continue
      const binding = bindingFor({ account: adapter.account, kind, id })?.binding
      if (binding?.agentId === kernelCtx.scope.agentId) {
        if (selected) return undefined
        selected = { adapter, binding }
      }
    }
    if (!selected) return undefined

    const { adapter } = selected
    const target = Object.freeze({ ...selected.binding.target, account: Object.freeze({ ...selected.binding.target.account }) })
    const binding = Object.freeze({ ...selected.binding, target }), token = agentBindingToken(binding)
    const user = Object.freeze({ ...target.account, id: senderId })
    const actor = Object.freeze({ kind: 'user' as const, user })
    const signal = AbortSignal.any([toolCancellation.signal, ...(kernelCtx.signal ? [kernelCtx.signal] : []), ...(options.signal ? [options.signal] : [])])
    const isCurrent = () => {
      try {
        return observeCurrent(() => !signal.aborted && isRunning() && conversationEnabled(target) && adapterFor(target) === adapter &&
          adapter.isReady() && bindingIsCurrent(target, token) && !privacyBlocked(platformAccountKey(target.account)) &&
          !isSenderBlocked(user, target.account) && kernelCtx.isCurrent())
      } catch { return false }
    }
    const ensureCurrent = async () => {
      if (!isCurrent()) throw new Error('扩展工具授权已失效')
      await kernelCtx.ensureCurrent()
      if (!isCurrent()) throw new Error('扩展工具授权已失效')
    }
    const { platformMessageId, messageText, occurredAt, replyToMessageId, replyAuthorId, mentionedUserIds } = kernelCtx
    const request: AgentToolRequest | undefined = isMessageId(platformMessageId) && typeof messageText === 'string' ? Object.freeze({
      messageId: platformMessageId, text: messageText,
      ...(occurredAt === undefined ? {} : { occurredAt }),
      mentions: Object.freeze((mentionedUserIds ?? []).filter(isPlatformIdentifier).map(id => Object.freeze({ ...target.account, id }))),
      ...(isMessageId(replyToMessageId) ? { replyMessageId: replyToMessageId } : {}),
      ...(isPlatformIdentifier(replyAuthorId) ? { replyAuthor: Object.freeze({ ...target.account, id: replyAuthorId }) } : {}),
    }) : undefined
    const isSourceAvailable = adapter.readMessage ? (source: AgentToolSource) =>
      toolSourceAvailable(binding, adapter, source, { signal, isCurrent, ensureCurrent }, message =>
        !isSenderBlocked(message.sender, target.account) && options.allowsToolInput?.(message.text) !== false &&
        (!request || message.messageId !== request.messageId || message.text === request.text &&
          (request.occurredAt === undefined || message.occurredAt === request.occurredAt))) : undefined
    const sourceContext = { binding, actor, signal, isCurrent, ...(request ? { request } : {}) }
    const context = request && isSourceAvailable ? createAgentToolSourceGuard(sourceContext, async () => {
      if (!await isSourceAvailable({ messageId: request.messageId, author: user })) throw new Error('工具请求来源已失效')
    }) : { ...sourceContext, ensureCurrent }
    const deliveryGuard = async (extra?: AgentToolDeliveryGuard): Promise<AgentQqActionGuard> => {
      const deliverySignal = extra ? AbortSignal.any([signal, extra.signal]) : signal
      const current = () => !deliverySignal.aborted && isCurrent() && extra?.isCurrent() !== false
      const guard = { signal: deliverySignal, isCurrent: current, async ensureCurrent() {
        if (!current()) throw new Error('工具投递授权已失效')
        await context.ensureCurrent()
        await extra?.ensureCurrent?.()
        if (!current()) throw new Error('工具投递授权已失效')
      } }
      await guard.ensureCurrent()
      return guard
    }
    const allowsOutput = (text: string) => options.allowsToolInput?.(text) !== false && options.allowsText?.(text, 'outgoing') !== false
    return {
      ...context, botUserId: adapter.botUserId,
      ...(isSourceAvailable ? { isSourceAvailable } : {}),
      ...(options.recordTokens ? { recordUsage(model, usage) { options.recordTokens?.({ scope: simulationAddressKey(target), stage: 'agent-tool', model, usage }) } } : {}),
      async sendImage(image, extra) {
        const owned = validateAgentToolImage(image)
        return messageActions.send({ version: 1, kind: 'message.send', target, binding,
          parts: [{ kind: 'image', resource: { kind: 'reference', value: `base64://${owned.base64}` },
            ...(owned.presentation ? { presentation: owned.presentation } : {}) }] }, await deliveryGuard(extra))
      },
      ...(adapter.actions.sendBundle ? { async sendBundle(items, extra) {
        return messageActions.sendBundle!({ version: 1, kind: 'message.bundle.send', target, binding, items }, await deliveryGuard(extra))
      } } : {}),
      ...(adapter.actions.sendFile ? { async sendFile(file) {
        return messageActions.sendFile!({ version: 1, kind: 'file.upload', target, binding, file }, await deliveryGuard())
      } } : {}),
      ...(adapter.actions.sendMedia ? {
        async sendAudio(audio) {
          return messageActions.sendMedia!({ version: 1, kind: 'media.send', target, binding, media: { ...audio, kind: 'audio' } }, await deliveryGuard())
        },
        async sendVideo(video) {
          return messageActions.sendMedia!({ version: 1, kind: 'media.send', target, binding, media: { ...video, kind: 'video' } }, await deliveryGuard())
        },
      } : {}),
      ...(kind === 'group' && adapter.actions.sendMusic ? { async sendMusic(music) {
        return messageActions.sendMusic!({ version: 1, kind: 'music.send', target, binding, music }, await deliveryGuard())
      } } : {}),
      ...(kind === 'group' && adapter.actions.sendVideoCard ? { async sendVideoCard(card, extra) {
        const owned = validateAgentVideoCard(card, allowsOutput)
        return messageActions.sendVideoCard!({ version: 1, kind: 'video-card.send', target, binding, card: owned }, await deliveryGuard(extra))
      } } : {}),
      ...(kind === 'group' && adapter.actions.sendMediaRelay ? { async sendMediaRelay(plan, extra) {
        const owned = validateAgentMediaRelayPlan(plan, { allowsText: text => sanitizeFinalReplyText(text) === text && allowsOutput(text) })
        const text = owned.items.map(item => item.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('')).join('\n')
        if (!allowsOutput(text)) throw new Error('视频文字不可用')
        return messageActions.sendMediaRelay!({ version: 1, kind: 'media-relay.send', target, binding, mode: 'forward', plan: owned }, await deliveryGuard(extra))
      } } : {}),
      ...(kind === 'group' && adapter.readConversationMember ? { async readMember(userId) {
        if (!isPlatformIdentifier(userId)) return undefined
        await context.ensureCurrent()
        return readGroupMember(target, userId, signal, isCurrent)
      } } : {}),
      ...(kind === 'group' && adapter.listConversationMembers ? { async listMembers() {
        await context.ensureCurrent()
        return readGroupMembers(target, signal, isCurrent)
      } } : {}),
    }
  }

  const registeredTools = createAgentTools({
    get builtIn() { return [...memberTools, ...historyTools, ...(interactionsCurrent() ? interactionTools : []), ...qqActions.builtIn,
      ...(options.deferredActions?.enabled === true && deferredHostCurrent() ? [deferredReminderTool] : []), ...(options.toolRegistry?.builtIn ?? [])] },
    get custom() { return options.toolRegistry?.custom ?? [] },
  }, {
    signal: toolCancellation.signal, diagnostics, checkCurrent: checkToolCurrent, ...(options.webEvidence ? { observeWebRead } : {}),
    ...(options.allowsToolInput ? { allowsInput: options.allowsToolInput } : {}),
    onStart(event, cancel) {
      const target = (event as AgentBindingTurn)._agentBinding!.target
      const key = conversationAddressKey(target)
      const callbacks = pendingTools.get(key) ?? new Set<() => void>()
      callbacks.add(cancel)
      pendingTools.set(key, callbacks)
      return () => { callbacks.delete(cancel); if (!callbacks.size) pendingTools.delete(key) }
    },
    context(event, name, origin) {
      const incoming = event as AgentBindingTurn & {
        simulationActor?: { kind?: string; userId?: string }
        _ensureAgentToolCurrent?: () => Promise<void>
        _sendAgentToolImage?: (image: MessageImage, isCurrent?: () => boolean) => Promise<DeliveryReceipt>
        _sendAgentToolFile?: (file: AgentFileUpload, isCurrent?: () => boolean, signal?: AbortSignal) => Promise<FileDeliveryReceipt>
        _sendAgentToolMedia?: (media: SendMediaAction['media'], isCurrent?: () => boolean, signal?: AbortSignal) => Promise<DeliveryReceipt>
        _sendAgentToolMusic?: (music: AgentMusicCard, isCurrent?: () => boolean, signal?: AbortSignal) => Promise<DeliveryReceipt>
        _sendAgentToolVideoCard?: (card: AgentVideoCard, isCurrent?: () => boolean, signal?: AbortSignal, ensureCurrent?: () => Promise<void>) => Promise<DeliveryReceipt>
        _sendAgentToolMediaRelay?: (plan: AgentMediaRelayPlan, isCurrent?: () => boolean, signal?: AbortSignal, ensureCurrent?: () => Promise<void>) => Promise<DeliveryReceipt>
        _interactAgentTool?: (plan: AgentInteractionPlan, isCurrent: () => boolean, signal: AbortSignal, ensureCurrent?: () => Promise<void>) => Promise<AgentInteractionResult>
        _agentToolPersona?: AgentToolContext['persona']
        _runAgentQqAction?: AgentQqActionRunner
        _qzoneAffinity?: (userId: string) => number
        _qzoneCandidates?: () => Promise<readonly string[]>
        _reviewAgentQqText?: (text: string) => Promise<boolean>
        _sendAgentToolBundle?: (items: readonly MessageBundleItem[], isCurrent?: () => boolean) => Promise<DeliveryReceipt>
        _readAgentToolImages?: (sourceSeq: number, isCurrent?: () => boolean, signal?: AbortSignal) => Promise<readonly { readonly mime: string; readonly base64: string }[]>
        _sendAgentToolMessage?: (message: AgentToolMessage, isCurrent?: () => boolean) => Promise<DeliveryReceipt>
        _agentToolRequest?: AgentToolRequest
        _readAgentFile?: (input: AgentFileRequest, guard: () => boolean, signal: AbortSignal) => Promise<AgentFileBytes>
        _readAgentVideo?: (guard: () => boolean, signal: AbortSignal) => Promise<AgentVideoInput>
        _listAgentFiles?: (input: { readonly query?: string; readonly folderPath?: string }, guard: () => boolean, signal: AbortSignal) => Promise<AgentFileListing>
        _readAgentHistory?: (input: Record<string, unknown>, guard: () => boolean, signal: AbortSignal) => Promise<string>
      }
      const binding = incoming?._agentBinding
      const actor = incoming?.simulationActor
      if (!binding || !isConversationAddress(binding.target) || typeof incoming._isAgentBindingCurrent !== 'function' || typeof incoming._ensureAgentToolCurrent !== 'function' ||
          !actor || !['user', 'autonomous', 'commitment'].includes(String(actor.kind)) ||
          (actor.kind === 'user' && !isPlatformIdentifier(actor.userId))) return undefined
      const target = binding.target
      const expected = agentBindingToken(binding)
      const isCurrent = () => checkToolCurrent(() => {
        try {
          if (!switches.tool(name, target) || !isRunning() || !allowsConversationAI(target) || adapterFor(target)?.isReady() !== true || !conversationEnabled(target) ||
              textInboxFor(target) || incoming._isAgentBindingCurrent?.() !== true || !bindingIsCurrent(target, expected)) return false
          const section = options.getSection()
          if (actor.kind !== 'user' && (origin !== 'builtin' || !isAutonomousExtraToolAllowed(name, section.autonomousTools))) return false
          return resolveSimToolSurface({ policy: normalizeSimToolPolicy(section.toolPolicy), builtInNames: origin === 'builtin' ? [name] : [],
            extraTools: Array.isArray(section.extraTools) ? section.extraTools : [], groupId: target.id }).includes(name)
        }
        catch { return false }
      })
      if (!isCurrent()) return undefined
      return {
        binding: Object.freeze({ ...binding, target: Object.freeze({ ...target, account: Object.freeze({ ...target.account }) }) }),
        actor: Object.freeze({ kind: actor.kind as 'user' | 'autonomous' | 'commitment',
          ...(actor.kind === 'user' ? { user: Object.freeze({ ...target.account, id: actor.userId! }) } : {}),
        }), isCurrent,
        botUserId: adapterFor(target)!.botUserId,
        ...(actor.kind === 'user' && typeof incoming._runAgentQqAction === 'function' ? { runQqAction: incoming._runAgentQqAction } : {}),
        ...(actor.kind === 'user' && incoming._qzoneAffinity ? { qzoneAffinity: incoming._qzoneAffinity } : {}),
        ...(actor.kind === 'user' && incoming._qzoneCandidates ? { qzoneCandidates: incoming._qzoneCandidates } : {}),
        ...(actor.kind === 'user' && incoming._reviewAgentQqText ? { reviewQqText: incoming._reviewAgentQqText } : {}),
        ...(incoming._agentToolPersona ? { persona: incoming._agentToolPersona } : {}),
        ...(actor.kind === 'user' && incoming._agentToolRequest ? { request: Object.freeze({ ...incoming._agentToolRequest,
          mentions: Object.freeze(incoming._agentToolRequest.mentions.map(user => Object.freeze({ ...user }))),
          ...(incoming._agentToolRequest.replyAuthor ? { replyAuthor: Object.freeze({ ...incoming._agentToolRequest.replyAuthor }) } : {}),
        }) } : {}),
        async ensureCurrent() {
          if (!isCurrent()) throw new Error('工具所属回合已失效')
          await incoming._ensureAgentToolCurrent!()
          if (!isCurrent()) throw new Error('工具所属回合已失效')
        },
        ...(typeof incoming._sendAgentToolImage === 'function' ? {
          sendImage: (image: MessageImage, toolCurrent?: () => boolean) =>
            incoming._sendAgentToolImage!(image, () => isCurrent() && toolCurrent?.() !== false),
        } : {}),
        ...(typeof incoming._sendAgentToolFile === 'function' && adapterFor(target)?.actions.sendFile ? {
          sendFile: (file: AgentFileUpload, toolCurrent: () => boolean, signal: AbortSignal) =>
            incoming._sendAgentToolFile!(file, () => isCurrent() && toolCurrent(), signal),
        } : {}),
        ...(typeof incoming._sendAgentToolMusic === 'function' && target.kind === 'group' && adapterFor(target)?.actions.sendMusic ? {
          sendMusic: (music: AgentMusicCard, toolCurrent: () => boolean, signal: AbortSignal) =>
            incoming._sendAgentToolMusic!(music, () => isCurrent() && toolCurrent(), signal),
        } : {}),
        ...(actor.kind === 'user' && target.kind === 'group' && typeof incoming._sendAgentToolMediaRelay === 'function' && adapterFor(target)?.actions.sendMediaRelay ? {
          sendMediaRelay: (plan: AgentMediaRelayPlan, toolCurrent: () => boolean, signal: AbortSignal, ensureCurrent?: () => Promise<void>) =>
            incoming._sendAgentToolMediaRelay!(plan, () => isCurrent() && toolCurrent(), signal, ensureCurrent),
        } : {}),
        ...(actor.kind === 'user' && target.kind === 'group' && interactionsCurrent() && typeof incoming._interactAgentTool === 'function' && adapterFor(target)?.actions.interact ? {
          interact: (plan: AgentInteractionPlan, toolCurrent: () => boolean, signal: AbortSignal, ensureCurrent?: () => Promise<void>) =>
            incoming._interactAgentTool!(plan, () => isCurrent() && interactionsCurrent() && toolCurrent(), signal, ensureCurrent),
        } : {}),
        ...(actor.kind === 'user' && target.kind === 'group' && typeof incoming._sendAgentToolVideoCard === 'function' && adapterFor(target)?.actions.sendVideoCard ? {
          sendVideoCard: (card: AgentVideoCard, toolCurrent: () => boolean, signal: AbortSignal, ensureCurrent?: () => Promise<void>) =>
            incoming._sendAgentToolVideoCard!(card, () => isCurrent() && toolCurrent(), signal, ensureCurrent),
        } : {}),
        ...(actor.kind === 'user' && target.kind === 'group' && adapterFor(target)?.readMessage ? {
          async isSourceAvailable(source: AgentToolSource, toolCurrent: () => boolean, signal: AbortSignal): Promise<boolean> {
            const adapter = adapterFor(target)
            return !!adapter && toolSourceAvailable(binding, adapter, source, { signal,
              isCurrent: () => observeCurrent(() => !signal.aborted && isCurrent() && toolCurrent() && adapterFor(target) === adapter),
              ensureCurrent: () => incoming._ensureAgentToolCurrent!(),
            })
          },
        } : {}),
        ...(typeof incoming._sendAgentToolMedia === 'function' && adapterFor(target)?.actions.sendMedia ? {
          sendAudio: (audio: AgentAudioBytes, toolCurrent: () => boolean, signal: AbortSignal) =>
            incoming._sendAgentToolMedia!({ ...audio, kind: 'audio' }, () => isCurrent() && toolCurrent(), signal),
          sendVideo: (video: AgentVideoBytes, toolCurrent: () => boolean, signal: AbortSignal) =>
            incoming._sendAgentToolMedia!({ ...video, kind: 'video' }, () => isCurrent() && toolCurrent(), signal),
        } : {}),
        ...(typeof incoming._sendAgentToolBundle === 'function' && adapterFor(target)?.actions.sendBundle ? {
          sendBundle: (items: readonly MessageBundleItem[], toolCurrent?: () => boolean) =>
            incoming._sendAgentToolBundle!(items, () => isCurrent() && toolCurrent?.() !== false),
        } : {}),
        ...(typeof incoming._readAgentToolImages === 'function' ? {
          readImages: (sourceSeq: number, toolCurrent?: () => boolean, signal?: AbortSignal) =>
            incoming._readAgentToolImages!(sourceSeq, () => isCurrent() && toolCurrent?.() !== false, signal),
        } : {}),
        ...(actor.kind === 'user' && typeof incoming._readAgentHistory === 'function' ? {
          readHistory: (input: Record<string, unknown>, guard: () => boolean, signal: AbortSignal) => incoming._readAgentHistory!(input, () => isCurrent() && guard(), signal),
        } : {}),
        ...(actor.kind === 'user' && target.kind === 'group' && typeof incoming._readAgentFile === 'function' ? {
          readFile: (input: AgentFileRequest, guard: () => boolean, signal: AbortSignal) => incoming._readAgentFile!(input, () => isCurrent() && guard(), signal),
        } : {}),
        ...(actor.kind === 'user' && target.kind === 'group' && typeof incoming._readAgentVideo === 'function' ? {
          readVideo: (guard: () => boolean, signal: AbortSignal) => incoming._readAgentVideo!(() => isCurrent() && guard(), signal),
        } : {}),
        ...(actor.kind === 'user' && target.kind === 'group' && typeof incoming._listAgentFiles === 'function' ? {
          listFiles: (input: { readonly query?: string; readonly folderPath?: string }, guard: () => boolean, signal: AbortSignal) => incoming._listAgentFiles!(input, () => isCurrent() && guard(), signal),
        } : {}),
        ...(actor.kind === 'user' && target.kind === 'group' ? {
          ...(adapterFor(target)?.readConversationMember ? {
            readMember: (userId: string, guard: () => boolean, signal: AbortSignal) => readGroupMember(target, userId, signal, () => isCurrent() && guard()),
          } : {}),
          ...(adapterFor(target)?.listConversationMembers ? {
            listMembers: (guard: () => boolean, signal: AbortSignal) => readGroupMembers(target, signal, () => isCurrent() && guard()),
          } : {}),
          ...(typeof incoming._sendAgentToolMessage === 'function' ? {
            async sendMessage(message: AgentToolMessage, guard: () => boolean, signal: AbortSignal): Promise<DeliveryReceipt> {
              const current = () => !signal.aborted && isCurrent() && guard()
              for (const id of message.mentionUserIds ?? []) {
                await incoming._ensureAgentToolCurrent!()
                if (!await readGroupMember(target, id, signal, current)) return { state: 'failed', code: 'member_unverified' }
              }
              await incoming._ensureAgentToolCurrent!()
              if (!current()) return { state: 'failed', code: 'binding_changed' }
              return incoming._sendAgentToolMessage!(message, current)
            },
          } : {}),
        } : {}),
        recordUsage(model, usage) {
          options.recordTokens?.({ scope: simulationAddressKey(target), stage: 'agent-tool', model, usage })
        },
      }
    },
  })
  const runtime = createSimulationRuntime({
    supportsQqAction,
    executeQzone: qqActions.executeQzone,
    ...options,
    ...(options.observeExecutionCurrent ? { observeCurrent } : {}),
    logger, diagnostics,
    withDiagnosticScope: (scope, operation, fn) => diagnostics.run(scope, operation, fn),
    ...(options.failureNoticeFallback ? { failureNoticeFallback: options.failureNoticeFallback } : {}),
    redis: storage,
    durableIngress: true,
    ...registeredTools,
    isToolEnabled: switches.tool,
    coreCapabilityTool,
    extraToolsPlatformNeutral: true,
    messageActions,
    ...(options.interactions?.enabled === true ? { performInteractions,
      supportsMessageRecall: (target: ConversationAddress) => interactionsCurrent() && target.kind === 'group' &&
        !!adapterFor(target)?.actions.interact && !!adapterFor(target)?.readOwnMessage,
      supportsGroupManagement: (target: ConversationAddress) => interactionsCurrent() && target.kind === 'group' &&
        !!adapterFor(target)?.actions.interact && !!adapterFor(target)?.readConversationMember && !!adapterFor(target)?.listConversationMembers,
      supportsInteractions: (target: ConversationAddress) => interactionsCurrent() && target.kind === 'group' &&
        adapterFor(target)?.isReady() === true && !!adapterFor(target)?.actions.interact,
    } : {}),
    ...(options.adapters.some(adapter => adapter.listConversationMembers) ? { readGroupMembers } : {}),
    handlesTarget: target => target.kind !== 'private' && !!adapterFor(target),
    allowsSimulation: target => options.unifiedGroupChat === true || !options.useTextGroup?.(target),
    allowsConversationAI,
    ...(options.videoSearchProvider ? { resolveVideoCard: async (input: { readonly query?: string; readonly url?: string }, target: ConversationAddress,
      context: import('../contracts/agentMediaRelay.js').AgentMediaResourceContext) => {
      const binding = bindingFor(target)?.binding
      if (!binding) throw new Error('视频查询会话不可用')
      const token = agentBindingToken(binding), permission = activity.capture(target)
      const current = () => observeCurrent(() => isRunning() && allowsConversationAI(target) && permission.isCurrent() && !context.signal.aborted &&
        context.isCurrent() && options.isVideoSearchCurrent?.() !== false && bindingIsCurrent(target, token))
      const ensure = async () => { if (!current()) throw new Error('视频查询权限已改变'); await context.ensureCurrent?.(); if (!current()) throw new Error('视频查询权限已改变') }
      try {
        await ensure()
        const card = await options.videoSearchProvider!.resolve(input, { signal: AbortSignal.any([context.signal, permission.signal]), isCurrent: current, ensureCurrent: ensure })
        await ensure()
        return validateAgentVideoCard(card, text => options.allowsText?.(text, 'outgoing') !== false)
      } finally { permission.release() }
    } } : {}),
    beginMemoryTurn,
    ...(options.cognition?.enabled === true ? {
      async readCognition(target: ConversationAddress, query: string, guard: CognitionGuard) {
        const selected = bindingFor(target)
        return selected ? cognition.recall({ agentId: selected.binding.agentId, conversation: target, text: query, excludeKinds: ['goal'] }, guard) : undefined
      },
      projectCognition: (input: import('../contracts/agentCognition.js').CognitionTurnProjection, guard: CognitionGuard) => cognition.projectTurn(input, guard),
      consolidateCognition: (binding: AgentBindingSnapshot, guard: CognitionGuard, model: import('../contracts/agentCognition.js').CognitionConsolidator) => cognition.consolidate(binding.agentId, binding.target, guard, model),
    } : {}),
    isMemoryInputAvailable: account => !privacyBlocked(platformAccountKey(account)),
    isAccountReady: account => isRunning() && adapters.get(platformAccountKey(account))?.isReady() === true,
    async readSemanticMemory(target, query, guard, signal, excludeMessageIds) {
      const selected = bindingFor(target)
      return selected ? readDialogueMemory(selected.binding, query, guard, signal, excludeMessageIds) : undefined
    },
    ...(options.history?.enabled === true ? { async readHistory(target: ConversationAddress, input: Record<string, unknown>, source: AgentHistoryRequestSource, guard: () => boolean, signal?: AbortSignal) {
      const selected = bindingFor(target)
      if (!selected) throw new Error('历史查询的角色绑定不可用')
      return history.read(selected.binding, input, source, guard, signal)
    } } : {}),
    ...(options.history?.enabled === true ? { async readUserStyleSources(target: ConversationAddress, days: number, guard: () => boolean, signal: AbortSignal) {
      const selected = bindingFor(target)
      if (!selected || target.kind !== 'group') throw new Error('口头禅来源会话不可用')
      return history.readStyleSources(selected.binding, days, guard, signal)
    } } : {}),
    getStyleBotUserIds: () => [...adapters.values()].map(adapter => adapter.botUserId).filter((id): id is string => typeof id === 'string' && !!id),
    getSelf: (_id, account) => {
      const adapter = account && adapters.get(platformAccountKey(account))
      return adapter ? { id: adapter.account.id, name: adapter.botName, userId: adapter.botUserId } : { id: '', name: '' }
    },
    getPersona: (_id, _self, target) => {
      const persona = target && bindingFor(target)
      if (!persona) throw new Error('独立宿主会话没有有效角色绑定')
      return persona
    },
    loadDelegatedMemories: scope => typeof scope === 'string' ? [] : memories.store.load(scope),
    getBoundTools: target => {
      if (!adapterFor(target) || target.kind !== 'group') return []
      const migrated = options.migratedGroupToolNames?.(target)
      const tools = [new commitments.CommitmentTool(), new memories.DelegateMemoryTool(), ...(options.groupMemory?.enabled === true ? [groupKnowledge] : [])]
      return migrated ? tools.filter(tool => migrated.includes(tool.name)) : tools
    },
    async readQuotedMessage(target, messageId, guard) {
      const adapter = adapterFor(target)
      const isCurrent = () => checkToolCurrent(() => isRunning() && adapter?.isReady() === true && conversationEnabled(target) &&
        !textInboxFor(target) && guard.isCurrent?.() !== false)
      if (!isMessageId(messageId) || !adapter?.readMessage || !isCurrent() || await inbox.isRecalled(target, messageId) || !isCurrent()) return undefined
      const source = await adapter.readMessage(target, messageId, { isCurrent })
      if (!source || source.messageId !== messageId || conversationAddressKey(source.conversation) !== conversationAddressKey(target) ||
          matchPersonMemoryCommand(source.text) || await inbox.isRecalled(target, messageId) || !isCurrent() ||
          options.allowsText?.(source.text, 'incoming') === false || !allowsFileNames(source)) return undefined
      return mediaSafeMessage(source)
    },
    async readConversationMemory(target, viewer, guard) {
      const selected = bindingFor(target)
      if (!selected || guard?.() === false) return { digest: '', episodes: '' }
      return conversationMemory.read(selected.binding, viewer, () => guard?.() !== false && isRunning(), { simulation: true })
    },
    readTopicContext,
    webEvidenceEnabled, readWebEvidence,
    async readGroupMemory(target, _viewer, sourceId, guard) {
      const selected = bindingFor(target)
      if (!selected || !guard()) return ''
      return groupMemory.prepare(selected.binding, sourceId, guard)
    },
    async isGroupMemoryCurrent(target, expected, includeWorkflows, guard) {
      const selected = bindingFor(target)
      return !!selected && await groupMemory.isReadCurrent(selected.binding, expected, guard, includeWorkflows)
    },
    async recordGroupReply(target, guard) {
      const selected = bindingFor(target)
      if (selected) try { await groupMemory.confirmed(selected.binding, guard) } catch (error) { diagnostics.emit({ stage: 'memory', operation: 'group_learning_confirm', outcome: 'failed', code: 'confirmed_reply_record_failed', error }) }
    },
    async recordEpisode(input) {
      const binding = input.binding
      if (!binding || !input.source || !input.replyIds?.length || !input.isCurrent?.()) return
      await conversationMemory.recordEpisode({ binding, source: input.source, at: input.at ?? (options.now?.() ?? Date.now()),
        ...(input.userId ? { userId: input.userId } : {}), ...(input.userName ? { userName: input.userName } : {}),
        summary: input.summary, reply: input.reply, messageIds: input.messageIds ?? [], replyIds: input.replyIds,
      }, input.isCurrent)
    },
    supportsForwardRead: target => !!adapterFor(target)?.readForward,
    async readForward(target, source, guard) {
      const adapter = adapterFor(target)
      const isCurrent = () => isRunning() && adapter?.isReady() === true && conversationEnabled(target) &&
        !textInboxFor(target) && guard.isCurrent?.() !== false
      if (!adapter?.readForward || !isCurrent() || !await inbox.canReply(target, source.messageId) || !isCurrent()) return undefined
      const content = await adapter.readForward(target, source, { isCurrent })
      if (!content || !await inbox.canReply(target, source.messageId) || !isCurrent()) return undefined
      const entries = content.entries.filter(entry => !matchPersonMemoryCommand(entry.text) &&
        options.allowsText?.(`${entry.senderName || ''}\n${entry.text}`, 'incoming') !== false)
      return { entries: entries.map(entry => ({ ...entry, text: sanitizeAgentXiaohongshuShareText(entry.text),
        ...(entry.senderName === undefined ? {} : { senderName: sanitizeAgentXiaohongshuShareText(entry.senderName) }) })), partial: content.partial || entries.length !== content.entries.length }
    },
    supportsMessageImages: target => (!!options.describeImages || !!options.collectMessageSticker) && !!adapterFor(target)?.readMessageImages,
    async readMessageImages(target, source, guard) {
      const adapter = adapterFor(target)
      if (!adapter?.readMessageImages || target.kind === 'private') return undefined
      const originalId = source.quotedMessageId ?? source.messageId
      const isCurrent = () => observeCurrent(() => isRunning() && !guard.signal?.aborted && adapter.isReady() && conversationEnabled(target) &&
        !textInboxFor(target) && guard.isCurrent?.() !== false)
      const canRead = async () => isCurrent() && await inbox.canReply(target, source.messageId) &&
        !(source.quotedMessageId && await inbox.isRecalled(target, source.quotedMessageId)) && isCurrent()
      const reportFailure = guard.reportFailure
      if (!await canRead()) { reportFailure?.({ code: 'image_source_changed' }); return undefined }
      const images = await adapter.readMessageImages(target, originalId, {
        isCurrent,
        ...(guard.signal ? { signal: guard.signal } : {}),
        ...(reportFailure ? { reportFailure } : {}),
        async allowsSource(original) {
          if (original.messageId !== originalId || conversationAddressKey(original.conversation) !== conversationAddressKey(target)) {
            reportFailure?.({ code: 'image_source_mismatch' }); return false
          }
          if (options.allowsText?.(original.text, 'incoming') === false || !allowsFileNames(original)) {
            reportFailure?.({ code: 'image_source_privacy_denied' }); return false
          }
          if (!await guard.allowsSource(original)) return false
          if (await canRead()) return true
          reportFailure?.({ code: 'image_source_changed' }); return false
        },
      })
      if (!images) return undefined
      if (await canRead()) return images
      reportFailure?.({ code: 'image_source_changed' }); return undefined
    },
    async readMessageFile(target, source, fileIndex, guard) {
      const adapter = adapterFor(target)
      if (!adapter?.readMessageFile || target.kind !== 'group') return undefined
      const originalId = source.quotedMessageId ?? source.messageId
      const isCurrent = () => !guard.signal.aborted && isRunning() && adapterFor(target) === adapter && adapter.isReady() && conversationEnabled(target) && !textInboxFor(target) && guard.isCurrent()
      const canRead = async () => isCurrent() && await inbox.canReply(target, source.messageId) &&
        !(source.quotedMessageId && await inbox.isRecalled(target, source.quotedMessageId)) && isCurrent()
      const ensureCurrent = async () => { await guard.ensureCurrent?.(); if (!await canRead()) throw new Error('文件来源已失效') }
      if (!await canRead()) return undefined
      const result = await adapter.readMessageFile(target, originalId, fileIndex, {
        signal: guard.signal, isCurrent, ensureCurrent,
        async allowsSource(original) {
          return original.messageId === originalId && conversationAddressKey(original.conversation) === conversationAddressKey(target) &&
            options.allowsText?.(original.text, 'incoming') !== false && allowsFileNames(original) && await guard.allowsSource(original) && await canRead()
        },
      })
      await ensureCurrent()
      return result ? validateAgentFileBytes(result) : undefined
    },
    async readMessageVideo(target, messageId, guard) {
      const adapter = adapterFor(target)
      if (!adapter?.readMessageVideo || target.kind !== 'group') return undefined
      const isCurrent = () => checkToolCurrent(() => !guard.signal.aborted && isRunning() && adapterFor(target) === adapter && adapter.isReady() &&
        conversationEnabled(target) && !textInboxFor(target) && guard.isCurrent())
      const canRead = async () => isCurrent() && await inbox.canReply(target, messageId) && isCurrent()
      const ensureCurrent = async () => { await guard.ensureCurrent?.(); if (!await canRead()) throw new Error('视频来源已失效') }
      if (!await canRead()) return undefined
      const result = await adapter.readMessageVideo(target, messageId, {
        signal: guard.signal, isCurrent, ensureCurrent, ...(guard.inspectOnly ? { inspectOnly: true } : {}),
        async allowsSource(original) {
          return conversationAddressKey(original.conversation) === conversationAddressKey(target) && !!original.messageId &&
            !matchPersonMemoryCommand(original.text) && !await inbox.isRecalled(target, original.messageId) && options.allowsText?.(original.text, 'incoming') !== false &&
            allowsFileNames(original) && await guard.allowsSource(original) && await canRead()
        },
        async allowsForwardSource(source) {
          return samePlatformNamespace(source.author, target.account) && Number.isSafeInteger(source.occurredAt) && source.occurredAt > 0 &&
            await guard.allowsForwardSource(source) && await canRead()
        },
      })
      await ensureCurrent()
      return result
    },
    async listConversationFiles(target, guard) {
      const adapter = adapterFor(target)
      if (!adapter?.listConversationFiles || target.kind !== 'group') return undefined
      const isCurrent = () => !guard.signal.aborted && isRunning() && adapterFor(target) === adapter && adapter.isReady() && conversationEnabled(target) && !textInboxFor(target) && guard.isCurrent()
      const ensureCurrent = async () => { await guard.ensureCurrent?.(); if (!isCurrent()) throw new Error('文件目录权限已失效') }
      await ensureCurrent()
      const result = await adapter.listConversationFiles(target, { signal: guard.signal, isCurrent, ensureCurrent })
      await ensureCurrent()
      if (!result || conversationAddressKey(result.target) !== conversationAddressKey(target) || result.files.some(file => file.uploadedBy && !samePlatformNamespace(file.uploadedBy, target.account))) return undefined
      if (result.files.some(file => options.allowsText?.(`${file.name}\n${file.folderPath}`, 'incoming') === false)) return undefined
      return result
    },
    async readConversationFile(target, entry, guard) {
      const adapter = adapterFor(target)
      if (!adapter?.readConversationFile || target.kind !== 'group') return undefined
      const isCurrent = () => !guard.signal.aborted && isRunning() && adapterFor(target) === adapter && adapter.isReady() && conversationEnabled(target) && !textInboxFor(target) && guard.isCurrent()
      const ensureCurrent = async () => { await guard.ensureCurrent?.(); if (!isCurrent()) throw new Error('群文件权限已失效') }
      await ensureCurrent()
      const result = await adapter.readConversationFile(target, entry, {
        signal: guard.signal, isCurrent, ensureCurrent,
        async allowsFile(current) {
          await ensureCurrent()
          return options.allowsText?.(`${current.name}\n${current.folderPath}`, 'incoming') !== false &&
            (!current.uploadedBy || samePlatformNamespace(current.uploadedBy, target.account)) && await guard.allowsFile(current) && isCurrent()
        },
      })
      await ensureCurrent()
      return result ? validateAgentFileBytes(result) : undefined
    },
    readPublicFile: (url, guard) => readAgentPublicFile(url, guard),
    isMessageRecalled: (target, messageId) => inbox.isRecalled(target, messageId),
    recalledMessageIds: inbox.recalledMessageIds,
  })
  async function verifyPersonalText(binding: AgentBindingSnapshot, proof: OwnTextDeliveryProof,
    signal: AbortSignal, guard: () => boolean) {
    const { target } = binding, adapter = adapterFor(target)
    const current = () => guard() && !signal.aborted && adapterFor(target) === adapter && isPersonalBindingCurrent(binding)
    if (!current()) return undefined
    const found = await adapter?.findOwnTextDelivery?.(target, proof, { signal, isCurrent: current })
    if (!found || !isMessageId(found.messageId) || conversationAddressKey(found.conversation) !== conversationAddressKey(target) ||
        platformAccountKey(found.author) !== platformAccountKey(target.account) || !Number.isSafeInteger(found.occurredAt) ||
        found.occurredAt < proof.from || found.occurredAt > proof.until || !current() ||
        await inbox.isRecalled(target, found.messageId) || !current()) return undefined
    return found.messageId
  }

  const commitments = createCommitmentRuntime({
    redis: storage, logger: toolLogger, diagnostics, getBot: () => null,
    messageActions,
    handlesTarget: target => isRunning() && !!target && adapterFor(target)?.isReady() === true && conversationEnabled(target),
    resolveBinding: target => bindingFor(target)?.binding,
    resolvePrivatePeer: privatePeerFor,
    ...(options.unifiedGroupChat ? { authorizePrivateSchedule: async (origin: AgentBindingSnapshot, request: {
      messageId: string; sourceAt: number; text: string; groupId?: string
    }, guard: () => boolean) => {
      const target = origin.target, adapter = adapterFor(target), token = agentBindingToken(origin)
      const signal = AbortSignal.any([toolCancellation.signal, AbortSignal.timeout(12_000)])
      const current = () => !signal.aborted && guard() && isRunning() && adapter?.isReady() === true &&
        conversationEnabled(target) && bindingIsCurrent(target, token) && !privacyBlocked(platformAccountKey(target.account))
      const peer = privatePeerFor(target, adapter)
      if (target.kind !== 'private' || !peer || !adapter?.readMessage || !isMessageId(request.messageId) ||
          !current() || !request.text.trim() || request.text.length > 300 ||
          sanitizeFinalReplyText(request.text) !== request.text || options.allowsText?.(request.text, 'outgoing') === false) return undefined
      if (await inbox.isRecalled(target, request.messageId)) return undefined
      const source = await adapter.readMessage(target, request.messageId, { signal, isCurrent: current })
      if (!source || source.messageId !== request.messageId || conversationAddressKey(source.conversation) !== conversationAddressKey(target) ||
          source.sender.id !== peer || !samePlatformNamespace(source.sender, target.account) || source.occurredAt !== request.sourceAt ||
          options.allowsText?.(source.text, 'incoming') === false || !source.text.includes(request.text) ||
          !/(?:提醒|转告|通知|预约|定时|帮我.{0,40}(?:说|发)|(?:remind|schedule|tell|send)\b)/iu.test(source.text)) return undefined
      const { botId, scene } = personMemoryAddress(target, peer)
      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(origin.agentId) }, subjectId: peer })
      if (isPersonMemoryRedacted({ scene, messageId: request.messageId, authorId: peer, at: request.sourceAt, excerpt: source.text }, source.text, redactions) ||
          await inbox.isRecalled(target, request.messageId) || !current()) return undefined
      if (!request.groupId) return {}
      const destination = { account: target.account, kind: 'group' as const, id: request.groupId }
      const binding = bindingFor(destination)?.binding
      if (!binding || binding.agentId !== origin.agentId) return undefined
      const groupCurrent = () => current() && bindingIsCurrent(destination, agentBindingToken(binding))
      const requester = await readGroupMember(destination, peer, signal, groupCurrent)
      const bot = await readGroupMember(destination, adapter.botUserId, signal, groupCurrent)
      return requester && bot && groupCurrent() && !await inbox.isRecalled(target, request.messageId)
        ? { destinationBindingIdentity: agentBindingIdentity(binding) } : undefined
    } } : {}),
    async authorizeOwnedSource(binding, proof, guard) {
      const { target } = binding, adapter = adapterFor(target), token = agentBindingToken(binding)
      const signal = AbortSignal.any([toolCancellation.signal, AbortSignal.timeout(5_000)])
      const current = () => !signal.aborted && guard() && isRunning() && adapter?.isReady() === true &&
        conversationEnabled(target) && allowsConversationAI(target) && bindingIsCurrent(target, token) &&
        !privacyBlocked(platformAccountKey(target.account))
      if (!current() || target.kind !== 'group' || proof.authorId === target.account.id ||
          !isMessageId(proof.messageId) || !adapter?.readMessage || await inbox.isRecalled(target, proof.messageId)) return false
      const message = await adapter.readMessage(target, proof.messageId, { signal, isCurrent: current })
      if (!message || message.messageId !== proof.messageId || message.sender.id !== proof.authorId ||
          !samePlatformNamespace(message.sender, target.account) || message.occurredAt !== proof.at ||
          conversationAddressKey(message.conversation) !== conversationAddressKey(target) ||
          !message.text.trim() || options.allowsText?.(message.text, 'incoming') === false) return false
      const { botId, scene } = personMemoryAddress(target, proof.authorId)
      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: proof.authorId })
      return !isPersonMemoryRedacted({ ...proof, scene, excerpt: message.text }, message.text, redactions) &&
        !await inbox.isRecalled(target, proof.messageId) && current()
    },
    verifyOwnedDelivery: (binding, proof) =>
      verifyPersonalText(binding, proof, AbortSignal.any([toolCancellation.signal, AbortSignal.timeout(10_000)]), isRunning),
    verifyGroupDelivery: (binding, proof, signal, current) =>
      actionExecutor.run({ signal, isCurrent: current }, guard =>
        verifyPersonalText(binding, proof, AbortSignal.any([signal, toolCancellation.signal]), guard.isCurrent)),
    allowsExecution: target => switches.tool('commitmentTool', target) && allowsConversationAI(target),
    captureExecution: target => activity.capture(target),
    isSimulationGroup: (_id, target) => target ? runtime.isConversationActive(target) : false,
    waitForSimulation: true,
    wakeSim: (id, card, runOptions, target) => runtime.wakeForCommitment(id, card, runOptions, target),
    loadConfig: () => ({}),
    ...(options.now ? { now: options.now } : {}),
  })
  const personalContactKey = (binding: AgentBindingSnapshot) =>
    'shiloh:personal-contact:v1:' + createHash('sha256').update(agentConversationKey(binding)).digest('hex')
  const personalTargetList = (agentId: string) => (options.managementBindings?.list() ?? [])
    .filter(binding => binding.agentId === agentId && binding.source === 'configured')
  const personalTargetKey = (binding: AgentBindingSnapshot) =>
    createHash('sha256').update(agentBindingIdentity(binding)).digest('hex').slice(0, 24)
  const personalBindingFor = (agentId: string, key: string) => personalTargetList(agentId).find(binding => personalTargetKey(binding) === key)
  function isPersonalBindingCurrent(binding: AgentBindingSnapshot) {
    return isRunning() && adapterFor(binding.target)?.isReady() === true && conversationEnabled(binding.target) &&
      allowsConversationAI(binding.target) && bindingIsCurrent(binding.target, agentBindingToken(binding)) &&
      !privacyBlocked(platformAccountKey(binding.target.account))
  }
  function capabilityBindingCurrent(binding: AgentBindingSnapshot) {
    if (binding.source !== 'configured' || !isPersonalBindingCurrent(binding)) return false
    const policy = defaultSimRuntimeConfig(options.getSection()).toolPolicy
    return !policy.denyTools.includes(coreCapabilityToolName) &&
      (binding.target.kind !== 'group' || !policy.groups[binding.target.id]?.includes(coreCapabilityToolName))
  }
  function capabilityOrigin(binding: AgentBindingSnapshot): CoreCapabilityOrigin {
    return { key: personalTargetKey(binding), revision: createHash('sha256').update(agentBindingToken(binding)).digest('hex') }
  }
  function coreCapabilityTool(binding: AgentBindingSnapshot, message: CommitmentSourceMessage | undefined,
    current: () => boolean, protect: (check: () => Promise<boolean>) => void, allowsMutation?: () => boolean) {
    const origin = capabilityOrigin(binding)
    const trustedMessage = adapterFor(binding.target)?.readMessage && message
    return coreCapabilities.tool({ agentId: binding.agentId, origin: { ...origin, ...(trustedMessage ? { message: trustedMessage } : {}) },
      isCurrent: () => current() && capabilityBindingCurrent(binding), protect, ...(allowsMutation ? { allowsMutation } : {}) })
  }

  async function workSourceCurrent(agentId: string, origin: CoreCapabilityOrigin, inherited: AbortSignal, guard: () => boolean) {
    const binding = personalBindingFor(agentId, origin.key), proof = origin.message
    if (!binding || !proof || !isMessageId(proof.messageId) || capabilityOrigin(binding).revision !== origin.revision) return false
    const { target } = binding, adapter = adapterFor(target)
    const signal = AbortSignal.any([inherited, toolCancellation.signal, AbortSignal.timeout(5_000)])
    const current = () => !signal.aborted && guard() && capabilityBindingCurrent(binding)
    if (!adapter?.readMessage || !current() || proof.authorId === adapter.botUserId ||
        target.kind === 'private' && privatePeerFor(target, adapter) !== proof.authorId ||
        await inbox.isRecalled(target, proof.messageId)) return false
    const message = await adapter.readMessage(target, proof.messageId, { signal, isCurrent: current })
    if (!current() || !message || message.messageId !== proof.messageId || message.sender.id !== proof.authorId ||
        !samePlatformNamespace(message.sender, target.account) || message.occurredAt !== proof.at ||
        conversationAddressKey(message.conversation) !== conversationAddressKey(target) ||
        !message.text.trim() || options.allowsText?.(message.text, 'incoming') === false) return false
    const { botId, scene } = personMemoryAddress(target, proof.authorId)
    const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(agentId) }, subjectId: proof.authorId })
    return !isPersonMemoryRedacted({ ...proof, scene, excerpt: message.text }, message.text, redactions) &&
      !await inbox.isRecalled(target, proof.messageId) && current()
  }
  async function personalContactAllowed(binding: AgentBindingSnapshot) {
    const { target } = binding, adapter = adapterFor(target)
    if (!isPersonalBindingCurrent(binding)) return false
    if (target.kind === 'group') return runtime.canInitiateGroupChat(target, true)
    return target.kind === 'private' && !!privatePeerFor(target, adapter) && typeof adapter?.verifyPrivateFriend === 'function' &&
      await storage.get(personalContactKey(binding)) !== 'off'
  }
  const socialGrants = options.personalSocial ?? []
  const personalSpaceLedger = socialGrants.length ? createAgentQzoneLedger(storage) : undefined
  const personalGrant = (binding: AgentBindingSnapshot) =>
    socialGrants.find(row => row.agentId === binding.agentId && row.connectionId === binding.connectionId)
  const emojiTool = () => options.toolRegistry?.builtIn?.find(tool => tool.name === 'sendLocalEmojiTool')
  function personalSocialTools(binding: AgentBindingSnapshot) {
    const grant = personalGrant(binding), adapter = adapterFor(binding.target)
    const policy = normalizeSimToolPolicy(options.getSection().toolPolicy)
    const permits = (tool: string) => !policy.denyTools.includes(tool) &&
      (binding.target.kind !== 'group' || !policy.groups[binding.target.id]?.includes(tool))
    return {
      canReadSpace: !!adapter?.qzone && (binding.target.kind === 'group' ? grant?.interactQzone === true && !!adapter.readConversationMember && permits('simQzoneInteract') : grant?.readQzone === true),
      canLikeProfile: grant?.likeProfile === true && interactionsCurrent() && !!adapter?.actions.interact && permits('likeTool') &&
        (binding.target.kind === 'private' || !!adapter.readConversationMember),
      canSendEmoji: grant?.sendEmoji === true && options.isLocalEmojiCurrent?.() !== false && !!emojiTool() && permits('sendLocalEmojiTool'),
    }
  }
  function socialScope(binding: AgentBindingSnapshot, kind: 'read' | 'publish') {
    const adapter = adapterFor(binding.target), provider = adapter?.qzone, ledger = personalSpaceLedger
    const grant = personalGrant(binding)
    if (!grant || !provider || !ledger || adapter.account.platform !== 'qq' ||
        !(kind === 'read' ? personalSocialTools(binding).canReadSpace : grant.publishQzone)) return
    const current = () => adapterFor(binding.target) === adapter && adapter.qzone === provider && isPersonalBindingCurrent(binding) &&
      options.isQqActionsCurrent?.() !== false && (kind === 'publish' || personalSocialTools(binding).canReadSpace)
    if (!current()) return
    const space = createAgentQzoneRuntime({ ledger, provider,
      personal: { read: grant.readQzone, publish: grant.publishQzone, interact: grant.interactQzone === true },
      getLimits: () => defaultSimRuntimeConfig(options.getSection()).qzone,
      diagnostics, ...(options.now ? { now: options.now } : {}) })
    return { interact: grant.interactQzone === true, current, space }
  }
  function publicationBinding(id: string) {
    return personalTargetList(id).find(binding => socialScope(binding, 'publish'))
  }
  async function personalSocialRecipient(binding: AgentBindingSnapshot, signal: AbortSignal, guard: () => boolean, source?: PersonalSocialSource) {
    const { target } = binding, adapter = adapterFor(target)
    const userId = target.kind === 'private' ? target.id : source?.message.authorId
    if (target.account.platform !== 'qq' || !userId || userId === target.account.id || !isPlatformIdentifier(userId) ||
        (target.kind === 'private' ? !adapter?.verifyPrivateFriend || privatePeerFor(target, adapter) !== userId : target.kind !== 'group' || !source)) return
    const { botId, scene } = personMemoryAddress(target, target.kind === 'private' ? userId : undefined)
    const subject = { identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: userId }
    const current = () => !signal.aborted && guard() && adapterFor(target) === adapter && isPersonalBindingCurrent(binding)
    if (!current()) return
    const redactions = await personMemory.getRedactions(subject)
    let friendVerifiedUntil = 0
    const authorize = async () => {
      if (!current() || redactions.disabled || redactions.scenes.some(rule => rule.disabled && rule.scene.kind === scene.kind && rule.scene.id === scene.id) ||
          !await personalContactAllowed(binding) || source && !await source.isCurrent() || !current()) return false
      if ((await personMemory.getRedactions(subject)).revision !== redactions.revision || !current()) return false
      if (target.kind === 'private' && Date.now() >= friendVerifiedUntil) {
        if (!await adapter!.verifyPrivateFriend!(target, { signal, isCurrent: current }) || !current()) return false
        friendVerifiedUntil = Date.now() + 2_000
      }
      return current()
    }
    return { userId, scene, redactions, current, authorize, refreshFriend() { friendVerifiedUntil = 0 } }
  }
  async function readPersonalSpace(id: string, key: string, signal: AbortSignal, guard: () => boolean, source?: PersonalSocialSource): Promise<PersonalSpaceView | undefined> {
    const binding = personalBindingFor(id, key)
    const scope = binding && socialScope(binding, 'read')
    if (!binding || !scope) return
    const { target } = binding
    const recipient = await personalSocialRecipient(binding, signal, () => guard() && scope.current(), source)
    if (!recipient) return
    const { userId, current, authorize, scene, redactions } = recipient
    const identity = 'personal:read:' + randomUUID()
    const execute = (operation: AgentQzoneOperation) => scope.space.execute({ binding, identity, actor: { kind: 'autonomous' },
      operation, signal, isCurrent: current, async ensureCurrent() {
        if (!current()) throw new Error('空间访问授权已失效')
      }, authorize, ...(target.kind === 'group' ? { readMember: (id, guard) => readGroupMember(target, id, guard.signal, guard.isCurrent) } : {}),
      allowsText: async text => options.allowsText?.(text, 'outgoing') !== false && options.allowsToolInput?.(text) !== false,
    })
    const result = await execute({ kind: target.kind === 'private' ? 'read' : 'visit', userId })
    recipient.refreshFriend()
    if (result.state !== 'confirmed' || !result.feeds || !await authorize()) return
    const visible = result.feeds.filter(feed => feed.text.trim() && options.allowsText?.(feed.text, 'incoming') !== false &&
      options.allowsToolInput?.(feed.text) !== false &&
      !isPersonMemoryRedacted({ scene, messageId: 'qzone:' + feed.postId, authorId: userId, at: feed.createdAt ?? 1,
        excerpt: feed.text }, feed.text, redactions))
    const posts = visible.map(({ text, createdAt }) => ({ text, ...(createdAt ? { createdAt } : {}) }))
    const visitId = result.visitId
    const react: PersonalSpaceView['react'] = scope.interact && visitId ? async (index, choice) => {
      const post = visible[index]
      if (!post) return 'failed'
      const operation: AgentQzoneOperation = choice.kind === 'like' ? { kind: 'like', userId, postId: post.postId, visitId }
        : { kind: 'comment', userId, postId: post.postId, visitId, text: prepareAgentQzoneText(choice.text, 'comment') }
      recipient.refreshFriend()
      const outcome = await actionExecutor.send('qzone:' + platformAccountKey(target.account), () => execute(operation))
      return outcome.state
    } : undefined
    return { posts, isCurrent: authorize, ...(react ? { react } : {}) }
  }
  async function publishPersonalSpace(id: string, text: string, signal: AbortSignal, guard: () => boolean) {
    const binding = publicationBinding(id)
    const scope = binding && socialScope(binding, 'publish')
    const body = prepareAgentQzoneText(text, 'publish')
    if (!binding || !scope || personalTargetList(id).some(row => body.includes(row.target.id) || body.includes(row.target.account.id))) {
      return { state: 'failed' as const }
    }
    const operation = { kind: 'publish', text: body } satisfies AgentQzoneOperation
    const identity = 'personal:publish:' + createHash('sha256').update(body).digest('hex')
    const current = () => !signal.aborted && guard() && scope.current()
    const result = await actionExecutor.send('qzone:' + platformAccountKey(binding.target.account), () =>
      scope.space.execute({ binding, identity, operation, actor: { kind: 'autonomous' }, signal, isCurrent: current,
        async ensureCurrent() { if (!current()) throw new Error('空间发表授权已失效') },
        authorize: async () => current(),
        allowsText: async value => options.allowsText?.(value, 'outgoing') !== false && options.allowsToolInput?.(value) !== false,
      }))
    return result.state === 'confirmed' && result.postId ? { state: 'confirmed' as const, postId: result.postId }
      : { state: result.state === 'unknown' ? 'unknown' as const : 'failed' as const }
  }
  async function likePersonalProfile(id: string, key: string, attempt: string, inherited: AbortSignal, guard: () => boolean, source?: PersonalSocialSource) {
    const binding = personalBindingFor(id, key)
    if (!binding || !personalSocialTools(binding).canLikeProfile) return 'failed'
    const { target } = binding, signal = AbortSignal.any([inherited, toolCancellation.signal, AbortSignal.timeout(15_000)])
    const recipient = await personalSocialRecipient(binding, signal, () => guard() && personalSocialTools(binding).canLikeProfile, source)
    if (!recipient || !await recipient.authorize()) return 'failed'
    const { userId, current, authorize } = recipient
    const user = { ...target.account, id: userId }
    const cooldownKey = 'shiloh:personal-profile-like:v1:' + createHash('sha256').update(JSON.stringify([platformAccountKey(target.account), userId])).digest('hex')
    if (await storage.set(cooldownKey, '1', { NX: true, PX: 86_400_000 }) !== 'OK') return 'failed'
    const result = await interactionWorkflow.execute({ binding, identity: 'personal:profile-like:' + attempt,
      plan: { version: 1, kind: 'profile-like', operations: [{ kind: 'profile-like', user, count: 1 }] }, signal, isCurrent: current,
      async ensureCurrent() { if (!await authorize()) throw new Error('资料点赞授权已失效') },
      async validateOperation(operation) {
        return operation.kind === 'profile-like' && operation.user.id === userId && operation.count === 1 &&
          (target.kind === 'private' || !!await readGroupMember(target, userId, signal, current))
      },
      dispatch: (action, dispatchGuard) => messageActions.interact!(action, dispatchGuard),
    })
    return result.state
  }
  async function ensurePersonalGroupBudget(target: ConversationAddress) {
    if (target.kind !== 'group') return
    const allowance = await runtime.groupTextBudget(target, options.now?.() ?? Date.now())
    if (allowance.dailyCostCny >= 0 && allowance.todayCostCny >= allowance.dailyCostCny ||
        allowance.maxTurns >= 0 && allowance.carriedTurns >= allowance.maxTurns) throw new Error('本群预算已用完')
  }
  async function sendPersonalEmoji(id: string, key: string, query: string, inherited: AbortSignal, guard: () => boolean, source?: PersonalSocialSource): Promise<DeliveryReceipt> {
    const binding = personalBindingFor(id, key), tool = emojiTool()
    const unavailable = { state: 'failed', code: 'emoji_unavailable' } as const
    if (!binding || !tool || !personalSocialTools(binding).canSendEmoji || options.allowsToolInput?.(query) === false) return unavailable
    const { target } = binding, signal = AbortSignal.any([inherited, toolCancellation.signal, AbortSignal.timeout(90_000)])
    const recipient = await personalSocialRecipient(binding, signal, () => guard() && personalSocialTools(binding).canSendEmoji && emojiTool() === tool, source)
    if (!recipient) return unavailable
    const { current, authorize } = recipient
    const ensureCurrent = async () => { if (!await authorize()) throw new Error('表情包发送授权已失效') }
    let receipt: DeliveryReceipt | undefined, selectedOnce = false, dispatched = false
    await tool.execute({ tags: [], query }, { binding, actor: { kind: 'autonomous' }, signal, isCurrent: current, ensureCurrent,
      recordUsage(model, usage) { options.recordTokens?.({ scope: 'agent:' + id, stage: 'agent-tool', model, usage }) },
      async sendImage(value, selected) {
        if (selectedOnce) return unavailable
        selectedOnce = true
        const isCurrent = () => current() && !selected?.signal.aborted && selected?.isCurrent() !== false
        const ensureSend = async () => {
          await ensureCurrent()
          await selected?.ensureCurrent?.()
          await ensurePersonalGroupBudget(target)
          if (!isCurrent()) throw new Error('表情包或会话来源已失效')
        }
        const image = validateAgentToolImage(value)
        try { await ensureSend() } catch { return unavailable }
        dispatched = true
        receipt = normalizeDeliveryReceipt(await messageActions.send({ version: 1, kind: 'message.send', target, binding,
          parts: [{ kind: 'image', resource: { kind: 'reference', value: 'base64://' + image.base64 }, ...(image.presentation ? { presentation: image.presentation } : {}) }] },
          { isCurrent, ensureCurrent: ensureSend, signal: selected ? AbortSignal.any([signal, selected.signal]) : signal }))
        return receipt
      },
    })
    return receipt ?? (dispatched ? { state: 'unknown' } : unavailable)
  }
  if (options.personalSeeds?.length) {
    const publicSearch = options.toolRegistry?.builtIn?.find(tool => tool.name === 'searchInformationTool' && tool.effect === 'read')
    personal = createAgentPersonalRuntime({
      redis: storage, seeds: options.personalSeeds, ...(options.now ? { now: options.now } : {}),
      isCurrent: isRunning,
      model: (request, signal, current, ensureCurrent) => options.YTapi(request, options.getExecutionConfig(), signal, current, ensureCurrent),
      allowsText: text => options.allowsToolInput?.(text) !== false && options.allowsText?.(text, 'outgoing') !== false,
      async targets(agentId) {
        const rows: Awaited<ReturnType<PersonalPorts['targets']>>[number][] = []
        for (const binding of personalTargetList(agentId)) {
          const { kind, id } = binding.target
          if (kind === 'group' && isPersonalBindingCurrent(binding)) {
            const history = await runtime.personalGroupActivity(binding.target)
            if (history && isPersonalBindingCurrent(binding)) rows.push({ key: personalTargetKey(binding), kind, label: '群 ' + id, history, ...personalSocialTools(binding) })
          } else if (kind === 'private' && await personalContactAllowed(binding)) {
            const name = adapterFor(binding.target)?.conversationName?.(binding.target)
            const label = name && options.allowsToolInput?.(name) !== false && options.allowsText?.(name, 'incoming') !== false ? name : '好友 ' + id
            rows.push({ key: personalTargetKey(binding), kind, label, ...personalSocialTools(binding) })
          }
        }
        return rows
      },
      async groupContext(agentId, key, guard) {
        const binding = personalBindingFor(agentId, key)
        if (!binding || binding.target.kind !== 'group' || !await personalContactAllowed(binding)) return undefined
        const context = await runtime.readPersonalWorkContext(binding, () => guard() && isPersonalBindingCurrent(binding),
          value => options.allowsText?.(value, 'incoming') !== false && options.allowsToolInput?.(value) !== false)
        return context && { messages: context.messages, isCurrent: async () => await context.isCurrent() && await personalContactAllowed(binding) }
      },
      async reservation(agentId, key, goalId) {
        const binding = personalBindingFor(agentId, key)
        return binding && isPersonalBindingCurrent(binding) ? commitments.ownedReservation(binding, goalId) : undefined
      },
      async reserve(agentId, key, goalId, source, at, message, guard, contextCurrent) {
        const binding = personalBindingFor(agentId, key)
        const current = () => !!binding && guard() && isPersonalBindingCurrent(binding)
        if (!binding || !current() || options.allowsText?.(message, 'outgoing') === false ||
            !await personalContactAllowed(binding) || !await contextCurrent()) return undefined
        const config = defaultSimRuntimeConfig(options.getSection())
        if (config.toolPolicy.denyTools.includes('commitmentTool') || config.toolPolicy.groups[binding.target.id]?.includes('commitmentTool')) return undefined
        return commitments.reserveOwned(binding, goalId, source, at, message, current)
      },
      async verifyContact(agentId, key, proof, signal, guard) {
        const binding = personalBindingFor(agentId, key)
        return binding ? verifyPersonalText(binding, proof, signal, guard) : undefined
      },
      async contact(agentId, key, text, inheritedSignal, guard, contextCurrent, beforeDispatch) {
        const binding = personalBindingFor(agentId, key)
        const clean = sanitizeFinalReplyText(text)
        if (!binding || !clean) return { state: 'failed', code: 'contact_unavailable' }
        const { target } = binding, adapter = adapterFor(target), token = agentBindingToken(binding)
        const signal = AbortSignal.any([inheritedSignal, AbortSignal.timeout(15_000), toolCancellation.signal])
        const current = () => !signal.aborted && guard() && adapterFor(target) === adapter &&
          bindingIsCurrent(target, token) && isPersonalBindingCurrent(binding)
        const ensureCurrent = async () => {
          if (!current() || !await personalContactAllowed(binding)) throw new Error('主动联系权限已改变')
          await ensurePersonalGroupBudget(target)
          if (target.kind === 'private' && !await adapter?.verifyPrivateFriend?.(target, { signal, isCurrent: current })) {
            throw new Error('好友关系未核实')
          }
          if (!current() || !await personalContactAllowed(binding) || contextCurrent && !await contextCurrent() || !current()) {
            throw new Error('主动联系权限或本群资料已改变')
          }
        }
        try { await ensureCurrent() } catch { return { state: 'failed', code: 'contact_unavailable' } }
        return messageActions.send({ version: 1, kind: 'message.send', target, binding, parts: [{ kind: 'text', text: clean }] },
          { isCurrent: current, ensureCurrent, signal, ...(beforeDispatch ? { beforeDispatch } : {}) })
      },
      ...(publicSearch ? { research: async (agentId: string, query: string, signal: AbortSignal, guard: () => boolean) => {
        const binding = personalTargetList(agentId).find(row => bindingIsCurrent(row.target, agentBindingToken(row)))
        if (!binding || options.allowsToolInput?.(query) === false) return undefined
        const current = () => guard() && !signal.aborted && bindingIsCurrent(binding.target, agentBindingToken(binding))
        const result = await publicSearch.execute({ query }, { binding, actor: { kind: 'autonomous' }, signal, isCurrent: current })
        return current() && result.status === 'succeeded' ? result.content : undefined
      } } : {}),
      ...(options.codingWorker ? { coding: options.codingWorker } : {}),
      capabilities: coreCapabilities,
      ...(personalSpaceLedger ? { social: { revision(id) {
        const grant = socialGrants.find(row => row.agentId === id && (row.readQzone || row.publishQzone || row.interactQzone || row.likeProfile || row.sendEmoji))
        return grant && createHash('sha256').update(JSON.stringify(grant)).digest('hex')
      }, canPublishSpace: id => !!publicationBinding(id),
        publishSpace: publishPersonalSpace, readSpace: readPersonalSpace, likeProfile: likePersonalProfile, sendEmoji: sendPersonalEmoji } } : {}),
      capabilityOrigin: (agentId, key) => {
        const binding = personalBindingFor(agentId, key)
        return binding && capabilityBindingCurrent(binding) ? capabilityOrigin(binding) : undefined
      },
      workSourceCurrent,
      ...(options.personalToolAuthor ? { publishTool: options.personalToolAuthor } : {}),
      ...(options.personalFollowFeed ? { followFeed: (url: string, isCurrent: () => boolean, signal: AbortSignal) =>
        actionExecutor.run({ signal, isCurrent }, guard => options.personalFollowFeed!(url, guard.isCurrent, signal)) } : {}),
      recordUsage: (agentId, stage, reply) => options.recordTokens?.({ scope: 'agent:' + agentId, stage, model: String(reply.model ?? ''), usage: reply.usage }),
      completed: (operation, outcome, durationMs, code) => diagnostics.emit({ stage: 'runtime', operation, outcome,
        ...(durationMs === undefined ? {} : { durationMs }), ...(code ? { code } : {}) }),
      failed: (operation, error, code, details) => diagnostics.emit({ stage: 'runtime', operation, outcome: 'failed',
        ...(code ? { code } : {}), ...(details ? { details } : {}), error }),
    })
  }

  async function contactPreference(incoming: IncomingMessage, binding: AgentBindingSnapshot): Promise<boolean> {
    if (!personal || incoming.conversation.kind !== 'private' || !incoming.messageId) return false
    const text = incoming.text.trim().replace(/[。！!]+$/u, '')
    const preference = /^(?:\.主动私聊\s*关|以后等我来找你|以后别主动私聊我|不要主动私聊我)$/u.test(text) ? 'off'
      : /^(?:\.主动私聊\s*开|允许主动联系我|可以主动私聊我)$/u.test(text) ? 'on' : undefined
    if (!preference) return false
    const target = binding.target, token = agentBindingToken(binding)
    const current = () => isRunning() && bindingIsCurrent(target, token) && privatePeerFor(target) === incoming.sender.id
    if (current() && !await inbox.isRecalled(target, incoming.messageId) && current()) {
      await storage.set(personalContactKey(binding), preference)
      await messageActions.send({ version: 1, kind: 'message.send', target, binding,
        parts: [{ kind: 'text', text: preference === 'off' ? '好，等你来找我。' : '好，有合适的话题我会来找你。' }] }, { isCurrent: current })
    }
    return true
  }

  const groupControlCurrent = (binding: AgentBindingSnapshot) => {
    const { target } = binding
    return isRunning() && target.kind === 'group' && adapterFor(target)?.isReady() === true &&
      bindingIsCurrent(target, agentBindingToken(binding)) && !privacyBlocked(platformAccountKey(target.account))
  }
  const usesEventDrivenGroupGovernance = (target: ConversationAddress) => target.kind === 'group' && target.account.platform === 'qq' &&
    options.usesEventDrivenGroupGovernance?.(target.id) === true
  async function groupControlSource(target: ConversationAddress, id: string, guard: { signal: AbortSignal; isCurrent(): boolean }, nativeText = false) {
      if (!isMessageId(id) || await inbox.isRecalled(target, id) || !guard.isCurrent()) return undefined
      const adapter = adapterFor(target)
      const source = nativeText && adapter?.readModerationMessage
        ? await adapter.readModerationMessage(target, id, guard) : await adapter?.readMessage?.(target, id, guard)
      const binding = bindingFor(target)?.binding
      if (!source || !binding || source.messageId !== id || conversationAddressKey(source.conversation) !== conversationAddressKey(target) ||
          isSenderBlocked(source.sender, target.account) || options.allowsText?.(source.text, 'incoming') === false || options.allowsToolInput?.(source.text) === false) return undefined
      const { botId, scene } = personMemoryAddress(target, privatePeerFor(target, adapter))
      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: source.sender.id })
      const excerpt = source.text.trim() || '[非文字消息]'
      return guard.isCurrent() && !await inbox.isRecalled(target, id) &&
        !isPersonMemoryRedacted({ scene, messageId: id, authorId: source.sender.id, at: source.occurredAt, excerpt }, excerpt, redactions) ? source : undefined
  }
  async function interruptForbiddenInput(adapter: PlatformConnectionAdapter, source: IncomingMessage) {
    const target = source.conversation, binding = bindingFor(target)?.binding
    if (!options.forbiddenInput || target.kind !== 'group' || !binding || !groupControlCurrent(binding) ||
        source.binding && !isSameBinding(source.binding, binding)) return
    const key = conversationAddressKey(target), account = platformAccountKey(target.account)
    runtime.invalidateConversation(target)
    textConversation.invalidate(target)
    textTrigger.invalidate(target)
    for (const invalidate of pendingSends.get(key) ?? []) if (!controlPendingSends.has(invalidate)) invalidate()
    for (const invalidate of pendingTools.get(key) ?? []) invalidate()
    for (const [invalidate, entry] of memoryTurns.get(account) ?? []) if (entry.targetKey === key && entry.requiresAI) invalidate()
    const text = sanitizeFinalReplyText(options.forbiddenInput.replyText)
    const id = source.messageId
    if (!text || !id || options.allowsText?.(text, 'outgoing') === false || options.allowsToolInput?.(text) === false) return
    const signal = AbortSignal.any([toolCancellation.signal, AbortSignal.timeout(15_000)])
    const isCurrent = () => !signal.aborted && groupControlCurrent(binding) && !isSenderBlocked(source.sender, binding.target.account)
    const ensureCurrent = async () => {
      if (!isCurrent() || await inbox.isRecalled(target, id)) throw new Error('受限消息来源已撤回')
      const observed = await adapter.readMessage?.(target, id, { signal, isCurrent })
      if (!observed || observed.messageId !== id || observed.text !== source.text ||
          platformAccountKey(observed.sender) !== platformAccountKey(source.sender) || observed.occurredAt !== source.occurredAt ||
          options.allowsText?.(observed.text, 'incoming') !== false || !isCurrent()) throw new Error('受限消息来源已改变')
    }
    await ensureCurrent()
    const receipt = 'agent:forbidden-input:v1:' + gameHash([agentBindingIdentity(binding), id])
    if (await storage.set(receipt, '1', { NX: true, PX: 86_400_000 }) !== 'OK') return
    await controlMessageActions.send({ version: 1, kind: 'message.send', target, binding, parts: [{ kind: 'text', text }] },
      { signal, isCurrent, ensureCurrent })
  }
  const groupControl = options.groupControl && createAgentGroupControl({
    store: storage, ...(options.now ? { now: options.now } : {}),
    base: binding => options.groupPolicy?.(binding) ?? defaultAgentGroupPolicy,
    ...(options.groupControl.seedSamples ? { seedSamples: options.groupControl.seedSamples } : {}),
    current: groupControlCurrent,
    usesLegacyGovernance: binding => !usesEventDrivenGroupGovernance(binding.target),
    policyCurrent: binding => isRunning() && bindingIsCurrent(binding.target, agentBindingToken(binding)),
    async manager(binding, actor, policy, guard) {
      if (binding.target.account.platform !== 'qq' || binding.target.account.namespace !== 'global') return false
      const observed = await readGroupMember(binding.target, actor, guard.signal, guard.isCurrent)
      return !!observed && observed.member.role !== 'unknown' && (['admin', 'owner'].includes(observed.member.role) ||
        options.groupControl?.operators?.includes(actor) === true ||
        (policy.rules?.['groupModeration.admins'] ?? []).includes(actor) ||
        (policy.rules?.['groupModeration.globalAdmins'] ?? []).includes(actor))
    },
    async readyMember(binding, member, guard) {
      const observed = await readGroupMember(binding.target, member, guard.signal, guard.isCurrent)
      return !!observed && observed.member.role !== 'unknown'
    },
    async noticeValues(binding, member, guard, joined) {
      const observed = joined ? await readGroupMember(binding.target, member, guard.signal, guard.isCurrent) : undefined
      const groupName = adapterFor(binding.target)?.conversationName?.(binding.target) ?? binding.target.id
      const profile = observed?.member.profile
      return {
        groupName, nickname: profile?.nickname ?? '',
        card: profile?.conversationName ?? '', displayName: observed?.member.displayName ?? member,
      }
    },
    source: (target, id, guard) => groupControlSource(target, id, guard, true),
    async send(binding, parts, guard, replyTo) {
      const clean = parts.flatMap<(typeof parts)[number]>(part => {
        if (part.kind !== 'text') return [part]
        const text = sanitizeFinalReplyText(part.text)
        return text && options.allowsToolInput?.(text) !== false ? [{ kind: 'text' as const, text }] : []
      })
      if (!clean.length) return { state: 'failed', code: 'forbidden_text' }
      const quote = replyTo && await inbox.canReply(binding.target, replyTo) ? replyTo : undefined
      return controlMessageActions.send({ version: 1, kind: 'message.send', target: binding.target, binding, parts: clean,
        ...(quote ? { replyTo: quote } : {}) }, guard)
    },
    ...(options.groupControl.render ? { render: options.groupControl.render } : {}),
    async bundle(binding, items, guard) {
      return await controlMessageActions.sendBundle?.({ version: 1, kind: 'message.bundle.send', target: binding.target, binding, items }, guard) ??
        { state: 'failed', code: 'bundle_delivery_unavailable' }
    },
    allowsText: text => options.allowsToolInput?.(text) !== false && options.allowsText?.(text, 'outgoing') !== false,
    report: error => diagnostics.emitFailure({ stage: 'runtime', operation: 'group_control', outcome: 'failed', code: 'group_control_failed', error }),
  })
  async function forwardModeration(binding: AgentBindingSnapshot, sources: readonly IncomingMessage[], guard: { signal: AbortSignal; isCurrent(): boolean; ensureCurrent(): Promise<void> }) {
    const chunks = sources.flatMap(source => {
      const safe = sanitizeFinalReplyText(source.text)
      if (!safe || options.allowsText?.(safe, 'outgoing') === false || options.allowsToolInput?.(safe) === false) return []
      const points = Array.from(safe)
      const text = []
      for (let index = 0; index < points.length; index += 2000) {
        const part = points.slice(index, index + 2000).join('')
        if (part.trim()) text.push(part)
      }
      return text
    })
    if (!chunks.length) return
    const digest = gameHash([agentBindingIdentity(binding), sources.map(source => [source.sender.id, source.messageId])])
    for (let index = 0; index < chunks.length; index += 10) {
      const texts = ['本群折叠消息原文', ...chunks.slice(index, index + 10)]
      const items = texts.map(text => ({ parts: [{ kind: 'text' as const, text }] }))
      const key = 'agent:group-control:v1:fold-forward:' + digest + ':' + index
      await guard.ensureCurrent()
      if (await storage.set(key, 'pending', { NX: true, PX: 7 * 86_400_000 }) !== 'OK') return
      const receipt = await controlMessageActions.sendBundle?.({ version: 1, kind: 'message.bundle.send', target: binding.target, binding, items }, guard) ??
        { state: 'failed' as const }
      await storage.set(key, receipt.state, { PX: 7 * 86_400_000 })
      if (receipt?.state !== 'sent') {
        diagnostics.emitFailure({ stage: 'delivery', operation: 'moderation_fold_forward',
          outcome: receipt?.state === 'unknown' ? 'unknown' : 'failed',
          code: receipt?.state === 'unknown' ? 'moderation_fold_forward_unconfirmed' : 'moderation_fold_forward_rejected' })
        return
      }
    }
    diagnostics.emit({ stage: 'delivery', operation: 'moderation_fold_forward', outcome: 'succeeded', code: 'moderation_fold_forward_confirmed' })
  }
  const moderation = options.unifiedGroupChat && options.adapters.some(adapter => adapter.moderateMessage) ? createAgentGroupModeration({
    redis: storage, ...(options.now ? { now: options.now } : {}),
    ...(options.groupPolicy ? { policy: options.groupPolicy } : {}),
    ...(groupControl ? { loadPolicy: groupControl.read, samples: groupControl.corpus,
      addSample: (binding, source, guard) => groupControl.addSample(binding, source, 'auto', guard) } : {}),
    isCurrent: binding => !usesEventDrivenGroupGovernance(binding.target) && groupControlCurrent(binding),
    source: groupControlSource,
    forward: forwardModeration,
    async memberLevel(source, guard) {
      const member = await readGroupMember(source.conversation, source.sender.id, guard.signal, guard.isCurrent)
      const level = member?.member.profile?.level
      return level && /^\d{1,3}$/u.test(level) ? Number(level) : undefined
    },
    async notify(binding, source, admins, text, guard) {
      const adapter = adapterFor(binding.target)
      const safe = sanitizeFinalReplyText(text)
      if (!safe || !adapter?.verifyPrivateFriend || options.allowsText?.(safe, 'outgoing') === false || options.allowsToolInput?.(safe) === false) return false
      let sent = false
      for (const id of admins.filter(id => id !== source.sender.id && id !== adapter.botUserId)) {
        const target = { kind: 'private' as const, account: binding.target.account, id }
        const receiver = bindingFor(target)?.binding
        if (!receiver || receiver.connectionId !== binding.connectionId || isSenderBlocked({ ...target.account, id }, target.account)) continue
        const ensureCurrent = async () => {
          await guard.ensureCurrent()
          const admin = await readGroupMember(binding.target, id, guard.signal, guard.isCurrent)
          if (!admin || admin.member.role === 'unknown' || !await adapter.verifyPrivateFriend!(target, guard)) throw new Error('审核证据接收者权限已改变')
          const fresh = source.messageId && await groupControlSource(binding.target, source.messageId, guard, true)
          if (!fresh || fresh.text !== source.text || fresh.sender.id !== source.sender.id || fresh.occurredAt !== source.occurredAt) {
            throw new Error('审核原文已改变')
          }
        }
        try { await ensureCurrent() } catch { continue }
        const key = 'agent:group-control:v1:evidence:' + gameHash([agentBindingIdentity(binding), source.messageId, id])
        if (await storage.set(key, 'pending', { NX: true, PX: 7 * 86_400_000 }) !== 'OK') continue
        const receipt = await controlMessageActions.send({ version: 1, kind: 'message.send', target, binding: receiver,
          parts: [{ kind: 'text', text: '群 ' + binding.target.id + ' 审核证据\n' + safe }] }, { ...guard, ensureCurrent })
        await storage.set(key, receipt.state, { PX: 7 * 86_400_000 })
        if (receipt.state === 'sent') sent = true
        if (receipt.state === 'unknown') break
      }
      return sent
    },
    async canModerate(source, guard) {
      const { conversation: target, sender } = source, adapter = adapterFor(target)
      if (!guard.isCurrent()) return 'moderation_scope_changed'
      if (!adapter?.moderateMessage) return 'moderation_unavailable'
      if (sender.id === adapter.botUserId) return 'moderation_self_source'
      const bot = await readGroupMember(target, adapter.botUserId, guard.signal, guard.isCurrent)
      if (!guard.isCurrent()) return 'moderation_scope_changed'
      if (!bot) return 'moderation_bot_role_unverified'
      if (bot.member.role !== 'owner' && bot.member.role !== 'admin') return 'moderation_bot_not_admin'
      const member = await readGroupMember(target, sender.id, guard.signal, guard.isCurrent)
      if (!guard.isCurrent()) return 'moderation_scope_changed'
      if (!member) return 'moderation_member_role_unverified'
      return member.member.role === 'member' ? true : 'moderation_member_protected'
    },
    model: (request, guard) => options.YTapi(request, options.getExecutionConfig(), guard.signal, guard.isCurrent, guard.ensureCurrent),
    async dispatch(binding, source, action, guard, effect) {
      const target = binding.target, adapter = adapterFor(target)
      const ensureCurrent = async () => {
        await guard.ensureCurrent()
        if (!source.messageId || await inbox.isRecalled(target, source.messageId) || !guard.isCurrent()) throw new Error('群管理来源已失效')
      }
      if (action === 'warn') {
        const replyTo = source.messageId && await inbox.canReply(target, source.messageId) ? source.messageId : undefined
        const notice = sanitizeFinalReplyText(effect?.notice || '请留意群聊秩序，避免重复刷屏或发送广告。')
        const mentions = []
        for (const id of effect?.mentions ?? []) {
          const member = await readGroupMember(target, id, guard.signal, guard.isCurrent)
          if (member && member.member.role !== 'unknown') mentions.push({ kind: 'mention' as const, user: member.member.user })
        }
        const result = await controlMessageActions.send({ version: 1, kind: 'message.send', target, binding,
          ...(replyTo ? { replyTo } : {}), parts: [...mentions, { kind: 'text', text: notice }] },
          { ...guard, ensureCurrent })
        if (result.state === 'sent') return { state: 'confirmed' }
        if (result.state === 'unknown') return result
        return { state: 'failed', code: result.code ?? 'moderation_rejected' }
      }
      if (!adapter?.moderateMessage) return { state: 'failed', code: 'moderation_unavailable' }
      const result = await adapter.moderateMessage(source, action === 'fold' ? 'recall' : action, { ...guard, ensureCurrent }, effect?.muteSeconds)
      if (result.state === 'confirmed' && (action === 'recall' || action === 'fold') && source.messageId && guard.isCurrent()) {
        try {
          if (action === 'fold' && (effect?.forward ?? options.groupPolicy?.(binding).forwardFolded))
            await forwardModeration(binding, [source], guard)
        } catch (error) {
          diagnostics.emitFailure({ stage: 'delivery', operation: 'moderation_fold_forward', outcome: 'unknown', code: 'moderation_fold_forward_unconfirmed', error })
        } finally {
          try { await acceptEvent(adapter, { kind: 'recall', target, messageId: source.messageId }) }
          catch (error) {
            diagnostics.emitFailure({ stage: 'runtime', operation: 'moderation_recall_cleanup', outcome: 'failed', code: 'moderation_recall_cleanup_failed', error })
          }
        }
      }
      return result
    },
    allowsText: text => options.allowsText?.(text, 'incoming') !== false && options.allowsToolInput?.(text) !== false,
    withScope(binding, messageId, run) {
      return diagnostics.withScope({ kind: 'conversation', binding, messageId }, 'group_moderation', run)
    },
    observe(_binding, _messageId, state, action, { step, code, error }) {
      diagnostics.emitFailure({ stage: 'tool', operation: action ? 'moderation_' + action : 'group_moderation', outcome: state === 'confirmed' ? 'succeeded' : state,
        ...(state === 'confirmed' && action === 'fold' ? { code: 'moderation_fold_recall_confirmed' } : code === undefined ? {} : { code }),
        ...(error === undefined ? {} : { error }),
        ...(state === 'confirmed' ? {} : { details: { step,
          ...(step === 'moderation_receipt_save' ? {} : state === 'unknown' ? { result: 'confirmation_pending' } :
            step === 'moderation_dispatch' ? {} : { dispatched: false, result: 'not_dispatched' }) } }) })
    },
  }) : undefined
  const management: AgentManagementModules | undefined = options.managementBindings && (() => {
    const bindings = options.managementBindings!
    const profiles = createAgentProfileManagement({ redis: storage, bindings, ...(options.now ? { now: options.now } : {}) })
    // Reuse the runtime's exact store: cancellation must reach its in-flight invalidation listeners.
    const trusteeship = createAgentTrusteeshipManagement({ store: commitments.store, redis: storage, bindings,
      ...(options.now ? { now: options.now } : {}) })
    function authority(context: AgentManagementContext): AgentManagementContext {
      const signal = AbortSignal.any([context.signal, toolCancellation.signal, ...(options.signal ? [options.signal] : [])])
      const invalid = (): never => { throw new AgentManagementError('conflict') }
      const parentCheck = captureSynchronousGuardCheck(context, invalid)
      const current = () => { try { return !signal.aborted && isRunning() && context.isCurrent() } catch { return false } }
      const authority = parentCheck ? createSynchronousGuard(signal, () => {
        const accepted = observeCurrent(() => {
          parentCheck()
          // Runtime hooks may synchronously revoke the parent request without aborting it.
          try { if (!isRunning()) return false; parentCheck() } catch { return false }
          return true
        })
        if (!accepted) invalid()
      }, invalid) : { signal, isCurrent: current,
        ensureCurrent() { context.ensureCurrent(); if (!current()) invalid() } }
      const { ensureCurrent } = authority
      return { ...authority, ...(context.binding ? { binding: context.binding } : {}),
        ...(context.profileForget ? { profileForget: context.profileForget } : {}),
        async authorize(operation, binding, guard) {
          const ownerCheck = captureSynchronousGuardCheck(authority, invalid), selectedCheck = captureSynchronousGuardCheck(guard, invalid)
          const selected = ownerCheck && selectedCheck ? createSynchronousGuard(signal, () => {
            const accepted = observeCurrent(() => {
              ownerCheck()
              selectedCheck()
              return true
            })
            if (!accepted) invalid()
          }, invalid) : { signal, isCurrent: () => authority.isCurrent() && guard.isCurrent(),
            ensureCurrent() { ensureCurrent(); guard.ensureCurrent() } }
          selected.ensureCurrent()
          const result = await context.authorize(operation, binding, selected)
          selected.ensureCurrent()
          return result
        },
      }
    }
    async function invoke<T>(context: AgentManagementContext, action: (guard: AgentManagementContext) => Promise<T>) {
      const guard = authority(context)
      guard.ensureCurrent()
      const result = await action(guard)
      guard.ensureCurrent()
      return result
    }
    async function changeProfile<T>(context: AgentManagementContext, userId: string, operation: 'profiles.delete' | 'profiles.delete-field',
      action: (guard: AgentManagementContext) => Promise<T>, cleanupSubjectId?: string) {
      return invoke(context, async guard => {
        const binding = guard.binding
        if (!binding) throw new AgentManagementError('invalid_request')
        const ensureBinding = () => {
          guard.ensureCurrent()
          const live = bindings.resolve(binding.target)
          if (!live || conversationAddressKey(live.target) !== conversationAddressKey(binding.target) ||
              agentBindingToken(live) !== agentBindingToken(binding)) throw new AgentManagementError('conflict')
        }
        ensureBinding()
        const decision = await guard.authorize(operation, binding, { signal: guard.signal,
          isCurrent: () => { try { ensureBinding(); return true } catch { return false } }, ensureCurrent: ensureBinding })
        ensureBinding()
        if (decision !== 'allowed') throw new AgentManagementError(decision === 'denied' ? 'forbidden' : 'unavailable')
        // Invalidate existing source consumers before the first storage await. Future turns wait
        // until the real store has committed its tombstones, then re-read the privacy versions.
        const at = options.now?.() ?? Date.now(), cutoff = guard.profileForget
        if (cutoff && (operation !== 'profiles.delete' || cutoff.userId !== cleanupSubjectId || cutoff.bindingToken !== agentBindingToken(binding) ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(cutoff.operationId) ||
            !Number.isSafeInteger(cutoff.through) || cutoff.through < 0 || cutoff.through > at)) throw new AgentManagementError('invalid_request')
        const through = cutoff?.through ?? at
        const finishAdmission = beginPrivacyAdmission(binding)
        try {
          const result = await action(guard); ensureBinding()
          const invalidateProfileCognition = async () => {
            const before = through
            let sourceIds: string[] | undefined
            if (operation === 'profiles.delete-field') {
              const { botId, scene } = personMemoryAddress(binding.target, privatePeerFor(binding.target))
              const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: userId })
              sourceIds = (await cognitionStore.read(binding.agentId)).sources.filter(source => source.status === 'active' && source.authorId === userId &&
                conversationAddressKey(source.conversation) === conversationAddressKey(binding.target) &&
                isPersonMemoryRedacted({ scene, authorId: userId, messageId: source.nativeId, at: source.occurredAt, excerpt: source.content }, source.content, redactions)).map(source => source.id)
            }
            if (!sourceIds || sourceIds.length) await cognition.invalidate(binding.agentId, {
              id: cutoff ? `profile:${cutoff.operationId}` : `profile:${createHash('sha256').update(JSON.stringify([
                operation, conversationAddressKey(binding.target), userId, before, sourceIds ?? null,
              ])).digest('hex')}`,
              account: binding.target.account, authorId: userId, conversation: binding.target, before,
              ...(sourceIds ? { sourceIds } : {}),
            }, { isCurrent: () => { try { ensureBinding(); return true } catch { return false } }, signal: guard.signal })
          }
          if (cleanupSubjectId !== undefined || result !== false && options.cognition?.enabled === true) {
            const subject = { account: binding.target.account, agentId: binding.agentId, subjectId: cleanupSubjectId ?? userId, target: binding.target, through }
            const cleanupGuard = sourceCleanupGuard(() => {
              try { ensureBinding(); return true } catch { return false }
            }, ensureBinding, guard.signal)
            const results = await Promise.allSettled([
              ...(cleanupSubjectId !== undefined ? [
                ...(options.localEmojiCleanup ? [completeLocalEmojiCleanup(cleanup => options.localEmojiCleanup!.purgeSubject(subject, cleanup), cleanupGuard)] : []),
                completeSemanticMemoryCleanup(subject, cleanupGuard),
                completeConversationMemoryCleanup(subject, cleanupGuard),
                completeSourceMemoryCleanup(subject, cleanupGuard),
                completeGroupMemoryCleanup(subject, cleanupGuard),
              ] : []),
              ...(options.cognition?.enabled === true ? [invalidateProfileCognition()] : []),
            ])
            const rejected = results.find(result => result.status === 'rejected')
            if (rejected?.status === 'rejected') throw rejected.reason
          }
          ensureBinding(); return result
        }
        finally { finishAdmission() }
      })
    }
    return {
      profiles: {
        list: context => invoke(context, guard => profiles.list(guard)),
        remove: (userId, context) => changeProfile(context, userId, 'profiles.delete', guard => profiles.remove(userId, guard), userId),
        removeField: (userId, field, value, context) => changeProfile(context, userId, 'profiles.delete-field', guard => profiles.removeField(userId, field, value, guard)),
      },
      trusteeship: {
        overview: context => invoke(context, async guard => ({ ...await trusteeship.overview(guard) })),
        cancelCommitment: (scopeKey, id, context) => invoke(context, guard => trusteeship.cancelCommitment(scopeKey, id, guard)),
        deleteDelegated: (scopeKey, id, context) => invoke(context, guard => trusteeship.deleteDelegated(scopeKey, id, guard)),
        clearFailLog: context => invoke(context, guard => trusteeship.clearFailLog(guard)),
      },
    } satisfies AgentManagementModules
  })()
  const textPersonMemory = createTextPersonMemory({
    redis: storage, memory: personMemory,
    ...(options.personProfileExtract ? { extract: options.personProfileExtract } : {}),
    config: () => options.memorySystem,
    token: textBindingToken,
    current(batch) {
      const target = batch.binding.target
      const selected = bindingFor(target)
      return isRunning() && conversationEnabled(target) && !!textInboxFor(target) &&
        !!selected && textBindingToken(selected.binding) === batch.token &&
        (target.kind !== 'private' || privatePeerFor(target) === batch.subjectId && batch.peerId === batch.subjectId) &&
        batch.messages.every(row => options.allowsText?.(row.text, 'incoming') !== false)
    },
    available: target => isRunning() && allowsConversationAI(target) && adapterFor(target)?.isReady() === true && !privacyBlocked(platformAccountKey(target.account)),
    begin: beginMemoryTurn,
    isRecalled: inbox.isRecalled,
    logger, diagnostics,
    ...(options.recordTokens ? { recordUsage: options.recordTokens } : {}),
    ...(options.now ? { now: options.now } : {}),
  })
  const conversationMemory = createConversationMemory({
    redis: storage, memory: personMemory,
    midterm: () => options.midtermMemory,
    episodic: () => options.episodicMemory,
    ...(options.summarizeConversation ? { summarize: options.summarizeConversation } : {}),
    resolve(target) {
      if (!isRunning() || !conversationEnabled(target)) return undefined
      const binding = bindingFor(target)?.binding
      return binding && { binding }
    },
    available: target => isRunning() && allowsConversationAI(target) && adapterFor(target)?.isReady() === true && !privacyBlocked(platformAccountKey(target.account)),
    privatePeer: privatePeerFor, isRecalled: inbox.isRecalled, recalledMessageIds: inbox.recalledMessageIds, begin: beginMemoryTurn,
    ...(options.observeExecutionCurrent ? { observeCurrent } : {}),
    isRunning, allowsText: text => options.allowsText?.(text, 'incoming') !== false && options.allowsText?.(text, 'outgoing') !== false,
    logger, diagnostics, ...(options.recordTokens ? { recordUsage: options.recordTokens } : {}), ...(options.now ? { now: options.now } : {}),
  })
  function readTopicContext(binding: AgentBindingSnapshot, authorId: string, messageId: string, text: string, existing: readonly string[],
    isCurrent: () => boolean, signal?: AbortSignal) {
    const token = agentBindingToken(binding)
    const guard = () => {
      const live = bindingFor(binding.target)
      return !!live && isCurrent() && isRunning() && !signal?.aborted && agentBindingToken(live.binding) === token
    }
    return conversationMemory.readTopic(binding, { query: text, authorId, messageId, existing, isCurrent: guard, ...(signal ? { signal } : {}),
      ...(/提醒|预约|待办|承诺|托付/u.test(text) ? { async commitments(): Promise<ConversationTopicCommitment[]> {
        const ensure = async () => { if (!guard()) throw new Error('话题承诺的会话授权已改变') }
        const rows = await commitments.store.listActiveCommitments(ensure)
        return rows.filter(task => task.scope?.agentId === binding.agentId && task.creator_id === authorId &&
          conversationAddressKey(task.scope.target) === conversationAddressKey(binding.target) && task.bindingIdentity === agentBindingIdentity(binding))
          .map(task => ({ id: task.id, authorId, sourceId: task.groupSource?.messageId ?? task.privateRequest?.messageId ?? '',
            intent: task.intent, status: task.status, due: task.next_run_at }))
      } } : {}),
    })
  }
  const conversationMemoryCleanup: AgentConversationMemoryCleanup = Object.freeze({
    async purgeSubject(input: AgentConversationMemoryPurgeSubject, authority: AgentConversationMemoryCleanupGuard): Promise<AgentConversationMemoryCleanupReceipt> {
      conversationCleanupSelector(input)
      const owned = { ...input, account: { ...input.account },
        ...(input.target ? { target: { ...input.target, account: { ...input.target.account } } } : {}) }
      const guard = sourceCleanupGuard(() => authority.isCurrent(), () => authority.ensureCurrent(), authority.signal)
      await guard.ensureCurrent()
      const key = platformAccountKey(owned.account), targetKey = owned.target && conversationAddressKey(owned.target)
      privacyAdmissions.set(key, (privacyAdmissions.get(key) ?? 0) + 1)
      // A model holding old conversation context cannot label its late episode with the new generation.
      for (const [invalidate, turn] of memoryTurns.get(key) ?? []) if (turn.agentId === owned.agentId && (!targetKey || turn.targetKey === targetKey)) invalidate()
      try {
        const receipt = await conversationMemory.purgeSubject(owned, guard)
        await guard.ensureCurrent()
        return receipt
      } finally {
        const remaining = (privacyAdmissions.get(key) ?? 1) - 1
        if (remaining > 0) privacyAdmissions.set(key, remaining)
        else privacyAdmissions.delete(key)
        wakeMemoryTurns(key)
      }
    },
  })
  async function runSourceCleanup<T>(input: AgentSourceMemoryPurgeSubject, authority: AgentSourceMemoryCleanupGuard,
    action: (selected: AgentSourceMemoryPurgeSubject, guard: AgentSourceMemoryCleanupGuard) => Promise<T>): Promise<T> {
    conversationCleanupSelector(input)
    const owned = structuredClone(input)
    const guard = sourceCleanupGuard(() => authority.isCurrent(), () => authority.ensureCurrent(), authority.signal)
    await guard.ensureCurrent()
    const key = platformAccountKey(owned.account), targetKey = owned.target && conversationAddressKey(owned.target)
    privacyAdmissions.set(key, (privacyAdmissions.get(key) ?? 0) + 1)
    for (const [invalidate, turn] of memoryTurns.get(key) ?? []) if (turn.agentId === owned.agentId && (!targetKey || turn.targetKey === targetKey)) invalidate()
    try { const result = await action(owned, guard); await guard.ensureCurrent(); return result }
    finally {
      const remaining = (privacyAdmissions.get(key) ?? 1) - 1
      if (remaining > 0) privacyAdmissions.set(key, remaining)
      else privacyAdmissions.delete(key)
      wakeMemoryTurns(key)
    }
  }
  const sourceMemoryCleanup: AgentSourceMemoryCleanup = Object.freeze({
    purgeSubject: (input: AgentSourceMemoryPurgeSubject, authority: AgentSourceMemoryCleanupGuard) => runSourceCleanup(input, authority, async (selected, guard) => {
      const results = await Promise.allSettled([
        history.purgeSubject(selected, guard), textPersonMemory.purgeSubject(selected, guard), memories.store.purgeSubject(selected, guard),
        commitments.store.purgeSubject(selected, guard), webEvidence.purgeSubject(selected, guard),
      ])
      const rejected = results.find(result => result.status === 'rejected')
      if (rejected?.status === 'rejected') throw rejected.reason
      return { usage: 'blocked' as const, partitions: results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []) }
    }),
  })
  const groupMemoryCleanup: AgentGroupMemoryCleanup = Object.freeze({
    purgeSubject: (input: AgentSourceMemoryPurgeSubject, authority: AgentSourceMemoryCleanupGuard) => runSourceCleanup(input, authority, (selected, guard) => groupMemory.purgeSubject(selected, guard)),
  })
  const authorizePrivateSource: NonNullable<Parameters<typeof createAgentSemanticMemory>[0]['authorizePrivateSource']> = async (viewer, source, subjectId, context) => {
    const adapter = adapterFor(source.target)
    const viewerToken = agentBindingToken(viewer), sourceToken = agentBindingToken(source)
    const isCurrent = () => context.isCurrent() && isRunning() && viewer.target.kind === 'private' && source.target.kind === 'group' &&
      viewer.agentId === source.agentId && platformAccountKey(viewer.target.account) === platformAccountKey(source.target.account) &&
      privatePeerFor(viewer.target) === subjectId && bindingIsCurrent(viewer.target, viewerToken) && bindingIsCurrent(source.target, sourceToken) &&
      adapterFor(source.target) === adapter && adapter?.isReady() === true
    if (!adapter || !isCurrent()) return false
    const snapshot = await readGroupMember(source.target, adapter.botUserId, context.signal, isCurrent)
    return !!snapshot && snapshot.member.user.id === adapter.botUserId && isCurrent()
  }
  const history = createAgentHistory({
    redis: storage, memory: personMemory, config: () => options.history,
    allowsAuthor: allowedAuthor,
    resolve: target => isRunning() && conversationEnabled(target) ? bindingFor(target) : undefined,
    available: target => allowsConversationAI(target) && adapterFor(target)?.isReady() === true && !privacyBlocked(platformAccountKey(target.account)),
    privatePeer: privatePeerFor, isRecalled: inbox.isRecalled, begin: beginMemoryTurn, isRunning, authorizePrivateSource,
    ...(options.observeExecutionCurrent ? { observeCurrent } : {}),
    allowsText: text => options.allowsText?.(text, 'incoming') !== false && options.allowsText?.(text, 'outgoing') !== false,
    logger, diagnostics, ...(options.now ? { now: options.now } : {}),
  })
  const semanticMemory = createAgentSemanticMemory({
    redis: options.semanticRedis ?? storage, memory: personMemory, config: () => options.semanticMemory,
    allowsAuthor: allowedAuthor,
    get backend() { return options.semanticMemoryBackend },
    resolve: target => isRunning() && conversationEnabled(target) ? bindingFor(target) : undefined,
    available: target => allowsConversationAI(target) && adapterFor(target)?.isReady() === true && !privacyBlocked(platformAccountKey(target.account)),
    privatePeer: privatePeerFor, isRecalled: inbox.isRecalled, recalledMessageIds: inbox.recalledMessageIds, begin: beginMemoryTurn,
    async beginRecordsRead(binding) {
      if (await inbox.next({ account: binding.target.account, kind: 'privacy' })) throw new Error('隐私清理正在恢复')
      return captureMemoryTurn(binding, false)
    }, isRunning,
    ...(options.observeExecutionCurrent ? { observeCurrent } : {}),
    authorizePrivateSource,
    allowsText: text => options.allowsText?.(text, 'incoming') !== false && options.allowsText?.(text, 'outgoing') !== false,
    logger, diagnostics, ...(options.now ? { now: options.now } : {}),
  })
  const semanticMemoryCleanup: AgentSemanticMemoryCleanup = Object.freeze({
    async purgeSubject(input: AgentSemanticMemoryPurgeSubject, authority: AgentSemanticMemoryCleanupGuard): Promise<AgentSemanticMemoryCleanupReceipt> {
      const guard = sourceCleanupGuard(() => authority.isCurrent(), () => authority.ensureCurrent(), authority.signal)
      await guard.ensureCurrent()
      const receipt = await semanticMemory.purgeSubject(input, guard)
      await guard.ensureCurrent()
      return receipt
    },
  })
  const cognitionCharacters = createCharacterStore({ redis: storage, ...(options.now ? { now: options.now } : {}) })
  const cognitionStore = createCognitionStore(storage)
  // Retention stays observable without flooding the journal: the first pass reports at once,
  // later ones at most once an hour, with the total retired since the previous report.
  let retentionReport = { at: Number.NEGATIVE_INFINITY, retired: 0 }
  const reportCognitionRetention = (summary: CognitionRetentionSummary) => {
    try {
      const at = options.now?.() ?? Date.now()
      retentionReport.retired += summary.retired
      if (at - retentionReport.at < 3_600_000) return
      diagnostics.emit({ stage: 'memory', operation: 'cognition_retention', outcome: 'succeeded',
        code: summary.pressure ? 'cognition_sources_retired_under_pressure' : 'cognition_sources_expired',
        details: { retiredRecords: retentionReport.retired, remainingRecords: summary.remaining } })
      retentionReport = { at, retired: 0 }
    } catch { /* Diagnostics never affect execution. */ }
  }
  const cognition = createAgentCognition({
    redis: storage,
    ...(options.cognition?.enabled === true ? {
      retention: { retentionMs: (options.cognition.retentionDays ?? COGNITION_RETENTION_DAYS.fallback) * 86_400_000 },
      onRetired: reportCognitionRetention,
    } : {}),
    async canUseNode(node, guard) {
      const reference = cognitionCharacterReference(node)
      if (!reference) return true
      if (!guard.isCurrent() || guard.signal?.aborted) return false
      const binding = bindingFor(node.conversation)?.binding
      if (!binding) return false
      const { botId, scene } = personMemoryAddress(node.conversation)
      const character = await cognitionCharacters.load({ botId, personaId: agentPersonaScopeId(binding.agentId), groupId: scene.id })
      if (reference.kind === 'memory') return activeCharacterMemories(character).some(memory => memory.id === reference.id && memory.content === node.content)
      if (reference.kind === 'goal') return character.goals.some(goal => goal.id === reference.id && JSON.stringify({ title: goal.title, nextStep: goal.nextStep, status: goal.status, outcome: goal.lastOutcome ?? null }) === node.content)
      return character.receipts.some(receipt => receipt.id === reference.id && receipt.status !== 'pending' &&
        JSON.stringify({ toolName: receipt.toolName, status: receipt.status, summary: receipt.summary, goalId: receipt.goalId ?? null }) === node.content)
    },
    async canUseSource(source, guard) {
      const target = source.conversation, selected = bindingFor(target)
      if (options.cognition?.enabled !== true || !isRunning() || !guard.isCurrent() || guard.signal?.aborted || !selected ||
          selected.binding.agentId !== source.agentId || adapterFor(target)?.isReady() !== true ||
          !conversationEnabled(target) || !allowsConversationAI(target) ||
          privacyBlocked(platformAccountKey(target.account))) return false
      const { botId, scene } = personMemoryAddress(target, privatePeerFor(target))
      const identity = { botId, personaId: agentPersonaScopeId(source.agentId) }
      if (target.kind === 'private' && source.kind === 'message' && privatePeerFor(target) !== source.authorId) return false
      if (source.kind !== 'receipt' && await inbox.isRecalled(target, source.nativeId)) return false
      if (source.kind === 'receipt') {
        const character = await cognitionCharacters.load({ botId, personaId: identity.personaId, groupId: scene.id })
        if (!source.nativeId.startsWith('receipt:') || !character.receipts.some(receipt => receipt.id === source.nativeId.slice(8) && receipt.status !== 'pending' &&
          JSON.stringify({ toolName: receipt.toolName, status: receipt.status, summary: receipt.summary, goalId: receipt.goalId ?? null }) === source.content)) return false
      }
      const sceneRule = await personMemory.getSceneRedactions({ identity, scene })
      if (source.occurredAt <= sceneRule.forgottenBefore) return false
      // A send may have used older profile/summary context without per-line references.
      // Conservatively retire that derived expression on a privacy epoch change;
      // raw evidence in unrelated scenes remains available under its own rules.
      if (source.kind === 'self-expression' && source.occurredAt <= sceneRule.invalidatedAt) return false
      for (const subjectId of new Set([source.authorId, ...source.participantIds])) {
        const redactions = await personMemory.getRedactions({ identity, subjectId })
        if (isPersonMemoryRedacted({ scene, authorId: subjectId, messageId: source.nativeId, at: source.occurredAt, excerpt: source.content }, source.content, redactions)) return false
      }
      return guard.isCurrent() && !guard.signal?.aborted && bindingFor(target)?.binding.agentId === source.agentId &&
        !privacyBlocked(platformAccountKey(target.account))
    },
    allowsText: text => options.allowsText?.(text, 'incoming') !== false && options.allowsText?.(text, 'outgoing') !== false && options.allowsToolInput?.(text) !== false,
    ...(options.now ? { now: options.now } : {}),
  })
  async function captureCognition(incoming: IncomingMessage, binding: AgentBindingSnapshot, guard: () => boolean): Promise<void> {
    if (options.cognition?.enabled !== true || !incoming.messageId || incoming.parts.some(part => part.kind !== 'text' && part.kind !== 'mention')) return
    const content = incoming.parts.filter(part => part.kind === 'text').map(part => part.text).join('').trim()
    if (!content || content.length > 1600 || matchPersonMemoryCommand(content)) return
    const nativeId = incoming.messageId
    await diagnostics.withScope({ kind: 'conversation', binding, messageId: nativeId }, 'cognition_capture', async () => {
      const started = performance.now()
      try {
        if (!guard()) return
        const source: CognitionSource = { id: cognitionSourceId(binding.agentId, binding.target, 'message', nativeId),
          agentId: binding.agentId, conversation: binding.target, kind: 'message', nativeId,
          authorId: incoming.sender.id, occurredAt: incoming.occurredAt, content, revision: 1,
          participantIds: [...new Set([incoming.sender.id, ...incoming.mentions.map(user => user.id)])], status: 'active' }
        await cognition.record([source], { isCurrent: guard })
      } catch (error) {
        const details = agentErrorDetails(error)
        const cancelled = details?.cause === 'cognition_authority_changed'
        const unknown = details?.step === 'cognition_store_commit' && details.result === 'confirmation_pending'
        diagnostics.emitFailure({ stage: 'memory', operation: 'cognition_capture', outcome: cancelled ? 'cancelled' : unknown ? 'unknown' : 'failed',
          code: cancelled ? 'cognition_capture_cancelled' : 'cognition_capture_failed', error, durationMs: performance.now() - started })
      }
    }, true)
  }
  const groupMemory = createGroupMemory({
    redis: storage, memory: personMemory, config: () => options.groupMemory,
    ...(options.groupMemoryModel ? { model: options.groupMemoryModel } : {}),
    resolve(target) {
      if (!isRunning() || !conversationEnabled(target) || target.kind === 'private') return undefined
      const selected = bindingFor(target)
      return selected && { binding: selected.binding, viewer: createPersonaSnapshot({ botId: personMemoryAddress(target).botId,
        personaId: agentPersonaScopeId(selected.binding.agentId), persona: { ...selected.persona, name: String(selected.persona.name ?? '') },
        systemContent: selected.systemContent, binding: selected.binding }) }
    },
    botUserId: target => adapterFor(target)?.botUserId ?? '',
    available: target => isRunning() && allowsConversationAI(target) && adapterFor(target)?.isReady() === true && !privacyBlocked(platformAccountKey(target.account)),
    members: readGroupMembers, member: readGroupMember,
    isRecalled: inbox.isRecalled, begin: beginMemoryTurn, isRunning,
    allowsText: text => options.allowsText?.(text, 'incoming') !== false && options.allowsText?.(text, 'outgoing') !== false,
    logger, diagnostics, ...(options.recordTokens ? { recordUsage: options.recordTokens } : {}), ...(options.now ? { now: options.now } : {}),
  })
  const groupMemoryManagement = createGroupMemoryManagement({ redis: storage, memory: personMemory, adapter: adapterFor,
    resolve: bindingFor, isRecalled: inbox.isRecalled, ...(options.now ? { now: options.now } : {}) })
  const groupKnowledge = createGroupKnowledgeTool({
    management: groupMemoryManagement,
    member: readGroupMember, actions: messageActions,
  })
  // Tool and failure-notice scopes share one source pin, even after an
  // individual tool's signal ends. Weak ownership lasts only for this turn.
  const textInteractionQuotes = new WeakMap<IncomingMessage, { token: string; author: PlatformUserRef; text: string; at: number }>()
  const textRegistry = createAgentTextRegistryTools({
    get builtIn() { return (options.toolRegistry?.builtIn ?? []).filter(tool => isTextRegistryToolName(tool.name)) },
    get custom() { return (options.toolRegistry?.custom ?? []).filter(tool => isTextRegistryToolName(tool.name)) },
  }, {
    signal: toolCancellation.signal, diagnostics, checkCurrent: checkToolCurrent, ...(options.webEvidence ? { observeWebRead } : {}),
    ...(options.allowsToolInput ? { allowsInput: options.allowsToolInput } : {}),
    onStart(event, cancel) {
      const target = (event as AgentBindingTurn)._agentBinding!.target, key = conversationAddressKey(target)
      const callbacks = pendingTools.get(key) ?? new Set<() => void>()
      callbacks.add(cancel); pendingTools.set(key, callbacks)
      return () => { callbacks.delete(cancel); if (!callbacks.size) pendingTools.delete(key) }
    },
  })
  const textConversation = createTextConversation({
    inbox, actions: messageActions, personMemory, diagnostics, checkToolCurrent,
    allowsUndirectedReply: incoming => adapterFor(incoming.conversation)?.allowsReply?.(incoming) === true,
    coreCapabilityTool,
    ...(options.failureNoticeFallback ? { fallbackText: options.failureNoticeFallback } : {}),
    bindingToken: textBindingToken,
    groupToolNames: target => options.groupTextTools?.(target) ?? [],
    privateToolNames: [...new Set([...(options.privateTextTools ?? []), ...(options.unifiedGroupChat ? ['commitmentTool'] : [])])],
    isToolEnabled: switches.tool,
    registryTools(target) {
      if (!adapterFor(target)?.readMessage) return []
      const config = defaultSimRuntimeConfig(options.getSection())
      const surface = resolveSimToolSurface({ policy: config.toolPolicy, builtInNames: (options.toolRegistry?.builtIn ?? []).map(tool => tool.name),
        extraTools: config.extraTools, groupId: target.kind === 'group' ? target.id : '' })
      const denied = [...config.toolPolicy.denyTools, ...(target.kind === 'group' ? config.toolPolicy.groups[target.id] ?? [] : [])]
      return textRegistry.list().filter(tool => surface.includes(tool.name) && !denied.includes(tool.name))
    },
    groupTools: createGroupTextTools({ diagnostics, commitment: new commitments.CommitmentTool(), memory: new memories.DelegateMemoryTool(),
      privateScheduling: options.unifiedGroupChat === true,
      ...(options.groupMemory?.enabled === true ? { knowledge: groupKnowledge } : {}) }),
    ...(options.allowsToolInput ? { allowsToolInput: options.allowsToolInput } : {}),
    async videoSelection(incoming, binding) {
      const session = await createAgentVideoSearchStore(storage, { ...(options.now ? { now: options.now } : {}) }).load(binding)
      if (!session || session.source.messageId !== incoming.messageId || platformAccountKey(session.source.author) !== platformAccountKey(incoming.sender)) return undefined
      return session.generation
    },
    scopedTools(target, toolName) {
      const adapter = adapterFor(target)
      if (!adapter?.readMessage) return []
      const matches = (tool: AgentTool) => toolName === undefined || tool.name === toolName
      const group = target.kind === 'group'
      const builtIn = group ? (options.toolRegistry?.builtIn ?? []).filter(matches) : []
      const magnet = builtIn.filter(tool => tool.name === 'searchMagnetTool' && magnetSearchCurrent(target))
      const qq = group ? qqActions.builtIn.filter(tool => matches(tool) && supportsQqAction(target, tool.name)) : []
      const video = builtIn.filter(tool => groupTextVideoToolNames.some(name => name === tool.name) &&
        (tool.name === 'searchVideoTool' || tool.name === 'videoShareTool' && !!adapter.actions.sendVideoCard ||
          tool.name === 'videoDownloadTool' && !!adapter.actions.sendMediaRelay) && options.isVideoSearchCurrent?.() !== false)
      const interactions = adapter.actions.interact ? interactionTools.filter(tool => matches(tool) &&
        (group || (tool.name === 'likeTool' || tool.name === 'recallTool') && options.privateTextTools?.includes(tool.name)) &&
        (!['jinyanTool', 'changeCardTool'].includes(tool.name) || !!adapter.readConversationMember && !!adapter.listConversationMembers) &&
        (tool.name !== 'recallTool' || !!adapter.readOwnMessage) && interactionsCurrent()) : []
      return [...magnet, ...qq, ...video, ...interactions]
    },
    scopedContext(incoming, binding, turnCurrent, ensureTurn, signal, registryScope) {
      const target = binding.target, adapter = adapterFor(target), token = textBindingToken(binding), peer = privatePeerFor(target, adapter)
      if (!adapter?.readMessage || !incoming.messageId ||
          !isPlatformAccount(incoming.sender) || !samePlatformNamespace(incoming.sender, target.account) ||
          target.kind === 'private' && (!peer || incoming.sender.id !== peer) ||
          [...adapters.values()].some(row => samePlatformNamespace(row.account, incoming.sender) &&
            [row.account.id, row.botUserId].includes(incoming.sender.id))) return undefined
      const current = () => checkToolCurrent(() => {
        try { const live = bindingFor(target); return !signal.aborted && turnCurrent() &&
          adapterFor(target) === adapter && adapter.isReady() && !!live && textBindingToken(live.binding) === token &&
          (target.kind !== 'private' || !!peer && privatePeerFor(target, adapter) === peer && incoming.sender.id === peer) }
        catch { return false }
      })
      const available = async (source: { readonly messageId: string; readonly author: PlatformUserRef }, expected?: Pick<IncomingMessage, 'text' | 'occurredAt'>) => {
        try {
          await ensureTurn()
          if (!current() || !isMessageId(source.messageId) || !isPlatformAccount(source.author) ||
              !samePlatformNamespace(source.author, target.account) || !await inbox.canReply(target, source.messageId)) return false
          const message = await adapter.readMessage!(target, source.messageId, { isCurrent: current })
          if (!message || !isConversationAddress(message.conversation) || conversationAddressKey(message.conversation) !== conversationAddressKey(target) ||
              message.messageId !== source.messageId || !isPlatformAccount(message.sender) || platformAccountKey(message.sender) !== platformAccountKey(source.author) ||
              !Number.isSafeInteger(message.occurredAt) || message.occurredAt <= 0 || matchPersonMemoryCommand(message.text) || !allowsFileNames(message) ||
              options.allowsText?.(message.text, 'incoming') === false || options.allowsToolInput?.(message.text) === false ||
              source.messageId === incoming.messageId && (message.text !== incoming.text || message.occurredAt !== incoming.occurredAt) ||
              expected && (message.text !== expected.text || message.occurredAt !== expected.occurredAt)) return false
          const { botId, scene } = personMemoryAddress(target, peer), excerpt = message.text || '[工具请求]'
          const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: source.author.id })
          await ensureTurn()
          return current() && await inbox.canReply(target, source.messageId) &&
            !isPersonMemoryRedacted({ scene, messageId: source.messageId, authorId: source.author.id, at: message.occurredAt, excerpt }, excerpt, redactions)
        } catch (error) { diagnostics.emit({ stage: 'tool', operation: 'text_tool_source', outcome: 'failed', code: 'source_read_unavailable', error }); return false }
      }
      const ensure = async () => {
        if (!await available({ messageId: incoming.messageId!, author: incoming.sender })) throw new Error('工具请求来源已失效')
      }
      const request: { messageId: string; text: string; occurredAt: number; mentions: readonly PlatformUserRef[]; replyMessageId?: string; replyAuthor?: PlatformUserRef } = {
        messageId: incoming.messageId, text: incoming.text, occurredAt: incoming.occurredAt, mentions: incoming.mentions,
        ...(incoming.quote?.messageId ? { replyMessageId: incoming.quote.messageId } : {}),
      }
      let interactionQuote = textInteractionQuotes.get(incoming)
      if (interactionQuote?.token !== token) interactionQuote = undefined
      const ensureInteractionQuote = async () => {
        if (!request.replyMessageId) return
        let message: IncomingMessage | undefined
        try {
          await ensure()
          message = await adapter.readMessage!(target, request.replyMessageId, { isCurrent: current })
          if (!message || !isConversationAddress(message.conversation) || conversationAddressKey(message.conversation) !== conversationAddressKey(target) ||
              message.messageId !== request.replyMessageId || !isPlatformAccount(message.sender) || !samePlatformNamespace(message.sender, target.account) ||
              !Number.isSafeInteger(message.occurredAt) || message.occurredAt <= 0 ||
              !await available({ messageId: request.replyMessageId, author: message.sender }, message)) message = undefined
        } catch { message = undefined }
        if (!message) {
          if (interactionQuote) throw new Error('互动引用来源已失效')
          return
        }
        if (interactionQuote && (platformAccountKey(message.sender) !== platformAccountKey(interactionQuote.author) ||
            message.text !== interactionQuote.text || message.occurredAt !== interactionQuote.at)) throw new Error('互动引用来源已改变')
        if (!interactionQuote) {
          interactionQuote = { token, author: Object.freeze({ ...message.sender }), text: message.text, at: message.occurredAt }
          textInteractionQuotes.set(incoming, interactionQuote)
        }
        request.replyAuthor = interactionQuote.author
      }
      const ensureInteraction = async () => { await ensure(); await ensureInteractionQuote(); if (!current()) throw new Error('互动请求来源已失效') }
      const beforeSend = async (guard?: { readonly signal: AbortSignal; isCurrent(): boolean; ensureCurrent?(): Promise<void> }) => {
        await ensure()
        await guard?.ensureCurrent?.()
        if (!current() || guard?.signal.aborted || guard?.isCurrent() === false) throw new Error('工具投递来源已失效')
      }
      const sourceContext = { binding, actor: { kind: 'user' as const, user: incoming.sender }, request, signal, isCurrent: current }
      const ensureSource = async () => { await ensure(); if (textInteractionQuotes.get(incoming)?.token === token) await ensureInteractionQuote() }
      // A previously pinned interaction quote can acquire its reply author during validation.
      const sourceGuard = request.replyMessageId && interactionQuote ? { ...sourceContext, ensureCurrent: ensureSource }
        : createAgentToolSourceGuard(sourceContext, ensureSource)
      const mediaGuard = (toolCurrent: () => boolean, toolSignal: AbortSignal) => ({ signal: AbortSignal.any([signal, toolSignal]),
        isCurrent: () => current() && !toolSignal.aborted && toolCurrent(), async ensureCurrent() {
          await ensureSource(); if (!current() || toolSignal.aborted || !toolCurrent()) throw new Error('文字媒体来源已失效')
        } })
      const genericPorts: AgentTextToolPorts = registryScope ? {
        ...createAgentTextToolSources({ incoming, adapter, signal, now: options.now ?? Date.now, isCurrent: current, ensureCurrent: ensureSource,
          ...(peer ? { privatePeer: peer } : {}), available, registerProjection: registryScope.registerProjection,
          async allowsUnlinkedSource(author, at) {
            await ensureSource()
            if (!isPlatformAccount(author) || !samePlatformNamespace(author, target.account) || !Number.isSafeInteger(at) || at <= 0 || at > incoming.occurredAt ||
                target.kind === 'private' && author.id !== peer || [...adapters.values()].some(row => samePlatformNamespace(row.account, author) && [row.account.id, row.botUserId].includes(author.id))) return false
            const { botId, scene } = personMemoryAddress(target, peer), identity = { botId, personaId: agentPersonaScopeId(binding.agentId) }
            const [privacy, sceneState] = await Promise.all([personMemory.getRedactions({ identity, subjectId: author.id }), personMemory.getSceneRedactions({ identity, scene })])
            const rule = privacy.scenes.find(row => row.scene.kind === scene.kind && row.scene.id === scene.id)
            const inScene = (key: string) => { try { const value = JSON.parse(key); return Array.isArray(value) && value[0] === scene.kind && value[1] === scene.id } catch { return true } }
            if (privacy.disabled || rule?.disabled || at <= privacy.forgottenBefore || at <= (rule?.forgottenBefore ?? 0) ||
                at <= sceneState.invalidatedAt && privacy.revokedSources.some(inScene) || privacy.tombstones.some(row => at <= row.before && (!row.sourceKey || inScene(row.sourceKey)))) return false
            await ensureSource(); return current()
          },
        }),
        ...(adapter.actions.sendFile ? { async sendFile(file, toolCurrent, toolSignal) { const guard = mediaGuard(toolCurrent, toolSignal); await guard.ensureCurrent();
          return messageActions.sendFile!({ version: 1, kind: 'file.upload', target, binding, file }, guard) } } : {}),
        ...(adapter.actions.sendMedia ? {
          async sendAudio(audio, toolCurrent, toolSignal) { const guard = mediaGuard(toolCurrent, toolSignal); await guard.ensureCurrent();
            return messageActions.sendMedia!({ version: 1, kind: 'media.send', target, binding, media: { kind: 'audio', ...audio } }, guard) },
          async sendVideo(video, toolCurrent, toolSignal) { const guard = mediaGuard(toolCurrent, toolSignal); await guard.ensureCurrent();
            return messageActions.sendMedia!({ version: 1, kind: 'media.send', target, binding, media: { kind: 'video', ...video } }, guard) },
        } : {}),
        ...(target.kind === 'group' && adapter.actions.sendMusic ? { async sendMusic(music, toolCurrent, toolSignal) { const guard = mediaGuard(toolCurrent, toolSignal); await guard.ensureCurrent();
          return messageActions.sendMusic!({ version: 1, kind: 'music.send', target, binding, music }, guard) } } : {}),
      } : {}
      return {
        ...sourceGuard, botUserId: adapter.botUserId,
        ...(registryScope ? { [agentTextToolPorts]: genericPorts, persona: registryScope.persona,
          recordUsage(model: string, usage: unknown) { options.recordTokens?.({ scope: simulationAddressKey(target), stage: 'agent-tool', model, usage }) },
          async sendImage(image, guard) {
            await beforeSend(guard)
            return messageActions.send({ version: 1, kind: 'message.send', target, binding,
              parts: [{ kind: 'image', resource: { kind: 'reference', value: `base64://${image.base64}` }, ...(image.presentation ? { presentation: image.presentation } : {}) }] },
              { isCurrent: () => current() && guard?.isCurrent() !== false && !guard?.signal.aborted, ensureCurrent: () => beforeSend(guard) })
          },
          ...(adapter.actions.sendBundle ? { async sendBundle(items, guard) {
            await beforeSend(guard)
            return messageActions.sendBundle!({ version: 1, kind: 'message.bundle.send', target, binding, items },
              { isCurrent: () => current() && guard?.isCurrent() !== false && !guard?.signal.aborted, ensureCurrent: () => beforeSend(guard) })
          } } : {}),
        } : {}),
        ...(target.kind === 'private' && peer ? { privatePeer: Object.freeze({ ...target.account, id: peer }) } : {}),
        ...(target.kind === 'group' && adapter.readConversationMember ? {
          readMember: async (userId: string) => { await ensureInteraction(); return readGroupMember(target, userId, signal, current) },
        } : {}),
        ...(target.kind === 'group' && adapter.listConversationMembers ? {
          listMembers: async () => { await ensureInteraction(); return readGroupMembers(target, signal, current) },
        } : {}),
        isSourceAvailable: available,
        ...(interactionsCurrent() && adapter.actions.interact ? {
          interact: async (plan: AgentInteractionPlan) => { await ensureInteraction(); return performInteractions({ target, binding, identity: 'human:' + incoming.messageId,
            source: { messageId: incoming.messageId!, author: incoming.sender, occurredAt: incoming.occurredAt, text: incoming.text },
            plan, signal, isCurrent: current, ensureCurrent: ensureInteraction }) },
        } : {}),
        ...(target.kind === 'group' && adapter.actions.sendVideoCard ? { async sendVideoCard(card, guard) {
          const owned = validateAgentVideoCard(card, text => options.allowsToolInput?.(text) !== false && options.allowsText?.(text, 'outgoing') !== false)
          await beforeSend(guard)
          return messageActions.sendVideoCard!({ version: 1, kind: 'video-card.send', target, binding, card: owned },
            { signal: AbortSignal.any([signal, ...(guard ? [guard.signal] : [])]), isCurrent: () => current() && guard?.isCurrent() !== false,
              ensureCurrent: () => beforeSend(guard) })
        } } : {}),
        ...(target.kind === 'group' && adapter.actions.sendMediaRelay ? { async sendMediaRelay(plan, guard) {
          const owned = validateAgentMediaRelayPlan(plan, { allowsText: text => options.allowsToolInput?.(text) !== false &&
            sanitizeFinalReplyText(text) === text && options.allowsText?.(text, 'outgoing') !== false })
          const text = owned.items.flatMap(item => item.parts.flatMap(part => part.kind === 'text' ? [part.text] : [])).join('\n')
          if (options.allowsToolInput?.(text) === false || options.allowsText?.(text, 'outgoing') === false) throw new Error('视频文字不可用')
          await beforeSend(guard)
          return messageActions.sendMediaRelay!({ version: 1, kind: 'media-relay.send', target, binding, mode: 'forward', plan: owned },
            { signal: AbortSignal.any([signal, ...(guard ? [guard.signal] : [])]), isCurrent: () => current() && guard?.isCurrent() !== false,
              ensureCurrent: () => beforeSend(guard) })
        } } : {}),
      }
    },
    learnConfirmed: (incoming, binding, isCurrent) => textPersonMemory.enqueue(incoming, binding, isCurrent),
    async readConversationMemory(incoming, viewer, isCurrent) {
      const selected = bindingFor(incoming.conversation)
      if (!selected) return { digest: '', episodes: '' }
      return conversationMemory.read(selected.binding, viewer, isCurrent, { userId: incoming.sender.id, query: incoming.text })
    },
    readTopicContext,
    readWebEvidence,
    async readGroupMemory(incoming, _viewer, isCurrent) {
      const selected = bindingFor(incoming.conversation)
      return selected ? groupMemory.prepare(selected.binding, incoming.messageId, isCurrent) : ''
    },
    async readSemanticMemory(incoming, isCurrent, signal, excludeMessageIds) {
      const selected = bindingFor(incoming.conversation)
      const query = incoming.parts.filter(part => part.kind === 'text').map(part => part.text).join('')
      return selected ? readDialogueMemory(selected.binding, query, isCurrent, signal, [...new Set([...(excludeMessageIds ?? []), ...(incoming.messageId ? [incoming.messageId] : [])])],
        incoming.conversation.kind === 'private' && incoming.messageId ? {
          messageId: incoming.messageId, authorId: incoming.sender.id, at: incoming.occurredAt,
        } : undefined) : undefined
    },
    ...(options.cognition?.enabled === true ? {
      async readCognition(incoming: IncomingMessage, guard: CognitionGuard) {
        const selected = bindingFor(incoming.conversation)
        return selected ? cognition.recall({ agentId: selected.binding.agentId, conversation: incoming.conversation, text: incoming.text }, guard) : undefined
      },
      async recordCognitionReply(incoming: IncomingMessage, binding: AgentBindingSnapshot, reply: string, replyId: string, guard: CognitionGuard, contextNodeIds: readonly string[]) {
        if (!incoming.messageId || incoming.conversation.kind !== 'group') return
        const { botId, scene } = personMemoryAddress(binding.target)
        await cognition.projectTurn({ agentId: binding.agentId, conversation: binding.target,
          character: { schemaVersion: 1, scope: { botId, personaId: agentPersonaScopeId(binding.agentId), groupId: scene.id }, revision: 0, paused: false, memories: [], goals: [], receipts: [] },
          messageRefs: [{ seq: 0, messageId: incoming.messageId }], contextNodeIds,
          preserveCharacter: true,
          expressions: [{ messageId: replyId, content: reply, at: options.now?.() ?? Date.now(), participantIds: [binding.target.account.id] }],
        }, guard)
      },
    } : {}),
    ...(options.history?.enabled === true ? { async readHistory(incoming: IncomingMessage, input: Record<string, unknown>, guard: () => boolean, signal?: AbortSignal) {
      const selected = bindingFor(incoming.conversation)
      if (!selected || !incoming.messageId) throw new Error('历史查询缺少当前真实消息')
      return history.read(selected.binding, input, { messageId: incoming.messageId, authorId: incoming.sender.id,
        text: incoming.text, at: incoming.occurredAt, mentions: incoming.mentions,
      }, guard, signal)
    } } : {}),
    async isGroupMemoryCurrent(incoming, expected, guard) {
      const selected = bindingFor(incoming.conversation)
      return !!selected && await groupMemory.isReadCurrent(selected.binding, expected, guard, true)
    },
    async recordGroupReply(incoming, binding, guard) {
      if (incoming.conversation.kind === 'group') try { await groupMemory.confirmed(binding, guard) } catch (error) { diagnostics.emit({ stage: 'memory', operation: 'group_learning_confirm', outcome: 'failed', code: 'confirmed_reply_record_failed', error }) }
    },
    async recordEpisode(incoming, source, reply, replyId, isCurrent) {
      if (!source.binding || !incoming.messageId) return
      await conversationMemory.recordEpisode({ binding: source.binding, source, at: options.now?.() ?? Date.now(),
        userId: incoming.sender.id, userName: incoming.senderName ?? '', summary: incoming.text.slice(0, 120), reply,
        messageIds: [incoming.messageId], replyIds: [replyId],
        ...(incoming.conversation.kind === 'private' ? { peerId: incoming.sender.id } : {}),
      }, isCurrent)
    },
    isPrivatePeer: (target, sender) => sender.id === privatePeerFor(target),
    allowsText: text => options.allowsText?.(text, 'outgoing') !== false && options.allowsText?.(text, 'incoming') !== false,
    reserveGroupTurn: reserveGroupTextTurn,
    async model(request, target, signal, isCurrent, ensureCurrent) {
      const response = await options.YTapi(request, options.getExecutionConfig(), signal, isCurrent, ensureCurrent)
      if (target.kind === 'group' && !response.error) {
        options.recordTokens?.({ scope: simulationAddressKey(target), stage: 'group-text', model: String(response.model ?? ''), usage: response.usage })
      }
      return response
    },
    ...(options.now ? { now: options.now } : {}),
  })

  const triggerModels = createAgentTextTriggerModels({
    model: async (...args) => options.textTriggerModel?.(...args) ?? { error: 'gate_unconfigured' }, diagnostics,
    allowsText: text => options.allowsText?.(text, 'incoming') !== false && options.allowsText?.(text, 'outgoing') !== false,
    ...(options.now ? { now: options.now } : {}),
  })
  const textTrigger = createAgentTextTrigger<ResolvePersona>({
    config: () => options.textTrigger,
    ...(options.now ? { now: options.now } : {}),
    random: Math.random,
    async readHistory(input, guard) {
      await guard.ensureCurrent()
      const { binding, persona, systemContent } = input.selected
      const target = input.incoming.conversation, { botId, scene } = personMemoryAddress(target)
      const identity = { botId, personaId: agentPersonaScopeId(binding.agentId) }
      const snapshot = createPersonaSnapshot({ ...identity, binding, persona: { ...persona, name: String(persona.name ?? '') }, systemContent })
      const [saved, redactions] = await Promise.all([inbox.loadTextHistory(target), personMemory.getSceneRedactions({ identity, scene })])
      await guard.ensureCurrent()
      return saved?.bindingToken === textBindingToken(binding) && saved.personaVersion === snapshot.personaVersion &&
        (saved.personMemoryInvalidatedAt ?? 0) === redactions.invalidatedAt ? saved.turns : []
    },
    async gate(input, guard) {
      if (!options.textTriggerModel) return { decision: 'no_action', reason: 'gate_unconfigured' }
      const { binding, persona, systemContent } = input.selected
      const snapshot = createPersonaSnapshot({ botId: personMemoryAddress(binding.target).botId, personaId: agentPersonaScopeId(binding.agentId),
        binding, persona: { ...persona, name: String(persona.name ?? '') }, systemContent })
      return triggerModels.gate({ ...guard, binding, incoming: input.incoming, persona: snapshot,
        history: input.history.flatMap(turn => [{ speakerId: turn.speakerId ?? '', text: turn.user }, { speakerId: binding.target.account.id, text: turn.reply }]),
        phase: input.decision.phase, reason: input.decision.reason, recentReplies: input.decision.stats.recentReplyCount,
        recentIncoming: input.decision.stats.groupMsgRate5min,
        ...(input.metrics.lastReplyAt ? { lastReplyAt: input.metrics.lastReplyAt } : {}),
        ...(input.metrics.lastReplyToUserId ? { lastReplyToUserId: input.metrics.lastReplyToUserId } : {}),
        promptHintBusyGroupRate: options.textTrigger?.smart?.promptHintBusyGroupRate ?? 30,
        promptHintRateLimitWarn: options.textTrigger?.smart?.promptHintRateLimitWarn ?? 5,
      })
    },
    async tracking(input, guard) {
      if (!options.textTriggerModel) return false
      const { binding, persona, systemContent } = input.selected
      const snapshot = createPersonaSnapshot({ botId: personMemoryAddress(binding.target).botId, personaId: agentPersonaScopeId(binding.agentId),
        binding, persona: { ...persona, name: String(persona.name ?? '') }, systemContent })
      return triggerModels.tracking({ ...guard, binding, incoming: input.incoming, persona: snapshot, history: input.history })
    },
    async reply(input, guard) {
      return diagnostics.run({ kind: 'conversation', binding: input.selected.binding, messageId: input.incoming.messageId! }, 'text_turn',
        () => textConversation.replyWithTrigger(input.incoming, input.selected, guard.isCurrent, guard.signal,
          { reason: input.reason, sources: input.sources, quote: input.quote, ensureCurrent: guard.ensureCurrent,
            ...(input.repeatText === undefined ? {} : { repeatText: input.repeatText }) }), 'inbox')
    },
    async repeat(input, guard) {
      return textConversation.replyWithTrigger(input.incoming, input.selected, guard.isCurrent, guard.signal,
        { reason: 'repeat', sources: input.sources, quote: false, ensureCurrent: guard.ensureCurrent,
          ...(input.repeatText === undefined ? {} : { repeatText: input.repeatText }) })
    },
  })

  const localEmojiIngress = options.collectMessageSticker ? createAgentLocalEmojiIngress({
    collect: options.collectMessageSticker,
    enabled: () => isRunning() && options.autoCollectLocalEmoji === true && options.isLocalEmojiCurrent?.() !== false,
    allowsText: text => options.allowsToolInput?.(text) !== false && options.allowsText?.(text, 'incoming') !== false,
  }) : undefined
  function enqueueLocalEmoji(source: IncomingMessage, binding: AgentBindingSnapshot, adapter: PlatformConnectionAdapter): void {
    if (!localEmojiIngress || !switches.feature('localEmojiCollection', binding.target) || !source.messageId || !source.parts.some(part => part.kind === 'image') || source.sender.id === binding.target.account.id ||
        !adapter.readMessageImages || options.autoCollectLocalEmoji !== true) return
    const target = binding.target, token = agentBindingToken(binding), lifetime = new AbortController()
    let memory: Awaited<ReturnType<typeof beginMemoryTurn>> | undefined
    const current = () => observeCurrent(() => !lifetime.signal.aborted && memory?.isCurrent() !== false && isRunning() &&
      switches.feature('localEmojiCollection', target) && options.isLocalEmojiCurrent?.() !== false && adapterFor(target) === adapter && adapter.isReady() &&
      conversationEnabled(target) && allowsConversationAI(target) && bindingIsCurrent(target, token))
    const ensureCurrent = async () => {
      if (!current()) throw new Error('自动收藏所属会话已失效')
      if (!memory) {
        const captured = await beginMemoryTurn(binding)
        if (lifetime.signal.aborted) { captured.release(); throw new Error('自动收藏已取消') }
        memory = captured
      }
      if (!current() || await inbox.isRecalled(target, source.messageId!)) throw new Error('自动收藏来源已撤回')
      const { botId, scene } = personMemoryAddress(target), excerpt = source.text || '[图片]'
      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: source.sender.id })
      if (!current() || isPersonMemoryRedacted({ scene, messageId: source.messageId!, authorId: source.sender.id,
          at: source.occurredAt, excerpt }, excerpt, redactions)) throw new Error('自动收藏来源隐私权限已改变')
    }
    localEmojiIngress.enqueue({ binding, source: { ...source, binding },
      guard: { signal: toolCancellation.signal, isCurrent: current, ensureCurrent },
      release() { lifetime.abort(); memory?.release() },
      read: guard => adapter.readMessageImages!(target, source.messageId!, { ...guard, async allowsSource(original) {
        await guard.ensureCurrent()
        return original.messageId === source.messageId && conversationAddressKey(original.conversation) === conversationAddressKey(target) &&
          platformAccountKey(original.sender) === platformAccountKey(source.sender) && original.occurredAt === source.occurredAt &&
          original.text === source.text && options.allowsText?.(original.text, 'incoming') !== false && allowsFileNames(original) && guard.isCurrent()
      } }),
    })
  }
  const consumers = new Map<string, Promise<void>>()
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const privateWaiting = new Map<string, Map<string, { queue: PrivateInbox; retry: boolean }>>()
  const privateActive = new Map<string, number>()
  const privateDiscovery = new Map<string, Promise<void>>()
  const privateConcurrencyPerAccount = 4
  const inboxDispatch = createAgentInboxDispatch({ games: handleGames, bilibiliQuality: handleBilibiliQuality,
    magnetSearch: handleMagnetSearch, torrent: handleTorrent, mediaRelay: handleMediaRelay, musicExtraction: handleMusicExtraction })
  const staticKnowledge = options.chatCommands && createAgentStaticKnowledge({ store: storage,
    ...(options.chatCommands.knowledgeSeed ? { seed: options.chatCommands.knowledgeSeed } : {}),
    allowsText: text => options.allowsText?.(text, 'outgoing') !== false && options.allowsToolInput?.(text) !== false })
  const styleLearning = options.chatCommands?.styleLearning && createAgentExpressionLearning({
    store: storage, ...(options.now ? { now: options.now } : {}),
    allowed: text => options.allowsText?.(text, 'outgoing') !== false && options.allowsToolInput?.(text) !== false,
    ...(options.chatCommands.styleAllowed ? { allowedScope: options.chatCommands.styleAllowed } : {}),
    history: (binding, after, guard, signal) => history.readStyleSources(binding, 7, guard, signal, 48, after),
    ...(options.chatCommands.styleRoleSummary ? {
      roleSources: () => options.managementBindings?.list() ?? [],
      bindingCurrent: (binding: AgentBindingSnapshot) => isRunning() && bindingIsCurrent(binding.target, agentBindingToken(binding)),
    } : {}),
    async feedbackAllowed(binding, row) {
      const { target } = binding
      if (!allowedAuthor(binding, row.authorId) || await inbox.isRecalled(target, row.id)) return false
      const { botId, scene } = personMemoryAddress(target, privatePeerFor(target))
      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: row.authorId })
      return bindingIsCurrent(target, agentBindingToken(binding)) && !isPersonMemoryRedacted({
        scene, authorId: row.authorId, messageId: row.id, at: row.at, excerpt: row.text,
      }, row.text, redactions)
    },
  })
  async function readDialogueMemory(binding: AgentBindingSnapshot, query: string, guard: () => boolean, signal?: AbortSignal,
    excludeMessageIds?: readonly string[], querySource?: import('../contracts/semanticMemory.js').AgentSemanticMemoryQuerySource) {
    const semantic = await semanticMemory.read(binding, query, guard, signal, excludeMessageIds, querySource)
    if (binding.target.account.platform !== 'qq') return semantic
    const current = () => guard() && !signal?.aborted && bindingIsCurrent(binding.target, agentBindingToken(binding))
    const knowledgeCurrent = () => current() && options.chatCommands?.knowledgeInDialogue?.(binding) === true
    const [knowledge, expressions] = await Promise.all([
      knowledgeCurrent() ? staticKnowledge?.project(binding, query, knowledgeCurrent).catch(error => {
        diagnostics.emitFailure({ stage: 'memory', operation: 'static_knowledge_read', outcome: 'failed', code: 'static_knowledge_unavailable', error })
        return undefined
      }) : undefined,
      styleLearning ? styleLearning.project(binding, current, signal).catch(error => {
        diagnostics.emitFailure({ stage: 'memory', operation: 'expression_learning_read', outcome: 'failed', code: 'expression_learning_unavailable', error })
        return undefined
      }) : undefined,
    ])
    const projections = [knowledge, expressions].filter(item => !!item)
    if (!projections.length) return semantic
    return {
      ...semantic, text: [...projections.map(item => item.text), semantic.text].filter(Boolean).join('\n\n'),
      async isCurrent() {
        const live = await Promise.all(projections.map(item => item.isCurrent()))
        return live.every(Boolean) && (!semantic.text || await semantic.isCurrent())
      },
    }
  }
  const managementDenied = '此操作需要当前群管理权限。'
  const ownerDenied = '此操作仅限配置中授权的负责人。'
  const commandLabels = new Map([
    ['密码', 'daily_keyword'], ['今日密码', 'daily_keyword'], ['每日密码', 'daily_keyword'],
    ['物品价值', 'object_value'], ['价值搜索', 'object_value'], ['查价值', 'object_value'],
    ['价格历史', 'price_history'], ['价格走势', 'price_history'], ['历史价格', 'price_history'], ['价格曲线', 'price_history'], ['折线图', 'price_history'],
    ['改枪码', 'solution_list'], ['改枪方案', 'solution_list'], ['方案码', 'solution_list'],
    ['特勤处利润', 'place_profit'], ['制造利润', 'place_profit'], ['利润排行', 'profit_rank'],
  ])
  const isCurrentCommand = (binding: AgentBindingSnapshot) => isRunning() && adapterFor(binding.target)?.isReady() === true &&
    (binding.target.kind === 'group' || binding.target.kind === 'private' && options.privateChatEnabled === true) &&
    bindingIsCurrent(binding.target, agentBindingToken(binding)) && !privacyBlocked(platformAccountKey(binding.target.account))
  async function importCommandEmoji(context: AgentChatCommandContext) {
    const { binding, message, signal } = context, { target } = binding, adapter = adapterFor(target)
    if (!options.collectMessageSticker || target.kind !== 'group' || !adapter?.readMessageImages ||
        options.isLocalEmojiCurrent?.() === false || !switches.feature('localEmojiCollection', target)) return '请在已启用表情收藏的绑定群内导入。'
    const id = message.quote?.messageId ?? message.messageId
    const isCurrent = () => context.isCurrent() && options.isLocalEmojiCurrent?.() !== false &&
      switches.feature('localEmojiCollection', target) && adapterFor(target) === adapter
    const source = id && await groupControlSource(target, id, { signal, isCurrent })
    if (!id || !source || !source.parts.some(part => part.kind === 'image')) return '请随命令发送图片，或引用本群的一条图片消息。'
    const same = (fresh: IncomingMessage) => fresh.messageId === id && fresh.sender.id === source.sender.id &&
      fresh.occurredAt === source.occurredAt && fresh.text === source.text &&
      conversationAddressKey(fresh.conversation) === conversationAddressKey(target)
    const ensureCurrent = async () => {
      await context.ensureCurrent()
      const fresh = await groupControlSource(target, id, { signal, isCurrent })
      if (!fresh || !same(fresh) || !isCurrent()) throw new Error('表情来源已改变')
    }
    const images = await adapter.readMessageImages(target, id, { signal, isCurrent, ensureCurrent, async allowsSource(fresh) {
      await ensureCurrent()
      return same(fresh)
    } })
    let collected = 0
    for (const image of images?.slice(0, 2) ?? []) {
      await ensureCurrent()
      const receipt = await options.collectMessageSticker(image, { binding, isCurrent, ensureCurrent, signal,
        source: { messageId: id, author: source.sender, occurredAt: source.occurredAt },
      })
      if (receipt.ok) collected++
    }
    return collected ? '已接收 ' + collected + ' 张图片，重复图片沿用同一条目。' : '图片未通过收藏条件。'
  }
  function recheckCommandManager(context: AgentChatCommandContext) {
    return context.isManager().then(allowed => {
      if (allowed) context.protect(context.isManager)
      return allowed
    })
  }
  async function sendCommandText(value: string, context: AgentChatCommandContext) {
    const text = sanitizeFinalReplyText(value)
    const points = Array.from(text)
    const { binding } = context
    if (!text || options.allowsText?.(text, 'outgoing') === false || options.allowsToolInput?.(text) === false) return
    if (points.length > 2500 && binding.target.kind === 'group' && adapterFor(binding.target)?.actions.sendBundle) {
      const items = []
      for (let index = 0; index < Math.min(points.length, 20_000); index += 1900) {
        const body = points.slice(index, index + 1900).join('')
        if (body.trim()) items.push({ parts: [{ kind: 'text' as const, text: body }] })
      }
      const receipt = await controlMessageActions.sendBundle?.({ version: 1, kind: 'message.bundle.send', target: binding.target, binding, items }, context)
      if (receipt?.state === 'sent' || receipt?.state === 'unknown') return
    }
    for (let index = 0; index < Math.min(points.length, 12_000); index += 2500) {
      const body = points.slice(index, index + 2500).join('')
      if (!body.trim()) continue
      const receipt = await controlMessageActions.send({ version: 1, kind: 'message.send', target: binding.target, binding,
        parts: [{ kind: 'text', text: body }] }, context)
      if (receipt.state !== 'sent') break
    }
  }
  async function diceStats(selector: string, context: AgentChatCommandContext) {
    const { target, agentId } = context.binding
    if (target.kind !== 'group' || !groupLogCurrent(target)) return '本群尚未启用团录。'
    const owner = { target, agentId }, state = await groupLogs.read(owner)
    const active = resolveLogForExport(state, /^(?:log|最近)$/iu.test(selector) ? '' : selector) || (!selector ? state.logs.at(-1) : undefined)
    if (!active) return '没有找到这份团录，可用 .log list 查看。'
    const snapshot = await groupLogs.snapshot(owner, active.id)
    const counts = new Map<string, { total: number; success: number; critical: number; fumble: number }>()
    for (const row of snapshot.sourceRows) {
      if (row.type !== 'dice_result' || await inbox.isRecalled(target, row.messageId) || !await groupLogSourceAllowed(row, owner) || !context.isCurrent()) continue
      const name = row.name || row.authorId, entry = counts.get(name) ?? { total: 0, success: 0, critical: 0, fumble: 0 }
      entry.total++
      if (/成功/u.test(row.content) && !/失败/u.test(row.content)) entry.success++
      if (/大成功/u.test(row.content)) entry.critical++
      if (/大失败/u.test(row.content)) entry.fumble++
      counts.set(name, entry)
    }
    context.protect(() => groupLogs.isCurrent(owner, snapshot.revision))
    return counts.size ? ['团录「' + active.title + '」检定统计', ...[...counts].sort((a, b) => b[1].total - a[1].total).slice(0, 30)
      .map(([name, row]) => name + '　检定 ' + row.total + '，成功 ' + row.success + '，大成功 ' + row.critical + '，大失败 ' + row.fumble)].join('\n')
      : '这份团录没有可用的骰点记录。'
  }
  async function executeChatCommand(command: AgentChatCommand, context: AgentChatCommandContext): Promise<string | undefined> {
    const { binding, message, signal } = context, { target } = binding, { id, name, argument } = command
    const subject = message.sender.id
    const address = simulationAddressKey(target)
    const operator = context.isOperator()
    const group = target.kind === 'group'
    const query = /^(\S+)(?:\s+([\s\S]+))?$/u.exec(argument)
    const head = (query?.[1] ?? '').toLowerCase(), detail = query?.[2]?.trim() ?? ''
    const identity = { botId: personMemoryAddress(target, privatePeerFor(target)).botId, personaId: agentPersonaScopeId(binding.agentId) }
    const scene = personMemoryAddress(target, privatePeerFor(target)).scene
    switch (id) {
      case 'help': {
        const exportRequested = /^(?:导出|export)$/iu.test(argument)
        const catalog = formatAgentChatCommands(argument, exportRequested)
        if (!exportRequested) return catalog
        const markdown = [catalog, options.chatCommands?.commandMarkdown].filter(Boolean).join('\n\n')
        const text = sanitizeFinalReplyText(markdown)
        if (!text || options.allowsToolInput?.(text) === false || options.allowsText?.(text, 'outgoing') === false) return catalog
        const receipt = await controlMessageActions.sendFile?.({ version: 1, kind: 'file.upload', target, binding,
          file: { name: 'shiloh-commands.md', mime: 'text/markdown', base64: Buffer.from(text, 'utf8').toString('base64') },
        }, context)
        if (receipt?.state === 'uploaded') return undefined
        return receipt?.state === 'unknown' ? '命令目录上传状态待确认。' : text
      }
      case 'dice': {
        if (['bye', 'dismiss'].includes(name) || name === 'bot' && /^(?:bye|dismiss|退出)$/u.test(head)) return '可在控制台解除会话绑定。'
        if (!group && (name === 'reply' || name === 'bot' || ['开', '关', '开启', '关闭', 'on', 'off'].includes(head))) {
          return '骰娘群管理命令请在已绑定群中使用。'
        }
        if (['开', '开启', 'on', '关', '关闭', 'off'].includes(head)) {
          if (!await recheckCommandManager(context)) return managementDenied
          if (['开', '开启', 'on'].includes(head) && (!switches.feature('dice', target) ||
              !(diceConfig.enabled || options.diceEngine?.enabled === true) || options.isDiceCurrent?.() === false)) return '请先在控制台启用本群骰子功能。'
          const enabled = ['开', '开启', 'on'].includes(head)
          const replies = name === 'reply'
          const saved = await chatCommands!.editState(binding, context, value => ({
            ...value, ...(replies ? { diceReplies: enabled } : { dice: enabled }),
          }))
          return saved ? '本群骰娘' + (replies ? '回复' : '') + '已' + (enabled ? '开启。' : '关闭。') : '骰娘状态刚刚变化，请重试。'
        }
        if (name === 'reply') return '本群骰娘回复' + (chatCommands!.state(binding).diceReplies === false ? '已关闭。' : '已开启。')
        if (head === '状态' || head === 'status') return '本群骰娘' + (diceCurrent(target) ? '已开启。' : '未开启。')
        if (name === 'dice' && ['import', '导入', '教程'].includes(head)) return '在控制台「命令 / 骰子」的「骰子回复与资产」中添加 YAML 规则包或牌堆。'
        return (group ? '本群骰娘' + (diceCurrent(target) ? '已开启' : '未开启') + '。\n' : '') + formatAgentChatCommands('骰子') +
          '\n.r 掷骰，.ra 检定，.rh 暗骰，.sc 理智，.st 修改属性，.pc 人物卡，.ri 先攻，.log 团录。'
      }
      case 'diceRules': {
        if (!group) return '规则包管理请在群聊中使用。'
        const packs = options.diceEngine?.rulePackages ?? []
        const disabled = chatCommands!.state(binding).disabledRules ?? []
        const mode = name.endsWith('启用') ? '启用' : name.endsWith('禁用') ? '禁用' : name.endsWith('列表') ? '列表' : head
        const selector = name.endsWith('启用') || name.endsWith('禁用') ? argument : detail
        if (mode === '启用' || mode === '禁用') {
          if (!await recheckCommandManager(context)) return managementDenied
          const pack = packs.find(item => item.id === selector)
          if (!pack) return '规则包未安装。可用 .骰规则列表 查看。'
          const saved = await chatCommands!.editState(binding, context, value => {
            const next = (value.disabledRules ?? []).filter(item => item !== pack.id)
            if (mode === '禁用') next.push(pack.id)
            return { ...value, disabledRules: next }
          })
          return saved ? '本群已' + mode + '规则包 ' + pack.id + '。' : '规则包状态刚刚变化，请重试。'
        }
        if (mode === '导入' || mode === '确认') return '请在控制台导入配置并核对规则包内容。'
        return (packs.length ? packs.map(pack => pack.id + '　' + (disabled.includes(pack.id) ? '停用' : '启用')).join('\n') : '当前无已安装的规则包。') +
          '\n.骰规则 启用 <名称> 或 .骰规则 禁用 <名称>'
      }
      case 'diceStat':
        return diceStats(argument, context)
      case 'sendOwner': {
        if (!argument || argument.length > 500) return '用法：.send <500 字以内的留言>'
        if (!options.privateChatEnabled) return '请先启用已绑定的负责人好友私聊。'
        const adapter = adapterFor(target)
        for (const user of options.chatCommands?.operators ?? []) {
          if (user === subject || !adapter?.verifyPrivateFriend) continue
          const privateTarget: ConversationAddress = { kind: 'private', account: target.account, id: user }
          const recipient = bindingFor(privateTarget)?.binding
          if (!recipient || recipient.connectionId !== binding.connectionId || !await adapter.verifyPrivateFriend(privateTarget, context)) continue
          const content = sanitizeFinalReplyText('QQ ' + subject + ' 留言\n' + argument)
          const receipt = await controlMessageActions.send({ version: 1, kind: 'message.send', target: privateTarget, binding: recipient,
            parts: [{ kind: 'text', text: content }] }, context)
          if (receipt.state === 'sent') return '已给主人留言。'
          return receipt.state === 'unknown' ? '留言送达状态待确认。' : '这条留言没有送达。'
        }
        return '没有本账号下可验证的负责人好友会话。'
      }
      case 'simulation': {
        if (!group) return '仿真群管理命令请在群聊中使用。'
        if (!head || ['状态', 'status'].includes(head)) return runtime.groupStatus(address)
        if (head === '记忆') return await recheckCommandManager(context) ? runtime.listMemories(address) : managementDenied
        if (!await recheckCommandManager(context)) return managementDenied
        await context.ensureCurrent()
        if (head === '重置') return detail === '确认' ? runtime.resetGroup(address) : '发送 .仿真 重置 确认 以重置本群仿真会话。'
        const mode = head === '模式' ? detail : head
        if (['仅@', '仅被@', '关', '关闭', 'off'].includes(mode)) return runtime.setGroupReplyMode(address, 'atOnly')
        if (['自主', '开', '开启', 'on'].includes(mode)) return runtime.setGroupReplyMode(address, 'auto')
        if (mode === '活跃') return runtime.setGroupReplyMode(address, 'active')
        return '用法：.仿真 状态｜记忆｜模式 仅@/自主/活跃｜重置 确认'
      }
      case 'affinity': return group ? runtime.listAffinity(address, subject) : '请在群里查看自己的互动关系。'
      case 'myMemory': {
        const request = { identity, subjectId: subject, scene, viewerUserId: subject, limit: 30 }
        if (!options.memorySystem?.enabled && options.getSection().enabled === false) return '本会话尚未启用记忆。'
        if (name === '删除记忆') {
          if (!isPlatformIdentifier(argument)) return '用法：#删除记忆 <编号>'
          const found = await personMemory.read({ ...request, ids: [argument] })
          if (!found.items.length) return '没有可用于删除的本人记忆。'
          await context.ensureCurrent()
          const count = await personMemory.forget({ identity, subjectId: subject, id: argument, scene }, context.isCurrent)
          return count ? '已删去这条记忆。' : '这条记忆已失效。'
        }
        const result = await personMemory.query({ ...request, ...(name === '搜索记忆' && argument ? { query: argument } : {}) })
        if (name === '记忆状态' || name === '记忆统计') {
          const privacy = await personMemory.getRedactions({ identity, subjectId: subject })
          return '当前可查看本人记忆 ' + result.items.length + (result.hasMore ? ' 条以上' : ' 条') + '。个人学习' +
            (privacy.disabled || privacy.scenes.some(row => row.scene.kind === scene.kind && row.scene.id === scene.id && row.disabled) ? '已禁用。' : '未禁用。')
        }
        context.protect(async () => (await personMemory.query(request)).revision === result.revision)
        return result.items.length ? result.items.map(row => row.id + '　' + row.text.slice(0, 180)).join('\n') : '没有找到可展示的本人记忆。'
      }
      case 'groupMemory': {
        if (!group) return '群记忆只在当前绑定群内查看。'
        const messageId = message.messageId!
        const operation = { ...context, requestMessageId: messageId, actor: { kind: 'user' as const, user: message.sender } }
        if (name.startsWith('清')) {
          const result = await groupMemoryManagement.clear(argument ? { confirmationId: argument.replace(/^确认\s*/u, '') } : {}, operation)
          if (result.status === 'confirmation_required') return '请在 30 秒内发送 #清空群记忆 确认 ' + result.confirmationId
          return result.status === 'cleared' ? '已清空本角色本群可管理资料，共 ' + result.deleted + ' 条。' : '清空未完成，请核对权限与确认码。'
        }
        if (name.startsWith('删除')) {
          if (!isPlatformIdentifier(argument)) return '请提供可见的群资料编号。'
          const result = await groupMemoryManagement.delete({ id: argument }, operation)
          return result.status === 'deleted' ? '已删除本群资料 ' + result.deleted + ' 条。' : '没有可由你删除的这条群资料。'
        }
        const result = await groupMemoryManagement.list(operation)
        if (result.status !== 'listed') return '本群资料暂时不可读取。'
        const entries = result.entries.filter(entry => name === '群工作流' ? entry.kind === 'workflow' : name !== '群知识' || entry.kind !== 'workflow')
        const sample = entries.slice(0, 20)
        context.protect(async () => {
          const fresh = await groupMemoryManagement.list({ ...operation, async ensureCurrent() {
            if (!operation.isCurrent()) throw new Error('群资料会话已改变')
          } })
          return fresh.status === 'listed' && sample.every(entry => fresh.entries.some(row => row.id === entry.id && row.source.messageId === entry.source.messageId))
        })
        return sample.length ? sample.map(row => row.id + '　' + (row.text ?? row.subject ?? row.condition ?? '').slice(0, 180)).join('\n') : '本群暂无可见资料。'
      }
      case 'semantic': {
        if (!group || !await recheckCommandManager(context)) return managementDenied
        if (['评估', 'eval'].includes(head)) return 'Core v2 离线评估可用 scripts/semantic-memory-eval.mjs 运行，控制台可查看历史评估。'
        if (['查询', 'search'].includes(head)) {
          if (!detail) return '用法：.语义记忆 查询 <问题>'
          const recall = await semanticMemory.read(binding, detail, context.isCurrent, signal)
          context.protect(recall.isCurrent)
          return recall.text || '没有匹配的本群资料。'
        }
        if (['忘记', 'forget', '想起', '强化', 'reinforce', '重建', '回填', 'rebuild'].includes(head))
          return semanticMemory.administration.command(binding, head, detail, context)
        if (['列表', 'list'].includes(head)) {
          const records = async () => (await semanticMemory.administration.records(binding, context.isCurrent, detail, 0, signal)).rows
          const rows = await records()
          context.protect(async () => {
            const fresh = await records()
            return rows.every(row => fresh.some(item => item.id === row.id && item.text === row.text))
          })
          return rows.length ? rows.map(row => row.id + '　' + row.text.slice(0, 100)).join('\n') : '本群没有匹配的可见原文。'
        }
        const state = await semanticMemory.administration.records(binding, context.isCurrent, '', 0, signal)
        return state.enabled ? '当前语义原文 ' + state.total + ' 条，已索引 ' + state.indexed + ' 条。' : '本群语义记忆未启用。'
      }
      case 'history': {
        if (!options.history?.enabled) return '会话历史未启用。'
        if (name.includes('群聊') && !group || name.includes('私聊') && group) return '此命令只在要查询的会话中可用。'
        const administrator = /^(?:管理员)?(添加|删除)\s+([1-9]\d{4,11})$/u.exec(argument)
        if (name === '聊天记录管理员' || name === '群聊天记录' && administrator) {
          if (!group || !operator) return ownerDenied
          if (!administrator) return '用法：.群聊天记录 管理员添加/删除 <QQ>'
          const [, action, user] = administrator
          const saved = await chatCommands!.editState(binding, context, value => {
            const next = (value.historyReaders ?? []).filter(id => id !== user)
            if (action === '添加') next.push(user!)
            return { ...value, historyReaders: next }
          })
          return saved ? '已更新本群历史查询名单。' : '历史查询名单刚刚变化，请重试。'
        }
        const canRead = async () => !group || operator || chatCommands!.state(binding).historyReaders?.includes(subject) === true || context.isManager()
        if (!await canRead()) return '你没有本群历史查询权限。'
        context.protect(canRead)
        if (name.startsWith('清除')) {
          if (!operator && group) return ownerDenied
          if (argument !== '确认') return '请发送 #' + name + ' 确认。'
          const cleared = await history.clear(binding, context)
          return cleared === undefined ? '历史暂未清除。' : '已清除本会话历史 ' + cleared + ' 条。'
        }
        const limit = name.startsWith('查看') ? Math.min(30, Math.max(1, Number(argument) || 10)) : 15
        const term = name.startsWith('查看') ? '' : argument
        if (!term && !name.startsWith('查看')) return '请提供关键词。'
        const result = await history.read(binding, { question: term || '最近聊天记录', source: 'recent', limit,
          ...(term ? { keywords: [term.slice(0, 100)] } : {}) }, {
          messageId: message.messageId!, authorId: subject, text: message.text, at: message.occurredAt, mentions: message.mentions,
        }, context.isCurrent, signal)
        context.protect(result.isCurrent)
        const rows = JSON.parse(result.text) as { messages?: { name?: string; user_id?: string; text?: string; at?: string }[] }
        return rows.messages?.length ? rows.messages.map(row => [row.name ?? row.user_id, row.text].filter(Boolean).join('　')).join('\n')
          : '当前会话没有匹配的可见历史。'
      }
      case 'blacklist': {
        if (!operator) return ownerDenied
        if (name === '拉黑列表') {
          const rows = chatCommands!.membership(target.account)
          return rows.length ? '已拦截 QQ 账号 ' + rows.length + ' 个\n' + rows.join('、') : 'QQ 黑名单为空。'
        }
        const targetId = argument || message.mentions[0]?.id
        if (!targetId || !/^[1-9]\d{4,11}$/u.test(targetId) || targetId === subject ||
            options.chatCommands?.operators.includes(targetId)) return '请提供可管理的 QQ 号或实际 @。'
        const saved = await chatCommands!.editBlacklist(target.account, targetId, name === '拉黑', context)
        if (saved) {
          for (const adapter of adapters.values()) {
            for (const invalidate of memoryTurns.get(platformAccountKey(adapter.account))?.keys() ?? []) invalidate()
            adapter.invalidateRedPacketSources?.()
          }
          for (const selected of options.managementBindings?.list() ?? [binding]) {
            if (selected.target.account.platform !== 'qq') continue
            runtime.invalidateConversation(selected.target)
            textTrigger.invalidate(selected.target)
          }
        }
        return saved ? name === '拉黑' ? '已加入 QQ 黑名单。' : '已移出 QQ 黑名单。' : '黑名单刚刚变化，请重试。'
      }
      case 'qqInfo': {
        if (!group || !/^[1-9]\d{4,11}$/u.test(argument || message.mentions[0]?.id || '')) return '请在群内提供群成员的 QQ 号或 @。'
        const user = await readGroupMember(target, argument || message.mentions[0]!.id, signal, context.isCurrent)
        if (!user) return '没有找到该 QQ 在本群的可核验成员资料。'
        const profile = user.member
        context.protect(async () => {
          const live = await readGroupMember(target, profile.user.id, signal, context.isCurrent)
          return live?.member.role === profile.role && live.member.displayName === profile.displayName &&
            live.member.profile?.title === profile.profile?.title
        })
        const text = [profile.displayName, 'QQ ' + profile.user.id, '本群角色 ' + ({ owner: '群主', admin: '管理员', member: '成员', unknown: '未核验' })[profile.role],
          ...(profile.profile?.title ? ['头衔 ' + profile.profile.title] : [])].join('\n')
        if (options.groupControl?.render && options.allowsToolInput?.(text) !== false && options.allowsText?.(text, 'outgoing') !== false) {
          const item = await options.groupControl.render(text, context).catch(() => undefined)
          if (item) {
            const receipt = await controlMessageActions.sendBundle?.({ version: 1, kind: 'message.bundle.send', target, binding, items: [item] }, context)
            if (receipt?.state === 'sent') return undefined
            if (receipt?.state === 'unknown') return '群成员卡片的投递状态待确认。'
          }
        }
        return text
      }
      case 'style': {
        if (!styleLearning || !styleLearning.isAllowed(binding)) return '表达学习尚未在本账号启用。'
        if (name === '希洛反馈') return await styleLearning.feedback(binding, message, argument, context)
          ? '已保存本会话的表达反馈。' : '请提供 240 字以内的反馈。'
        const roleWide = name === '全局表达学习'
        if (roleWide ? !operator : !group || !await recheckCommandManager(context)) return roleWide ? ownerDenied : managementDenied
        const enabled = ['开', '开启', 'on'].includes(head)
        if (enabled || ['关', '关闭', 'off'].includes(head)) return await styleLearning.setEnabled(binding, enabled, roleWide, context)
          ? '表达学习已' + (enabled ? '开启。' : '关闭。') : '表达学习状态刚刚变化。'
        if (head === '清空') return detail === '确认' && await styleLearning.clear(binding, context, roleWide)
          ? (roleWide ? '已清空当前角色的通用表达汇总。' : '已清空本群表达样本。') : '请发送 .' + name + ' 清空 确认。'
        if (!roleWide && ['屏蔽', '屏蔽词'].includes(head)) return await styleLearning.blockWord(binding, detail, context)
          ? '已从本群表达参考中屏蔽该词。' : '请提供 20 字以内的词。'
        if (roleWide) {
          if (head && !['状态', '报告', '总结', '候选', '自主'].includes(head)) return '用法：.全局表达学习 状态｜报告｜总结｜候选｜开/关'
          const report = await styleLearning.summarizeRole(binding, context.isCurrent, head === '总结' || head === '候选')
          if (!report) return '表达来源刚刚变化，请再查询。'
          context.protect(report.isCurrent)
          if (!report.enabled) return '当前账号与角色的通用表达汇总已关闭。'
          if (head === '候选') return report.candidates.map(row => row.label + '　' + row.scenes + ' 个群，' + row.authors + ' 位反馈者').join('\n') || '暂没有可核验的候选语气反馈。'
          return ['当前角色的通用表达汇总已启用。', ...report.directions, ...(!report.directions.length ? ['暂没有多个群共同支持的反馈。'] : [])].join('\n')
        }
        const report = await styleLearning.summarize(binding, context.isCurrent, signal)
        context.protect(report.isCurrent)
        const state = '表达学习' + (report.enabled ? '已开启。' : '已关闭。')
        return [state, '本群近期核验样本 ' + report.samples + ' 条，表达反馈 ' + report.feedbackCount + ' 条。',
          ...report.words.map(row => row.word + '　' + row.count + ' 次'), ...report.directions].join('\n')
      }
      case 'emoji': {
        if (!operator) return ownerDenied
        const admin = options.chatCommands?.emojiAdmin
        if (!admin) return '本地表情库尚未启用。'
        if (name === '表情包导入') return importCommandEmoji(context)
        const mode = name.slice('表情包'.length)
        if (mode === '列表') return admin({ kind: 'list', page: Math.min(667, Math.max(1, Math.floor(Number(argument) || 1))) }, context)
        if (mode === '统计') return admin({ kind: 'stats' }, context)
        if (mode === '重载') return admin({ kind: 'reload' }, context)
        if (mode === '巡检') return admin({ kind: 'maintenance' }, context)
        if (mode === '清空') return argument === '确认' ? admin({ kind: 'clear' }, context) : '请发送 #表情包清空 确认。'
        if (!/^[a-f0-9]{8,64}$/u.test(head)) return '请提供表情档案编号，可用 #表情包列表 查看。'
        if (mode === '打标') return admin({ kind: 'tag', id: head, tags: detail.split(/[\s，、,]+/u).filter(Boolean) }, context)
        if (mode === '删除') return admin({ kind: 'delete', id: head }, context)
        if (mode === '封禁' || mode === '解封') return admin({ kind: mode === '封禁' ? 'ban' : 'unban', id: head }, context)
        return admin({ kind: 'peek', id: head }, {
          ...context, ...(target.kind === 'private' ? { sendImage: (image: { mime: string; base64: string }, guard: Parameters<typeof controlMessageActions.send>[1]) =>
            controlMessageActions.send({ version: 1, kind: 'message.send', target, binding,
              parts: [{ kind: 'image', resource: { kind: 'reference', value: 'base64://' + image.base64 } }] }, guard) } : {}),
        })
      }
      case 'operations':
      case 'observe': {
        if (name !== '消息管道状态' && !operator) return ownerDenied
        if (id === 'operations') {
          const result = await options.chatCommands?.handle?.(command, context)
          if (result !== undefined) return result
        }
        return ['接收连接 ' + binding.connectionId, '会话 ' + target.id, '收件 ' + (activityRecovered(target.account) ? '就绪' : '恢复中'),
          '团录 ' + (group && groupLogCurrent(target) ? '启用' : '关闭'), '历史 ' + (options.history?.enabled ? '启用' : '关闭'),
          '详细时间线和调用状态见独立控制台运行中心。'].join('\n')
      }
      case 'knowledge': {
        if (name === 'find') {
          if (!argument || argument.length > 100) return '用法 .find <100 字以内的关键词>。'
          const hits = options.chatCommands?.findGlossary?.(argument) ?? []
          if (hits.length) return hits.join('\n').slice(0, 4500)
          if (!staticKnowledge || !operator && options.chatCommands?.knowledgeInDialogue?.(binding) !== true) return '没有找到相关词条。'
        }
        if (!staticKnowledge || !operator && (name !== 'find' || options.chatCommands?.knowledgeInDialogue?.(binding) !== true)) return ownerDenied
        if (name === '知识库添加') {
          const saved = await staticKnowledge.add(binding, argument, context)
          return saved ? '已保存静态知识，编号 ' + saved + '。' : '请提供 2000 字以内的有效条目。'
        }
        if (name === '知识库删除') return /^[a-f\d]{16}$/u.test(argument) && await staticKnowledge.remove(binding, argument, context)
          ? '已提交删除。' : '请提供有效条目编号。'
        if (name === '知识库清空') return argument === '确认' && await staticKnowledge.clear(binding, context)
          ? '已清空本会话的静态知识库。' : '请发送 #知识库清空 确认。'
        const selected = name === '知识库搜索' || name === 'find' ? await staticKnowledge.search(binding, argument)
          : await staticKnowledge.list(binding)
        if (name === '知识库统计') return '本会话静态知识库共 ' + selected.rows.length + ' 条。'
        const page = name === '知识库列表' ? Math.max(0, (Number(argument) || 1) - 1) : 0
        const sample = selected.rows.slice(page * 12, page * 12 + 12)
        context.protect(async () => (await staticKnowledge.list(binding)).revision === selected.revision)
        return sample.length ? sample.map(row => row.id + '　' + row.text.slice(0, 300)).join('\n') : '没有找到静态知识条目。'
      }
      case 'deltaForce': {
        const operation = argument ? commandLabels.get(head) : 'help'
        if (!operation) return '发送 .三角洲 查看可用查询。'
        const tool = options.toolRegistry?.builtIn?.find(item => item.name === 'deltaForceTool')
        if (!tool || !switches.tool(tool.name, target)) return '本会话未启用三角洲查询。'
        const input = { operation, ...(detail ? { [operation === 'place_profit' ? 'place' : 'keyword']: detail } : {}), output: 'text' }
        const result = await tool.execute(input, { binding, actor: { kind: 'user', user: message.sender }, signal,
          isCurrent: context.isCurrent, ensureCurrent: context.ensureCurrent })
        return result.content
      }
      case 'persona': {
        if (name === '当前人设') return '当前人设 ' + (options.chatCommands?.configuredPersonas?.().find(row => row.id === binding.personaId)?.name ?? binding.personaId) + '。'
        if (!operator) return ownerDenied
        const personas = options.chatCommands?.configuredPersonas?.() ?? []
        if (name === '人设列表') return personas.map(persona => persona.id + '　' + persona.name).join('\n') || '没有配置可查看的人设。'
        if (name === '人设绑定列表') {
          const rows = options.managementBindings?.list() ?? []
          return rows.filter(row => platformAccountKey(row.target.account) === platformAccountKey(target.account)).slice(0, 40)
            .map(row => row.target.id + '　' + row.personaId).join('\n') || '本账号暂无绑定。'
        }
        if (name === '人设详情') {
          const found = personas.find(persona => persona.name === argument || persona.id === argument)
          return found ? found.name + '　' + found.id : '没有找到这个人设。'
        }
        return '请在控制台「机器人 → 人设」变更模板或会话绑定。'
      }
      case 'rules':
        if (!operator) return ownerDenied
        if (name === '群白名单') return (options.managementBindings?.list() ?? [])
          .filter(row => row.target.kind === 'group' && platformAccountKey(row.target.account) === platformAccountKey(target.account))
          .map(row => row.target.id).join('、') || '本账号暂无群聊绑定。'
        if (name === '违禁词列表') return options.chatCommands?.forbiddenWords?.().join('、') || '未配置违禁词。'
        return '请在控制台保存消息边界和会话绑定。'
      case 'mcp':
        if (!operator) return ownerDenied
        if (options.chatCommands?.handle) {
          const result = await options.chatCommands.handle(command, context)
          if (result !== undefined) return result
        }
        if (name === 'mcp' && ['列表', '状态', ''].includes(head)) {
          const tools = options.toolRegistry?.custom ?? []
          return tools.length ? tools.map(item => item.name).slice(0, 50).join('\n') : '当前未注册自定义 MCP 工具。'
        }
        return '请在控制台维护已授权的工具配置。'
      default:
        return await options.chatCommands?.handle?.(command, context) ?? '此功能当前未装配。'
    }
  }
  if (options.chatCommands) chatCommands = createAgentChatCommands({
    store: storage, baseBlocked: options.chatCommands.blocked, operators: options.chatCommands.operators,
    ...(options.chatCommands.accountBlocked ? { accountBlocked: options.chatCommands.accountBlocked } : {}),
    ...(options.chatCommands.diceScene ? { defaults: options.chatCommands.diceScene } : {}),
    ...(options.now ? { now: options.now } : {}),
    ready: isCurrentCommand, read: groupControlSource, send: sendCommandText, execute: executeChatCommand,
    async isManager(binding, user, context) {
      const member = await readGroupMember(binding.target, user, context.signal, context.isCurrent)
      return member?.member.role === 'owner' || member?.member.role === 'admin'
    },
    report(error, binding, messageId) {
      void diagnostics.withScope({ kind: 'conversation', binding, messageId }, 'chat_command', async () => {
        diagnostics.emitFailure({ stage: 'runtime', operation: 'chat_command', outcome: 'failed', code: 'chat_command_failed', error })
      })
    },
  })
  let maintenance: ReturnType<typeof setInterval> | undefined
  let shuttingDown: Promise<void> | undefined
  let started = false

  function allowsKernelIncoming(message: IncomingMessage): boolean {
    const target = message.conversation, adapter = adapterFor(target)
    return isRunning() && !!adapter?.isReady() && hasValidInboundEvent({ kind: 'message', message }, adapter) &&
      adapter.allowsReply?.(message) !== false && (target.kind !== 'group' || allowsConversationAI(target)) &&
      !privacyBlocked(platformAccountKey(target.account)) && !isSenderBlocked(message.sender, target.account) &&
      !personMemoryCommand(message) && allowsIncoming(message) && options.allowsToolInput?.(message.text) !== false
  }

  async function ensureKernelIncoming(message: IncomingMessage): Promise<void> {
    if (!allowsKernelIncoming(message) || (message.messageId && await inbox.isRecalled(message.conversation, message.messageId)) ||
        !allowsKernelIncoming(message)) throw new DOMException('QQ 消息来源已失效', 'AbortError')
  }

  async function allowsKernelImageSource(request: IncomingMessage, source: IncomingMessage): Promise<boolean> {
    const target = request.conversation, adapter = adapterFor(target), binding = bindingFor(target)?.binding
    const { messageId, sender, text, occurredAt } = source
    if (!adapter || !binding || !isMessageId(request.messageId) || !isMessageId(messageId) ||
        !(messageId === request.messageId || messageId === request.quote?.messageId) ||
        conversationAddressKey(source.conversation) !== conversationAddressKey(target)) return false
    const token = agentBindingToken(binding)
    const current = () => observeCurrent(() => isRunning() && adapter.isReady() && conversationEnabled(target) &&
      bindingIsCurrent(target, token) && !privacyBlocked(platformAccountKey(target.account)) &&
      options.isConversationOwnedByKernel?.(target, request.sender.id) === true && !isSenderBlocked(sender, target.account))
    if (!current() || !allowsIncoming(source) || options.allowsToolInput?.(text) === false ||
        await inbox.isRecalled(target, messageId) || !current()) return false

    const { botId, scene } = personMemoryAddress(target), excerpt = text || '[图片]'
    const identity = { botId, personaId: agentPersonaScopeId(binding.agentId) }
    const redactions = await personMemory.getRedactions({ identity, subjectId: sender.id })
    return !isPersonMemoryRedacted({ scene, messageId, authorId: sender.id, at: occurredAt, excerpt }, excerpt, redactions) &&
      current() && await inbox.canReply(target, request.messageId) && !await inbox.isRecalled(target, messageId) && current()
  }

  function isExclusiveDeterministicCommand(message: IncomingMessage): boolean {
    if (personMemoryCommand(message)?.standalone) return true
    const target = message.conversation
    if (isSenderBlocked(message.sender, target.account) || !allowsIncoming(message)) return false
    const binding = bindingFor(target)?.binding
    if (!binding || message.binding && !isSameBinding(message.binding, binding)) return false
    return Boolean(
      target.account.platform === 'qq' && chatCommands && parseAgentChatCommand(message.text) ||
      target.kind === 'group' && (
        target.account.platform === 'qq' && groupControl && groupControlCurrent(binding) && groupControl.isCommand(message) ||
        groupLogCurrent(target) && parseAgentGroupLogCommand(message.text) ||
        diceCurrent(target) && diceCandidate(message) || gameCandidate(message, binding)
      ) ||
      bilibiliQualityCurrent(target) && isAgentBilibiliQualityCommand(message) ||
      magnetSearchCurrent(target) && parseAgentMagnetSearchCommand(message.text) ||
      isTorrentCandidate(message) || switches.feature('musicExtraction', target) && extraction.isCommand(message)
    )
  }

  function accept(adapter: PlatformConnectionAdapter, event: PlatformConversationEvent): Promise<void> {
    // Admission order is assigned before any member/storage await, so later messages
    // cannot overtake an on/off/export command from this receiving account.
    const key = platformAccountKey(adapter.account)
    const command = event.kind === 'message' && chatCommands ? parseAgentChatCommand(event.message.text) : undefined
    const orderedDiceCommand = command && (command.id === 'dice' || command.id === 'diceRules')
    const ordered = event.kind === 'message' && event.message.conversation.kind === 'group' && !personMemoryCommand(event.message) &&
      (groupLogCurrent(event.message.conversation) || orderedDiceCommand || diceCandidate(event.message) || gameCandidate(event.message))
    const previous = ordered ? admissions.get(key) ?? Promise.resolve() : undefined
    const task = (previous ? previous.catch(() => {}).then(() => acceptEvent(adapter, event)) : acceptEvent(adapter, event)).catch(error => {
      diagnostics.emit({ stage: 'inbox', operation: 'admit_event', outcome: 'failed', code: 'admission_not_confirmed', error })
      throw error
    })
    if (ordered) admissions.set(key, task)
    pendingAdmissions.add(task)
    void task.finally(() => { pendingAdmissions.delete(task); if (admissions.get(key) === task) admissions.delete(key) }).catch(() => {})
    return task
  }
  async function acceptEvent(adapter: PlatformConnectionAdapter, event: PlatformConversationEvent): Promise<void> {
    if (!isRunning()) throw new Error('独立宿主正在停止')
    const target = inboxEventTarget(event)
    if (!isConversationAddress(target) || adapterFor(target) !== adapter || !adapter.isReady() || !hasValidInboundEvent(event, adapter)) return
    if (event.kind === 'message' && adapter.allowsReply?.(event.message) === false) return
    if (event.kind === 'membership') {
      const binding = target.account.platform === 'qq' && bindingFor(target)?.binding
      if (groupControl && binding && !usesEventDrivenGroupGovernance(target) && groupControlCurrent(binding)) void groupControl.handleMembership(event, binding).catch(error =>
        diagnostics.emitFailure({ stage: 'inbox', operation: 'group_membership', outcome: 'failed', code: 'membership_not_processed', error }))
      return
    }
    if (event.kind === 'message' && options.managementBindings) {
      const binding = bindingFor(target)?.binding
      if (binding) void diagnostics.run({ kind: 'conversation', binding, ...(event.message.messageId ? { messageId: event.message.messageId } : {}) },
        'platform_ingress', async () => diagnostics.emit({ stage: 'inbox', operation: 'inbound_message', outcome: 'succeeded' }), 'inbox')
    }
    const privateChat = target.kind === 'private'
    if (event.kind === 'red-packet') {
      const binding = bindingFor(target)?.binding
      if (!switches.feature('automaticRedPackets', target) || isSenderBlocked(event.packet.source.author, target.account) || !binding || !adapter.redPackets || !qqActionsCurrent(binding) || !options.qqActions?.redPackets?.automatic?.enabled) return
      const epochs = await groupLogs.capture({ target, agentId: binding.agentId }, event.packet.source.author.id)
      const memory = await beginMemoryTurn(binding), key = conversationAddressKey(target), packet = structuredClone(event.packet)
      const previous = automaticQqWork.get(key) ?? Promise.resolve()
      const work = previous.catch(() => {}).then(async () => {
        const current = () => observeCurrent(() => switches.feature('automaticRedPackets', target) && memory.isCurrent() && qqActionsCurrent(binding) && adapterFor(target) === adapter)
        const guard: AgentQqActionGuard = { signal: memory.signal, isCurrent: current, async ensureCurrent() {
          if (!current() || await inbox.isRecalled(target, packet.source.messageId)) throw new Error('红包来源已失效')
          const latest = await groupLogs.capture({ target, agentId: binding.agentId }, packet.source.author.id)
          if (!current() || latest.globalEpoch !== epochs.globalEpoch || latest.sceneEpoch !== epochs.sceneEpoch) throw new Error('红包来源隐私权限已改变')
        } }
        await diagnostics.run({ kind: 'conversation', binding, messageId: packet.source.messageId }, 'red_packet_automatic', async () => {
          await guard.ensureCurrent()
          const result = await qqActions.automatic(packet, binding, guard)
          diagnostics.emit({ stage: 'delivery', operation: 'red_packet_automatic', outcome: result.state === 'confirmed' ? 'succeeded' :
            result.state === 'unknown' ? 'unknown' : result.state === 'failed' ? 'failed' : 'cancelled', code: result.code })
        }, 'runtime')
      }).catch(error => { diagnostics.emit({ stage: 'runtime', operation: 'red_packet_automatic', outcome: 'cancelled', code: 'source_unavailable', error }) })
        .finally(() => { memory.release(); if (automaticQqWork.get(key) === work) automaticQqWork.delete(key) })
      automaticQqWork.set(key, work)
      return
    }
    if (event.kind === 'recall') {
      const retryUnsent = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
        try { return await run() }
        catch (error) {
          const details = agentErrorDetails(error)
          if (!isRunning() || details?.cause !== 'redis_command_queue_timeout' || details.dispatched !== false) throw error
          const result = await run()
          diagnostics.emit({ stage: 'runtime', operation: 'recall_cleanup', outcome: 'succeeded', code: 'recall_cleanup_recovered',
            details: { step, cause: 'redis_command_queue_timeout', result: 'recovered', attempt: 2, maxAttempts: 2 } })
          return result
        }
      }
      textTrigger.invalidateAccount(target.account)
      adapter.redPackets?.revoke(target, event.messageId)
      bilibiliQuality?.invalidateSource(target, event.messageId)
      groupLogWorkflow.invalidate(target)
      textPersonMemory.invalidate(target)
      conversationMemory.invalidate(target)
      semanticMemory.invalidate(target)
      history.invalidate(target, event.messageId)
      groupMemory.invalidate(target)
      // A recalled source may have been retrieved by another turn in this account.
      for (const invalidate of memoryTurns.get(platformAccountKey(target.account))?.keys() ?? []) invalidate()
      for (const invalidate of pendingSends.get(conversationAddressKey(target)) ?? []) invalidate()
      for (const invalidate of pendingTools.get(conversationAddressKey(target)) ?? []) invalidate()
      // Each workflow revokes its in-memory owners synchronously. A failing ledger cannot prevent sibling fences.
      const results = await Promise.allSettled([
        ...(options.localEmojiCleanup ? [completeLocalEmojiCleanup(guard =>
          options.localEmojiCleanup!.revokeSource({ target, messageId: event.messageId }, guard))] : []),
        ...(options.cognition?.enabled === true && bindingFor(target) ? [cognition.invalidate(bindingFor(target)!.binding.agentId, {
          id: `recall:${conversationAddressKey(target)}:${event.messageId}`, account: target.account, conversation: target, before: Number.MAX_SAFE_INTEGER,
          sourceIds: ['message', 'self-expression'].map(kind => cognitionSourceId(bindingFor(target)!.binding.agentId, target, kind as 'message' | 'self-expression', event.messageId)),
        }, { isCurrent: isRunning })] : []),
        ...(target.kind === 'group' ? [groupLogs.revokeSource(target, event.messageId), revokeDiceSource(target, event.messageId)] : []),
        ...(mediaRelayConfig.enabled ? [retryUnsent('recall_cancel_media', () => mediaOutbox.cancelSource(target, event.messageId))] : []),
        ...(torrentConfig.enabled ? [retryUnsent('recall_cancel_torrent', () => torrent.cancelSource(target, event.messageId))] : []),
        (async () => {
          const received = await inbox.canReply(target, event.messageId)
          const binding = bindingFor(target)?.binding
          if (!received && !binding) return
          if ((target.kind === 'group' || privateChat) && await retryUnsent('recall_text_fence', () => inbox.recallText(target, event.messageId))) textConversation.invalidate(target)
          const queue = privateChat ? undefined : await retryUnsent('recall_inbox', () => inbox.accept({ event }))
          const { botId, scene } = personMemoryAddress(target)
          let diagnosticBinding = binding
          if (!diagnosticBinding) try { diagnosticBinding = bindingFor(target)?.binding } catch { /* Keep source revocation independent of diagnostics. */ }
          const scope: AgentDiagnosticScope = diagnosticBinding
            ? { kind: 'conversation', binding: diagnosticBinding, messageId: event.messageId } : { kind: 'account', account: target.account }
          await diagnostics.run(scope, 'conversation_memory_source_revocation',
            () => revokePersonMemorySourceForAccount(personMemory, botId, scene, event.messageId, binding && agentPersonaScopeId(binding.agentId)), 'memory')
          if (queue) kickInbox(queue)
          await webEvidence.revoke(target, event.messageId, isRunning)
        })(),
      ])
      const rejected = results.find(result => result.status === 'rejected')
      if (rejected?.status === 'rejected') throw rejected.reason
      return
    }
    if (event.kind === 'message') {
      if (target.kind === 'group' && event.message.messageId && (!diceCurrent(target) || !diceCandidate(event.message)) &&
          (diceRevocationCandidate(event.message) || await diceState.hasSourceByTarget(target, event.message.messageId))) {
        await revokeDiceSource(target, event.message.messageId)
      }
      const request = personMemoryCommand(event.message)
      if (request) {
        const { sender, binding, messageId, occurredAt } = event.message
        const age = (options.now?.() ?? Date.now()) - occurredAt
        if (!conversationEnabled(target) || !request.standalone || !messageId || age >= privacyCommandMaxAgeMs || age < -privacyCommandClockSkewMs ||
            (target.kind !== 'group' && !privateChat) ||
            (privateChat && sender.id !== privatePeerFor(target, adapter))) return
        const persona = bindingFor(target)
        if (!persona || (binding && !isSameBinding(binding, persona.binding))) return
        const text = personMemoryCommandText[request.command]
        const commandEvent = { kind: 'message' as const, message: { version: 1 as const, conversation: target, sender,
          messageId, occurredAt, text, parts: [{ kind: 'text' as const, text }], mentions: [], directedToAccount: privateChat } }
        const accountKey = platformAccountKey(target.account)
        const finishAdmission = beginPrivacyAdmission(persona.binding)
        try {
          const privacyQueue = await inbox.accept({
            event: commandEvent, bindingToken: agentBindingToken(persona.binding), privacyCommand: request.command,
            privacyOwner: { agentId: persona.binding.agentId },
          }, undefined, pending => setPrivacyBacklog(accountKey, pending))
          if (privacyQueue) kickInbox(privacyQueue)
        } catch (error) {
          // Storage may have accepted the row before losing its reply. Rebuild the fence
          // from the account queue rather than opening it on an uncertain acceptance.
          setPrivacyBacklog(accountKey, true)
          kickInbox({ account: target.account, kind: 'privacy' })
          throw error
        } finally {
          finishAdmission()
        }
        return
      }
      if (isSenderBlocked(event.message.sender, target.account)) return
      if (options.allowsText?.(event.message.text, 'incoming') === false) {
        void interruptForbiddenInput(adapter, event.message).catch(error => diagnostics.emitFailure({
          stage: 'inbox', operation: 'forbidden_input', outcome: 'failed', code: 'forbidden_input_notice_unavailable', error,
        }))
        return
      }
      if (target.kind === 'group' && (groupControl || moderation)) {
        const binding = bindingFor(target)?.binding
        if (binding && groupControlCurrent(binding) &&
            (!event.message.binding || isSameBinding(binding, event.message.binding)) &&
            options.allowsText?.(event.message.text, 'incoming') !== false && allowsFileNames(event.message)) {
          const eventDriven = usesEventDrivenGroupGovernance(target)
          if (groupControl && target.account.platform === 'qq') {
            if (groupControl.isCommand(event.message)) {
              void groupControl.handleCommand(event.message, binding).catch(error => diagnostics.emitFailure({
                stage: 'inbox', operation: 'group_command', outcome: 'failed', code: 'group_command_not_processed', error,
              }))
              return
            }
            if (!eventDriven && await groupControl.tryVerification(event.message, binding)) return
          }
          if (!eventDriven) await moderation?.observe(mediaSafeMessage(event.message), binding)
        }
      }
      if (chatCommands && target.account.platform === 'qq' && options.allowsText?.(event.message.text, 'incoming') !== false && allowsFileNames(event.message)) {
        const command = parseAgentChatCommand(event.message.text)
        if (command) {
          const binding = bindingFor(target)?.binding
          if (binding && (!event.message.binding || isSameBinding(binding, event.message.binding))) {
            const job = chatCommands.handle(command, event.message, binding)
            if (command.id === 'dice' || command.id === 'diceRules') await job
          }
          return
        }
      }
    }
    if (event.kind === 'nudge' && isSenderBlocked(event.sender, target.account)) return
    if (target.kind === 'group' && event.kind === 'message' && (groupLogCurrent(target) || diceCandidate(event.message) || gameCandidate(event.message))) {
      const persona = bindingFor(target), message = event.message
      if (!persona || !message.messageId || message.binding && !isSameBinding(message.binding, persona.binding) ||
          options.allowsText?.(message.text, 'incoming') === false || !allowsFileNames(message)) return
      const command = parseAgentGroupLogCommand(message.text)
      const standalone = !message.quote && !message.mentions.length && message.parts.length > 0 &&
        message.parts.every(part => part.kind === 'text') && message.parts.map(part => part.kind === 'text' ? part.text : '').join('') === message.text
      if (groupLogCurrent(target) && standalone && (command?.kind === 'start' || command?.kind === 'ai' && command.enabled === false)) {
        const controller = new AbortController(), token = agentBindingToken(persona.binding)
        try {
          if (await groupLogAuthorized(message, persona.binding, controller.signal, () => isRunning() && bindingIsCurrent(target, token))) {
            const state = await groupLogs.read({ target, agentId: persona.binding.agentId })
            if (command.kind === 'start' || state.active) {
              const key = conversationAddressKey(target), reserved = silenceReservations.get(key) ?? { target, messages: new Set<string>(), admitting: new Set<string>() }
              reserved.messages.add(message.messageId); reserved.admitting.add(message.messageId); silenceReservations.set(key, reserved)
              setConversationAI(target, false)
            }
          }
        } catch (error) {
          diagnostics.emit({ stage: 'runtime', operation: 'group_log_authority', outcome: 'failed', code: 'authority_observation_failed', error })
        } finally { controller.abort() }
      }
      try {
      const epochs = await groupLogs.capture({ target, agentId: persona.binding.agentId }, message.sender.id)
      const parts = message.parts.map(part => part.kind === 'image' || part.kind === 'audio' || part.kind === 'video' ? { kind: part.kind } :
        part.kind === 'file' ? { kind: 'file' as const, ...(part.name ? { name: part.name.slice(0, 255) } : {}) } : part)
      const { binding: _binding, quote, ...source } = message
      const queued = { kind: 'message' as const, message: mediaSafeMessage({ ...source, parts,
        ...(quote ? { quote: { ...(isMessageId(quote.messageId) ? { messageId: quote.messageId } : {}), parts: [] } } : {}) }) }
      const queue = await inbox.accept({ event: queued, bindingToken: agentBindingToken(persona.binding) }, undefined, undefined,
        { kind: 'group-log', groupLog: { agentId: persona.binding.agentId, ...epochs,
          ...(diceCandidate(message) ? { dicePolicy } : {}) } })
      if (queue) enqueueLocalEmoji(message, persona.binding, adapter)
      silenceReservations.get(conversationAddressKey(target))?.admitting.delete(message.messageId)
      if (queue) kickInbox(queue)
      } finally { silenceReservations.get(conversationAddressKey(target))?.admitting.delete(message.messageId) }
      return
    }
    if (!conversationEnabled(target) || !allowsConversationAI(target)) return
    if (event.kind === 'message') {
      const selected = bindingFor(target)?.binding
      if (selected) enqueueLocalEmoji(event.message, selected, adapter)
    }
    const queue = textInboxFor(target)
    let queued = event
    if (queue) {
      if (event.kind !== 'message') return
      const { sender, occurredAt, messageId, quote, directedToAccount } = event.message
      if (privateChat && sender.id !== privatePeerFor(target, adapter)) return
      const text = event.message.text.trim()
      const qualityCommand = bilibiliQualityCurrent(target) && isAgentBilibiliQualityCommand(event.message)
      const magnetCommand = magnetSearchCurrent(target) && !!parseAgentMagnetSearchCommand(event.message.text)
      const extractionCandidate = isMusicExtractionCandidate(event.message)
      const extractionCommand = switches.feature('musicExtraction', target) && extraction.isCommand(event.message)
      const mediaCandidate = isMediaRelayCandidate(event.message)
      const shareToSpace = text.startsWith(sharedSpaceGroupPrefix) && options.sharedMemorySpaces?.available(target) === true
      if (options.isConversationOwnedByKernel?.(target, sender.id) !== true &&
          (!text && !extractionCandidate && !mediaCandidate || text.startsWith('#') && !shareToSpace ||
            (text && !privateChat && '.\\/'.includes(text.charAt(0)) && !extractionCommand && !qualityCommand && !magnetCommand))) return
      const quoteId = isMessageId(quote?.messageId) ? quote.messageId : undefined
      const message: IncomingMessage = {
        version: 1, conversation: target, sender, occurredAt, text,
        ...(messageId ? { messageId } : {}), parts: event.message.parts.filter(part => part.kind === 'text' || qualityCommand && part.kind === 'mention' || part.kind === 'forward' || part.kind === 'file' || (extractionCandidate || mediaCandidate) && part.kind === 'extension').map(part => part.kind === 'file' ? { kind: 'file' as const, ...(part.name ? { name: part.name.slice(0, 255) } : {}) } : part),
        ...(event.message.senderName ? { senderName: event.message.senderName } : {}),
        mentions: event.message.mentions, directedToAccount: privateChat || directedToAccount,
        ...(qualityCommand && quote ? { quote: { ...(quoteId ? { messageId: quoteId } : {}), parts: [] } }
          : (!privateChat || extractionCommand || switches.tool('recallTool', target) && interactionsCurrent() && options.privateTextTools?.includes('recallTool')) && quoteId
            ? { quote: { messageId: quoteId, parts: [] } } : {}),
      }
      // Explicit commands retain their complete neutral source. Its original
      // text and structure must match the adapter's later authoritative read.
      queued = { kind: 'message', message: qualityCommand || magnetCommand ? event.message : message }
    } else if (event.kind === 'message') {
      const { binding: _binding, quote, ...incoming } = event.message
      const reloadImages = !!adapter.readMessageImages
      const parts = incoming.parts.map(part =>
        part.kind === 'image' && (reloadImages || part.resource?.kind === 'reference') ? { kind: 'image' as const } :
        part.kind === 'video' ? { kind: 'video' as const } :
        part.kind === 'file' ? { kind: 'file' as const, ...(part.name ? { name: part.name.slice(0, 255) } : {}) } : part)
      queued = { kind: 'message', message: {
        ...incoming, parts, ...quoteReference(quote),
      } }
    }
    const persona = bindingFor(target)
    if (!persona) return
    if (event.kind === 'message' && event.message.binding && !isSameBinding(event.message.binding, persona.binding)) return
    if (event.kind === 'message' && (options.allowsText?.(event.message.text, 'incoming') === false || !allowsFileNames(event.message))) {
      if (queue) textConversation.invalidate(target)
      return
    }
    if (queued.kind === 'message') queued = { ...queued, message: mediaSafeMessage(queued.message) }
    const inboxQueue = await inbox.accept({ event: queued, bindingToken: queue ? textBindingToken(persona.binding) : agentBindingToken(persona.binding) }, queue)
    if (inboxQueue) kickInbox(inboxQueue)
  }

  async function applyPrivacyCommand(incoming: IncomingMessage, command: PersonMemoryCommand, token: string | undefined,
    raw: string, adapter: PlatformConnectionAdapter, privacyOwner?: { readonly agentId: string }): Promise<boolean> {
    const { conversation: target, messageId, sender } = incoming
    const kind = target.kind
    let persona = bindingFor(target)
    if ((kind !== 'group' && kind !== 'private') || !messageId) return true
    const state = await inbox.privacyCommandState(target, messageId, raw)
    if (!state) return true
    const originalAgentId = privacyOwner?.agentId ?? (persona && agentBindingToken(persona.binding) === token ? persona.binding.agentId : undefined)
    let emojiCleanupUnsupported = false
    const purge = async () => {
      if (!originalAgentId || command === 'enable') return
      adapter.invalidateRedPacketSources?.()
      groupLogWorkflow.invalidateAccount(target.account)
      const subject = { account: target.account, agentId: originalAgentId, subjectId: sender.id,
        ...(kind === 'group' ? { target } : {}) }
      const results = await Promise.allSettled([
        ...(options.localEmojiCleanup ? [completeLocalEmojiCleanup(guard => options.localEmojiCleanup!.purgeSubject({
          ...subject, through: incoming.occurredAt,
        }, guard), sourceCleanupGuard(() => true, async () => {
          if (await inbox.privacyCommandState(target, messageId, raw) !== 'applied') throw new Error('隐私指令尚未提交')
        })).then(receipt => { emojiCleanupUnsupported = receipt.cleanup === 'unsupported' })] : []),
        completeSemanticMemoryCleanup({ ...subject, through: incoming.occurredAt }, sourceCleanupGuard(() => true, async () => {
          if (await inbox.privacyCommandState(target, messageId, raw) !== 'applied') throw new Error('隐私指令尚未提交')
        })),
        completeConversationMemoryCleanup({ ...subject, through: incoming.occurredAt }, sourceCleanupGuard(() => true, async () => {
          if (await inbox.privacyCommandState(target, messageId, raw) !== 'applied') throw new Error('隐私指令尚未提交')
        })),
        completeSourceMemoryCleanup({ ...subject, through: incoming.occurredAt }, sourceCleanupGuard(() => true, async () => {
          if (await inbox.privacyCommandState(target, messageId, raw) !== 'applied') throw new Error('隐私指令尚未提交')
        })),
        completeGroupMemoryCleanup({ ...subject, through: incoming.occurredAt }, sourceCleanupGuard(() => true, async () => {
          if (await inbox.privacyCommandState(target, messageId, raw) !== 'applied') throw new Error('隐私指令尚未提交')
        })),
        ...(options.cognition?.enabled === true ? [cognition.invalidate(originalAgentId, {
          id: `privacy:${conversationAddressKey(target)}:${messageId}:${command}`, account: target.account, authorId: sender.id,
          ...(kind === 'group' ? { conversation: target } : {}), before: incoming.occurredAt,
        }, { isCurrent: isRunning })] : []),
        groupLogs.purgeSubject({ account: target.account, agentId: originalAgentId, subjectId: sender.id,
          ...(kind === 'group' ? { groupId: target.id } : {}) }),
        diceState.purgeSubject(subject), diceLedger.purgeSubject(subject),
        ...(options.onSubjectForgotten ? [options.onSubjectForgotten({
          agentId: originalAgentId,
          subjectId: sender.id,
          scopeKind: kind,
          conversationId: target.id,
          now: incoming.occurredAt,
        })] : []),
      ])
      const rejected = results.find(result => result.status === 'rejected')
      if (rejected?.status === 'rejected') throw rejected.reason
    }
    // Completing an already committed deletion belongs to its original owner,
    // even if the binding or the command's recall status changed after the crash.
    if (state === 'applied') await purge()
    if (!conversationEnabled(target) || !persona || agentBindingToken(persona.binding) !== token || await inbox.isRecalled(target, messageId)) return true
    if (kind === 'private' && !adapter.isReady()) return false
    const isCurrent = () => isRunning() && conversationEnabled(target) && typeof token === 'string' && bindingIsCurrent(target, token) &&
      (kind === 'group' || sender.id === privatePeerFor(target, adapter))
    if (!isCurrent()) return true
    if (state === 'pending') {
      const { botId, scene } = personMemoryAddress(target)
      const identity = { botId, personaId: agentPersonaScopeId(persona.binding.agentId) }
      try {
        await personMemory.applyPrivacyCommand({ identity, subjectId: sender.id, command,
          ...(kind === 'group' ? { scene } : {}) }, inbox.privacyCommandReceipt(target, messageId, raw), isCurrent)
      } catch (error) {
        if (isRunning() && (!isCurrent() || await inbox.isRecalled(target, messageId) ||
            !await inbox.privacyCommandState(target, messageId, raw))) return true
        throw error
      }
      if (await inbox.privacyCommandState(target, messageId, raw) === 'applied') await purge()
    }
    persona = bindingFor(target)
    if (!persona || !isCurrent()) return true
    if (!adapter.isReady()) return false
    const confirmation = guardPendingSend(conversationAddressKey(target), () => isCurrent() && adapter.allowsReply?.(incoming) !== false)
    try {
      if (!confirmation.isCurrent() || !await inbox.claimPrivacyConfirmation(target, messageId, raw)) return true
      const text = sanitizeFinalReplyText(privacyConfirmations[command][kind] +
        (emojiCleanupUnsupported ? '\n缺少原始来源的旧表情已停用，清理归属仍待核对。' : ''))
      if (text && confirmation.isCurrent()) {
        await controlMessageActions.send({ version: 1, kind: 'message.send', target, binding: persona.binding,
          parts: [{kind: 'text', text}], ...(kind === 'group' || target.account.platform === 'dingtalk' ? { replyTo: messageId } : {}) },
        { isCurrent: confirmation.isCurrent })
      }
    } finally {
      confirmation.release()
    }
    return true
  }

  function torrentCurrent(): boolean {
    try { return torrentConfig.enabled && options.torrentDownload?.enabled === true && options.isTorrentDownloadCurrent?.() !== false && isRunning() }
    catch { return false }
  }
  function sameTorrentSource(message: IncomingMessage, target: ConversationAddress, expected: AgentTorrentSource): boolean {
    return isConversationAddress(message.conversation) && conversationAddressKey(message.conversation) === conversationAddressKey(target) &&
      message.messageId === expected.messageId && message.occurredAt === expected.occurredAt && platformAccountKey(message.sender) === platformAccountKey(expected.sender)
  }
  async function torrentSourceAllowed(message: IncomingMessage, binding: AgentBindingSnapshot): Promise<boolean> {
    const target = binding.target
    if (!switches.feature('torrentDownload', target) || !torrentCurrent() || !message.messageId || options.allowsText?.(message.text, 'incoming') === false || !allowsFileNames(message) ||
      !await inbox.canReply(target, message.messageId) || await inbox.isRecalled(target, message.messageId)) return false
    const { botId, scene } = personMemoryAddress(target), excerpt = message.text || '[磁链下载]'
    const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(binding.agentId) }, subjectId: message.sender.id })
    return !isPersonMemoryRedacted({ scene, messageId: message.messageId, authorId: message.sender.id, at: message.occurredAt, excerpt }, excerpt, redactions)
  }
  function torrentResponsible(source: IncomingMessage): boolean {
    if (!switches.feature('torrentDownload', source.conversation) || !torrentCurrent() || source.conversation.kind !== 'group') return false
    try {
      const siblings = [...adapters.values()].filter(adapter => samePlatformNamespace(adapter.account, source.conversation.account))
      if (siblings.some(adapter => [adapter.account.id, adapter.botUserId].includes(source.sender.id))) return false
      const candidates = siblings.filter(adapter => adapter.isReady() && adapter.readMessage && adapter.actions.sendRequesterArchive &&
        conversationEnabled({ account: adapter.account, kind: 'group', id: source.conversation.id }) &&
        bindingFor({ account: adapter.account, kind: 'group', id: source.conversation.id }))
        .sort((a, b) => a.account.id < b.account.id ? -1 : a.account.id > b.account.id ? 1 : 0)
      const mentioned = candidates.filter(adapter => source.mentions.some(user => samePlatformNamespace(user, adapter.account) && user.id === adapter.botUserId))
      const pool = mentioned.length ? mentioned : candidates
      if (!pool.length) return false
      let hash = 2166136261
      const key = `${source.conversation.id}:${pool.map(adapter => adapter.account.id).join(',')}`
      for (let i = 0; i < key.length; i++) { hash ^= key.charCodeAt(i); hash = Math.imul(hash, 16777619) >>> 0 }
      return platformAccountKey(pool[hash % pool.length]!.account) === platformAccountKey(source.conversation.account)
    } catch { return false }
  }
  async function openTorrentContext(record: { readonly binding: AgentBindingSnapshot; readonly source: AgentTorrentSource;
    readonly trigger: AgentTorrentSource; readonly expiresAt: number }, externalSignal: AbortSignal): Promise<AgentTorrentWorkflowContext | 'wait' | undefined> {
    const binding = record.binding, target = binding.target, token = agentBindingToken(binding)
    if (!switches.feature('torrentDownload', target) || !torrentCurrent() || target.kind !== 'group' || !conversationEnabled(target) || !bindingIsCurrent(target, token)) return undefined
    const adapter = adapterFor(target)
    if (!adapter?.readMessage || !adapter.actions.sendRequesterArchive) return undefined
    if (!adapter.isReady() || !activityRecovered(target.account) || privacyBlocked(platformAccountKey(target.account))) return 'wait'
    const memoryTurn = await beginMemoryTurn(binding), cancel = new AbortController()
    let signal: AbortSignal
    try { signal = AbortSignal.any([cancel.signal, memoryTurn.signal, toolCancellation.signal, externalSignal,
      AbortSignal.timeout(Math.max(1, Math.min(2_700_000, record.expiresAt - (options.now?.() ?? Date.now())))), ...(options.signal ? [options.signal] : [])]) }
    catch { memoryTurn.release(); return undefined }
    const pending = guardPendingSend(conversationAddressKey(target), () => !signal.aborted && switches.feature('torrentDownload', target) && torrentCurrent() &&
      adapter.isReady() && adapterFor(target) === adapter && conversationEnabled(target) && memoryTurn.isCurrent() && bindingIsCurrent(target, token))
    const isCurrent = () => !signal.aborted && pending.isCurrent(), observed = new Map<string, IncomingMessage>()
    const ensureCurrent = async () => {
      signal.throwIfAborted()
      if (!isCurrent()) throw new Error('磁链所属会话已失效')
      for (const message of observed.values()) if (!await torrentSourceAllowed(message, binding)) { cancel.abort(); throw new Error('磁链来源已失效') }
      signal.throwIfAborted()
      if (!isCurrent()) throw new Error('磁链所属会话已失效')
    }
    const timer = setInterval(() => { if (!isCurrent()) cancel.abort() }, 25); timer.unref()
    return { signal, isCurrent, ensureCurrent,
      async read(messageId, expected) {
        if (![record.source, record.trigger].some(item => item.messageId === messageId && item.occurredAt === expected.occurredAt &&
          platformAccountKey(item.sender) === platformAccountKey(expected.sender))) return undefined
        await ensureCurrent()
        const result = await adapter.readMessage!(target, messageId, { isCurrent })
        await ensureCurrent()
        if (!result || !sameTorrentSource(result, target, expected) || !await torrentSourceAllowed(result, binding) || !isCurrent()) return undefined
        observed.set(messageId, result)
        return result
      },
      release() { clearInterval(timer); cancel.abort(); pending.release(); memoryTurn.release() },
    }
  }
  const isTorrentCandidate = (incoming: IncomingMessage) => switches.feature('torrentDownload', incoming.conversation) && torrent.isCandidate(incoming)
  async function handleTorrent(incoming: IncomingMessage, binding: AgentBindingSnapshot): Promise<boolean> {
    if (!isTorrentCandidate(incoming)) return false
    const age = (options.now?.() ?? Date.now()) - incoming.occurredAt
    if (age < -privacyCommandClockSkewMs || age >= textConversationSeconds * 1000) return true
    return await torrent.handle(incoming, binding)
  }

  function mediaRelayCurrent(target: ConversationAddress): boolean {
    try { return switches.feature('mediaRelay', target) && mediaRelayConfig.enabled && options.mediaRelay?.enabled === true && options.isMediaRelayCurrent?.() !== false && isRunning() }
    catch { return false }
  }
  function mediaProviderEnabled(provider: AgentMediaShare['provider']): boolean {
    try { return (mediaRelayConfig.providers ?? ['bilibili']).includes(provider) &&
      (options.mediaRelay?.providers ?? ['bilibili']).includes(provider) }
    catch { return false }
  }
  function isMediaRelayCandidate(source: IncomingMessage): boolean {
    return mediaRelayCurrent(source.conversation) && source.conversation.kind === 'group' && !!source.messageId &&
      (source.parts.some(part => part.kind === 'extension' && (part.type === 'json' ||
        part.type === 'bilibili' && mediaProviderEnabled('bilibili') || part.type === 'douyin' && mediaProviderEnabled('douyin') ||
        part.type === 'xiaohongshu' && mediaProviderEnabled('xiaohongshu') || part.type === 'youtube' && mediaProviderEnabled('youtube') ||
        part.type === 'pixiv' && mediaProviderEnabled('pixiv'))) ||
        mediaProviderEnabled('bilibili') && /(?:b23\.tv|bilibili\.com)/iu.test(source.text) ||
        mediaProviderEnabled('douyin') && /(?:douyin\.com|iesdouyin\.com)/iu.test(source.text) ||
        mediaProviderEnabled('xiaohongshu') && /(?:xiaohongshu\.com|xhslink\.com)/iu.test(source.text) ||
        mediaProviderEnabled('youtube') && /(?:youtube\.com|youtu\.be)/iu.test(source.text) ||
        mediaProviderEnabled('pixiv') && /pixiv\.net/iu.test(source.text))
  }
  function mediaResponsible(source: IncomingMessage): boolean {
    if (source.conversation.kind !== 'group' || !mediaRelayCurrent(source.conversation)) return false
    try {
      const siblings = [...adapters.values()].filter(adapter => samePlatformNamespace(adapter.account, source.conversation.account))
      if (siblings.some(adapter => source.sender.id === adapter.account.id || source.sender.id === adapter.botUserId)) return false
      const candidates = siblings.filter(adapter => adapter.isReady() && adapter.readMediaShare && adapter.actions.sendMediaRelay &&
        bindingFor({ account: adapter.account, kind: 'group', id: source.conversation.id }))
        .sort((a, b) => a.account.id < b.account.id ? -1 : a.account.id > b.account.id ? 1 : 0)
      const mentioned = candidates.filter(adapter => source.mentions.some(user => samePlatformNamespace(user, adapter.account) && user.id === adapter.botUserId))
      const pool = mentioned.length ? mentioned : candidates
      if (!pool.length) return false
      let hash = 2166136261
      const key = `${source.conversation.id}:${pool.map(adapter => adapter.account.id).join(',')}`
      for (let i = 0; i < key.length; i++) { hash ^= key.charCodeAt(i); hash = Math.imul(hash, 16777619) >>> 0 }
      return platformAccountKey(pool[hash % pool.length]!.account) === platformAccountKey(source.conversation.account)
    } catch { return false }
  }
  async function openMediaRelayContext(record: Pick<AgentMediaOutboxRecord, 'binding' | 'expiresAt'> & {
    readonly source: Pick<AgentMediaOutboxRecord['source'], 'messageId' | 'sender' | 'occurredAt'> & { readonly share?: AgentMediaShare }
  }, externalSignal: AbortSignal): Promise<AgentMediaOutboxContext | 'wait' | undefined> {
    const binding = record.binding, target = binding.target, source = record.source
    if (!mediaRelayCurrent(target) || source.share && !mediaProviderEnabled(source.share.provider) || target.kind !== 'group' || !conversationEnabled(target) ||
        !bindingIsCurrent(target, agentBindingToken(binding))) return undefined
    const adapter = adapterFor(target)
    if (!adapter?.readMediaShare || !adapter.actions.sendMediaRelay) return undefined
    if (!adapter.isReady() || !activityRecovered(target.account) || privacyBlocked(platformAccountKey(target.account))) return 'wait'
    const memoryTurn = await beginMemoryTurn(binding), cancel = new AbortController(), signal = cancel.signal
    let deadline: AbortSignal, dependencies: AbortSignal
    try {
      deadline = AbortSignal.timeout(Math.max(1, Math.min(86_400_000, record.expiresAt - (options.now?.() ?? Date.now()))))
      dependencies = AbortSignal.any([memoryTurn.signal, toolCancellation.signal, externalSignal, deadline, ...(options.signal ? [options.signal] : [])])
    }
    catch { memoryTurn.release(); return undefined }
    const revoke = (cause: string) => cancel.abort(annotateAgentError(new Error('媒体发送授权已失效'), { cause }))
    const dependencyRevoked = () => revoke(toolCancellation.signal.aborted || options.signal?.aborted ? 'media_host_stopping' :
      memoryTurn.signal.aborted ? 'media_memory_authority_changed' : deadline.aborted ? 'media_job_expired' : 'media_job_cancelled')
    if (dependencies.aborted) dependencyRevoked()
    else dependencies.addEventListener('abort', dependencyRevoked, { once: true })
    let observed: IncomingMessage | undefined
    const expected = agentBindingToken(binding)
    const pending = guardPendingSend(conversationAddressKey(target), () => {
      if (signal.aborted) return false
      const cause = !mediaRelayCurrent(target) ? 'media_policy_changed' : !adapter.isReady() || adapterFor(target) !== adapter ? 'media_connection_changed' :
        !conversationEnabled(target) || !bindingIsCurrent(target, expected) ? 'media_binding_changed' : !memoryTurn.isCurrent() ? 'media_memory_authority_changed' :
        observed && !mediaResponsible(observed) ? 'media_account_election_changed' : undefined
      if (cause) revoke(cause)
      return cause === undefined
    }, undefined, () => revoke('media_pending_send_revoked'))
    const isCurrent = () => {
      if (signal.aborted) return false
      if (!observeCurrent(() => pending.isCurrent())) revoke('media_pending_send_revoked')
      else if (source.share && !mediaProviderEnabled(source.share.provider)) revoke('media_policy_changed')
      return !signal.aborted
    }
    const { botId, scene } = personMemoryAddress(target), identity = { botId, personaId: agentPersonaScopeId(binding.agentId) }
    const allowsSource = async (message: IncomingMessage): Promise<boolean> => {
      if (!observeCurrent(() => isCurrent() && message.messageId === source.messageId && message.occurredAt === source.occurredAt &&
          conversationAddressKey(message.conversation) === conversationAddressKey(target) &&
          platformAccountKey(message.sender) === platformAccountKey(source.sender) && mediaResponsible(message) &&
          options.allowsText?.(message.text, 'incoming') !== false && allowsFileNames(message))) return false
      if (!await inbox.canReply(target, source.messageId) || await inbox.isRecalled(target, source.messageId) || !isCurrent()) return false
      const excerpt = message.text || '[媒体分享]'
      const redactions = await personMemory.getRedactions({ identity, subjectId: message.sender.id })
      if (isPersonMemoryRedacted({ scene, messageId: source.messageId, authorId: message.sender.id, at: source.occurredAt, excerpt }, excerpt, redactions) || !isCurrent()) return false
      observed = message
      return true
    }
    const ensureCurrent = async () => {
      signal.throwIfAborted()
      if (!isCurrent() || observed && !await allowsSource(observed)) throw new Error('媒体来源已失效')
      signal.throwIfAborted()
      if (!isCurrent()) throw new Error('媒体来源已失效')
    }
    const timer = setInterval(isCurrent, 25); timer.unref()
    return {
      signal, isCurrent, ensureCurrent,
      async readSource() {
        await ensureCurrent()
        const result = await adapter.readMediaShare!(target, source.messageId, { signal, isCurrent,
          expectedSource: { author: source.sender, occurredAt: source.occurredAt }, allowsSource })
        await ensureCurrent()
        if (!result || !mediaProviderEnabled(validateAgentMediaShare(result.share).provider) || !await allowsSource(result.message)) return undefined
        await ensureCurrent()
        return result
      },
      release() {
        clearInterval(timer); dependencies.removeEventListener('abort', dependencyRevoked)
        cancel.abort(); pending.release(); memoryTurn.release()
      },
    }
  }
  async function handleMediaRelay(incoming: IncomingMessage, binding: AgentBindingSnapshot): Promise<boolean> {
    if (!incoming.messageId || !isMediaRelayCandidate(incoming) || !mediaResponsible(incoming)) return false
    const now = options.now?.() ?? Date.now(), age = now - incoming.occurredAt
    if (age < -privacyCommandClockSkewMs || age >= textConversationSeconds * 1000) return true
    const context = await openMediaRelayContext({ binding, expiresAt: now + 86_400_000,
      source: { messageId: incoming.messageId, sender: incoming.sender, occurredAt: incoming.occurredAt } }, toolCancellation.signal)
    if (context === 'wait') throw new Error('媒体来源账号暂时断线')
    if (!context) return false
    try {
      const result = await context.readSource()
      if (!result) return false
      await context.ensureCurrent?.()
      const queued = await mediaOutbox.ledger.enqueue({ binding, source: { messageId: incoming.messageId,
        sender: incoming.sender, occurredAt: incoming.occurredAt, share: validateAgentMediaShare(result.share) } })
      if (queued === 'full') throw new Error('媒体队列已满')
      void mediaOutbox.tick().catch(error => diagnostics.emit({ stage: 'runtime', operation: 'media_outbox_tick', outcome: 'failed', error }))
      return true
    } finally { context.release() }
  }
  async function handleBilibiliQuality(incoming: IncomingMessage, binding: AgentBindingSnapshot): Promise<boolean> {
    const target = binding.target
    if (!bilibiliQualityCurrent(target) || !bilibiliQuality || !isAgentBilibiliQualityCommand(incoming)) return false
    const adapter = adapterFor(target), age = (options.now?.() ?? Date.now()) - incoming.occurredAt
    if (!adapter?.readMessage || !adapter.isReady() || !incoming.messageId || age < -privacyCommandClockSkewMs || age >= textConversationSeconds * 1000) return true
    const memory = await beginMemoryTurn(binding, false), cancel = new AbortController(), token = agentBindingToken(binding)
    const signal = AbortSignal.any([cancel.signal, memory.signal, toolCancellation.signal, AbortSignal.timeout(16 * 60_000), ...(options.signal ? [options.signal] : [])])
    const pending = guardPendingSend(conversationAddressKey(target), () => bilibiliQualityCurrent(target) && !signal.aborted && memory.isCurrent() &&
      adapterFor(target) === adapter && adapter.isReady() && conversationEnabled(target) && bindingIsCurrent(target, token), false)
    const current = () => !signal.aborted && pending.isCurrent()
    let released = false
    const release = () => { if (released) return; released = true; clearInterval(timer); cancel.abort(); pending.release(); memory.release() }
    const timer = setInterval(() => { if (!current()) release() }, 25); timer.unref()
    const { botId, scene } = personMemoryAddress(target), identity = { botId, personaId: agentPersonaScopeId(binding.agentId) }
    const readCurrent = async () => {
      if (!current() || !await inbox.canReply(target, incoming.messageId!) || await inbox.isRecalled(target, incoming.messageId!)) return undefined
      const observed = await adapter.readMessage!(target, incoming.messageId!, { isCurrent: current })
      const source = observed && mediaSafeMessage(observed)
      if (!source || source.messageId !== incoming.messageId || source.occurredAt !== incoming.occurredAt || platformAccountKey(source.sender) !== platformAccountKey(incoming.sender) ||
          conversationAddressKey(source.conversation) !== conversationAddressKey(target) || options.allowsText?.(source.text, 'incoming') === false || !current()) return undefined
      const redactions = await personMemory.getRedactions({ identity, subjectId: source.sender.id })
      if (!current() || isPersonMemoryRedacted({ scene, messageId: source.messageId!, authorId: source.sender.id, at: source.occurredAt, excerpt: source.text }, source.text, redactions)) return undefined
      return source
    }
    const ensureCurrent = async () => { signal.throwIfAborted(); if (!current() || !await readCurrent()) throw new Error('B站命令来源已失效'); signal.throwIfAborted() }
    try {
      const result = await diagnostics.run({ kind: 'conversation', binding, messageId: incoming.messageId }, 'bilibili_quality', () =>
        bilibiliQuality.handle(incoming, binding, { signal, isCurrent: current, ensureCurrent, readCurrent, release }), 'runtime')
      if (!result.consumed) release()
      return result.consumed
    } catch (error) { release(); diagnostics.emit({ stage: 'runtime', operation: 'bilibili_quality', outcome: 'failed', code: 'workflow_failed', error }); return true }
  }
  function magnetSearchCurrent(target: ConversationAddress): boolean {
    try { return switches.tool('searchMagnetTool', target) && options.magnetSearch?.enabled === true && options.isMagnetSearchCurrent?.() !== false && isRunning() }
    catch { return false }
  }
  async function handleMagnetSearch(incoming: IncomingMessage, binding: AgentBindingSnapshot): Promise<boolean> {
    const command = parseAgentMagnetSearchCommand(incoming.text)
    const target = binding.target
    if (!command || !magnetSearchCurrent(target)) return false
    const adapter = adapterFor(target), token = agentBindingToken(binding), sourceId = incoming.messageId
    const age = (options.now?.() ?? Date.now()) - incoming.occurredAt
    if (!sourceId || !adapter?.readMessage || !adapter.isReady() || age >= textConversationSeconds * 1000 || age < -privacyCommandClockSkewMs) return true
    const memory = await beginMemoryTurn(binding, false), cancel = new AbortController()
    const signal = AbortSignal.any([cancel.signal, memory.signal, toolCancellation.signal, AbortSignal.timeout(65_000), ...(options.signal ? [options.signal] : [])])
    const pending = guardPendingSend(conversationAddressKey(target), () => !signal.aborted && magnetSearchCurrent(target) && memory.isCurrent() &&
      adapterFor(target) === adapter && adapter.isReady() && conversationEnabled(target) && bindingIsCurrent(target, token))
    const current = () => !signal.aborted && pending.isCurrent()
    const { botId, scene } = personMemoryAddress(target), identity = { botId, personaId: agentPersonaScopeId(binding.agentId) }
    const ensureCurrent = async () => {
      signal.throwIfAborted()
      if (!current() || !await inbox.canReply(target, sourceId) || await inbox.isRecalled(target, sourceId)) throw new Error('磁力命令来源已失效')
      const observed = await adapter.readMessage!(target, sourceId, { isCurrent: current })
      if (!observed || observed.messageId !== sourceId || observed.text !== incoming.text || observed.occurredAt !== incoming.occurredAt ||
          !isConversationAddress(observed.conversation) || conversationAddressKey(observed.conversation) !== conversationAddressKey(target) ||
          platformAccountKey(observed.sender) !== platformAccountKey(incoming.sender) || options.allowsText?.(observed.text, 'incoming') === false ||
          options.allowsToolInput?.(observed.text) === false || target.kind === 'private' && privatePeerFor(target, adapter) !== observed.sender.id || !current()) throw new Error('磁力命令来源已失效')
      const redactions = await personMemory.getRedactions({ identity, subjectId: incoming.sender.id })
      if (!current() || isPersonMemoryRedacted({ scene, messageId: sourceId, authorId: incoming.sender.id, at: incoming.occurredAt, excerpt: incoming.text }, incoming.text, redactions)) throw new Error('磁力命令来源已失效')
      signal.throwIfAborted()
    }
    const timer = setInterval(() => { if (!current()) cancel.abort() }, 25); timer.unref()
    try {
      await diagnostics.run({ kind: 'conversation', binding, messageId: sourceId }, 'magnet_search', async () => {
        await ensureCurrent()
        let text: string
        try { text = 'help' in command ? AGENT_MAGNET_SEARCH_HELP : await abortableAgentWeb(options.magnetSearchProvider!.search(command, { signal, isCurrent: current, ensureCurrent }), signal) }
        catch { await ensureCurrent(); text = '磁力搜索失败：公开索引暂不可用，请稍后重试。' }
        await ensureCurrent()
        if (typeof text !== 'string' || !text || text.length > 32768 || options.allowsToolInput?.(text) === false || options.allowsText?.(text, 'outgoing') === false) return
        await controlMessageActions.send({ version: 1, kind: 'message.send', target, binding, parts: [{ kind: 'text', text }], ...(target.kind === 'group' ? { replyTo: sourceId } : {}) }, { isCurrent: current })
      }, 'runtime')
    } catch (error) { diagnostics.emit({ stage: 'runtime', operation: 'magnet_search', outcome: 'cancelled', code: 'source_unavailable', error }) }
    finally { clearInterval(timer); cancel.abort(); pending.release(); memory.release() }
    return true
  }
  const isMusicExtractionCandidate = (incoming: IncomingMessage) => switches.feature('musicExtraction', incoming.conversation) && extraction.isCandidate(incoming)
  async function handleMusicExtraction(incoming: IncomingMessage, binding: AgentBindingSnapshot): Promise<boolean> {
    if (!isMusicExtractionCandidate(incoming)) return false
    const target = binding.target, adapter = adapterFor(target), token = agentBindingToken(binding)
    const age = (options.now?.() ?? Date.now()) - incoming.occurredAt
    if (!adapter || !incoming.messageId || age >= textConversationSeconds * 1000 || age < -privacyCommandClockSkewMs) return true
    const memoryTurn = await beginMemoryTurn(binding)
    const cancel = new AbortController()
    const signal = AbortSignal.any([cancel.signal, memoryTurn.signal, toolCancellation.signal, AbortSignal.timeout(360_000),
      ...(options.signal ? [options.signal] : [])])
    const sendGuard = guardPendingSend(conversationAddressKey(target), () => !signal.aborted && isRunning() && switches.feature('musicExtraction', target) && memoryTurn.isCurrent() && options.isMusicExtractionCurrent?.() !== false &&
      adapter.isReady() && adapterFor(target) === adapter && conversationEnabled(target) && bindingIsCurrent(target, token))
    const isCurrent = () => !signal.aborted && sendGuard.isCurrent()
    const sources = new Map<string, IncomingMessage>()
    const { botId, scene } = personMemoryAddress(target)
    const identity = { botId, personaId: agentPersonaScopeId(binding.agentId) }
    const allowsSource = async (source: IncomingMessage): Promise<boolean> => {
      if (!isCurrent() || !isConversationAddress(source.conversation) || conversationAddressKey(source.conversation) !== conversationAddressKey(target) ||
          !source.messageId || !isMessageId(source.messageId) || !isPlatformAccount(source.sender) || !samePlatformNamespace(source.sender, target.account) ||
          !Number.isSafeInteger(source.occurredAt) || source.occurredAt <= 0 ||
          options.allowsText?.(source.text, 'incoming') === false || !allowsFileNames(source)) return false
      if (source.messageId === incoming.messageId && (platformAccountKey(source.sender) !== platformAccountKey(incoming.sender) ||
          source.occurredAt !== incoming.occurredAt)) return false
      if (!await inbox.canReply(target, incoming.messageId!) || await inbox.isRecalled(target, source.messageId) || !isCurrent()) return false
      const excerpt = source.text || '[音乐分享]'
      const redactions = await personMemory.getRedactions({ identity, subjectId: source.sender.id })
      if (isPersonMemoryRedacted({ scene, messageId: source.messageId, authorId: source.sender.id, at: source.occurredAt, excerpt }, excerpt, redactions) || !isCurrent()) return false
      sources.set(source.messageId, source)
      return true
    }
    const ensureCurrent = async () => {
      signal.throwIfAborted()
      if (!isCurrent()) throw new Error('音乐提取所属会话已失效')
      for (const source of sources.values()) if (!await allowsSource(source)) throw new Error('音乐提取来源已失效')
      signal.throwIfAborted()
      if (!isCurrent()) throw new Error('音乐提取所属会话已失效')
    }
    const timer = setInterval(() => { if (!isCurrent()) cancel.abort() }, 25)
    try { return await extraction.handle(incoming, binding, { signal, isCurrent, ensureCurrent, allowsSource }) }
    finally { clearInterval(timer); cancel.abort(); sendGuard.release(); memoryTurn.release() }
  }

  function groupLogForwardMessage(incoming: IncomingMessage, adapter: PlatformConnectionAdapter): IncomingMessage | undefined {
    const { binding: _binding, quote, ...message } = incoming
    if (textInboxFor(message.conversation)) {
      if (magnetSearchCurrent(message.conversation) && parseAgentMagnetSearchCommand(message.text)) return { ...message, ...quoteReference(quote) }
      const text = message.text.trim(), extractionCandidate = isMusicExtractionCandidate(message)
      const extractionCommand = switches.feature('musicExtraction', message.conversation) && extraction.isCommand(message)
      const mediaCandidate = isMediaRelayCandidate(message)
      if (!text && !extractionCandidate && !mediaCandidate || text.startsWith('#') ||
          text && '.\\/'.includes(text.charAt(0)) && !extractionCommand) return undefined
      return { ...message, text, parts: message.parts.filter(part => part.kind === 'text' || part.kind === 'forward' || part.kind === 'file' ||
        (extractionCandidate || mediaCandidate) && part.kind === 'extension'), ...quoteReference(quote) }
    }
    return { ...message, parts: message.parts.map(part => part.kind === 'image' && adapter.readMessageImages ? { kind: 'image' as const } : part), ...quoteReference(quote) }
  }
  function releaseSilence(target: ConversationAddress, messageId: string): void {
    const key = conversationAddressKey(target), reservation = silenceReservations.get(key)
    reservation?.messages.delete(messageId)
    reservation?.admitting.delete(messageId)
    if (reservation && !reservation.messages.size) silenceReservations.delete(key)
  }

  const sharedSpaces = options.sharedMemorySpaces && createAgentSharedSpaces({
    ...options.sharedMemorySpaces,
    get: key => storage.get(key), set: (key, value, ttlSeconds) => storage.set(key, value, { PX: ttlSeconds * 1000 }),
    binding: target => bindingFor(target)?.binding,
    allowsText: value => options.allowsToolInput?.(value) !== false && options.allowsText?.(value, 'outgoing') !== false,
    model: (request, guard) => options.YTapi(request, options.getExecutionConfig(), guard.signal, guard.isCurrent, guard.ensureCurrent),
    async sourceAvailable(source, summary, signal) {
      const target = source.binding.target, live = bindingFor(target)?.binding
      if (signal.aborted || !isRunning() || !live || live.agentId !== source.binding.agentId || live.connectionId !== source.binding.connectionId ||
          !conversationEnabled(target) || privacyBlocked(platformAccountKey(target.account)) || await inbox.isRecalled(target, source.messageId)) return false
      const { botId, scene } = personMemoryAddress(target, target.kind === 'private' ? source.author.id : undefined)
      const privacy = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(live.agentId) }, subjectId: source.author.id })
      return !signal.aborted && isRunning() && !isPersonMemoryRedacted({ scene, authorId: source.author.id,
        at: source.occurredAt, messageId: source.messageId, excerpt: summary }, summary, privacy)
    },
  })

  async function reserveGroupTextTurn(target: ConversationAddress, now: number) {
    const budget = await runtime.groupTextBudget(target, now)
    if (budget.dailyCostCny > 0 && budget.todayCostCny >= budget.dailyCostCny) return false
    return inbox.reserveGroupTextTurn(target, dayKey(now), budget.maxTurns, budget.minGapMs, budget.carriedTurns)
  }

  async function answerScoped(incoming: IncomingMessage, persona: ResolvePersona, adapter: PlatformConnectionAdapter): Promise<boolean> {
    const { conversation: target, messageId } = incoming
    if (!messageId || options.allowsToolInput?.(incoming.text) === false ||
        !(target.kind === 'private' || incoming.directedToAccount || adapter.allowsReply?.(incoming) === true)) return false
    const providers = (incoming.text.startsWith(sharedSpaceGroupPrefix) ? [sharedSpaces] :
      [options.repositoryKnowledge, options.dingtalkMcp, sharedSpaces]).filter(port => port?.available(target))
    if (!providers.length) return false
    if (!await inbox.isTextReplyPending(target, messageId)) return true
    const token = agentBindingToken(persona.binding)
    const recall = await inbox.textRecallVersion(target)
    const turn = await beginMemoryTurn(persona.binding)
    const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(95_000)])
    const current = () => observeCurrent(() => !signal.aborted && turn.isCurrent() && isRunning() && adapter.isReady() && adapterFor(target) === adapter &&
      conversationEnabled(target) && allowsConversationAI(target) && bindingIsCurrent(target, token) && !isSenderBlocked(incoming.sender, target.account) &&
      adapter.allowsReply?.(incoming) !== false)
    const ensure = async () => {
      if (!current() || !await inbox.canReply(target, messageId) || await inbox.textRecallVersion(target) !== recall) throw new Error('仓库问题来源已失效')
      const { botId, scene } = personMemoryAddress(target, privatePeerFor(target, adapter)), excerpt = incoming.text
      const privacy = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(persona.binding.agentId) }, subjectId: incoming.sender.id })
      if (!current() || isPersonMemoryRedacted({ scene, messageId, authorId: incoming.sender.id, at: incoming.occurredAt, excerpt }, excerpt, privacy)) {
        throw new Error('仓库问题隐私范围已改变')
      }
    }
    try {
      const { name, identity, tone, speechStyle } = persona.persona
      const selected = { ...(typeof name === 'string' ? { name } : {}), ...(typeof identity === 'string' ? { identity: identity.slice(0, 700) } : {}),
        ...(typeof tone === 'string' ? { tone: tone.slice(0, 400) } : {}),
        ...(Array.isArray(speechStyle) ? { speechStyle: speechStyle.filter((item): item is string => typeof item === 'string').slice(0, 5).map(item => item.slice(0, 160)) } : {}) }
      let reply
      for (const port of providers) {
        if (!port?.available(target)) continue
        reply = await port.answer(incoming, selected, { signal, isCurrent: current, ensureCurrent: ensure })
        if (reply || !current()) break
      }
      if (!reply) return !current()
      const text = sanitizeFinalReplyText(reply.text)
      if (!text || text.length > 6500 || options.allowsText?.(text, 'outgoing') === false) return true
      const sendCurrent = () => current() && reply.isCurrent()
      const verifySend = async () => { await ensure(); await reply.ensureCurrent?.() }
      await verifySend()
      if (!sendCurrent() || target.kind === 'group' && !await reserveGroupTextTurn(target, options.now?.() ?? Date.now())) return true
      const receipt = await messageActions.send({ version: 1, kind: 'message.send', target, binding: persona.binding,
        replyTo: messageId, parts: [{ kind: 'text', text }] }, { signal, isCurrent: sendCurrent, ensureCurrent: verifySend,
        beforeDispatch: () => inbox.claimTextReply(target, messageId, recall) })
      if (receipt.state === 'sent') await inbox.confirmTextReply(target, messageId, recall)
      await reply.delivered(receipt)
      return true
    } catch (error) {
      diagnostics.emit({ stage: 'runtime', operation: 'scoped_answer', outcome: current() ? 'failed' : 'cancelled', code: 'scoped_answer_unavailable', error })
      return true
    } finally { turn.release() }
  }

  type InboxAttempt = {
    step: 'read' | 'dispatch' | 'check_recall' | 'capture_conversation' | 'capture_semantic' |
      'capture_history' | 'capture_group' | 'ingest' | 'acknowledge' | 'forward_queue' | 'authorization' | 'privacy_command' | 'group_log'
    scope: AgentDiagnosticScope
    startedAt: number
    recovered(): void
  }
  async function consumeInbox(queue: AgentInboxQueue, attempt: InboxAttempt): Promise<boolean | void> {
    const accountKey = platformAccountKey(queue.account)
    const setPrivacyPending = queue.kind === 'privacy' ? (pending: boolean) => setPrivacyBacklog(accountKey, pending) : undefined
    while (isRunning() && adapters.get(accountKey)?.isReady()) {
      if (queue.kind === 'group-log' && privacyBlocked(accountKey)) return
      attempt.step = 'read'
      attempt.scope = { kind: 'account', account: queue.account }
      attempt.startedAt = performance.now()
      const item = await inbox.next(queue, setPrivacyPending)
      if (!item) {
        if (queue.kind === 'group-log') {
          for (const [key, reservation] of silenceReservations) if (platformAccountKey(reservation.target.account) === accountKey) {
            for (const id of reservation.messages) if (!reservation.admitting.has(id)) reservation.messages.delete(id)
            if (reservation.messages.size) continue
            silenceReservations.delete(key)
            const binding = bindingFor(reservation.target)?.binding
            if (binding && groupLogCurrent(reservation.target)) await groupLogWorkflow.restore(reservation.target, binding)
            else setConversationAI(reservation.target, true)
          }
        }
        attempt.recovered()
        return
      }
      if (!isRunning()) return
      attempt.step = 'dispatch'
      const { event: originalEvent, bindingToken } = item.entry ?? {}
      // Older inboxes retain their exact ACK bytes, but access queries cannot flow
      // from a recovered entry into a new model/history record.
      let event = originalEvent
      const target = inboxEventTarget(event)
      const adapter = isConversationAddress(target) && platformAccountKey(target.account) === accountKey &&
        (!('conversationId' in queue) || target.kind === 'private' && target.id === queue.conversationId) ? adapterFor(target) : undefined
      if (event && target && adapter && hasValidInboundEvent(event, adapter) &&
        (event.kind !== 'message' || options.allowsText?.(event.message.text, 'incoming') !== false && allowsFileNames(event.message) &&
          (queue.kind === 'privacy' || adapter.allowsReply?.(event.message) !== false))) {
        if ('conversationId' in queue && !adapter.isReady()) return
        if (event.kind === 'message') event = { ...event, message: mediaSafeMessage(event.message) }
        const request = event.kind === 'message' ? personMemoryCommand(event.message) : undefined
        if (options.unifiedGroupChat && queue.kind === 'group' && target.kind === 'group' && event.kind === 'message' && !request) {
          const binding = bindingFor(target)?.binding
          if (binding && bindingToken === textBindingToken(binding) && options.migratedGroupToolNames?.(target) !== undefined) {
            attempt.step = 'forward_queue'
            const destination = { account: queue.account, kind: 'simulation' as const }
            await inbox.forward(item.raw, queue, destination, { ...item.entry, event, bindingToken: agentBindingToken(binding) })
            attempt.recovered()
            kickInbox(destination)
            continue
          }
        }
        if (queue.kind === 'privacy') {
          attempt.step = 'privacy_command'
          if (event.kind === 'message' && request?.standalone && 'privacyCommand' in item.entry && request.command === item.entry.privacyCommand &&
              !await applyPrivacyCommand(event.message, request.command, bindingToken, item.raw, adapter,
                'privacyOwner' in item.entry ? item.entry.privacyOwner : undefined)) return
        } else if (event.kind === 'message' && isSenderBlocked(event.message.sender, target.account) ||
                   event.kind === 'nudge' && isSenderBlocked(event.sender, target.account)) {
          // Retire queued ordinary work for identities blocked after the original admission.
        } else if (queue.kind === 'group-log') {
          const capture = 'groupLog' in item.entry ? item.entry.groupLog : undefined
          const selected = target.kind === 'group' ? bindingFor(target) : undefined
          const diceSource = event.kind === 'message' && (diceRevocationCandidate(event.message) || !!capture && 'dicePolicy' in capture ||
            !!event.message.messageId && await diceState.hasSourceByTarget(target, event.message.messageId))
          const diceAdmitted = !!capture && 'dicePolicy' in capture && capture.dicePolicy === dicePolicy
          const diceRevoked = diceSource && (!diceCurrent(target) || !diceAdmitted || !selected || capture?.agentId !== selected.binding.agentId ||
            bindingToken !== agentBindingToken(selected.binding))
          if (diceRevoked && event.kind === 'message' && event.message.messageId) await revokeDiceSource(target, event.message.messageId)
          if (event.kind === 'message' && event.message.messageId && capture && selected && capture.agentId === selected.binding.agentId &&
              bindingToken === agentBindingToken(selected.binding)) {
            if (!adapter.isReady()) return
            const incoming = event.message
            attempt.step = 'group_log'
            attempt.scope = { kind: 'conversation', binding: selected.binding, messageId: event.message.messageId }
            const outcome = groupLogCurrent(target) ? await diagnostics.run({ kind: 'conversation', binding: selected.binding, messageId: incoming.messageId! }, 'group_log',
              () => groupLogWorkflow.handle(incoming, selected.binding, capture), 'runtime') : { consumed: false, aiAllowed: allowsConversationAI(target) }
            const gameHandled = !outcome.consumed && await handleGames(incoming, selected.binding)
            const diceHandled = gameHandled || diceRevoked || await handleDice(incoming, selected.binding, capture)
            releaseSilence(target, event.message.messageId)
            if (groupLogCurrent(target)) await groupLogWorkflow.restore(target, selected.binding)
            const qualityHandled = !diceHandled && bilibiliQualityCurrent(target) && isAgentBilibiliQualityCommand(incoming)
              ? await handleBilibiliQuality(incoming, selected.binding) : false
            // Recording silence consumes ordinary AI messages as well as log
            // commands. Explicit searches retain their independent command path.
            const magnetHandled = !diceHandled && !qualityHandled && !parseAgentGroupLogCommand(incoming.text) && conversationEnabled(target) &&
              await handleMagnetSearch(incoming, selected.binding)
            if (!outcome.consumed && !diceHandled && !qualityHandled && !magnetHandled && outcome.aiAllowed && conversationEnabled(target)) {
              const message = groupLogForwardMessage(event.message, adapter)
              if (message) {
                attempt.step = 'forward_queue'
                const destination: AgentInboxQueue = { account: queue.account, kind: textInboxFor(target)?.kind ?? 'simulation' }
                await inbox.forward(item.raw, queue, destination, { ...item.entry, event: { kind: 'message', message },
                  bindingToken: destination.kind === 'simulation' ? agentBindingToken(selected.binding) : textBindingToken(selected.binding) })
                attempt.recovered()
                kickInbox(destination)
                continue
              }
            }
          }
        } else if (event.kind === 'recall') {
          attempt.step = 'check_recall'
          if (queue.kind === 'simulation' && target.kind !== 'private' && await inbox.isRecalled(target, event.messageId)) {
            await runtime.handleRecall({ message_id: event.messageId }, target)
          }
        } else if (!request) {
          const expectedQueue = textInboxFor(target)?.kind ?? 'simulation'
          const selectedPersona = conversationEnabled(target) && expectedQueue === queue.kind ? bindingFor(target) : undefined
          const gameMessage = event.kind === 'message' ? event.message : undefined
          const persona = selectedPersona && (allowsConversationAI(target) || gameMessage && gameCandidate(gameMessage, selectedPersona.binding)) ? selectedPersona : undefined
          if (persona && (queue.kind === 'simulation' ? agentBindingToken(persona.binding) : textBindingToken(persona.binding)) === bindingToken &&
              (event.kind !== 'message' || !event.message.binding || isSameBinding(event.message.binding, persona.binding))) {
            const messageId = event.kind === 'message' ? event.message.messageId : undefined
            attempt.scope = { kind: 'conversation', binding: persona.binding, ...(messageId ? { messageId } : {}) }
            if (event.kind === 'message' && (isMusicExtractionCandidate(event.message) || isMediaRelayCandidate(event.message) || isTorrentCandidate(event.message) || magnetSearchCurrent(target) && parseAgentMagnetSearchCommand(event.message.text)) && !adapter.isReady()) return
            const claimed = event.kind === 'message' && (await contactPreference(event.message, persona.binding)
              ? 'contact' : await inboxDispatch.claim(event.message, persona.binding))
            if (claimed && (claimed !== 'mediaRelay' || !options.unifiedGroupChat)) {
              // Commands with their own reply paths consume the message.
            } else if (options.isConversationOwnedByKernel?.(target, event.kind === 'message' ? event.message.sender.id : undefined) === true) {
              // AgentKernel owns model turns. Acknowledge the deterministic work below.
            } else if (event.kind === 'message' && await answerScoped(event.message, persona, adapter)) {
              // Externally sourced replies keep their provenance outside normal chat and persona memory.
            } else if (queue.kind !== 'simulation' && event.kind === 'message') {
              if (!adapter.isReady()) return
              const expected = agentBindingToken(persona.binding)
              const incoming = event.message
              attempt.step = 'authorization'
              const memoryTurn = await beginMemoryTurn(persona.binding)
              const isCurrent = () => observeCurrent(() => isRunning() && conversationEnabled(target) && textInboxFor(target)?.kind === queue.kind &&
                memoryTurn.isCurrent() && bindingIsCurrent(target, expected) && adapter.allowsReply?.(incoming) !== false)
              let handedToTrigger = false
              try {
                if (options.allowsText?.(incoming.text, 'incoming') !== false) {
                  attempt.step = 'capture_conversation'
                  await conversationMemory.capture(incoming, persona.binding, isCurrent)
                  attempt.step = 'capture_semantic'
                  await semanticMemory.capture(incoming, persona.binding, isCurrent)
                  await captureCognition(incoming, persona.binding, isCurrent)
                  attempt.step = 'capture_history'
                  await diagnostics.withScope(attempt.scope, 'history_capture', () => history.capture(incoming, persona.binding, isCurrent), true)
                  attempt.step = 'capture_group'
                  await groupMemory.capture(incoming, persona.binding, isCurrent)
                  attempt.step = 'ingest'
                  if (target.kind === 'group' && incoming.messageId && !adapter.allowsReply && options.textTrigger !== undefined) {
                    const recallVersion = await inbox.textRecallVersion(target)
                    const current = () => observeCurrent(() => isCurrent() && options.isTextTriggerCurrent?.() !== false && adapterFor(target) === adapter && adapter.isReady())
                    const sourceCurrent = async () => {
                      if (!current() || !await inbox.canReply(target, incoming.messageId!) || await inbox.textRecallVersion(target) !== recallVersion) return false
                      const { botId, scene } = personMemoryAddress(target), excerpt = incoming.text || '[群聊消息]'
                      const redactions = await personMemory.getRedactions({ identity: { botId, personaId: agentPersonaScopeId(persona.binding.agentId) }, subjectId: incoming.sender.id })
                      if (!current() || isPersonMemoryRedacted({ scene, messageId: incoming.messageId!, authorId: incoming.sender.id,
                        at: incoming.occurredAt, excerpt }, excerpt, redactions)) return false
                      const unchanged = await inbox.textRecallVersion(target) === recallVersion
                      return current() && unchanged
                    }
                    const ensureCurrent = async () => {
                      if (!await sourceCurrent()) throw new Error('文字触发来源已失效')
                    }
                    // Known revocation consumes this entry. Storage failures still
                    // escape to the inbox retry path before any external work.
                    if (await sourceCurrent()) {
                      handedToTrigger = true
                      textTrigger.admit({ incoming, selected: persona, isCurrent: current, ensureCurrent, signal: memoryTurn.signal, release: memoryTurn.release })
                    }
                  } else await diagnostics.run({ kind: 'conversation', binding: persona.binding, ...(incoming.messageId ? { messageId: incoming.messageId } : {}) }, 'text_turn',
                    () => textConversation.reply(incoming, persona, isCurrent, memoryTurn.signal), 'inbox')
                }
              } finally {
                if (!handedToTrigger) memoryTurn.release()
              }
            } else if (queue.kind === 'simulation' && event.kind === 'nudge' &&
                'ingressId' in item.entry && isMessageId(item.entry.ingressId)) {
              attempt.step = 'ingest'
              await runtime.ingestNudge(event, { isCurrent: isRunning, binding: persona.binding, ingressId: item.entry.ingressId })
            } else if (event.kind === 'message' && event.message.messageId && options.allowsText?.(event.message.text, 'incoming') !== false) {
              attempt.step = 'check_recall'
              if (!await inbox.isRecalled(target, event.message.messageId) && isRunning()) {
                const { quote, ...incoming } = event.message
                const isCurrent = () => isRunning() && bindingIsCurrent(target, agentBindingToken(persona.binding))
                attempt.step = 'capture_conversation'
                await conversationMemory.capture(incoming, persona.binding, isCurrent)
                attempt.step = 'capture_semantic'
                await semanticMemory.capture(incoming, persona.binding, isCurrent)
                await captureCognition(incoming, persona.binding, isCurrent)
                attempt.step = 'capture_history'
                await diagnostics.withScope(attempt.scope, 'history_capture', () => history.capture(incoming, persona.binding, isCurrent), true)
                attempt.step = 'capture_group'
                await groupMemory.capture(incoming, persona.binding, isCurrent)
                attempt.step = 'ingest'
                await diagnostics.run(attempt.scope, 'simulation_ingest',
                  () => runtime.ingest({ ...incoming, ...quoteReference(quote), binding: persona.binding }, { isCurrent: isRunning }), 'inbox')
              }
            }
          }
        }
      }
      if (!isRunning()) return
      attempt.step = 'acknowledge'
      const remaining = await inbox.acknowledge(item.raw, queue, setPrivacyPending)
      attempt.recovered()
      if (!legacyRetired()) {
        if (queue.kind === 'private' || queue.kind === 'group') void textPersonMemory.tick()
        void conversationMemory.tick()
        void semanticMemory.tick()
        void history.tick()
        void groupMemory.tick()
      }
      // Yield a private slot after one message so a continuously busy chat
      // cannot monopolize it while other conversations are waiting.
      if ('conversationId' in queue) return remaining > 0
    }
  }

  function kickInbox(queue: AgentInboxQueue, retry = false): Promise<void> | undefined {
    if ('conversationId' in queue) {
      if (!isRunning() || !options.privateChatEnabled) return undefined
      const account = platformAccountKey(queue.account), key = agentInboxQueueKey(queue)
      const waiting = privateWaiting.get(account) ?? new Map<string, { queue: PrivateInbox; retry: boolean }>()
      waiting.set(key, { queue, retry: retry || waiting.get(key)?.retry === true })
      privateWaiting.set(account, waiting)
      pumpPrivateInboxes(account)
      return consumers.get(key)
    }
    return startInbox(queue, retry)
  }

  function pumpPrivateInboxes(account: string) {
    const waiting = privateWaiting.get(account)
    if (!waiting || !isRunning() || !options.privateChatEnabled) return
    for (const [key, { queue, retry }] of waiting) {
      const active = privateActive.get(account) ?? 0
      if (active >= privateConcurrencyPerAccount) break
      if (consumers.has(key) || retryTimers.has(key) || !adapterFor({ account: queue.account, kind: 'private', id: queue.conversationId })?.isReady()) continue
      if (!startInbox(queue, retry)) continue
      waiting.delete(key)
      privateActive.set(account, active + 1)
    }
    if (!waiting.size) privateWaiting.delete(account)
  }

  function recoverPrivateInboxes(account: PlatformAccountRef) {
    if (!options.privateChatEnabled || !isRunning() || !adapters.get(platformAccountKey(account))?.isReady()) return
    const key = platformAccountKey(account)
    if (privateDiscovery.has(key)) return
    const recovery = runMaintenance('private_inbox_discovery', async () => {
      for (const queue of await inbox.listPrivateQueues(account)) {
        // Active queues reschedule from the atomic acknowledgement. Admissions
        // that happen after that acknowledgement still kick their own queue.
        if (!consumers.has(agentInboxQueueKey(queue))) kickInbox(queue)
      }
    }).finally(() => { privateDiscovery.delete(key) })
    privateDiscovery.set(key, recovery)
    pumpPrivateInboxes(key)
  }

  function startInbox(queue: AgentInboxQueue, retry: boolean): Promise<void> | undefined {
    const accountKey = platformAccountKey(queue.account)
    const key = agentInboxQueueKey(queue)
    if (!isRunning() || retryTimers.has(key)) return undefined
    if (!adapters.get(accountKey)?.isReady()) return undefined
    if (queue.kind !== 'privacy' && queue.kind !== 'group-log' && !activityRecovered(queue.account)) return undefined
    const current = consumers.get(key)
    if (current) return current
    const operation = `consume_${queue.kind}`
    const attempt: InboxAttempt = { step: 'read', scope: { kind: 'account', account: queue.account }, startedAt: performance.now(),
      recovered() {
        if (!retry) return
        retry = false
        diagnostics.withScope(attempt.scope, operation, () => diagnostics.emit({ stage: 'inbox', operation, outcome: 'succeeded',
          code: 'inbox_retry_recovered', details: { step: attempt.step, result: 'recovered' } }), true)
      } }
    let more = false
    const consumer = diagnostics.withScope(attempt.scope, operation, () => consumeInbox(queue, attempt).then(result => { more = result === true }).catch(error => {
      const semanticCode = attempt.step === 'capture_semantic' ? semanticMemoryFailureCode(error, 'capture') : undefined
      const code = semanticCode ?? `inbox_retry_${attempt.step}`
      const durationMs = performance.now() - attempt.startedAt
      const retryInMs = 1_000
      const scheduled = isRunning()
      if (scheduled) retryTimers.set(key, setTimeout(() => { retryTimers.delete(key); kickInbox(queue, true) }, retryInMs))
      diagnostics.withScope(attempt.scope, operation, () => diagnostics.emitFailure({ stage: 'inbox', operation, outcome: 'failed', code, error, durationMs,
        details: { step: attempt.step, ...(scheduled ? { result: 'retry_scheduled', retryInMs } : {}) } }, true), true)
    }), retry).finally(() => {
      consumers.delete(key)
      if ('conversationId' in queue) {
        const account = platformAccountKey(queue.account), active = (privateActive.get(account) ?? 1) - 1
        if (active > 0) privateActive.set(account, active)
        else privateActive.delete(account)
        if (more) {
          privateWaiting.get(account)?.delete(key)
          kickInbox(queue)
        }
        else pumpPrivateInboxes(account)
      }
    })
    consumers.set(key, consumer)
    return consumer
  }

  async function restoreAccount(adapter: PlatformConnectionAdapter): Promise<void> {
    const { account } = adapter, key = platformAccountKey(account)
    await kickInbox({ account, kind: 'privacy' })
    if (!isRunning() || !adapter.isReady() || privacyBlocked(key)) return
    await kickInbox({ account, kind: 'group-log' })
    if (await inbox.next({ account, kind: 'group-log' })) return
    for (const owner of await groupLogs.listOwners([account])) {
      const current = bindingFor(owner.target)?.binding
      if (current?.agentId === owner.agentId && groupLogCurrent(owner.target)) await groupLogWorkflow.restore(owner.target, current)
    }
    if (isRunning() && adapter.isReady() && !privacyBlocked(key)) recoveredAccounts.add(key)
  }

  function kickInboxes(): Promise<void>[] {
    const recovery: Promise<void>[] = []
    for (const [key, adapter] of adapters) {
      if (!adapter.isReady()) continue
      const { account } = adapter
      if (!activityRecovered(account)) {
        let work = recoveringAccounts.get(key)
        if (!work) {
          work = runMaintenance('account_inbox_recovery', () => restoreAccount(adapter)).finally(() => { recoveringAccounts.delete(key) })
          recoveringAccounts.set(key, work)
        }
        recovery.push(work)
        continue
      }
      const privacy = kickInbox({ account, kind: 'privacy' })
      kickInbox({ account, kind: 'group-log' })
      const simulation = kickInbox({ account, kind: 'simulation' })
      if (privacy) recovery.push(privacy)
      if (simulation) recovery.push(simulation)
      recoverPrivateInboxes(account)
      kickInbox({ account, kind: 'group' })
    }
    return recovery
  }

  const taskScheduler = createAgentTaskScheduler({
    isCurrent: isRunning,
    failed: (operation, error) => diagnostics.emit({ stage: 'runtime', operation, outcome: 'failed', error }),
  })
  function *scheduledWork(): Iterable<AgentScheduledWork> {
    if (personal && !legacyRetired()) {
      yield* personal.dueEngineeringWork()
      yield* personal.dueFollowWork()
    }
    for (const adapter of adapters.values()) {
      if (!adapter.isReady() || !activityRecovered(adapter.account)) continue
      const scope = platformAccountKey(adapter.account)
      yield { kind: 'group_reminder_receipt_tick', scope, run: () => commitments.groupReminderReceiptTick(adapter.account) }
      yield {
        kind: 'commitment_tick', scope,
        async run() {
          await commitments.commitmentTick(adapter.account)
          if (isRunning()) await deferredActions.tick(adapter.account)
        },
      }
    }
  }

  async function runMaintenance(operation: string, task: () => Promise<unknown>): Promise<void> {
    await diagnostics.withScope({ kind: 'host' }, operation, async () => {
      const started = performance.now()
      try { await task() }
      catch (error) { diagnostics.emitFailure({ stage: 'runtime', operation, outcome: 'failed', code: 'maintenance_task_failed',
        durationMs: performance.now() - started, error }) }
    })
  }

  function recoverModeration(): Promise<void> | undefined {
    if (moderation) return runMaintenance('group_moderation_recovery', () => moderation.recover(options.managementBindings?.list() ?? []))
  }

  async function start(): Promise<void> {
    if (started || stopping) return
    started = true
    try {
      options.signal?.throwIfAborted()
      await inbox.moveLegacySimulationQueue(isRunning)
      if (options.privateChatEnabled) {
        await Promise.all(options.adapters.map(({ account }) => inbox.moveLegacyPrivateQueue(account, isRunning)))
      }
      if (!isRunning()) { await stop(); return }
      const pending = await inbox.accountsWithPrivacyWork(options.adapters.map(adapter => adapter.account))
      for (const account of pending) setPrivacyBacklog(platformAccountKey(account), true)
      if (groupLogEnabled) {
        const accounts = options.adapters.map(adapter => adapter.account)
        await groupLogs.recover(accounts)
        for (const owner of await groupLogs.listOwners(accounts)) {
          const current = bindingFor(owner.target)?.binding
          if (current?.agentId === owner.agentId && groupLogCurrent(owner.target)) await groupLogWorkflow.restore(owner.target, current)
        }
      }
      if (!isRunning()) { await stop(); return }
      await bilibiliQuality?.start()
      if (!legacyRetired()) await personal?.load()
      await chatCommands?.load(options.managementBindings?.list() ?? [])
      if (!legacyRetired()) await runtime.start()
      if (!isRunning()) { runtime.stop(); await stop(); return }
      await Promise.all([...adapters.values()].map(adapter => adapter.start(event => accept(adapter, event))))
      options.signal?.throwIfAborted()
      if (!isRunning()) return
      if (mediaRelayConfig.enabled) await mediaOutbox.start()
      if (torrentConfig.enabled) await torrent.start()
      const recovered = kickInboxes()
      void recoverModeration()
      let nextStyleSummary = Date.now() + 5_000
      maintenance = setInterval(() => {
        const retired = legacyRetired()
        kickInboxes()
        void taskScheduler.tick(scheduledWork())
        if (mediaRelayConfig.enabled) void runMaintenance('media_outbox_tick', () => mediaOutbox.tick())
        if (torrentConfig.enabled) void runMaintenance('torrent_tick', () => torrent.tick())
        if (!retired) {
          void runMaintenance('person_memory_tick', () => textPersonMemory.tick())
          void runMaintenance('conversation_memory_tick', () => conversationMemory.tick())
          void runMaintenance('semantic_memory_tick', () => semanticMemory.tick())
          void runMaintenance('history_tick', () => history.tick())
          void runMaintenance('group_memory_tick', () => groupMemory.tick())
          if (styleLearning && options.chatCommands?.styleRoleSummary && Date.now() >= nextStyleSummary) {
            nextStyleSummary = Date.now() + 3_600_000
            void runMaintenance('expression_summary_tick', () => styleLearning.tick(options.managementBindings?.list() ?? [], isRunning))
          }
          if (personal) void runMaintenance('personal_tick', () => personal!.tick())
        }
      }, 1_000)
      maintenance.unref()
      await Promise.all(recovered)
      await Promise.all(kickInboxes())
      if (!isRunning()) return
      if (!legacyRetired()) {
        await runtime.sweepOnce()
        await textPersonMemory.tick()
        await conversationMemory.tick()
        await semanticMemory.tick()
        await history.tick()
        await groupMemory.tick()
      }
      if (isRunning()) void taskScheduler.tick(scheduledWork())
    } catch (error) {
      await stop()
      throw error
    }
  }

  function stop(): Promise<void> {
    if (shuttingDown) return shuttingDown
    stopping = true
    const textDrained = textTrigger.stop()
    const deferredDrained = deferredActions.drain()
    const personalDrained = personal?.stop()
    const moderationDrained = moderation?.stop()
    const groupControlDrained = groupControl?.stop()
    const chatCommandsDrained = chatCommands?.close()
    activity.close()
    for (const state of activityStates.values()) groupLogWorkflow.invalidate(state.target)
    toolCancellation.abort()
    if (maintenance) clearInterval(maintenance)
    for (const retryTimer of retryTimers.values()) clearTimeout(retryTimer)
    privateWaiting.clear()
    for (const waiter of privacyWaiters.values()) waiter.resolve()
    privacyWaiters.clear()
    for (const adapter of adapters.values()) adapter.stop()
    runtime.stop()
    shuttingDown = Promise.allSettled([textDrained, deferredDrained, personalDrained, moderationDrained, groupControlDrained, chatCommandsDrained, localEmojiIngress?.stop(), taskScheduler.drain(), ...pendingAdmissions, ...automaticQqWork.values(), ...recoveringAccounts.values(), ...privateDiscovery.values(), ...gameHandlers.map(handler => Promise.resolve().then(() => handler.stop())), ...consumers.values(), ...(bilibiliQuality ? [bilibiliQuality.stop()] : []), torrent.stop(), mediaOutbox.stop(), commitments.drainCommitmentTicks(), runtime.drain(), textPersonMemory.stop(), conversationMemory.stop(), semanticMemory.stop(), history.stop(), groupMemory.stop()]).then(async results => {
      for (const result of results) if (result.status === 'rejected') diagnostics.emit({ stage: 'runtime', operation: 'shutdown', outcome: 'failed', error: result.reason })
      await diagnostics.flush()
    })
    return shuttingDown
  }

  options.signal?.addEventListener('abort', () => { void stop() }, { once: true })

  return {
    runtime,
    management,
    allowsKernelIncoming,
    ensureKernelIncoming,
    allowsKernelImageSource,
    isExclusiveDeterministicCommand,
    buildKernelToolContext,
    ...(groupControl ? { groupControl: { read: groupControl.read, update: groupControl.update, corpus: groupControl.corpus, removeSample: groupControl.removeSample } } : {}),
    ...(styleLearning ? { styleLearning } : {}),
    listRegisteredToolNames: () => registeredTools.listRegistryToolNames().all,
    listRegisteredToolGroups: () => {
      const registry = registeredTools.listRegistryToolNames()
      const builtInSet = new Set(registry.builtIn)
      return {
        builtIn: registry.builtIn,
        custom: registry.all.filter(name => !builtInSet.has(name)),
        capabilities: coreCapabilities.listNames(),
      }
    },
    selfProfiles: (id: string) => personal?.profiles(id) ?? [],
    personalWork: (id: string, visible: readonly AgentBindingSnapshot[]) =>
      personal?.workSummary(id, key => visible.some(binding => binding.agentId === id && personalTargetKey(binding) === key)),
    /** Trusted host cleanup only; never installed as a model tool. */
    semanticMemoryCleanup,
    semanticMemoryAdmin: semanticMemory.administration,
    conversationMemoryCleanup,
    sourceMemoryCleanup,
    groupMemoryCleanup,
    /** Expected admission identity for read-only queue observations; does not claim or execute work. */
    inboxBindingToken(binding: AgentBindingSnapshot, queue: AgentInboxQueue['kind']): string {
      return queue === 'private' || queue === 'group' ? textBindingToken(binding) : agentBindingToken(binding)
    },
    start,
    stop,
    readiness: () => ({ ready: !!maintenance && isRunning(), accounts: [...adapters.values()].map(adapter => ({
      connectionId: adapter.id, state: !adapter.isReady() ? 'disconnected' : !activityRecovered(adapter.account) ||
        privacyBlocked(platformAccountKey(adapter.account)) ? 'recovering' : 'ready',
    })) }),
    async resumePendingWork() {
      if (maintenance && isRunning()) {
        kickInboxes()
        void recoverModeration()
        void taskScheduler.tick(scheduledWork())
        if (torrentConfig.enabled) await torrent.tick()
        if (!legacyRetired()) {
          await runtime.sweepOnce()
          await textPersonMemory.tick()
          await conversationMemory.tick()
          await groupMemory.tick()
        }
      }
    },
  }
}
