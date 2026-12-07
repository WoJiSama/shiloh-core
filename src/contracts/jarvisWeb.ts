/**
 * Web/PWA Streaming Jarvis Chat Center & Console API contracts.
 */
import type { AgentKernel, KernelMessageAttachment, KernelStreamEvent } from './agentKernel.js'
import type { DeviceNodeGateway, DevicePlatformKind } from './deviceGateway.js'
import type { JarvisEventBus } from './eventBus.js'
import type { ActionRiskTier, UnifiedCommitmentStatus, UnifiedStoragePort } from './unifiedStorage.js'

export const WEB_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u

export interface JarvisSessionSummary {
  readonly sessionId: string
  readonly scopeKey: string
  readonly activeSummary: string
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
}

export interface JarvisChatStreamRequest {
  readonly sessionId: string
  readonly text: string
  readonly attachments?: readonly KernelMessageAttachment[]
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
