import type { PlatformIdentity } from './platformIdentity.js'
import type { CommitmentRecord } from '../../plugin-sdk/contracts/unifiedStorage.js'

export type ExecutionScope = Pick<PlatformIdentity, 'tenantId' | 'ownerUserId'>
export type ExecutionStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'cancelled'
export type ExecutionOutcome = Extract<ExecutionStatus, 'succeeded' | 'failed' | 'unknown'>

export interface ExecutionTaskInput extends PlatformIdentity {
  readonly taskId: string
  readonly parentTaskId?: string
  readonly parentExecutionId?: string
  readonly commitmentId?: CommitmentRecord['id']
  /** Immutable identifier for the approved operation and its bound parameters. */
  readonly subject: string
  readonly workspaceId: string
  readonly correlationId: string
  readonly policyVersion: string
  readonly deadlineMs: number
  readonly budgetUnits: number
  readonly maxAttempts: number
  readonly now: number
}

export interface ExecutionTask extends Omit<ExecutionTaskInput, 'parentTaskId' | 'parentExecutionId' | 'commitmentId' | 'now'> {
  readonly parentTaskId: string | null
  readonly parentExecutionId: string | null
  readonly commitmentId: CommitmentRecord['id'] | null
  readonly remainingBudget: number
  readonly cancelledAt: number | null
  readonly createdAt: number
}

export interface ExecutionApproval extends ExecutionScope {
  readonly approvalId: string
  readonly taskId: string
  readonly attempt: number
  readonly status: 'pending' | 'approved' | 'cancelled'
  readonly requestedAt: number
  readonly decidedAt: number | null
}

export interface ExecutionRecord extends Omit<ExecutionTask, 'remainingBudget' | 'cancelledAt' | 'createdAt' | 'maxAttempts' | 'budgetUnits'> {
  readonly executionId: string
  readonly approvalId: string
  readonly attempt: number
  readonly leaseGeneration: number
  readonly artifactId: string | null
  readonly status: ExecutionStatus
  readonly queuedAt: number
  readonly startedAt: number | null
  readonly finishedAt: number | null
}

export interface ExecutionLease extends ExecutionScope {
  readonly deviceId: string
  readonly executionId: string
  readonly leaseGeneration: number
  readonly expiresAt: number
  readonly revokedAt: number | null
}

export interface ExecutionReceiptInput extends ExecutionScope {
  readonly deviceId: string
  readonly executionId: string
  readonly leaseGeneration: number
  readonly status: ExecutionOutcome
  readonly evidenceSha256: string
  readonly artifactId?: string
  readonly now: number
}

export interface ExecutionReceipt extends Omit<ExecutionReceiptInput, 'artifactId' | 'now'> {
  readonly artifactId: string | null
  readonly source: 'device' | 'manual' | 'read_only'
  readonly verifiedBy: string | null
  readonly receivedAt: number
}

export interface ReconcileExecutionInput extends Omit<ExecutionReceiptInput, 'status' | 'deviceId' | 'leaseGeneration'> {
  readonly status: Exclude<ExecutionOutcome, 'unknown'>
  readonly source: 'manual' | 'read_only'
  readonly verifiedBy: string
}
