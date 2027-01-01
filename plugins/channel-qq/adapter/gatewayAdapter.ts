import type { ChannelAdapterV1, ChannelInboundV1 } from '../../../packages/plugin-sdk/contracts/channelAdapterV1.js'

const qqId = (value: unknown): string | null => {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null
  return (typeof value === 'number' || typeof value === 'string') && /^[1-9]\d{0,19}$/u.test(String(value)) ? String(value) : null
}
const ticket = /^\/approval ([A-Za-z0-9_-]{43}\.(?:approve|reject|add_round))$/u
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export function decodeQqGatewayEvent(payload: unknown, accountId: string): ChannelInboundV1 | null {
  if (!object(payload) || payload.post_type !== 'message' || qqId(payload.self_id) !== accountId ||
    payload.message_type !== 'private' || payload.sub_type !== 'friend') return null
  const senderId = qqId(payload.user_id)
  const messageId = qqId(payload.message_id)
  if (!senderId || !messageId || !object(payload.sender) || qqId(payload.sender.user_id) !== senderId ||
    !Array.isArray(payload.message) || !payload.message.length || payload.message.length > 64) return null
  const identity = { address: { kind: 'direct' as const, accountId, conversationId: senderId }, senderId, messageId }
  const parts = payload.message
  if (!parts.every(part => object(part) && object(part.data) && typeof part.type === 'string')) return null
  if (parts[0].type === 'reply' && parts.slice(1).every(part => part.type === 'text' && typeof part.data.text === 'string')) {
    const sourceMessageId = qqId(parts[0].data.id)
    const text = parts.slice(1).map(part => part.data.text).join('').trim()
    const parsed = ticket.exec(text)
    if (sourceMessageId && parsed?.[1]) return { ...identity, kind: 'action', sourceMessageId, ticket: parsed[1], forwarded: false }
  }
  if (!parts.every(part => part.type === 'text' && typeof part.data.text === 'string')) return null
  const text = parts.map(part => part.data.text).join('').trim()
  if (!text || text.length > 4000 || text.startsWith('/approval')) return null
  return { ...identity, kind: 'message', text }
}

export function createQqGatewayAdapter(accountId: string, send: (conversationId: string, text: string, signal: AbortSignal) => Promise<unknown>): ChannelAdapterV1 {
  if (!qqId(accountId)) throw new Error('Invalid QQ gateway account')
  return {
    version: 1, id: 'qq-gateway', supportsActions: false,
    inbound: value => decodeQqGatewayEvent(value, accountId),
    async outbound(address, message, signal) {
      if (address.kind !== 'direct' || address.accountId !== accountId || qqId(address.conversationId) !== address.conversationId ||
        message.kind !== 'message' || !message.text.trim() || message.text.length > 4096 || signal.aborted) return { status: 'failed' }
      try {
        const id = qqId(await send(address.conversationId, message.text, signal))
        return id ? { status: 'sent', messageId: id } : { status: 'failed' }
      } catch { return { status: 'failed', uncertain: true } }
    },
  }
}
