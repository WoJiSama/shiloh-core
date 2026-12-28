import type { ActionRiskTier, TrustDomain } from '../../plugin-sdk/contracts/unifiedStorage.js'

export interface PlatformIdentity {
  readonly tenantId: string
  readonly ownerUserId: string
  readonly agentId: string
  readonly deviceId: string
  readonly principalId: string
}

export interface PlatformExecutionContext {
  readonly identity: PlatformIdentity
  readonly trustDomain: TrustDomain
  readonly sessionId: string
  readonly taskId: string
  readonly parentTaskId?: string
  readonly executionId: string
  readonly parentExecutionId?: string
  readonly profileId: string
  readonly correlationId: string
  readonly workspaceId: string
}

export interface PlatformAgentDefinition {
  readonly tenantId: string
  readonly ownerUserId: string
  readonly agentId: string
  readonly specialization: string
  readonly profileId: string
  readonly affinity?: {
    readonly deviceIds?: readonly string[]
    readonly workspaceIds?: readonly string[]
  }
}

export type PlatformDataSensitivity = 'ordinary' | 'personal' | 'highly_sensitive' | 'no_export'
export type PlatformDataDimension =
  | 'execute'
  | 'read'
  | 'leave_device'
  | 'send_to_model'
  | 'write_memory'
  | 'cross_plugin'

export interface PlatformDataAccess {
  readonly dimension: PlatformDataDimension
  readonly sensitivity: PlatformDataSensitivity
}

export interface PlatformDelegationPolicy {
  readonly operations: readonly string[]
  readonly risks: readonly ActionRiskTier[]
  readonly data: Readonly<Partial<Record<PlatformDataDimension, readonly PlatformDataSensitivity[]>>>
}

export interface PlatformDelegationPolicies {
  readonly owner?: PlatformDelegationPolicy
  readonly initiatingAgent?: PlatformDelegationPolicy
  readonly receivingAgent?: PlatformDelegationPolicy
  readonly task?: PlatformDelegationPolicy
  readonly device?: PlatformDelegationPolicy
  readonly trustDomain?: PlatformDelegationPolicy
}

export interface PlatformDelegationLimits {
  readonly budgetUnits: number
  /** Absolute Unix time in milliseconds. */
  readonly deadlineMs: number
  readonly signal?: AbortSignal
}

declare const platformDelegationParentBrand: unique symbol

/** Host-local resource authority for a single execution. */
export interface PlatformDelegationParent {
  readonly [platformDelegationParentBrand]: true
}

export interface PlatformDelegationRequest extends PlatformDelegationLimits {
  readonly parent: PlatformDelegationParent
  readonly context: PlatformExecutionContext
  /** Host-resolved policies for this task and the identities in its execution chain. */
  readonly policies: PlatformDelegationPolicies
  readonly operation: string
  readonly risk: ActionRiskTier
  readonly dataAccess: readonly PlatformDataAccess[]
}

export type PlatformDelegationDecision =
  | {
      readonly allowed: true
      readonly context: PlatformExecutionContext
      readonly operation: string
      readonly risk: ActionRiskTier
      readonly dataAccess: readonly PlatformDataAccess[]
      readonly budgetUnits: number
      readonly deadlineMs: number
      readonly signal: AbortSignal
      readonly parent: PlatformDelegationParent
    }
  | {
      readonly allowed: false
      readonly reason:
        | 'invalid_context'
        | 'invalid_request'
        | 'missing_policy'
        | 'operation_denied'
        | 'risk_denied'
        | 'data_denied'
        | 'cancelled'
        | 'deadline_expired'
        | 'budget_exceeded'
        | 'duplicate_execution'
    }
