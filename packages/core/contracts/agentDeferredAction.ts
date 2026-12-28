import type { AgentBindingSnapshot, PlatformAccountRef, PlatformUserRef } from '../../plugin-sdk/contracts/agentBinding.js'
import type { AgentToolResult } from '../../plugin-sdk/contracts/agentTool.js'
import type { CommitmentConfigSection, CommitmentData, CommitmentRedisLike } from './commitments.js'
import type { DeliveryReceipt } from '../../plugin-sdk/contracts/delivery.js'

import type { AgentDeferredParams, AgentDeferredExecutorKind, AgentDeferredFrozenAction, AgentDeferredActionSource, AgentDeferredActionGrant } from './deferredActionData.js'
export type { AgentDeferredJson, AgentDeferredParams, AgentDeferredExecutorKind, AgentDeferredFrozenAction, AgentDeferredActionSource, AgentDeferredActionGrant, AgentDeferredActionLegacySource, AgentDeferredActionData } from './deferredActionData.js'

export interface AgentDeferredActionAuthorizationRequest {
  readonly binding: AgentBindingSnapshot
  readonly creator: PlatformUserRef
  readonly action: AgentDeferredFrozenAction
  readonly source: AgentDeferredActionSource
  readonly dueAt: number
  /** Available only during creation, never fabricated on deferred execution. */
  readonly requestText?: string
}
export type AgentDeferredAuthorizationCheck = 'allowed' | 'denied' | 'unavailable'
export interface AgentDeferredAuthorizationGuard {
  readonly signal: AbortSignal
  isCurrent(): boolean
}
export interface AgentDeferredActionAuthorization {
  issue(request: AgentDeferredActionAuthorizationRequest, guard?: AgentDeferredAuthorizationGuard): Promise<AgentDeferredActionGrant | undefined>
  check(grant: AgentDeferredActionGrant, request: AgentDeferredActionAuthorizationRequest, guard?: AgentDeferredAuthorizationGuard): Promise<AgentDeferredAuthorizationCheck>
  /** Fast revocation check, also used by queued native operations. */
  isCurrent(grant: AgentDeferredActionGrant, request: AgentDeferredActionAuthorizationRequest): boolean
}

export interface AgentDeferredActionExecutionContext {
  readonly kind: 'deferred'
  readonly taskId: string
  readonly binding: AgentBindingSnapshot
  readonly creator: PlatformUserRef
  readonly delegation: AgentDeferredActionGrant
  readonly signal: AbortSignal
  isCurrent(): boolean
  /** Rechecks the durable cancellation claim, current tool/config/identity/privacy and source. */
  ensureCurrent(): Promise<void>
}

export interface AgentDeferredActionDefinition {
  readonly name: string
  readonly executor: AgentDeferredExecutorKind
  readonly definitionId: string
  readonly timeoutMs?: number
  isCurrent(): boolean
  validate(params: AgentDeferredParams): boolean
  execute(params: AgentDeferredParams, context: AgentDeferredActionExecutionContext): Promise<AgentToolResult>
}
export interface AgentDeferredActionExecutor {
  resolve(name: string): AgentDeferredActionDefinition | undefined
  execute(action: AgentDeferredFrozenAction, context: AgentDeferredActionExecutionContext): Promise<AgentToolResult>
}

export interface AgentDeferredActionCreate {
  readonly binding: AgentBindingSnapshot
  readonly creator: PlatformUserRef
  readonly creatorName: string
  readonly source: AgentDeferredActionSource
  readonly requestText: string
  readonly dueAt: number
  readonly content: string
  readonly message: string
  readonly tool: string
  readonly params: unknown
  readonly signal: AbortSignal
  isCurrent(): boolean
}

export interface AgentDeferredActionRuntimePorts {
  readonly redis: CommitmentRedisLike
  readonly logger: { info(message: string): void; warn(message: string): void; error(message: string, error?: unknown): void }
  readonly executor: AgentDeferredActionExecutor
  readonly authorization: AgentDeferredActionAuthorization
  resolveBinding(target: AgentBindingSnapshot['target']): AgentBindingSnapshot | undefined
  /** Undefined means temporarily unavailable. Extra actions are never created in text/private mode. */
  mode(target: AgentBindingSnapshot['target']): 'simulation' | 'text' | 'private' | undefined
  ready(account: PlatformAccountRef): boolean
  /** Preserve the host's explicit group/creator caps; omitted uses existing commitment defaults. */
  limits?(): CommitmentConfigSection
  capture?(binding: AgentBindingSnapshot): { readonly signal: AbortSignal; isCurrent(): boolean; release(): void }
  /** Implement with the existing fixed-target send queue; recheck the supplied guard at native dispatch. */
  sendReminder(task: CommitmentData, context: AgentDeferredActionExecutionContext): Promise<DeliveryReceipt>
  now?(): number
}
