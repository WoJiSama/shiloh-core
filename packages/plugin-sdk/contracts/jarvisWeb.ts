/**
 * Web/PWA Streaming Jarvis Chat Center & Console API contracts.
 */
import type { AgentKernel, KernelMessageAttachment, KernelStreamEvent } from './agentKernel.js'
import type { DeviceNodeGateway, DevicePlatformKind } from './deviceGateway.js'
import type { JarvisEventBus } from './eventBus.js'
import type { JarvisChatAttachmentDto } from './jarvisWebAttachments.js'
import type { ActionRiskTier, UnifiedCommitmentStatus, UnifiedStoragePort } from './unifiedStorage.js'

export type { JarvisChatAttachmentDto } from './jarvisWebAttachments.js'

/** Raw Web session IDs use the same 1–128 character format in chat, history and persona bindings. */
export const WEB_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u
export const WEB_CHAT_TITLE_LIMIT = 80

export interface JarvisChatTurnStatus {
  readonly clientTurnId: string
  readonly state: 'missing' | 'inflight' | 'complete' | 'failed' | 'cancelled' | 'unknown'
  readonly retryable: boolean
  readonly startedAt?: number
  readonly updatedAt?: number
  readonly leaseExpiresAt?: number
  readonly errorCode?: string
}

export interface JarvisChatWorkspaceCapabilities {
  readonly attachmentProfile: 'standard'
  readonly builtInTools: readonly string[]
  readonly approvals: { readonly list: boolean; readonly decide: boolean; readonly createInChat: boolean }
  readonly reminders: { readonly list: boolean; readonly createInChat: boolean }
  readonly turnStatus: boolean
}

export interface JarvisSessionSummary {
  readonly sessionId: string
  readonly personaId?: string
  readonly bindingRevision?: number
  readonly scopeKey: string
  readonly activeSummary: string
  readonly title: string
  readonly preview: string
  readonly lastSeq: number
  readonly updatedAt: number
  readonly createdAt: number
}

export interface JarvisChatMessageDto {
  readonly id: string
  readonly seq: number
  readonly role: 'user' | 'assistant' | 'system' | 'tool'
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly createdAt: number
  readonly clientTurnId?: string
  readonly attachments?: readonly JarvisChatAttachmentDto[]
  readonly notification?: JarvisTimelineNotification
}

export interface JarvisTimelineNotification {
  readonly kind: 'reminder' | 'event'
  readonly status: 'recorded'
  readonly deliveredChannels: readonly string[]
  readonly failedChannels: readonly string[]
  readonly pendingChannels?: readonly string[]
  readonly unknownChannels?: readonly string[]
  readonly deferredChannels?: readonly string[]
  readonly deferredUntil?: number
  readonly externalConfigured?: boolean
  readonly externalSuppressed?: boolean
  readonly deliveryKnown?: boolean
  readonly settled?: boolean
}

export interface JarvisChatStreamRequest {
  readonly sessionId: string
  readonly text: string
  readonly attachments?: readonly KernelMessageAttachment[]
  readonly clientTurnId?: string
}

export interface JarvisApprovalItem {
  readonly id: string
  readonly title: string
  readonly kind: string
  readonly riskTier: ActionRiskTier
  readonly status: UnifiedCommitmentStatus
  readonly payloadJson: string
  readonly createdBy: string
  readonly scheduleAt: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly failureReason: string | null
  readonly resultJson: string | null
  readonly allowedActions: readonly ('approve' | 'reject')[]
}

export interface JarvisDeviceSummary {
  readonly deviceId: string
  readonly name: string
  readonly platform: DevicePlatformKind
  readonly ownerUserId: string
  readonly version: string
  readonly online?: boolean
  readonly connectedAt: number
  readonly lastHeartbeatAt: number
  readonly lastSeenAt?: number
  readonly capabilities: readonly {
    readonly name: string
    readonly description: string
    readonly declaredRiskTier?: ActionRiskTier
    readonly readOnly?: boolean
    readonly reversible?: boolean
  }[]
}

export interface JarvisWebServicePorts {
  readonly scopedOwner?: boolean
  readonly agentId: string
  readonly ownerUserId: string
  readonly kernel: AgentKernel
  readonly storage: UnifiedStoragePort
  readonly deviceGateway?: DeviceNodeGateway
  readonly eventBus?: JarvisEventBus
  readonly listSessionIds?: () => Promise<readonly string[]>
  readonly observeOwnerTurn?: () => { onEvent(event: KernelStreamEvent): void; close(): void }
  readonly onSessionUpdated?: (sessionId: string) => void | Promise<void>
  readonly allowsText?: (text: string) => boolean
  readonly sanitizeText?: (text: string) => string
  readonly now?: () => number
}
