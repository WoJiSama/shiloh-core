/**
 * Platform-neutral, SQL-dialect-portable 3-layer unified storage contracts.
 *
 * Designed for embedded SQLite (`node:sqlite`) today and clean adapter swap
 * to PostgreSQL (`pgvector` / `JSONB`) or MySQL tomorrow:
 * - Layer 1: WorkingMemoryStore (cross-device session stream + rolling summary)
 * - Layer 2: LongTermMemoryStore (facts, knowledge, episodes, semantic hybrid RAG,
 *            bounded lifecycle retention, and scene-scoped right-to-be-forgotten tombstones)
 * - Layer 3: UnifiedCommitmentStore (reminders, delegated notes, deferred & recurring tasks
 *            across owner/private/group/channel/device scopes with two-phase lease + unknown safety
 *            and L0/L1/L2 action risk tiers)
 */

import type { EventDeliveryStore } from './eventDelivery.js'
import type { LivingMemoryStore } from './livingMemory.js'

import type { TrustDomain, UnifiedScopeKind, SqlDialect, UnifiedScopeKey } from './unifiedScope.js'
export type { TrustDomain, UnifiedScopeKind, SqlDialect, UnifiedScopeKey } from './unifiedScope.js'

export type WorkingMessageRole = 'user' | 'assistant' | 'system' | 'tool'

export interface WorkingSessionRecord {
  readonly scopeKey: string
  readonly scope: UnifiedScopeKey
  readonly activeSummary: string
  readonly summaryThroughSeq: number
  readonly lastSeq: number
  readonly metadataJson: string
  readonly version: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface WorkingWebSessionRecord extends WorkingSessionRecord {
  readonly webSessionId?: string
  readonly firstUserText: string
  readonly previewText: string
}

export interface WorkingMessageInput {
  readonly id?: string
  readonly scope: UnifiedScopeKey
  readonly senderId: string
  readonly senderName: string
  readonly role: WorkingMessageRole
  readonly text: string
  readonly attachmentsJson?: string
  readonly platformMessageId?: string
  readonly replyToMessageId?: string
  readonly createdAt: number
  readonly expiresAt?: number
}

export interface WorkingMessageRecord {
  readonly id: string
  readonly scopeKey: string
  readonly scope: UnifiedScopeKey
  readonly seq: number
  readonly senderId: string
  readonly senderName: string
  readonly role: WorkingMessageRole
  readonly text: string
  readonly attachmentsJson: string | null
  readonly platformMessageId: string | null
  readonly replyToMessageId: string | null
  readonly createdAt: number
  readonly recalledAt: number | null
  readonly expiresAt: number | null
}

export interface WorkingMemoryStore {
  appendMessage(input: WorkingMessageInput): Promise<{ record: WorkingMessageRecord; inserted: boolean }>
  markRecalled(scope: UnifiedScopeKey, platformMessageId: string, recalledAt: number): Promise<boolean>
  listRecentMessages(scope: UnifiedScopeKey, options?: {
    limit?: number
    beforeSeq?: number
    afterSeq?: number
    roles?: readonly WorkingMessageRole[]
    includeRecalled?: boolean
    now?: number
  }): Promise<WorkingMessageRecord[]>
  getSession(scope: UnifiedScopeKey): Promise<WorkingSessionRecord | null>
  listSessions?(filter: {
    readonly trustDomain: TrustDomain
    readonly agentId: string
    readonly scopeKind?: UnifiedScopeKind
    readonly ownerUserId?: string
    readonly limit?: number
    readonly after?: { readonly updatedAt: number; readonly scopeKey: string }
  }): Promise<WorkingSessionRecord[]>
  listWebSessions?(filter: {
    readonly agentId: string
    readonly ownerUserId?: string
    readonly limit: number
    readonly now: number
    readonly query?: string
    readonly after?: { readonly updatedAt: number; readonly scopeId: string }
    readonly scopeId?: string
    readonly boundScopes?: ReadonlyMap<string, { scope: UnifiedScopeKey; title?: string; createdAt: number }>
  }): Promise<WorkingWebSessionRecord[]>
  renameWebSession?(scope: UnifiedScopeKey, title: string): Promise<boolean>
  updateMessageAttachments?(scope: UnifiedScopeKey, id: string, attachmentsJson: string, ifAttachmentsJson?: string | null): Promise<void>
  listWebMessageChanges?(scope: UnifiedScopeKey, options: {
    readonly afterRevision: number
    readonly throughRevision: number
    readonly now: number
    readonly limit: number
  }): Promise<readonly { record: WorkingMessageRecord; revision: number }[]>
  saveSummary(input: {
    readonly scope: UnifiedScopeKey
    readonly activeSummary: string
    readonly summaryThroughSeq: number
    readonly expectedVersion: number
    readonly expectedDeletionGeneration?: number
    readonly metadataJson?: string
    readonly now: number
  }): Promise<{ ok: true; session: WorkingSessionRecord } | { ok: false; reason: 'version_conflict' }>
  pruneExpired(now: number): Promise<{ deletedMessages: number }>
  purgeScope(scope: UnifiedScopeKey): Promise<{ deletedMessages: number; deletedSessions: number }>
  purgeSubject(agentId: string, senderId: string, scope?: UnifiedScopeKey): Promise<{ deletedMessages: number }>
}

export interface QqMessageProcessingRecord {
  readonly state: 'processing' | 'no_reply' | 'sent' | 'failed' | 'unknown'
  readonly messageId?: string
}

/** Only message references survive completion. Replies remain subject to working-memory visibility. */
export type OwnerTurnClaim =
  | { readonly state: 'claimed' | 'conflict' | 'unavailable' | 'unknown' | 'processing' | 'retryable' }
  | { readonly state: 'completed'; readonly replyText: string; readonly approvalIds: readonly string[] }

export interface OwnerTurnRequestStore {
  claim(input: {
    readonly key: string
    readonly digest: string
    readonly scope: UnifiedScopeKey
    readonly senderId: string
    readonly clientTurnId?: string
    readonly platformMessageId?: string
    readonly allowRetry: boolean
    readonly now: number
  }): OwnerTurnClaim
  finish(input: {
    readonly key: string
    readonly state: 'completed' | 'retryable' | 'unknown'
    readonly userId?: string
    readonly assistantId?: string
    readonly approvalIds?: readonly string[]
    readonly now: number
  }): void
}

export interface QqMessageProcessingStore {
  configureLegacyOwner(candidate: { readonly accountId: string; readonly agentId: string } | null): void
  isLegacyOwner(accountId: string, agentId: string): boolean
  claim(input: {
    readonly key: string
    readonly scope: UnifiedScopeKey
    readonly platformMessageId: string
    readonly legacyScope?: boolean
    readonly now: number
  }): QqMessageProcessingRecord | null
  finish(input: {
    readonly key: string
    readonly state: Exclude<QqMessageProcessingRecord['state'], 'processing'>
    readonly messageId?: string
    readonly now: number
    readonly assistant?: WorkingMessageInput
    readonly cooldown?: { readonly scope: UnifiedScopeKey; readonly accountId: string }
  }): void
  lastReplyAt(scope: UnifiedScopeKey, accountId: string): number | undefined
  noteReply(scope: UnifiedScopeKey, accountId: string, now: number): void
}

export type LongTermMemoryKind =
  | 'person_fact'
  | 'preference'
  | 'relationship'
  | 'episode'
  | 'knowledge'
  | 'self_note'
  | 'cognition_node'
  | 'semantic_chunk'

export type MemoryEpistemic = 'reported' | 'observed' | 'inferred' | 'confirmed'
export type MemoryLifecycleStatus = 'active' | 'superseded' | 'archived' | 'redacted'

export interface MemoryProvenance {
  readonly sourceScopeKey: string
  readonly authorId?: string
  readonly messageId?: string
  readonly receiptId?: string
  readonly excerpt?: string
  readonly occurredAt: number
}

export interface LongTermMemoryInput {
  /** Resolve a duplicate transactionally before inserting a new memory. */
  readonly deduplicate?: 'refresh' | 'keep'
  readonly expectedVersion?: number
  readonly id?: string
  readonly scope: UnifiedScopeKey
  readonly kind: LongTermMemoryKind
  readonly subjectId?: string
  readonly content: string
  readonly epistemic: MemoryEpistemic
  /** Snapshot obtained before asynchronous extraction. */
  readonly expectedDeletionGeneration?: number
  readonly portable?: boolean
  readonly confidence?: number
  readonly importance?: number
  readonly provenance: MemoryProvenance
  readonly supersedesId?: string
  /** When set, superseding requires this version of an active entry in the same scope. */
  readonly expectedSupersededVersion?: number
  readonly tags?: readonly string[]
  readonly embedding?: readonly number[]
  readonly embeddingModel?: string
  readonly now: number
  readonly expiresAt?: number
}

export interface LongTermMemoryEntry {
  readonly id: string
  readonly scopeKey: string
  readonly scope: UnifiedScopeKey
  readonly kind: LongTermMemoryKind
  readonly subjectId: string | null
  readonly content: string
  readonly epistemic: MemoryEpistemic
  readonly portable: boolean
  readonly status: MemoryLifecycleStatus
  readonly confidence: number
  readonly importance: number
  readonly provenance: MemoryProvenance
  readonly supersedesId: string | null
  readonly tags: readonly string[]
  readonly embedding: readonly number[] | null
  readonly embeddingModel: string | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly lastAccessedAt: number | null
  readonly expiresAt: number | null
  readonly version: number
}

export interface MemoryRedactionRule {
  readonly agentId: string
  readonly subjectId: string
  /** null means a global opt-out / erasure rule across all scopes for this subject under agentId. */
  readonly scopeKey: string | null
  readonly disabled: boolean
  readonly erasedBeforeAt: number
  readonly updatedAt: number
}

export interface HybridSearchQuery {
  readonly viewerScope: UnifiedScopeKey
  readonly entryId?: string
  readonly statuses?: readonly MemoryLifecycleStatus[]
  readonly offset?: number
  readonly queryText: string
  readonly queryEmbedding?: readonly number[]
  readonly embeddingModel?: string
  /** Positive values set an inclusive cutoff for vector matches. */
  readonly minVectorSimilarity?: number
  readonly kinds?: readonly LongTermMemoryKind[]
  readonly subjectId?: string
  readonly includePortableCrossScope?: boolean
  readonly exactScopeOnly?: boolean
  readonly entryTrustDomain?: TrustDomain
  readonly entryScopeKind?: UnifiedScopeKind
  /** Owner management view across scopes belonging to the same signed-in owner. */
  readonly ownerWide?: boolean
  readonly includeExpiredHistory?: boolean
  readonly limit?: number
  readonly now?: number
  /** Access timestamps are updated by default when now is supplied. */
  readonly touchAccess?: boolean
}

export interface HybridSearchHit {
  readonly entry: LongTermMemoryEntry
  readonly bm25Score: number
  readonly vectorScore: number
  readonly rrfScore: number
}

export interface MemoryRetentionPolicy {
  readonly maxActiveEntriesPerScope: number
  readonly archiveAfterMs: number
  readonly purgeArchivedAfterMs: number
}

export interface LongTermMemoryListFilter {
  readonly viewerScope: UnifiedScopeKey
  readonly kinds?: readonly LongTermMemoryKind[]
  readonly subjectId?: string
  readonly statuses?: readonly MemoryLifecycleStatus[]
  readonly includePortableCrossScope?: boolean
  readonly exactScopeOnly?: boolean
  readonly entryTrustDomain?: TrustDomain
  readonly entryScopeKind?: UnifiedScopeKind
  /** Owner management view across scopes belonging to the same signed-in owner. */
  readonly ownerWide?: boolean
  readonly includeExpiredHistory?: boolean
  readonly includeEmbeddings?: boolean
  readonly limit?: number
  readonly now?: number
  readonly entryId?: string
  readonly offset?: number
  readonly missingEmbedding?: boolean
}

export interface MemoryResultPage<T> {
  readonly items: T[]
  readonly total: number
}

export interface LongTermMemoryStore {
  getDeletionGeneration?(agentId: string): Promise<number>
  upsertEntry(input: LongTermMemoryInput): Promise<LongTermMemoryEntry>
  findExactEntry?(input: Pick<LongTermMemoryInput, 'scope' | 'kind' | 'subjectId' | 'content' | 'now'>): Promise<LongTermMemoryEntry | null>
  getEntry(id: string): Promise<LongTermMemoryEntry | null>
  listEntries(filter: LongTermMemoryListFilter): Promise<LongTermMemoryEntry[]>
  getHealth?(filter: LongTermMemoryListFilter): Promise<{ active: number; missingEmbeddings: number; peakScopeEntries: number }>
  listEntriesPage?(filter: LongTermMemoryListFilter): Promise<MemoryResultPage<LongTermMemoryEntry>>
  hybridSearchPage?(query: HybridSearchQuery): Promise<MemoryResultPage<HybridSearchHit>>
  setEntryStatus?(id: string, options: {
    readonly scope: UnifiedScopeKey
    readonly expectedVersion: number
    readonly expectedDeletionGeneration?: number
    readonly status: 'active' | 'archived'
    readonly now: number
  }): Promise<LongTermMemoryEntry | null>
  hybridSearch(query: HybridSearchQuery): Promise<HybridSearchHit[]>
  recordRedaction(rule: Omit<MemoryRedactionRule, 'updatedAt'> & { readonly updatedAt: number }): Promise<MemoryRedactionRule>
  getRedactions(agentId: string, subjectId?: string): Promise<MemoryRedactionRule[]>
  applyRetention(scope: UnifiedScopeKey, policy: MemoryRetentionPolicy, now: number): Promise<{ archived: number; purged: number }>
  purgeSubject(agentId: string, subjectId: string, scope?: UnifiedScopeKey, now?: number): Promise<{ redactedEntries: number }>
  redactEntry?(id: string, options: { readonly agentId: string; readonly now?: number; readonly expectedVersion?: number }): Promise<boolean>
  /** Adds a missing vector to the reviewed version without changing the memory content or lineage. */
  addEntryEmbedding?(id: string, options: {
    readonly agentId: string
    readonly expectedDeletionGeneration?: number
    readonly expectedVersion: number
    readonly embedding: readonly number[]
    readonly embeddingModel: string
    readonly now: number
  }): Promise<boolean>
}

export type ActionRiskTier = 'L0_READ' | 'L1_SAFE_WRITE' | 'L2_CONFIRM_REQUIRED'
export type CommitmentKind = 'reminder' | 'delegated_note' | 'deferred_action' | 'recurring_task'
export type CommitmentExecutionClass = 'reminder' | 'approval_deferred_action' | 'event_deferred_action' | 'device_deferred_action' | 'unclassified'
export type CommitmentWorker = 'scheduler' | 'event' | 'device'
export type UnifiedCommitmentStatus =
  | 'pending'
  | 'awaiting_approval'
  | 'claimed'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'unknown'
  | 'cancelled'

export interface CommitmentCreateInput {
  /** Reserved for trusted platform authorization. */
  readonly platformDispatch?: boolean
  readonly executionClass?: CommitmentExecutionClass
  readonly id?: string
  readonly agentId: string
  readonly trustDomain: TrustDomain
  readonly target: UnifiedScopeKey
  readonly createdBy: string
  readonly kind: CommitmentKind
  readonly riskTier: ActionRiskTier
  readonly title: string
  readonly payloadJson: string
  readonly idempotencyKey?: string
  readonly scheduleAt: number
  readonly cronExpr?: string
  readonly maxAttempts?: number
  readonly now: number
}

export interface CommitmentRecord {
  readonly platformDispatch?: boolean
  readonly imported?: boolean
  /** Original due time for the current occurrence. Retries only move scheduleAt. */
  readonly occurrenceAt?: number
  readonly executionClass: CommitmentExecutionClass
  readonly id: string
  readonly agentId: string
  readonly trustDomain: TrustDomain
  readonly targetScopeKey: string
  readonly target: UnifiedScopeKey
  readonly createdBy: string
  readonly kind: CommitmentKind
  readonly riskTier: ActionRiskTier
  readonly title: string
  readonly payloadJson: string
  readonly idempotencyKey: string | null
  readonly scheduleAt: number
  readonly cronExpr: string | null
  readonly status: UnifiedCommitmentStatus
  readonly leaseOwner: string | null
  readonly leaseUntil: number | null
  readonly preDispatchProofSha256: string | null
  readonly resultJson: string | null
  readonly failureReason: string | null
  readonly attempts: number
  readonly maxAttempts: number
  readonly version: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface CommitmentExecutionSummary {
  readonly completed: number
  readonly failed: number
  readonly unknown: number
  readonly pendingApprovals: number
  readonly failures: readonly Pick<CommitmentRecord, 'title' | 'status' | 'failureReason'>[]
}

export interface UnifiedCommitmentStore {
  create(input: CommitmentCreateInput): Promise<{ record: CommitmentRecord; created: boolean }>
  get(id: string): Promise<CommitmentRecord | null>
  list(filter?: {
    readonly agentId?: string
    readonly target?: UnifiedScopeKey
    readonly createdBy?: string
    readonly statuses?: readonly UnifiedCommitmentStatus[]
    readonly limit?: number
  }): Promise<CommitmentRecord[]>
  /** Inclusive outcome window. Pending approvals are counted regardless of age. */
  summarizeExecutions?(agentId: string, since: number, through: number, sampleLimit: number): Promise<CommitmentExecutionSummary>
  /**
   * Atomically claims due `pending` commitments (never `awaiting_approval` or `unknown`).
   * Increments `attempts` and sets `leaseOwner` / `leaseUntil`.
   */
  claimDue(input: {
    /** Omitted only by legacy reminder workers. L2 kernel approvals require approveAndClaim. */
    readonly worker?: CommitmentWorker
    readonly id?: string
    readonly now: number
    readonly leaseOwner: string
    readonly leaseDurationMs: number
    readonly limit?: number
    readonly agentId?: string
    readonly additionalOwnerReminderAgentIds?: readonly string[]
    readonly platformOwnerUserId?: string
  }): Promise<CommitmentRecord[]>
  renewLease(id: string, leaseOwner: string, leaseUntil: number, now: number): Promise<boolean>
  /** Transitions `claimed` -> `executing` and persists pre-dispatch SHA-256 proof BEFORE side effects. */
  beginExecution(input: {
    readonly id: string
    readonly leaseOwner: string
    readonly preDispatchProofSha256: string
    readonly now: number
  }): Promise<CommitmentRecord | null>
  complete(input: {
    readonly id: string
    readonly leaseOwner: string
    readonly resultJson?: string
    readonly nextScheduleAt?: number
    readonly now: number
  }): Promise<CommitmentRecord | null>
  fail(input: {
    readonly id: string
    readonly leaseOwner: string
    readonly reason: string
    readonly retryAt?: number
    readonly resultJson?: string
    /** Quiet hours defer the same occurrence without counting an attempt. */
    readonly defer?: boolean
    readonly now: number
  }): Promise<CommitmentRecord | null>
  markUnknown(input: {
    readonly id: string
    readonly leaseOwner?: string
    readonly reason: string
    readonly resultJson?: string
    readonly now: number
  }): Promise<CommitmentRecord | null>
  /**
   * Reaps expired leases:
   * - Expired `claimed` (side effect never started) -> returned to `pending`.
   * - Expired `executing` (side effect outcome uncertain) -> transitioned to `unknown` (NEVER auto-replayed).
   */
  reapExpiredLeases(now: number, platform?: { readonly agentId: string; readonly ownerUserId: string }): Promise<{ requeued: number; markedUnknown: number }>
  approveAndClaim(input: {
    readonly id: string
    readonly agentId: string
    readonly expectedVersion: number
    readonly leaseOwner: string
    readonly leaseDurationMs: number
    readonly now: number
  }): Promise<CommitmentRecord | null>
  /** Trusted host only. Requires an independent receipt or human verification and a version fence. */
  reconcile(input: {
    readonly id: string
    readonly expectedVersion: number
    readonly actorId: string
    readonly source: 'manual' | 'receipt'
    readonly evidenceSha256: string
    readonly outcome: 'completed' | 'failed'
    readonly now: number
  }): Promise<CommitmentRecord | null>
  approve(id: string, now: number): Promise<CommitmentRecord | null>
  reject(id: string, reason: string, now: number): Promise<CommitmentRecord | null>
  cancel(id: string, reason: string, now: number, expectedVersion?: number): Promise<CommitmentRecord | null>
  retryFailedReminder?(input: {
    readonly id: string
    readonly expectedVersion: number
    readonly now: number
    readonly requirePlatformDispatch?: boolean
  }): Promise<CommitmentRecord | null>
  cleanupTerminal?(now: number, limit?: number): Promise<number>
  purgeSubject(agentId: string, createdBy: string, target?: UnifiedScopeKey, now?: number): Promise<{ cancelled: number }>
}

export interface UnifiedStorageHealth {
  readonly ok: boolean
  readonly dialect: SqlDialect
  readonly schemaVersion: number
  readonly workingMessages: number
  readonly longTermActiveEntries: number
  readonly pendingCommitments: number
  readonly unknownCommitments: number
}

export interface SubjectRedactionResult {
  readonly longTermRedacted: number
  readonly openLoopsDeleted: number
  readonly workingPurged: number
  readonly commitmentsCancelled: number
}

export interface DeviceTaskLease {
  readonly parentTaskId?: string
  readonly executionSubject?: string
  readonly workspaceId?: string
  readonly leaseGeneration?: number
  readonly id: string
  readonly scope: UnifiedScopeKey
  readonly ownerUserId: string
  readonly taskId?: string
  readonly deviceId: string
  readonly workingDir: string
  readonly allowedToolKinds: readonly string[]
  readonly constraints: readonly string[]
  readonly approvalId: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly revokedAt?: number
}

export interface DeviceEnvSnapshot {
  readonly ownerUserId: string
  readonly deviceId: string
  readonly agentId: string
  readonly checkedAt: number
  readonly query: string
  readonly candidates: readonly {
    readonly name: string
    readonly path: string
    readonly source: string
    readonly version?: string
  }[]
}

export interface DeviceTaskLeaseScope {
  readonly parentTaskId?: string
  readonly executionSubject?: string
  readonly workspaceId?: string
  readonly leaseGeneration?: number
  readonly deviceId?: string
  readonly ownerUserId: string
  readonly scope: UnifiedScopeKey
  readonly taskId?: string
  readonly now: number
}

export interface RemoteOpsStore {
  createTaskLease(lease: DeviceTaskLease): void
  listActiveTaskLeases(input: DeviceTaskLeaseScope): readonly DeviceTaskLease[]
  revokeTaskLeases(input: DeviceTaskLeaseScope & { readonly id?: string }): number
  revokeDeviceLeases(deviceId: string, now: number): void
  saveEnvSnapshot(snapshot: DeviceEnvSnapshot): void
  listEnvSnapshots(input: Pick<DeviceEnvSnapshot, 'agentId' | 'ownerUserId' | 'deviceId'>): readonly DeviceEnvSnapshot[]
}

export interface UnifiedStoragePort {
  readonly deliveries?: EventDeliveryStore
  readonly dialect: SqlDialect
  readonly working: WorkingMemoryStore
  readonly ownerRequests?: OwnerTurnRequestStore
  readonly qq?: QqMessageProcessingStore
  readonly longTerm: LongTermMemoryStore
  readonly commitments: UnifiedCommitmentStore
  readonly living?: LivingMemoryStore
  readonly remoteOps?: RemoteOpsStore
  redactSubject?(input: {
    readonly agentId: string
    readonly subjectId: string
    readonly scope?: UnifiedScopeKey
    readonly disabled?: boolean
    readonly now: number
  }): Promise<SubjectRedactionResult>
  health(): Promise<UnifiedStorageHealth>
  close(): Promise<void>
}
