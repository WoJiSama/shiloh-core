import type { IncomingHttpHeaders } from 'node:http'
import type { DataScope, SqlDatabase } from '../../../packages/core/contracts/persistence.js'
import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import { ChannelDeliveryError, ChannelNodeRegistry, type ChannelApproval, type ChannelNodeHandlers,
  type ChannelNotice } from '../../../packages/core/control-plane/channels/infrastructure/channelNodeRegistry.js'
import { createRemoteChannelAdapter } from '../../../packages/core/control-plane/channels/infrastructure/remoteChannelAdapter.js'

interface ChannelConfig {
  nodeId: string
  endpoint: string
  signingKeyEnv: string
  accountId: string
  conversationId: string
  senderId: string
  supportsActions?: boolean
  supportsQuotedReplies?: boolean
}
const fields = new Set(['nodeId', 'endpoint', 'signingKeyEnv', 'accountId', 'conversationId', 'senderId', 'supportsActions', 'supportsQuotedReplies'])
const envName = /^[A-Z_][A-Z0-9_]{0,127}$/u
function configuration(value: string | undefined): ChannelConfig[] {
  if (value === undefined || value === '') return []
  if (value.length > 40_000) throw new Error('Invalid channel configuration')
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { throw new Error('Invalid channel configuration') }
  if (!Array.isArray(parsed) || parsed.length > 64) throw new Error('Invalid channel configuration')
  for (const row of parsed) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(key => !fields.has(key)) ||
      ['nodeId', 'endpoint', 'signingKeyEnv', 'accountId', 'conversationId', 'senderId'].some(key => typeof row[key] !== 'string') ||
      !envName.test(row.signingKeyEnv) || ['supportsActions', 'supportsQuotedReplies']
        .some(key => row[key] !== undefined && typeof row[key] !== 'boolean')) throw new Error('Invalid channel configuration')
  }
  return parsed
}

export async function openPlatformChannels(options: {
  db: SqlDatabase
  scope: DataScope
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  handlers: ChannelNodeHandlers
}) {
  const configs = configuration(options.env.SHILOH_CHANNEL_NODES)
  const registry = new ChannelNodeRegistry(options.db, options.scope, options.handlers)
  const keys: Buffer[] = []
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    options.signal.removeEventListener('abort', close)
    registry.close()
    for (const key of keys) key.fill(0)
  }
  options.signal.addEventListener('abort', close, { once: true })
  try {
    options.signal.throwIfAborted()
    for (const config of configs) {
      const encoded = options.env[config.signingKeyEnv]
      if (!encoded || !/^[A-Za-z0-9_-]{43}$/u.test(encoded)) throw new Error('Invalid channel signing key')
      const key = Buffer.from(encoded, 'base64url')
      keys.push(key)
      if (key.byteLength !== 32 || key.toString('base64url') !== encoded) throw new Error('Invalid channel signing key')
      const adapter = createRemoteChannelAdapter({ nodeId: config.nodeId, endpoint: config.endpoint, signingKey: key,
        supportsActions: config.supportsActions === true })
      const unregister = await registry.register({ nodeId: config.nodeId, adapter, signingKey: key,
        supportsQuotedReplies: config.supportsQuotedReplies === true,
        owner: { senderId: config.senderId, address: { accountId: config.accountId, conversationId: config.conversationId, kind: 'direct' } } })
      if (options.signal.aborted) unregister()
      options.signal.throwIfAborted()
    }
  } catch (error) { close(); throw error }

  async function sendAll(send: (nodeId: string) => Promise<boolean>) {
    options.signal.throwIfAborted()
    const results = await Promise.allSettled(configs.map(config => send(config.nodeId)))
    if (results.some(result => result.status === 'rejected' || !result.value)) throw new Error('Channel delivery failed')
  }
  return {
    close,
    async receive(nodeId: string, headers: IncomingHttpHeaders, raw: Buffer, signal: AbortSignal) {
      const timestamp = headers['x-shiloh-channel-timestamp']
      const signature = headers['x-shiloh-channel-signature']
      if (closed || typeof timestamp !== 'string' || typeof signature !== 'string') throw new Error('Channel request denied')
      try {
        await registry.receive(nodeId, { timestamp, signature }, raw, AbortSignal.any([options.signal, signal]))
      } catch (error) {
        if (error instanceof ChannelDeliveryError) throw new AgentConsoleError(error.reason === 'uncertain' ? 'commit_outcome_unknown' : 'unavailable')
        throw error
      }
    },
    pruneDeliveries: () => registry.pruneDeliveries(),
    nodeIds: configs.map(config => config.nodeId),
    async notifyNode(nodeId: string, notice: ChannelNotice): Promise<'sent' | 'failed' | 'unknown'> {
      options.signal.throwIfAborted()
      const result = await registry.sendNotice(nodeId, notice, options.signal)
      return result.status === 'sent' ? 'sent' : result.uncertain ? 'unknown' : 'failed'
    },
    notify: (notice: ChannelNotice) => sendAll(async node => (await registry.sendNotice(node, notice, options.signal)).status === 'sent'),
    approval: (input: ChannelApproval, title: string, body: string) => sendAll(async node =>
      (await registry.sendApproval(node, input, { title, body }, options.signal)).delivery.status === 'sent'),
  }
}
