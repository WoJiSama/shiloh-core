export type ExternalSessionProvider = 'codex' | 'claude' | 'agy' | 'ide'

export interface ExternalSessionWorkspace {
  workspaceId: string
  deviceId: string
  profileId: string
}

export interface ExternalSessionKey extends ExternalSessionWorkspace {
  sessionId: string
  provider: ExternalSessionProvider
}

export interface ExternalSessionConsent extends ExternalSessionWorkspace {
  content: boolean
  model: boolean
  expiresAt: number
}

export interface ExternalSessionDisplay {
  archived: boolean
  briefing: boolean
}

export interface ExternalSessionProjection extends ExternalSessionKey, ExternalSessionDisplay {
  updatedAt: number
  count: number
  content: boolean
  summary?: string
}

export interface ExternalSessionMessage {
  role: 'user' | 'assistant'
  blocks: Array<{ type: 'text', text: string }>
  summary: string
}

const messageTypes = new Set(['message', 'user', 'assistant', 'response_item'])
const textTypes = new Set(['text', 'input_text', 'output_text'])

export function externalSessionObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function publicMessageLayer(row: Record<string, unknown>): boolean {
  return (row.type === undefined || (typeof row.type === 'string' && messageTypes.has(row.type)))
    && (row.phase === undefined || row.phase === 'final_answer')
    && row.isPrivate !== true && row.private !== true
    && row.isInternal !== true && row.internal !== true
    && row.isSidechain !== true
}

// Read only explicit user/assistant messages and allowlisted text blocks. Never
// recurse into payloads, tool results, metadata or arbitrary object properties.
export function parseExternalSessionMessage(value: unknown): ExternalSessionMessage | undefined {
  const envelope = externalSessionObject(value)
  if (!envelope || !publicMessageLayer(envelope)) return undefined
  if (envelope.message !== undefined && envelope.payload !== undefined) return undefined

  const nested = envelope.message ?? envelope.payload
  const message = nested === undefined ? envelope : externalSessionObject(nested)
  if (!message || !publicMessageLayer(message)) return undefined

  const { role, content } = message
  if (role !== 'user' && role !== 'assistant') return undefined
  if (envelope.role !== undefined && envelope.role !== role) return undefined
  for (const layer of [envelope, message]) {
    if ((layer.type === 'user' || layer.type === 'assistant') && layer.type !== role) return undefined
  }

  const blocks: ExternalSessionMessage['blocks'] = []
  if (typeof content === 'string') {
    if (content.trim()) blocks.push({ type: 'text', text: content })
  } else if (Array.isArray(content)) {
    for (const value of content) {
      const block = externalSessionObject(value)
      if (!block || typeof block.type !== 'string' || !textTypes.has(block.type)) continue
      if (block.isPrivate === true || block.private === true || block.isInternal === true || block.internal === true) continue
      if (block.phase !== undefined && block.phase !== 'final_answer') continue
      if (typeof block.text === 'string' && block.text.trim()) blocks.push({ type: 'text', text: block.text })
    }
  }

  const first = blocks[0]
  if (!first) return undefined
  const summary = first.text.trim().replace(/\s+/gu, ' ').slice(0, 160)
  return { role, blocks, summary }
}
