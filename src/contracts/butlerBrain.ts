/**
 * Phase 8 True-Butler Brain, Vector Hybrid Memory, Restrained Briefings & MCP Kernel Ecosystem contracts.
 *
 * All contracts remain strictly platform-neutral, preserve owner/public trust-domain boundaries,
 * and never persist plaintext credentials (secrets are always referenced via env variable names).
 */
import type { ActionRiskTier, LongTermMemoryKind, MemoryEpistemic, MemoryLifecycleStatus, TrustDomain, UnifiedScopeKey } from './unifiedStorage.js'
import type { KernelToolDefinition } from './agentKernel.js'

export interface UnifiedEmbeddingResult {
  readonly vector: readonly number[]
  readonly model: string
}

export interface UnifiedEmbeddingPort {
  readonly configured: boolean
  readonly model?: string
  embed(text: string, options?: { readonly signal?: AbortSignal }): Promise<UnifiedEmbeddingResult | null>
  embedBatch?(
    texts: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly (UnifiedEmbeddingResult | null)[]>
}

export interface ButlerMemoryConsolidationSettings {
  readonly enabled: boolean
  /** Minimum inactivity gap before automatic idle consolidation considers a session. */
  readonly idleThresholdMs: number
  /** Minimum new un-summarized messages required before running a consolidation pass. */
  readonly minMessagesToConsolidate: number
  /** Upper bound on messages processed per consolidation pass. */
  readonly maxMessagesPerPass: number
  /** Extract structured long-term facts/preferences/episodes into Layer 2 memory. */
  readonly extractFacts: boolean
  /** Compact working messages into Layer 1 rolling `activeSummary`. */
  readonly updateRollingSummary: boolean
  /** Generate embeddings for newly written long-term memories when an embedding port is configured. */
  readonly embedNewMemories: boolean
}

export interface ButlerBriefingSettings {
  readonly enabled: boolean
  readonly morningEnabled: boolean
  /** Local hour [0..23] in Owner timezone for the daily morning briefing. */
  readonly morningHour: number
  readonly eveningEnabled: boolean
  /** Local hour [0..23] in Owner timezone for the daily evening recap. */
  readonly eveningHour: number
  readonly includeDevices: boolean
  readonly includeCommitments: boolean
  readonly includeTasks: boolean
  readonly respectQuietHours: boolean
}

export interface JarvisMcpServerSetting {
  readonly name: string
  readonly enabled: boolean
  readonly transport: 'http' | 'sse' | 'stdio'
  readonly baseUrl?: string
  readonly authHeaderName?: string
  /** Name of the environment variable holding the auth header value (never a raw token). */
  readonly authTokenEnv?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  /** Host environment variable names to forward into a stdio MCP server (never raw values). */
  readonly envNames?: readonly string[]
  readonly trustDomain: TrustDomain
  readonly defaultRiskTier: ActionRiskTier
  readonly includeTools?: readonly string[]
  readonly excludeTools?: readonly string[]
}

export interface ButlerConsolidationRunResult {
  readonly scopeKey: string
  readonly processedMessages: number
  readonly summaryUpdated: boolean
  readonly newSummaryLength: number
  readonly extractedMemories: number
  readonly embeddedMemories: number
  readonly skippedReason?: string
}

export interface JarvisMemoryConsolidationResponse {
  readonly ok: true
  readonly results: readonly ButlerConsolidationRunResult[]
}

export interface ButlerMemoryConsolidatorPort {
  consolidateScope(
    scope: UnifiedScopeKey,
    options?: { readonly force?: boolean; readonly now?: number; readonly signal?: AbortSignal },
  ): Promise<ButlerConsolidationRunResult>
  consolidateIdleSessions(
    options?: { readonly now?: number; readonly signal?: AbortSignal },
  ): Promise<readonly ButlerConsolidationRunResult[]>
  start(): void
  stop(): void
}

export type ButlerBriefingKind = 'morning' | 'evening' | 'manual'

export interface ButlerBriefingStats {
  readonly upcomingCommitments: number
  readonly pendingApprovals: number
  readonly onlineDevices: number
  readonly offlineDevices: number
  readonly recentTasks: number
}

export interface ButlerBriefingReport {
  readonly kind: ButlerBriefingKind
  readonly generatedAt: number
  readonly title: string
  readonly content: string
  readonly delivered: boolean
  readonly suppressedByQuietHours: boolean
  readonly stats: ButlerBriefingStats
}

export interface ButlerBriefingServicePort {
  generateBriefing(
    kind: ButlerBriefingKind,
    options?: { readonly deliver?: boolean; readonly force?: boolean; readonly now?: number; readonly signal?: AbortSignal },
  ): Promise<ButlerBriefingReport>
  tick(options?: { readonly now?: number; readonly signal?: AbortSignal }): Promise<ButlerBriefingReport | null>
  getLastReport(): ButlerBriefingReport | null
  start(): void
  stop(): void
}

export interface McpKernelServerStatus {
  readonly name: string
  readonly source: 'host' | 'settings'
  readonly enabled: boolean
  readonly state: 'ready' | 'connecting' | 'retrying' | 'unavailable' | 'disabled'
  readonly trustDomain: TrustDomain
  readonly defaultRiskTier: ActionRiskTier
  readonly toolCount: number
  readonly toolNames: readonly string[]
  readonly lastProbedAt?: number
  readonly errorMessage?: string
}

export interface McpKernelBridgePort {
  listServers(): readonly McpKernelServerStatus[]
  resolveKernelTools(scope: UnifiedScopeKey): readonly KernelToolDefinition[]
  probeServer(name: string, options?: { readonly signal?: AbortSignal }): Promise<McpKernelServerStatus | null>
  syncSettingsServers(servers: readonly JarvisMcpServerSetting[]): Promise<void>
  close(): Promise<void>
}

export interface JarvisMemoryDto {
  readonly id: string
  readonly scopeKey: string
  readonly trustDomain: TrustDomain
  readonly scopeKind: UnifiedScopeKey['scopeKind']
  readonly scopeId: string
  readonly sourceScopeKey?: string
  readonly kind: LongTermMemoryKind
  readonly subjectId: string | null
  readonly content: string
  readonly epistemic: MemoryEpistemic
  readonly portable: boolean
  readonly status: MemoryLifecycleStatus
  readonly confidence: number
  readonly importance: number
  readonly tags: readonly string[]
  readonly hasEmbedding: boolean
  readonly embeddingModel: string | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly lastAccessedAt: number | null
  readonly expiresAt: number | null
  readonly version: number
}

export type JarvisMemoryScopeDto = Pick<JarvisMemoryDto, 'scopeKey' | 'trustDomain' | 'scopeKind' | 'scopeId' | 'portable'>
