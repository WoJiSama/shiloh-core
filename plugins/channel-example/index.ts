import type { ChannelAdapterV1, ChannelAddressV1, ChannelDeliveryV1, ChannelOutboundV1 } from '../../packages/plugin-sdk/contracts/channelAdapterV1.js'

type Deliver = (address: ChannelAddressV1, message: ChannelOutboundV1, signal: AbortSignal) => Promise<ChannelDeliveryV1>
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value)
const object = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string,unknown> : undefined

export function createExampleChannel(deliver: Deliver): ChannelAdapterV1 {
  return {
    version:1,id:'channel-example',supportsActions:true,
    inbound(value) {
      const row = object(value), address = object(row?.address)
      if (!row || !address || Object.keys(address).length !== 3 || !id(address.accountId) || !id(address.conversationId) ||
          (address.kind !== 'direct' && address.kind !== 'group') || !id(row.senderId) || !id(row.messageId)) return null
      const target: ChannelAddressV1 = {accountId:address.accountId,conversationId:address.conversationId,kind:address.kind}
      if (row.kind === 'message' && Object.keys(row).length === 5 && typeof row.text === 'string' && row.text.length <= 4096) {
        return {kind:'message',address:target,senderId:row.senderId,messageId:row.messageId,text:row.text}
      }
      if (row.kind === 'action' && Object.keys(row).length === 7 && id(row.sourceMessageId) &&
          typeof row.forwarded === 'boolean' && typeof row.ticket === 'string' && row.ticket.length <= 1024) {
        return {kind:'action',address:target,senderId:row.senderId,messageId:row.messageId,
          sourceMessageId:row.sourceMessageId,ticket:row.ticket,forwarded:row.forwarded}
      }
      return null
    },
    outbound(address,message,signal) {
      return signal.aborted ? Promise.resolve({status:'failed'}) : deliver(address,message,signal)
    },
  }
}
