import type { AgentBindingSnapshot, ConversationAddress, PlatformAccountRef, PlatformUserRef } from '../../plugin-sdk/contracts/agentBinding.js'
import type { AgentToolRegistry } from '../../plugin-sdk/contracts/agentTool.js'
import type { DeliveryReceipt } from '../../plugin-sdk/contracts/delivery.js'

export interface AgentLocalEmojiCollectionContext {
  readonly binding: AgentBindingSnapshot
  readonly source: {
    readonly messageId: string
    readonly author: PlatformUserRef
    readonly occurredAt: number
  }
  readonly signal: AbortSignal
  isCurrent(): boolean
  ensureCurrent(): Promise<void>
}

export interface AgentLocalEmojiModel {
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string
}

/** Trusted cleanup authority can finish a previously committed privacy command after a binding change. */
export interface AgentLocalEmojiCleanupGuard {
  readonly signal: AbortSignal
  isCurrent(): boolean
  ensureCurrent(): Promise<void>
}

export interface AgentLocalEmojiRevokeSource {
  readonly target: ConversationAddress
  readonly messageId: string
}

export interface AgentLocalEmojiPurgeSubject {
  readonly account: PlatformAccountRef
  readonly agentId: string
  readonly subjectId: string
  /** Omitted for the person's own private command, which covers this Agent across the account. */
  readonly target?: ConversationAddress
  readonly through: number
}

/** Only attributable sources are covered. Historical archives never gain invented person/message identities.
 * A receipt requires a durable usage fence; failure to publish that fence rejects the operation.
 * Unsupported means unidentified old records are quarantined; unknown means cleanup needs a retry. */
export interface AgentLocalEmojiCleanupReceipt {
  readonly usage: 'blocked'
  readonly cleanup: 'completed' | 'unknown' | 'unsupported'
  readonly removedSources: number
  readonly removedImages: number
  readonly unattributedImages: number
}

export type AgentLocalEmojiAdminRequest =
  | { readonly kind: 'list'; readonly page: number }
  | { readonly kind: 'stats' | 'maintenance' | 'reload' | 'clear' }
  | { readonly kind: 'peek' | 'delete' | 'ban' | 'unban'; readonly id: string }
  | { readonly kind: 'tag'; readonly id: string; readonly tags: readonly string[] }

export interface AgentLocalEmojiAdminContext extends AgentLocalEmojiCleanupGuard {
  readonly binding: AgentBindingSnapshot
  sendImage?(image: { mime: string; base64: string }, guard: AgentLocalEmojiCleanupGuard): Promise<DeliveryReceipt>
}

export interface AgentLocalEmojiRuntime {
  readonly builtIn: NonNullable<AgentToolRegistry['builtIn']>
  collect(image: { readonly mime: string; readonly base64: string }, context: AgentLocalEmojiCollectionContext): Promise<{ readonly ok: boolean; readonly error?: string }>
  admin?(request: AgentLocalEmojiAdminRequest, context: AgentLocalEmojiAdminContext): Promise<string | undefined>
  revokeSource(input: AgentLocalEmojiRevokeSource, guard: AgentLocalEmojiCleanupGuard): Promise<AgentLocalEmojiCleanupReceipt>
  purgeSubject(input: AgentLocalEmojiPurgeSubject, guard: AgentLocalEmojiCleanupGuard): Promise<AgentLocalEmojiCleanupReceipt>
  close(): Promise<void>
}
