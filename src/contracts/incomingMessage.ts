import type { AgentBindingSnapshot, ConversationAddress, PlatformUserRef } from './agentBinding.js'

export type MessageResource =
  | { readonly kind: 'url'; readonly value: string }
  | { readonly kind: 'reference'; readonly value: string }

export type MessagePart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'mention'; readonly user: PlatformUserRef | 'everyone' }
  | { readonly kind: 'image' | 'audio' | 'video' | 'file'; readonly resource?: MessageResource; readonly name?: string }
  | { readonly kind: 'forward'; readonly id: string }
  | { readonly kind: 'extension'; readonly platform: string; readonly type: string }

export interface MessageQuote {
  readonly messageId?: string
  readonly author?: PlatformUserRef
  readonly authorName?: string
  readonly text?: string
  readonly parts: readonly MessagePart[]
}

/** The conversation and actor are resolved by an adapter before business code sees the event. */
export interface IncomingMessage {
  readonly version: 1
  readonly conversation: ConversationAddress
  readonly sender: PlatformUserRef
  readonly senderName?: string
  readonly messageId?: string
  readonly occurredAt: number
  readonly text: string
  readonly parts: readonly MessagePart[]
  readonly mentions: readonly PlatformUserRef[]
  readonly directedToAccount: boolean
  readonly quote?: MessageQuote
  readonly binding?: AgentBindingSnapshot
}
