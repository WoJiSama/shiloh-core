/** Untrusted transport data only. No field grants authority or names an owner. */
export interface ChannelAddressV1 {
  readonly accountId: string
  readonly conversationId: string
  readonly kind: 'direct' | 'group'
}

export type ChannelInboundV1 = {
  readonly address: ChannelAddressV1
  readonly senderId: string
  readonly messageId: string
} & (
  { readonly kind: 'message'; readonly text: string } |
  { readonly kind: 'action'; readonly sourceMessageId: string; readonly ticket: string; readonly forwarded: boolean }
)

export interface ChannelCardV1 {
  readonly title: string
  readonly body: string
  readonly actions: readonly { readonly label: string; readonly ticket: string }[]
}

export type ChannelOutboundV1 =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'card'; readonly card: ChannelCardV1 }

export type ChannelDeliveryV1 =
  | { readonly status: 'sent'; readonly messageId: string }
  | { readonly status: 'failed'; readonly uncertain?: boolean }

export interface ChannelAdapterV1 {
  readonly version: 1
  readonly id: string
  readonly supportsActions: boolean
  inbound(payload: unknown): ChannelInboundV1 | null
  outbound(address: ChannelAddressV1, message: ChannelOutboundV1, signal: AbortSignal): Promise<ChannelDeliveryV1>
}
