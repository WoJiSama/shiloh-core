import type { PlatformUserRef } from '../../plugin-sdk/contracts/agentBinding.js'

export type AgentDeferredJson = null | boolean | number | string | readonly AgentDeferredJson[] | { readonly [key: string]: AgentDeferredJson }
export type AgentDeferredParams = { readonly [key: string]: AgentDeferredJson }
export type AgentDeferredExecutorKind = 'builtin' | 'custom' | 'mcp'

/** A frozen, single invocation. No language-model planning occurs at its due time. */
export interface AgentDeferredFrozenAction {
  readonly tool: string
  readonly executor: AgentDeferredExecutorKind
  /** Stable fingerprint of schema, implementation and MCP server configuration across restarts.
   * Each live MCP generation additionally supplies its own revocable isCurrent guard. */
  readonly definitionId: string
  readonly params: AgentDeferredParams
}
export type AgentDeferredActionSource = {
  readonly kind: 'message'
  readonly messageId: string
  readonly at: number
} | {
  readonly kind: 'migration'
  readonly id: string
  readonly sourceHash: string
  readonly authorizedBy: string
  readonly at: number
}

/** A delegation, never a cached native user/master event. Current policy must still approve it. */
export interface AgentDeferredActionGrant {
  readonly version: 1
  readonly id: string
  readonly ruleId: string
  readonly ruleRevision: string
  readonly bindingIdentity: string
  readonly scopeKey: string
  readonly creator: PlatformUserRef
  readonly actionHash: string
  readonly dueAt: number
  readonly source: AgentDeferredActionSource
  readonly issuedAt: number
  readonly expiresAt: number
}

export interface AgentDeferredActionLegacySource {
  readonly kind: 'legacy-qq-reminder'
  readonly detailKey: string
  readonly rawSha256: string
  readonly originalStatus: 'pending' | 'sending' | 'unknown' | 'failed' | 'completed' | 'cancelled'
  readonly originalCreatedAt: number
  readonly originalUpdatedAt: number
  readonly originalTriggerTime: number
  readonly originalMessageId: string | number | null
  readonly originalExtraAttempted: boolean
  readonly explicitToolMapping: { readonly from: string; readonly to: string; readonly definitionId: string; readonly executor: AgentDeferredExecutorKind }
}

export interface AgentDeferredActionData {
  readonly version: 1
  readonly action: AgentDeferredFrozenAction
  readonly grant: AgentDeferredActionGrant
  readonly state: 'pending' | 'executing' | 'succeeded' | 'failed' | 'unknown'
  readonly attemptedAt: number
  readonly settledAt: number
  /** Only fixed diagnostic codes are durable; tool-returned data is not retained. */
  readonly resultCode: string
  readonly legacy?: AgentDeferredActionLegacySource
}
