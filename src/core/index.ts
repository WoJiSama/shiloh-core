export { createAgentRuntime, AGENT_DEFERRED_POKE_DEFINITION_ID, type AgentRuntimeOptions } from './agentRuntime.js'
export { AgentManagementError } from '../contracts/agentManagement.js'
export type { AgentManagementGuard, AgentManagementContext, AgentManagementBindings, AgentManagementModules } from '../contracts/agentManagement.js'
export { createAgentDiagnostics, type AgentDiagnostics, type AgentDiagnosticInput } from '../modules/runtime/infrastructure/agentDiagnostics.js'
export type { AgentDiagnosticEvent, AgentDiagnosticScope, AgentDiagnosticSink, AgentOperationJournal } from '../contracts/agentDiagnostics.js'
export type { AgentTool, AgentToolAccess, AgentToolCapability, AgentToolEffect, AgentToolMetadata, AgentToolContext, AgentToolDeliveryGuard, AgentToolResult, AgentToolRegistry, AgentToolMessage, AgentToolRequest, AgentQqActionGuard, AgentQqActionRunner } from '../contracts/agentTool.js'
export type { AgentQqActionsConfig } from '../modules/runtime/infrastructure/agentQqActions.js'
export type {
  AgentDeferredJson, AgentDeferredParams, AgentDeferredExecutorKind, AgentDeferredFrozenAction, AgentDeferredActionSource,
  AgentDeferredActionGrant, AgentDeferredActionLegacySource, AgentDeferredActionData, AgentDeferredActionAuthorizationRequest,
  AgentDeferredAuthorizationCheck, AgentDeferredAuthorizationGuard, AgentDeferredActionAuthorization, AgentDeferredActionExecutionContext,
  AgentDeferredActionDefinition, AgentDeferredActionExecutor, AgentDeferredActionCreate, AgentDeferredActionRuntimePorts,
} from '../contracts/agentDeferredAction.js'
export {
  createAgentDeferredActionPolicy, type AgentDeferredActionRule, type AgentDeferredActionPolicyConfig, type AgentDeferredActionPolicyOptions,
} from '../modules/tools/infrastructure/agentDeferredActionPolicy.js'
export {
  createAgentDeferredActionExecutor, createAgentDeferredToolDefinition, createAgentDeferredMcpDefinition,
  type AgentDeferredToolCapabilities, type AgentDeferredMcpCallPort,
} from '../modules/tools/infrastructure/agentDeferredActionExecutor.js'
export { createAgentDeferredActionRuntime, createAgentDeferredReminderSender } from '../modules/runtime/infrastructure/agentDeferredActionRuntime.js'
export { createAgentDeferredActionTool } from '../modules/tools/infrastructure/agentDeferredActionTool.js'
export { createAgentDeferredPokeDefinition, type AgentDeferredPokePorts } from '../modules/tools/infrastructure/agentDeferredActionPoke.js'
export {
  convertLegacyDeferredReminder, stageLegacyDeferredReminders, applyLegacyDeferredReminderTransfer,
  type LegacyDeferredToolMapping, type LegacyDeferredReminderRetainedReason, type LegacyDeferredReminderMigrationOptions,
  type LegacyDeferredReminderConversion, type LegacyDeferredReminderTransferCheck, type LegacyDeferredReminderSelection,
  type LegacyDeferredReminderStageOptions,
} from '../modules/runtime/infrastructure/agentDeferredActionMigration.js'
export type { AgentGiftType, AgentGiftPlan, AgentGiftAction, AgentGiftReceipt, AgentGiftResult, AgentGiftGuard, AgentGiftDeliveryPort } from '../contracts/agentQqGift.js'
export type { AgentQzoneOperation, AgentQzoneAction, AgentQzoneGuard, AgentQzoneProvider, AgentQzoneReceipt, AgentQzoneResult, AgentQzoneLimits, AgentQzoneOwnPost, AgentQzoneFeed } from '../contracts/agentQzone.js'
export type { AgentRedPacketPort, AgentRedPacketSnapshot, AgentRedPacketGuard, AgentRedPacketPolicy, AgentRedPacketResult } from '../contracts/agentQqRedPacket.js'
export type { PersonProfileExtractor, PersonProfileExtractionMessage, PersonProfileExtractionContext } from '../contracts/personProfileExtraction.js'
export type { TextPersonMemoryConfig } from '../contracts/textPersonMemory.js'
export type { MidtermMemoryConfig, EpisodicMemoryConfig, ConversationSummaryModel, ConversationSummaryInput,
  AgentConversationMemoryCleanup, AgentConversationMemoryPurgeSubject, AgentConversationMemoryCleanupGuard, AgentConversationMemoryCleanupReceipt } from '../contracts/conversationMemory.js'
export type { GroupMemoryConfig, GroupMemoryModel, GroupMemoryModelInput, GroupMemoryProposal,
  AgentGroupMemoryCleanup, AgentGroupMemoryCleanupGuard, AgentGroupMemoryCleanupReceipt, AgentGroupMemoryPurgeSubject } from '../contracts/groupMemory.js'
export type { AgentSourceMemoryCleanup, AgentSourceMemoryCleanupGuard, AgentSourceMemoryCleanupReceipt,
  AgentSourceMemoryPartitionCleanupReceipt, AgentSourceMemoryPurgeSubject } from '../contracts/sourceMemoryCleanup.js'
export type { AgentSemanticMemoryConfig, AgentSemanticMemoryBackend, AgentSemanticMemoryRecall, AgentSemanticMemoryQuerySource,
  AgentSemanticMemoryCleanup, AgentSemanticMemoryCleanupGuard, AgentSemanticMemoryPurgeSubject, AgentSemanticMemoryCleanupReceipt } from '../contracts/semanticMemory.js'
export type { AgentCognition, AgentCognitionConfig, CognitionSource, CognitionNode, CognitionLink, CognitionState,
  CognitionGuard, CognitionInvalidation, CognitionProposal, CognitionQuery, CognitionRecall, CognitionModelInput,
  CognitionConsolidator, CognitionTurnProjection } from '../contracts/agentCognition.js'
export { createAgentCognition } from '../modules/memory/infrastructure/agentCognition.js'
export { cognitionKey, cognitionSourceId, createEmptyCognitionState, validateCognitionState } from '../modules/memory/domain/cognitionState.js'
export { previewCognitionImport, applyCognitionImport } from '../modules/memory/infrastructure/cognitionImport.js'
export type { CognitionImportSnapshot, CognitionImportPreview, CognitionImportSkip } from '../modules/memory/infrastructure/cognitionImport.js'
export type { AgentHistoryConfig, AgentHistoryRecall, AgentHistoryRequestSource } from '../contracts/agentHistory.js'
export type {
  AgentTextTriggerConfig, AgentTextTriggerSmartConfig, AgentTextTriggerTalkOverride, AgentTextTriggerPhase,
  ResolvedAgentTextTriggerConfig, AgentTextTriggerState, AgentTextTriggerDecision, AgentTextTriggerInput,
  AgentTextTriggerPrefilter, AgentTextTriggerStats, AgentTextTriggerReply,
} from '../contracts/agentTextTrigger.js'
export {
  createAgentTextTriggerState, evaluateAgentTextTrigger, recordAgentTextTriggerGate, recordAgentTextTriggerReply,
} from '../modules/conversation/domain/agentTextTriggerPolicy.js'
export { resolveAgentTextTriggerConfig } from '../modules/conversation/infrastructure/agentTextTriggerConfig.js'
export {
  createAgentTextTrigger, type AgentTextTriggerSelected, type AgentTextTriggerContext, type AgentTextTriggerGuard,
  type AgentTextTriggerHistory, type AgentTextTriggerReceipt, type AgentTextTriggerRun, type AgentTextTriggerPorts,
} from '../modules/conversation/infrastructure/agentTextTrigger.js'
export { createAgentBindingDirectory } from '../modules/runtime/domain/agentBindings.js'
export type {
  AgentBindingSnapshot, AgentDefinition, ConversationAddress, ConversationKind,
  PlatformAccountRef, PlatformConnection, PlatformUserRef,
} from '../contracts/agentBinding.js'
export type { DeliveryReceipt } from '../contracts/delivery.js'
export type { AgentInteraction, AgentInteractionPlan, AgentInteractionResult, InteractionReceipt, SendInteractionAction } from '../contracts/agentInteraction.js'
export type { AgentFileUpload, FileDeliveryReceipt, SendFileAction } from '../contracts/agentFileDelivery.js'
export type { AgentAudioBytes, AgentVideoBytes, SendMediaAction } from '../contracts/agentMedia.js'
export type { AgentMusicCard, SendMusicAction } from '../contracts/agentMusic.js'
export type { AgentMusicShare, AgentAudioAttachment, SendAudioFileAction, AgentMusicExtractionConfig, AgentMusicExtractionContext } from '../contracts/agentMusicExtraction.js'
export type { AgentMediaArtifact, AgentMediaArtifactLease, AgentMediaArtifactReader, AgentMediaResourceContext, AgentMediaResourcePort, AgentMediaRelayPart, AgentMediaRelayItem, AgentMediaRelayPlan, SendMediaRelayAction } from '../contracts/agentMediaRelay.js'
export type { AgentMediaShare, AgentMediaShareAccess, AgentMediaRelayPrepareContext, AgentMediaRelayConfig, AgentPreparedMediaRelay, AgentMediaRelayProvider } from '../contracts/agentMediaRelayWorkflow.js'
export type { AgentTorrentConfig, AgentTorrentFile, AgentTorrentMetadata, AgentTorrentArchive, AgentPreparedTorrent, AgentTorrentProvider, SendRequesterArchiveAction } from '../contracts/agentTorrent.js'
export type { AgentMagnetSearchConfig, AgentMagnetSearchInput, AgentMagnetSearchProvider } from '../contracts/agentMagnetSearch.js'
export { createAgentMagnetSearchTools } from '../modules/tools/infrastructure/agentMagnetSearchTools.js'
export type { ChatRequestData, ChatResponse } from '../contracts/modelGateway.js'
export type {
  ForwardContent, ForwardReference, MessageImage, MessageImageReadOptions,
  PlatformConnectionAdapter, PlatformConversationEvent, PlatformMembershipEvent, PlatformNudgeEvent,
  ConversationMember, ConversationMemberProfile, ConversationMemberSnapshot, ConversationMembersSnapshot, ConversationMemberReadOptions, MusicShareReadOptions, MediaShareReadOptions, OwnMessageSnapshot,
} from '../contracts/platformConnection.js'
export type {
  IncomingMessage, MessageActionOptions, MessageActionPort, MessagePart, MessageQuote,
  MessageResource, OutgoingPart, SendMessageAction, MessageBundlePart, MessageBundleItem, SendMessageBundleAction,
} from '../contracts/platformMessage.js'
export type { SimulationSection } from '../contracts/simulation.js'
export type { AgentGroupGameContext, AgentGroupGameHandler, AgentGroupGamePrivateRelayRequest, AgentGroupGameRelayGuard, AgentGroupGameSendGuard } from '../contracts/agentGames.js'

export type { AgentFileBytes, AgentFileRequest, AgentFileListing, ConversationFileEntry, ConversationFileCatalog, FileReadGuard, MessageFileReadOptions, ConversationFileReadOptions } from '../contracts/agentFiles.js'
export type { AgentVideoInput, AgentMessageVideo, MessageVideoReadOptions } from '../contracts/agentVideo.js'
export type { AgentGroupLogConfig, AgentGroupLogArtifact, SendGroupLogAction } from '../contracts/agentGroupLog.js'
export type { AgentDiceConfig, AgentDicePrivateRelayRequest, AgentDiceRelayGuard } from '../contracts/agentDice.js'
export { createAgentDiceHostBridge, type AgentDiceHostBridgePorts } from '../modules/dice/infrastructure/agentDiceHostBridge.js'
export { agentDiceSourceFingerprint } from '../modules/dice/infrastructure/agentDiceSource.js'
export {
  createAgentDiceEngine,
  type AgentDiceEngineConfig, type AgentDiceEnginePorts, type AgentDiceEngineAuthorization,
  type AgentDiceEnginePermission, type AgentDiceEngineEffect, type AgentDiceEngineEvent,
  type AgentDiceEngineContext,
} from '../modules/dice/infrastructure/agentDiceEngine.js'
export {
  compileAgentDiceRulePackage, createAgentDiceRulePackages,
  type AgentDiceRulePackageInput, type AgentDiceTrustedPackage, type AgentDiceCompiledRulePackage,
} from '../modules/dice/infrastructure/agentDiceRulePackages.js'
export { createAgentDiceState, type AgentDiceStateRedis, type AgentDiceStateGuard, type AgentDiceStateOperation,
  type AgentDiceStateSnapshot, type AgentDiceStateClaim, type AgentDiceEffectReceipt } from '../modules/dice/infrastructure/agentDiceState.js'
export { resolveAgentDiceAuthorization, type AgentDiceAuthorizationPermission, type AgentDiceAuthorizationGrant,
  type AgentDiceAuthorizationEvidence, type AgentDiceAuthorizationInput } from '../modules/dice/infrastructure/agentDiceAuthorization.js'
export { captureAgentDiceScriptRunner, validateAgentDiceScriptRunner, createLinuxSystemdAgentDiceScriptRunner, type AgentDiceScriptRunner,
  type AgentDiceScriptInput, type AgentDiceScriptResult } from '../modules/dice/infrastructure/agentDiceScriptProcess.js'
export type { AgentVideoCard, SendVideoCardAction, AgentVideoSearchProvider } from '../contracts/agentVideoCard.js'
export type { AgentBilibiliQualityConfig, AgentBilibiliQualityRequest, AgentPreparedBilibiliQuality, AgentBilibiliQualityProvider } from '../contracts/agentBilibiliQuality.js'
export type { AgentBilibiliAuthSource, AgentBilibiliAuthSession, AgentBilibiliAuthService, SendRequesterBilibiliAuthAction } from '../contracts/agentBilibiliAuth.js'

// Phase 2 Jarvis Kernel: single-loop streaming ReAct, pluggable Persona Extensions, Capability Extensions, Device Gateway & Unified Storage Contracts
export type {
  ActionRiskTier, CommitmentCreateInput, CommitmentKind, CommitmentRecord, HybridSearchHit, HybridSearchQuery,
  LongTermMemoryEntry, LongTermMemoryInput, LongTermMemoryKind, LongTermMemoryStore, MemoryEpistemic,
  MemoryLifecycleStatus, MemoryProvenance, MemoryRedactionRule, MemoryRetentionPolicy, SqlDialect, TrustDomain,
  UnifiedCommitmentStatus, UnifiedCommitmentStore, UnifiedScopeKey, UnifiedScopeKind, UnifiedStorageHealth,
  UnifiedStoragePort, WorkingMemoryStore, WorkingMessageInput, WorkingMessageRecord, WorkingMessageRole, WorkingSessionRecord,
} from '../contracts/unifiedStorage.js'
export type {
  AgentKernel, AgentKernelDependencies, KernelMessageAttachment, KernelModelMessage, KernelModelRequest,
  KernelModelUsage, KernelRecalledMemoryTrace, KernelStreamEvent, KernelToolCall, KernelToolCallTrace, KernelToolContext,
  KernelToolDefinition, KernelToolExecutionCode, KernelToolExecutionResult, KernelToolExecutionTelemetry,
  KernelTurnClassification, KernelTurnFailure, KernelTurnInput,
  KernelTurnIntent, KernelTurnMode, KernelTurnResult, KernelTurnTrace, KernelTurnTraceStats, KernelTurnTraceStorePort,
  ModelStreamChunk, ParticipationPreCheck, ParticipationPreCheckInput,
  ParticipationPreCheckResult, PendingApprovalSummary, StreamingModelCallOptions, StreamingModelProvider,
} from '../contracts/agentKernel.js'
export type {
  GenericLifeInterest, LifeInterestKind, PersonaExtension, PersonaExtensionAuditItem, PersonaExtensionContext,
  PersonaExtensionKind, PersonaExtensionPipeline, PersonaPipelineResult, PersonaPromptContribution,
} from '../contracts/personaExtension.js'
export type {
  CapabilityCategory, CapabilityExtension, CapabilityExtensionManifest, CapabilityExtensionRegistry,
  CapabilityResolutionContext, CapabilityResolutionResult, CapabilityScopePolicy,
} from '../contracts/capabilityExtension.js'
export type {
  ActionRiskDecision, ActionRiskEvaluationInput, ActionRiskPolicy, DeviceGatewayFrame, DeviceNodeGateway,
  DeviceNodeIdentity, DevicePairingRequest, DevicePairingTicket, DevicePlatformKind, DeviceToolDescriptor,
  DeviceTransportConnection, ShilohMoodKind,
} from '../contracts/deviceGateway.js'
export { classifyKernelTurn, composeKernelSystemPrompt } from '../modules/kernel/domain/turnClassifier.js'
export { createSseStreamParser, createToolCallAccumulator, decodeOpenAiModelChunks } from '../modules/kernel/domain/sseStreamParser.js'
export { createOpenAiStreamingProvider } from '../modules/kernel/infrastructure/openaiStreamingProvider.js'
export { createAgentKernel, type AgentKernelOptions } from '../modules/kernel/infrastructure/agentKernel.js'
export { createKernelTurnTraceStore } from '../modules/kernel/infrastructure/turnTraceStore.js'
export { assemblePersonaContributions, shouldAllowPersonaExtension } from '../modules/persona/domain/personaArbiter.js'
export { formatGenericLifeInterestsPrompt, mergeLifeInterestUpdate, normalizeGenericLifeInterests } from '../modules/persona/domain/genericLifeInterests.js'
export {
  createGroupCulturePersonaExtension, createLifeInterestsPersonaExtension, createMoodPersonaExtension,
  createQzonePersonaExtension, createRhythmPersonaExtension,
} from '../modules/persona/infrastructure/builtinPersonaExtensions.js'
export { createPersonaExtensionPipeline } from '../modules/persona/infrastructure/personaExtensionPipeline.js'
export { evaluateExtensionAvailability, filterExtensionTools, validateExtensionManifest } from '../modules/extensions/domain/extensionPolicy.js'
export { adaptLegacyAgentToolsToExtension, createCapabilityExtensionRegistry } from '../modules/extensions/infrastructure/capabilityExtensionRegistry.js'
export { CORE_CAPABILITY_MANIFESTS, mountCoreCapabilityExtensionsFromLegacyTools } from '../modules/extensions/infrastructure/coreCapabilityCatalog.js'
export { mountQqVerticalExtensions, QQ_VERTICAL_MANIFESTS, type QqVerticalId } from '../modules/extensions/infrastructure/qqVerticalCatalog.js'
export { createDefaultActionRiskPolicy } from '../modules/devices/domain/actionRiskPolicy.js'
export { buildDeviceKernelToolName, parseDeviceGatewayFrame, sanitizeDeviceCapabilities, validateDeviceId, validateDeviceToolDescriptor } from '../modules/devices/domain/deviceProtocol.js'
export { createDeviceNodeGateway } from '../modules/devices/infrastructure/deviceNodeGateway.js'
export { createUnifiedCommitmentBridge, createUnifiedPersonMemoryBridge, toUnifiedScopeKeyFromLegacy } from '../modules/storage/infrastructure/unifiedStorageAdapters.js'
export { createUnifiedStorageShadowWriter } from '../modules/storage/infrastructure/unifiedStorageShadowWriter.js'

// Phase 3 Jarvis MVP: Unified Event Bus, Proactive Scheduler, Server/NAS Ops Policy & WebSocket Device Transport
export type {
  JarvisEvent, JarvisEventBus, JarvisEventCategory, JarvisEventFilter, JarvisEventInput,
  JarvisEventPublishReceipt, JarvisEventRule, JarvisEventRuleAction, JarvisEventSeverity,
} from '../contracts/eventBus.js'
export type {
  ServerOpsAlertThresholds, ServerOpsAllowlistConfig, ServerOpsContainerEntry, ServerOpsDiskEntry,
  ServerOpsHealthSnapshot, ServerOpsNode, ServerOpsNodeStatus, ServerOpsToolName,
} from '../contracts/serverOpsNode.js'
export type {
  JarvisApprovalItem, JarvisChatMessageDto, JarvisChatStreamRequest, JarvisDeviceSummary,
  JarvisSessionSummary, JarvisWebServicePorts,
} from '../contracts/jarvisWeb.js'
export {
  SEVERITY_RANK, computeNextRecurringSchedule, matchesEventRule, shouldDeferForQuietHours,
  validateJarvisEventInput, type QuietHours,
} from '../modules/events/domain/eventPolicy.js'
export { createJarvisEventBus, type JarvisEventBusOptions } from '../modules/events/infrastructure/jarvisEventBus.js'
export {
  createProactiveScheduler, type CommitmentDispatchOutcome, type ProactiveScheduler,
  type ProactiveSchedulerOptions, type ProactiveSchedulerTickReport,
} from '../modules/events/infrastructure/proactiveScheduler.js'
export {
  clampJournalLines, evaluateServerHealthAlerts, parseDfPosixOutput, parseDockerPsOutput,
  validateContainerName, validateUnitName,
} from '../modules/devices/domain/serverOpsPolicy.js'
export { attachWsSocketToGateway, createWsDeviceClientTransport } from '../modules/devices/infrastructure/wsDeviceTransport.js'

// Phase 4 Omni-Device Jarvis Ecosystem: PC Desktop Policy, Full-Duplex Voice, Smart Home Bridge & Mobile Companion
export type {
  PcDesktopAllowedCommand, PcDesktopAllowlistConfig, PcDesktopFileEntry, PcDesktopNode,
  PcDesktopNodeStatus, PcDesktopPlatform, PcDesktopScreenCapture, PcDesktopToolName, PcDesktopWindowInfo,
} from '../contracts/pcDesktopNode.js'
export type {
  AsrTranscriptChunk, StreamingAsrProvider, StreamingTtsProvider, TtsAudioChunk, VoiceAudioFormat,
  VoiceAudioFrame, VoiceSessionController, VoiceSessionEvent, VoiceSessionState, VoiceTurnConfig, VoiceTurnInput,
} from '../contracts/voiceSession.js'
export type {
  SmartHomeAdapter, SmartHomeBridgeNode, SmartHomeBridgeStatus, SmartHomeDomain, SmartHomeEntity,
  SmartHomeRiskAssessment, SmartHomeSensorRule, SmartHomeServiceCall, SmartHomeServiceResult, SmartHomeToolName,
} from '../contracts/smartHomeNode.js'
export type {
  GeofenceTransition, GeofenceZone, MobileCalendarEvent, MobileCompanionNode, MobileCompanionNodeStatus,
  MobileCompanionToolName, MobileDeviceSnapshot, MobileLocationSample, MobilePlatform, MobilePushChannelKind,
  MobilePushDeliveryReceipt, MobilePushPayload, MobilePushProvider,
} from '../contracts/mobileCompanion.js'
export {
  PC_DESKTOP_TOOL_RISK, clampPcDirEntries, clampPcFileBytes, isPathWithinCanonicalRoots,
  resolveAllowedCommand, validateAppLaunchName,
} from '../modules/devices/domain/pcDesktopPolicy.js'
export {
  DEFAULT_WAKE_WORDS, createSentenceSpeechChunker, detectWakeWord, estimatePcm16RmsEnergy,
  sanitizeTextForSpeech, validateVoiceAudioFrame,
} from '../modules/voice/domain/voiceTurnPolicy.js'
export { createVoiceSessionController, type VoiceSessionControllerOptions } from '../modules/voice/infrastructure/voiceSessionController.js'
export { createOpenAiVoiceProviders, type OpenAiVoiceProviderOptions } from '../modules/voice/infrastructure/openaiVoiceProviders.js'
export {
  assessSmartHomeActionRisk, evaluateSmartHomeSensorRules, validateEntityId,
  validateServiceIdentifier, validateSmartHomeServiceCall,
} from '../modules/smarthome/domain/smartHomePolicy.js'
export { createHomeAssistantAdapter, type HomeAssistantAdapterOptions } from '../modules/smarthome/infrastructure/homeAssistantAdapter.js'
export { createSmartHomeBridgeNode, type SmartHomeBridgeNodeOptions } from '../modules/smarthome/infrastructure/smartHomeBridgeNode.js'
export {
  buildGeofenceEventInput, evaluateGeofenceTransitions, haversineDistanceMeters,
  validateGeofenceZone, validateLocationSample, validateMobilePushPayload,
} from '../modules/mobile/domain/mobilePolicy.js'
export {
  createMobileCompanionNode, createMobileGeofenceTracker,
  type MobileCompanionAdapters, type MobileCompanionNodeOptions,
} from '../modules/mobile/infrastructure/mobileCompanionNode.js'
export {
  createMobilePushRouter, createWebhookPushProvider,
  type MobilePushRouter, type MobilePushRouterOptions,
} from '../modules/mobile/infrastructure/mobilePushRouter.js'

// Phase 5 Jarvis Live Operations: Built-in Core Tools, Owner Proactive Bridge & Live Settings Contracts
export type {
  JarvisLiveStreamEvent, JarvisOwnerBridgeDeliveryReport, JarvisPersonaExtensionSettings,
  JarvisPushChannelSettings, JarvisQuietHoursSettings, JarvisSettingsData, JarvisSettingsSnapshot,
  JarvisSettingsStore, JarvisVoiceSettings,
} from '../contracts/jarvisSettings.js'
export { createJarvisBuiltinTools, type JarvisBuiltinToolsOptions } from '../modules/kernel/infrastructure/jarvisBuiltinTools.js'
export { createJarvisOwnerBridge, type JarvisOwnerBridge, type JarvisOwnerBridgeOptions } from '../modules/events/infrastructure/jarvisOwnerBridge.js'

// Phase 6B Persistent Device Registry, Controlled OTA Updates & Dual-Role Cross-Device Orchestration
export type {
  CrossDeviceOrchestratorPort, CrossDeviceTaskRecord, CrossDeviceTaskStatus, CrossDeviceTaskStore,
  CrossDeviceTaskSubmitInput, DeviceOtaServicePort, DeviceOtaTriggerRequest, DeviceOtaTriggerResult,
  DeviceRegistryStore, DeviceUpdateRecord, DeviceUpdateStatus, DeviceUpdateStore, NodeReleaseManifest,
  PersistedDeviceRecord,
} from '../contracts/deviceOta.js'
export { createDeviceOtaService, type DeviceOtaServiceOptions } from '../modules/devices/infrastructure/deviceOtaService.js'
export { createCrossDeviceOrchestrator, type CrossDeviceOrchestratorOptions } from '../modules/devices/infrastructure/crossDeviceOrchestrator.js'
export { loadDeviceCredential, saveDeviceCredential } from '../modules/devices/infrastructure/deviceCredentialFile.js'

// Phase 7 QQ Channel Full Migration to AgentKernel & Legacy Persona Retirement
export type {
  QqApprovalCommand, QqGroupExtensionPolicy, QqGroupParticipationMode, QqIncomingTurnInput,
  QqKernelRouteOutcome, QqKernelRouterPort, QqKernelRouterStats, QqKernelSettings, QqParticipationDecision,
} from '../contracts/qqKernelChannel.js'
export {
  DEFAULT_QQ_KERNEL_SETTINGS, evaluateQqParticipation, isHostAdminCommand, parseQqApprovalCommand, resolveGroupPolicy,
} from '../modules/qqChannel/domain/qqParticipationPolicy.js'
export { createQqAgentKernelRouter, type QqAgentKernelRouterOptions } from '../modules/qqChannel/infrastructure/qqAgentKernelRouter.js'
export { createLightweightParticipationPreCheck } from '../modules/qqChannel/infrastructure/qqParticipationPreCheck.js'
export {
  categorizeLegacyQqTool, createQqExtensionRegistryFromLegacyTools, resolveQqExtensionScopePolicy,
} from '../modules/extensions/infrastructure/qqExtensionBridge.js'
export {
  isLegacyAutonomousOutreachAllowed, resolveLegacySimulationPolicy, type LegacySimulationJobFlags,
} from '../modules/simulation/domain/legacySimulationRetirement.js'
export {
  RETIRED_LEGACY_PERSONA_BEHAVIORS, evaluateLegacyConversationBypass,
} from '../modules/conversation/domain/legacyPersonaRetirement.js'

// Phase 8 True-Butler Brain: Auto Memory Consolidation, Vector Hybrid Recall, Restrained Briefings & MCP Ecosystem
export type {
  ButlerBriefingKind, ButlerBriefingReport, ButlerBriefingServicePort, ButlerBriefingSettings, ButlerBriefingStats,
  ButlerConsolidationRunResult, ButlerMemoryConsolidationSettings, ButlerMemoryConsolidatorPort,
  JarvisMcpServerSetting, JarvisMemoryDto, McpKernelBridgePort, McpKernelServerStatus,
  UnifiedEmbeddingPort, UnifiedEmbeddingResult,
} from '../contracts/butlerBrain.js'
export {
  createButlerMemoryConsolidator, type ButlerMemoryConsolidatorOptions,
} from '../modules/memory/infrastructure/butlerMemoryConsolidator.js'
export {
  createButlerBriefingService, type ButlerBriefingServiceOptions,
} from '../modules/events/infrastructure/butlerBriefingService.js'
export {
  buildKernelPersonaSystemPrompt, formatKernelGroupUserMessage, resolveOwnerAccountId,
  type KernelPersonaPromptInput,
} from '../modules/persona/domain/kernelPersonaPrompt.js'

// Living Presence, Soul, Voice & Living Memory v2
export type {
  LivingMemoryStore, OpenLoopCreateInput, OpenLoopRecord, OpenLoopStatus,
  ShilohJournalEntry, ShilohJournalSaveInput, VibeFeedbackSample, VibeFeedbackSaveInput, VibeScopeKind,
} from '../contracts/livingMemory.js'
export type { CompanionFocusState } from '../contracts/deviceGateway.js'
export {
  createGroupFloorTracker, detectAmbientGroupSignal, detectExplicitOtherTarget,
  evaluateActiveFloorCandidate, shouldQuoteGroupReply,
} from '../modules/qqChannel/domain/qqGroupFloor.js'
export {
  looksFormalOrStructuredReply, planQqReplyDelivery, resolveQqEmojiReactionId, softenQqMarkdown,
} from '../modules/qqChannel/domain/qqReplyFormatter.js'
export {
  createQqMicroInteractionPolicy, isShortWakeSetupMessage,
} from '../modules/qqChannel/domain/qqMicroInteractionPolicy.js'
export {
  createGroupHighlightDetector, isGroupHypeReaction,
} from '../modules/qqChannel/domain/groupHighlightDetector.js'
export { parseNaturalQqApproval } from '../modules/qqChannel/domain/qqParticipationPolicy.js'
export {
  createQqMessageCoalescer, mergeQqIncomingBatch,
} from '../modules/qqChannel/infrastructure/qqMessageCoalescer.js'
export {
  EXTENDED_MOOD_TAGS, MOOD_TAG_PROMPT_HINT, createStreamingMoodTagFilter,
  extractMoodTags, isExtendedMoodTag, mapMoodTagToAxesDelta,
} from '../modules/persona/domain/moodTagParser.js'
export { createPersonaVoiceRenderer } from '../modules/persona/infrastructure/personaVoiceRenderer.js'
export { buildSpeakerCard } from '../modules/memory/domain/speakerCard.js'
export { createShilohJournalService } from '../modules/memory/infrastructure/shilohJournalService.js'
