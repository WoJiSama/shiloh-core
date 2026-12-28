/**
 * Phase 7 QQ Channel Full Migration to AgentKernel & Legacy Persona Retirement contracts.
 */
import type { KernelMessageAttachment, KernelQuotedMessage } from './agentKernel.js'
import type { DeliveryReceipt } from './delivery.js'
import type { QqMessageProcessingRecord, TrustDomain, UnifiedScopeKey } from './unifiedStorage.js'

export const MAX_QQ_TURN_IMAGES = 2

export type QqReplyDeliveryReceipt = Exclude<DeliveryReceipt, { state: 'sent' }> |
  (Extract<DeliveryReceipt, { state: 'sent' }> & { readonly deliveredText?: string })

export type QqGroupParticipationMode = 'addressed_only' | 'lightweight_natural'

export interface QqGroupExtensionPolicy {
  readonly groupId: string
  readonly enabled: boolean
  readonly participationMode: QqGroupParticipationMode
  readonly cooldownMs?: number
  readonly shareHistoryAcrossAccounts?: boolean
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
  /** An in-message name needs an intent check before it can open a public turn. */
  readonly candidateAlias?: string
  readonly ambientSignal?: 'help_or_question' | 'social_moment' | 'none'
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
  /** Raw text of the primary platform message when coalesced; preserved for tool source checks. */
  readonly sourceMessageText?: string
  readonly sourceOccurredAt?: number
  readonly connectionId?: string
  readonly accountId?: string
  readonly binding?: { readonly agentId: string; readonly personaId: string }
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
  readonly isCurrent?: () => boolean
  readonly ensureCurrent?: () => Promise<void>
  readonly sendReply: (text: string, options?: { readonly replyToMessageId?: string }) => Promise<QqReplyDeliveryReceipt | void>
  readonly sendReaction?: (messageId: string, emojiId: string) => Promise<boolean | void>
  readonly sendPoke?: (userId: string) => Promise<boolean | void>
  readonly sendSticker?: (cue: string) => Promise<boolean | void>
}

export interface QqIncomingNudgeInput {
  readonly conversationKind: 'private' | 'group'
  readonly conversationId: string
  readonly senderId: string
  readonly senderName: string
  readonly connectionId?: string
  readonly accountId?: string
  readonly binding?: { readonly agentId: string; readonly personaId: string }
  readonly occurredAt: number
  readonly signal?: AbortSignal
  readonly isCurrent?: () => boolean
  readonly ensureCurrent?: () => Promise<void>
  readonly sendReply: (text: string, options?: { readonly replyToMessageId?: string }) => Promise<QqReplyDeliveryReceipt | void>
  readonly sendPoke?: (userId: string) => Promise<boolean | void>
}

export interface QqNudgeRouteOutcome {
  readonly handled: boolean
  readonly replied: boolean
  readonly pokedBack?: boolean
  readonly reason: string
  readonly trustDomain?: TrustDomain
  readonly delivery?: DeliveryReceipt
}

export interface QqKernelRouteOutcome {
  readonly handled: boolean
  readonly replied: boolean
  readonly reactionSent?: boolean
  readonly beatsSent?: number
  readonly mergedCount?: number
  readonly reason: string
  readonly trustDomain?: TrustDomain
  readonly approvalAction?: 'list' | 'approve' | 'reject'
  readonly delivery?: DeliveryReceipt
  readonly previousProcessing?: QqMessageProcessingRecord
}

export interface QqKernelRouterStats {
  readonly ownerTurns: number
  readonly groupTurns: number
  readonly ambientRecorded: number
  readonly approvalsHandled: number
  readonly bypassedAdminCommands: number
}

export interface QqIncomingRecallInput {
  readonly conversationKind: 'private' | 'group'
  readonly conversationId: string
  readonly accountId?: string
  readonly binding?: { readonly agentId: string; readonly personaId: string }
  readonly messageId: string
  readonly recalledAt?: number
}

export interface QqKernelRouterPort {
  sendAmbientGroupText?(input: {
    scope: UnifiedScopeKey; accountId: string; groupId: string; personaId: string; text: string
    isCurrent(): boolean
    verify(): Promise<boolean>
    send(): Promise<DeliveryReceipt>
  }): Promise<boolean>
  handleIncomingMessage(input: QqIncomingTurnInput): Promise<QqKernelRouteOutcome>
  handleIncomingNudge?(input: QqIncomingNudgeInput): Promise<QqNudgeRouteOutcome>
  handleRecall?(input: QqIncomingRecallInput): Promise<void>
  close?(): void
  getStats(): QqKernelRouterStats
}
