import type { ChannelInboundV1 } from '../../../packages/plugin-sdk/contracts/channelAdapterV1.js'
import type { IncomingMessage } from '../../../packages/plugin-sdk/contracts/platformMessage.js'
import type { PlatformConversationEvent } from '../../../packages/plugin-sdk/contracts/platformConnection.js'
import { qqId } from '../adapters/qqIdentity.js'
import { decodeQqIncomingMessage } from '../adapters/qqMessage.js'
import { parseQqCqMessage } from '../adapters/qqCqMessage.js'

export function decodeOneBotMessage(payload: Record<string,unknown>, accountId: string): Extract<PlatformConversationEvent,{kind:'message'}> | null {
  const kind = payload.message_type
  const friend = kind === 'private' && payload.sub_type === 'friend' && payload.group_id == null
  if (qqId(payload.self_id) !== accountId || payload.post_type !== 'message' || !(kind === 'group' || friend)) return null
  const time = typeof payload.time === 'number' || (typeof payload.time === 'string' && /^\d+$/u.test(payload.time))
    ? Number(payload.time) : NaN
  if (!Number.isSafeInteger(time * 1000) || time <= 0) return null
  const segments = typeof payload.message === 'string' ? parseQqCqMessage(payload.message) : payload.message
  const message = decodeQqIncomingMessage({
    self_id: payload.self_id, group_id: payload.group_id, user_id: payload.user_id, message_id: payload.message_id,
    message_type: kind, time, sender: payload.sender, message: segments,
  })
  if (!message?.messageId || message.conversation.kind !== kind || message.sender.id === accountId) return null
  const { quote, ...incoming } = message
  const hasReply = quote?.messageId || (Array.isArray(segments) &&
    segments.some(part => part && typeof part === 'object' && part.type === 'reply'))
  return {kind:'message',message:{...incoming,
    ...(hasReply ? {quote:{parts:[],...quote?.messageId ? {messageId:quote.messageId} : {}}} : {}),
  }}
}

export function qqChannelInbound(message: IncomingMessage): ChannelInboundV1 | null {
  const {conversation,sender,messageId,text} = message
  if (!messageId || text.length > 4096 || !['group','private'].includes(conversation.kind)) return null
  return {kind:'message', address:{accountId:conversation.account.id,conversationId:conversation.id,
    kind:conversation.kind==='group'?'group':'direct'},senderId:sender.id,messageId,text}
}
