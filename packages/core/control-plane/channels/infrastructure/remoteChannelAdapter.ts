import type { ChannelAdapterV1, ChannelInboundV1 } from '../../../../plugin-sdk/contracts/channelAdapterV1.js'
import { channelSignature } from './channelNodeRegistry.js'

const id = /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,127}$/u
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
function safeId(value: unknown): value is string { return typeof value === 'string' && id.test(value) }

export function parseRemoteChannelEvent(payload: unknown): ChannelInboundV1 | null {
  if (!record(payload) || !record(payload.address) || !safeId(payload.senderId) || !safeId(payload.messageId)) return null
  const { kind, accountId, conversationId } = payload.address
  if ((kind !== 'direct' && kind !== 'group') || !safeId(accountId) || !safeId(conversationId)) return null
  const origin = { address: { kind, accountId, conversationId } as const, senderId: payload.senderId, messageId: payload.messageId }
  if (payload.kind === 'message' && typeof payload.text === 'string' && payload.text.length <= 4000) {
    return { ...origin, kind: 'message', text: payload.text }
  }
  if (payload.kind === 'action' && safeId(payload.sourceMessageId) && typeof payload.ticket === 'string' && payload.ticket.length <= 128 &&
    typeof payload.forwarded === 'boolean') {
    return { ...origin, kind: 'action', sourceMessageId: payload.sourceMessageId, ticket: payload.ticket, forwarded: payload.forwarded }
  }
  return null
}

export function createRemoteChannelAdapter(input: {
  readonly nodeId: string
  readonly endpoint: string
  readonly signingKey: Uint8Array
  readonly supportsActions?: boolean
  readonly fetch?: typeof fetch
  readonly now?: () => number
}): ChannelAdapterV1 {
  const endpoint = new URL(input.endpoint)
  if (!safeId(input.nodeId) || input.signingKey.length < 32 || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname))) {
    throw new Error('Invalid remote channel endpoint')
  }
  const send = input.fetch ?? fetch
  const now = input.now ?? Date.now
  return {
    version: 1, id: 'remote-channel-v1', supportsActions: input.supportsActions === true, inbound: parseRemoteChannelEvent,
    async outbound(address, message, signal) {
      const body = Buffer.from(JSON.stringify({ address, message }))
      const timestamp = String(now())
      try {
        const result = await send(endpoint, {
          method: 'POST', signal, redirect: 'error', body,
          headers: { 'content-type': 'application/json', 'x-shiloh-channel-timestamp': timestamp,
            'x-shiloh-channel-signature': channelSignature(input.signingKey, 'outbound', input.nodeId, timestamp, body) },
        })
        if (!result.ok) {
          await result.body?.cancel()
          return result.status === 408 || result.status >= 500
            ? { status: 'failed', uncertain: true } : { status: 'failed' }
        }
        if (Number(result.headers.get('content-length')) > 4096) {
          await result.body?.cancel()
          return { status: 'failed', uncertain: true }
        }
        const stream = result.body?.getReader()
        if (!stream) return { status: 'failed', uncertain: true }
        const chunks: Uint8Array[] = []
        let length = 0
        try {
          for (;;) {
            const { done, value } = await stream.read()
            if (done) break
            length += value.byteLength
            if (length > 4096) return { status: 'failed', uncertain: true }
            chunks.push(value)
          }
        } finally { await stream.cancel() }
        const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (record(payload) && payload.status === 'failed') return payload.uncertain === true
          ? { status: 'failed', uncertain: true } : { status: 'failed' }
        return record(payload) && payload.status === 'sent' && safeId(payload.messageId)
          ? { status: 'sent', messageId: payload.messageId } : { status: 'failed', uncertain: true }
      } catch { return { status: 'failed', uncertain: true } }
    },
  }
}
