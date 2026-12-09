/**
 * Phase 7 QQ Channel Full Migration to AgentKernel & Legacy Persona Retirement contracts.
 */
import type { KernelMessageAttachment, KernelQuotedMessage } from './agentKernel.js'
import type { TrustDomain } from './unifiedStorage.js'

export const MAX_QQ_TURN_IMAGES = 2

export type QqGroupParticipationMode = 'addressed_only' | 'lightweight_natural'

export interface QqGroupExtensionPolicy {
  readonly groupId: string
  readonly enabled: boolean
  readonly participationMode: QqGroupParticipationMode
  readonly cooldownMs?: number
  readonly enabledExtensions?: readonly string[]
  readonly disabledExtensions?: readonly string[]
}

export interface QqKernelSettings {
  readonly enabled: boolean
  readonly ownerPrivateEnabled: boolean
  readonly groupChatEnabled: boolean
  readonly retireLegacyPersonaLoop: boolean
  readonly defaultGroupParticipation: QqGroupParticipationMode
  readonly groupCooldownMs: number
  readonly wakeAliases: readonly string[]
  readonly defaultGroupExtensions: readonly string[]
  readonly groupPolicies: readonly QqGroupExtensionPolicy[]
}

export type QqApprovalCommand =
  | { readonly kind: 'list' }
  | { readonly kind: 'approve'; readonly commitmentId?: string }
  | { readonly kind: 'reject'; readonly commitmentId?: string; readonly reason: string }

export interface QqParticipationDecision {
  readonly participate: boolean
  readonly directlyAddressed: boolean
  readonly reason: string
  readonly trustDomain: TrustDomain
  readonly bypassToHostAdmin?: boolean
}

export interface QqIncomingTurnInput {
  readonly conversationKind: 'private' | 'group'
  readonly conversationId: string
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly connectionId?: string
  readonly accountId?: string
  readonly mentionedUserIds?: readonly string[]
  readonly attachments?: readonly KernelMessageAttachment[]
  readonly loadTurnImages?: (signal?: AbortSignal) => Promise<readonly KernelMessageAttachment[]>
  readonly mentionedBot?: boolean
  readonly repliedToBot?: boolean
  readonly platformMessageId?: string
  readonly replyToMessageId?: string
  readonly quotedMessage?: KernelQuotedMessage
  readonly occurredAt: number
  readonly signal?: AbortSignal
  readonly sendReply: (text: string) => Promise<void>
}

export interface QqKernelRouteOutcome {
  readonly handled: boolean
  readonly replied: boolean
  readonly reason: string
  readonly trustDomain?: TrustDomain
  readonly approvalAction?: 'list' | 'approve' | 'reject'
}

export interface QqKernelRouterStats {
  readonly ownerTurns: number
  readonly groupTurns: number
  readonly ambientRecorded: number
  readonly approvalsHandled: number
  readonly bypassedAdminCommands: number
}

export interface QqKernelRouterPort {
  handleIncomingMessage(input: QqIncomingTurnInput): Promise<QqKernelRouteOutcome>
  getStats(): QqKernelRouterStats
}
