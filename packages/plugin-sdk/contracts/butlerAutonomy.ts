import type { InteractionReceipt } from './agentInteraction.js'
import type { DeliveryReceipt } from './delivery.js'

export interface GoalTrackingSettings {
  readonly enabled: boolean
  readonly maxRunsPerDay: number
  readonly defaultIntervalHours: number
  readonly respectQuietHours: boolean
  readonly notifyOnFindings: boolean
}

export interface WeeklyReflectionSettings {
  readonly enabled: boolean
  /** Owner local weekday, with Sunday at 0. */
  readonly dayOfWeek: number
  readonly hour: number
  readonly respectQuietHours: boolean
  readonly deliverReport: boolean
}

export interface GroupGovernanceRule {
  readonly groupId: string
  readonly enabled: boolean
  readonly joinVerificationEnabled: boolean
  readonly joinTimeoutSeconds: number
  readonly burstEnabled: boolean
  readonly burstMaxMessages: number
  readonly burstWindowSeconds: number
  readonly adGuardEnabled: boolean
  readonly adKeywords: readonly string[]
  readonly whitelistUserIds?: readonly string[]
  readonly actionMode: 'warn' | 'mute' | 'kick'
  readonly muteDurationSeconds: number
  readonly dryRun: boolean
}

export interface GroupGovernanceSettings {
  readonly enabled: boolean
  readonly rules: readonly GroupGovernanceRule[]
}

export type GroupGovernanceTrigger = 'join_challenge' | 'join_verified' | 'join_timeout' | 'join_resolved' | 'burst_flood' | 'ad_guard'
export type GroupGovernanceOutcome = 'verified' | 'prompted' | 'warned' | 'muted' | 'recalled_and_muted' | 'timeout_flagged' | 'allowed' | 'cancelled' | 'dry_run' | 'error'

export interface GroupGovernanceAuditEvent {
  readonly id: string
  readonly groupId: string
  readonly userId: string
  readonly userName?: string
  readonly trigger: GroupGovernanceTrigger
  readonly outcome: GroupGovernanceOutcome
  readonly dryRun: boolean
  readonly detail: string
  readonly occurredAt: number
}

export interface GroupGovernanceGroupStatus {
  readonly groupId: string
  readonly enabled: boolean
  readonly dryRun: boolean
  readonly joinVerificationEnabled: boolean
  readonly burstEnabled: boolean
  readonly adGuardEnabled: boolean
  readonly actionMode: GroupGovernanceRule['actionMode']
  readonly pendingVerifications: number
  readonly recentTriggerCount: number
}

export interface GroupGovernanceBinding {
  readonly accountId: string
  readonly agentId: string
  readonly ownerUserId: string
  readonly bindingId: string
}

export interface GroupGovernancePendingVerification {
  readonly challengeId: string
  readonly groupId: string
  readonly userId: string
  readonly userName?: string
  readonly occurredAt: number
  readonly expiresAt: number
  readonly dryRun: boolean
}

export interface GroupGovernanceChallenge extends GroupGovernancePendingVerification {
  readonly code: string
}

export type GroupGovernanceChallengeResolution = Pick<GroupGovernancePendingVerification,
  'challengeId' | 'groupId' | 'userId'> & { readonly action: 'allow' | 'cancel' }

export interface GroupGovernancePersistencePort {
  revokeDetached(ownerUserId: string,
    active: readonly { readonly groupId: string; readonly binding: GroupGovernanceBinding }[], now: number): void
  getPending(binding: GroupGovernanceBinding, groupId: string, userId: string): GroupGovernanceChallenge | undefined
  listPending(binding: GroupGovernanceBinding, groupId: string): readonly GroupGovernanceChallenge[]
  savePending(binding: GroupGovernanceBinding, challenge: GroupGovernanceChallenge): boolean
  consumePending(binding: GroupGovernanceBinding, challenge: GroupGovernanceChallenge,
    event?: GroupGovernanceAuditEvent): boolean
  recordAudit(binding: GroupGovernanceBinding, event: GroupGovernanceAuditEvent, now: number): void
  listAudit(binding: GroupGovernanceBinding, groupId: string, now: number): readonly GroupGovernanceAuditEvent[]
}

export interface GroupGovernanceStatusSnapshot {
  readonly enabled: boolean
  readonly groups: readonly GroupGovernanceGroupStatus[]
  readonly events: readonly GroupGovernanceAuditEvent[]
  readonly pendingVerifications?: readonly GroupGovernancePendingVerification[]
}

export interface QqGroupJoinEventInput {
  readonly binding?: GroupGovernanceBinding
  readonly groupId: string
  readonly userId: string
  readonly userName?: string
  readonly occurredAt: number
  readonly sendGroupText: (text: string) => Promise<DeliveryReceipt | void>
}

export interface QqGroupMessageGovernanceInput {
  readonly binding?: GroupGovernanceBinding
  readonly groupId: string
  readonly senderId: string
  readonly senderName?: string
  readonly occurredAt: number
  readonly text: string
  readonly isOwner: boolean
  readonly sendGroupText: QqGroupJoinEventInput['sendGroupText']
  readonly moderateMessage?: (action: 'recall' | 'mute', muteSeconds?: number) => Promise<InteractionReceipt | void>
}

export interface QqGroupGovernanceEnginePort {
  handleMemberJoin(input: QqGroupJoinEventInput): Promise<{ readonly handled: boolean; readonly code?: string; readonly dryRun?: boolean }>
  handleMemberLeave(groupId: string, userId: string, occurredAt: number, binding?: GroupGovernanceBinding): boolean
  handleGroupMessage(input: QqGroupMessageGovernanceInput): Promise<{
    readonly handled: boolean; readonly shortCircuitLlm: boolean; readonly trigger?: GroupGovernanceTrigger; readonly outcome?: GroupGovernanceOutcome
  }>
  getStatus(groupId?: string): GroupGovernanceStatusSnapshot
  resolveChallenge(input: GroupGovernanceChallengeResolution): boolean
  close(): void
}

export type TrackedGoalStatus = 'active' | 'paused' | 'completed' | 'cancelled'

export interface GoalTrackFinding {
  readonly ranAt: number
  readonly changed: boolean
  readonly summary: string
  readonly memoryId?: string
  readonly error?: string
}

export interface TrackedGoalDto {
  readonly id: string
  readonly title: string
  readonly objective: string
  readonly intervalHours: number
  readonly status: TrackedGoalStatus
  readonly notifyOnChange: boolean
  readonly runCount: number
  readonly nextRunAt: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly lastFinding?: GoalTrackFinding
}

export interface ButlerGoalTrackerPort {
  listGoals(): Promise<{ readonly goals: readonly TrackedGoalDto[]; readonly runsToday: number; readonly maxRunsPerDay: number }>
  createGoal(input: {
    readonly title: string
    readonly objective: string
    readonly intervalHours?: number
    readonly notifyOnChange?: boolean
    readonly now?: number
  }): Promise<TrackedGoalDto>
  runGoalNow(id: string, options?: { readonly force?: boolean; readonly now?: number; readonly signal?: AbortSignal }):
    Promise<{ readonly goal: TrackedGoalDto; readonly finding: GoalTrackFinding }>
  setGoalStatus(id: string, status: 'active' | 'paused' | 'completed' | 'cancelled', options?: { readonly now?: number }): Promise<TrackedGoalDto | null>
  updateGoal?(id: string, patch: {
    readonly objective?: string
    readonly intervalHours?: number
    readonly notifyOnChange?: boolean
  }, options?: { readonly now?: number }): Promise<TrackedGoalDto | null>
  tick(options?: { readonly now?: number; readonly signal?: AbortSignal }): Promise<readonly GoalTrackFinding[]>
  start(): void
  stop(): void
}

export type ReflectionSuggestionKind = 'merge_duplicate' | 'archive_stale' | 'embed_missing' | 'workflow_tip'
export type ReflectionSuggestionStatus = 'pending' | 'applied' | 'dismissed'

export interface ReflectionSuggestion {
  readonly id: string
  readonly kind: ReflectionSuggestionKind
  readonly title: string
  readonly detail: string
  readonly status: ReflectionSuggestionStatus
  readonly memoryIds?: readonly string[]
  readonly keepMemoryId?: string
  readonly resolvedAt?: number
}

export interface MemoryHealthMetrics {
  readonly totalActive: number
  readonly ownerActive: number
  readonly publicActive: number
  readonly missingEmbeddingCount: number
  readonly duplicateCandidatePairs: number
  readonly staleLowConfidenceCount: number
}

export interface ExecutionHealthMetrics {
  readonly windowDays: number
  readonly completedCommitments: number
  readonly failedCommitments: number
  readonly unknownCommitments: number
  readonly pendingApprovals: number
  readonly recentTasksCompleted: number
  readonly recentTasksFailed: number
}

export interface ButlerReflectionReport {
  readonly id: string
  readonly generatedAt: number
  readonly kind: 'weekly' | 'manual'
  readonly summary: string
  readonly delivered: boolean
  readonly suppressedByQuietHours: boolean
  readonly memoryHealth: MemoryHealthMetrics
  readonly executionHealth: ExecutionHealthMetrics
  readonly suggestions: readonly ReflectionSuggestion[]
}

export interface ButlerReflectionServicePort {
  listReports(limit?: number): Promise<readonly ButlerReflectionReport[]>
  runReflection(kind: 'weekly' | 'manual', options?: {
    readonly deliver?: boolean
    readonly force?: boolean
    readonly now?: number
    readonly signal?: AbortSignal
  }): Promise<ButlerReflectionReport>
  resolveSuggestion(reportId: string, suggestionId: string, action: 'apply' | 'dismiss', options?: { readonly now?: number }):
    Promise<{ readonly ok: boolean; readonly report?: ButlerReflectionReport; readonly detail?: string }>
  tick(options?: { readonly now?: number; readonly signal?: AbortSignal }): Promise<ButlerReflectionReport | null>
  start(): void
  stop(): void
}
