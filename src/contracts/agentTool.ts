import type { AgentBindingSnapshot, ConversationKind, PlatformUserRef } from './agentBinding.js'
import type { DeliveryReceipt } from './delivery.js'
import type { AgentFileUpload, FileDeliveryReceipt } from './agentFileDelivery.js'
import type { MessageBundleItem } from './platformMessage.js'
import type { ConversationMemberSnapshot, ConversationMembersSnapshot, MessageImage } from './platformSnapshots.js'
import type { AgentFileBytes, AgentFileListing, AgentFileRequest } from './agentFiles.js'
import type { AgentAudioBytes, AgentVideoBytes } from './agentMedia.js'
import type { AgentVideoInput } from './agentVideo.js'
import type { AgentVideoCard } from './agentVideoCard.js'
import type { AgentMusicCard } from './agentMusic.js'
import type { AgentMediaRelayPlan } from './agentMediaRelay.js'
import type { PersonaGuardConfig } from './persona.js'
import type { AgentInteractionPlan, AgentInteractionResult } from './agentInteraction.js'
import type { AgentGiftResult } from './qqActionResults.js'
import type { AgentRedPacketResult } from './qqActionResults.js'
import type { AgentQzoneOperation, AgentQzoneResult } from './agentQzone.js'

export interface AgentQqActionGuard {
  readonly signal: AbortSignal
  isCurrent(): boolean
  ensureCurrent(): Promise<void>
}
export type AgentQqActionRunner = <T extends AgentGiftResult | AgentRedPacketResult | AgentQzoneResult>(
  kind: 'gift' | 'red-packet' | 'qzone', operation: (guard: AgentQqActionGuard) => Promise<T>,
) => Promise<T>

export interface AgentToolMessage {
  readonly text: string
  readonly mentionUserIds?: readonly string[]
}

export interface AgentToolRequest {
  readonly messageId: string
  readonly text: string
  /** Original verified message time; absent sources cannot create deferred actions. */
  readonly occurredAt?: number
  readonly mentions: readonly PlatformUserRef[]
  readonly replyAuthor?: PlatformUserRef
  readonly replyMessageId?: string
}

/** A selected source can revoke an outbound image or bundle while it is queued. */
export interface AgentToolDeliveryGuard {
  readonly signal: AbortSignal
  isCurrent(): boolean
  ensureCurrent?(): Promise<void>
}

export interface AgentToolContext {
  readonly binding: AgentBindingSnapshot
  readonly actor: { readonly kind: 'user' | 'autonomous' | 'commitment'; readonly user?: PlatformUserRef }
  readonly signal: AbortSignal
  /** Verified current user request, never a model-supplied identity or prior wake. */
  readonly request?: AgentToolRequest
  readonly botUserId?: string
  /** Verified stable peer of this private conversation; never model-selected. */
  readonly privatePeer?: PlatformUserRef
  /** Captured role presentation only; no system prompt, native event or mutable persona source. */
  readonly persona?: { readonly name: string; readonly version: string; readonly aliases?: readonly string[]; readonly guard?: Readonly<PersonaGuardConfig> }
  /** Recheck immediately before each external request or side effect. */
  isCurrent(): boolean
  /** Recheck stored activity/source permissions before every external step. */
  ensureCurrent?(): Promise<void>
  /** Attribute a provider call to this conversation's existing token ledger. */
  recordUsage?(model: string, usage: unknown): void
  /** Deliver validated inline image bytes through this tool call's existing send permissions and budget. */
  sendImage?(image: MessageImage, guard?: AgentToolDeliveryGuard): Promise<DeliveryReceipt>
  /** Upload controlled bytes to this turn's fixed conversation, sharing its send budget and unknown-result fence.
   * Binary producers must apply their output policy before encoding; text bodies are checked by the host. */
  sendFile?(file: AgentFileUpload): Promise<FileDeliveryReceipt>
  /** Playable media bytes through the fixed conversation's existing queue and send budget. */
  sendAudio?(audio: AgentAudioBytes): Promise<DeliveryReceipt>
  sendVideo?(video: AgentVideoBytes): Promise<DeliveryReceipt>
  /** A provider-produced music card, sharing this turn's fixed group and send budget. */
  sendMusic?(music: AgentMusicCard): Promise<DeliveryReceipt>
  sendVideoCard?(card: AgentVideoCard, guard?: { readonly signal: AbortSignal; isCurrent(): boolean; ensureCurrent?(): Promise<void> }): Promise<DeliveryReceipt>
  /** One validated forward in this human group turn's fixed conversation and send budget. */
  sendMediaRelay?(plan: AgentMediaRelayPlan, guard?: { readonly signal: AbortSignal; isCurrent(): boolean; ensureCurrent?(): Promise<void> }): Promise<DeliveryReceipt>
  /** A bounded non-message interaction plan in this turn's fixed conversation; confirmed does not invent a message ID. */
  interact?(plan: AgentInteractionPlan): Promise<AgentInteractionResult>
  /** Host queue and budget for explicitly enabled QQ extension effects. */
  readonly runQqAction?: AgentQqActionRunner
  qzone?(operation: AgentQzoneOperation): Promise<AgentQzoneResult>
  qzoneAffinity?(userId: string): number
  qzoneCandidates?(): Promise<readonly string[]>
  reviewQqText?(text: string): Promise<boolean>
  /** Reauthorize the live tool scope and a known source in this binding without disclosing its contents. */
  isSourceAvailable?(source: { readonly messageId: string; readonly author: PlatformUserRef }): Promise<boolean>
  /** Send one bounded bundle to this turn's fixed conversation, using its existing send budget. */
  sendBundle?(items: readonly MessageBundleItem[], guard?: AgentToolDeliveryGuard): Promise<DeliveryReceipt>
  /** Read attachments of a message already visible in this turn; bytes never enter the conversation history. */
  readImages?(sourceSeq: number): Promise<readonly { readonly mime: string; readonly base64: string }[]>
  /** Fresh evidence from this binding's group only. */
  readMember?(userId: string): Promise<ConversationMemberSnapshot | undefined>
  listMembers?(): Promise<ConversationMembersSnapshot | undefined>
  /** One text/mention message through the existing fixed-target send queue. */
  sendMessage?(message: AgentToolMessage): Promise<DeliveryReceipt>
  /** Source-backed history in this turn's fixed scope. Results are ephemeral and reauthorized before use. */
  readHistory?(input: Record<string, unknown>): Promise<string>
  /** Current/reply/recent human file, current repository entry or explicitly supplied public URL. */
  readFile?(input: AgentFileRequest): Promise<AgentFileBytes>
  /** First video from this verified human trigger and its quoted/forwarded source, only for this turn. */
  readVideo?(): Promise<AgentVideoInput>
  /** Only this binding's shared repository; names/paths are untrusted temporary data. */
  listFiles?(input: { readonly query?: string; readonly folderPath?: string }): Promise<AgentFileListing>
}

export interface AgentToolResult {
  readonly status: 'succeeded' | 'failed' | 'unknown'
  readonly content: string
}

export type AgentToolMetadata = 'request' | 'botUserId' | 'privatePeer' | 'persona'
export type AgentToolCapability = keyof Omit<AgentToolContext,
  AgentToolMetadata | 'binding' | 'actor' | 'signal' | 'isCurrent' | 'ensureCurrent' | 'recordUsage'>

/** Minimum host access for the action selected by strictly validated arguments. */
export interface AgentToolAccess {
  /** Requires a current human request from the bound conversation. */
  readonly actor?: 'user'
  readonly conversation?: 'group' | 'private'
  readonly required?: readonly AgentToolCapability[]
  readonly optional?: readonly AgentToolCapability[]
  readonly metadata?: readonly AgentToolMetadata[]
}

export type AgentToolEffect = 'read' | 'sendMusic' | AgentToolAccess |
  ((input: Readonly<Record<string, unknown>>, conversation: ConversationKind) => AgentToolAccess)

/** Host implementations receive scoped identities, never a native platform event. */
export interface AgentTool {
  readonly name: string
  readonly description: string
  /** Select host capabilities and execution subject. Omission keeps the legacy scoped extension contract. */
  readonly effect?: AgentToolEffect
  /** Declare temporary source-backed data before execution; grants file ports and prevents durable receipts/derived state. */
  readonly dataPolicy?: 'ephemeral'
  /** Optional execution deadline in milliseconds, from 1 to 240000; defaults to 45000. */
  readonly timeoutMs?: number
  readonly parameters: {
    readonly type: 'object'
    readonly properties: Record<string, unknown>
    readonly required: readonly string[]
    readonly additionalProperties?: boolean
    readonly [keyword: string]: unknown
  }
  /** Canonical schema when a provider needs a simplified model-facing projection. */
  readonly inputSchema?: Readonly<Record<string, unknown>>
  execute(input: Record<string, unknown>, context: AgentToolContext): Promise<AgentToolResult>
}

export interface AgentToolRegistry {
  /** First-party capabilities follow the existing open tool policy. */
  readonly builtIn?: readonly AgentTool[]
  /** Custom capabilities require explicit extraTools/allowTools authorization. */
  readonly custom?: readonly AgentTool[]
}
