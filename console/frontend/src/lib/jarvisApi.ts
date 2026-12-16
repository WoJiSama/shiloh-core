import type { KernelStreamEvent } from '../../../../src/contracts/agentKernel'
import type { JarvisEvent } from '../../../../src/contracts/eventBus'
import type {
  JarvisApprovalItem,
  JarvisChatAttachmentDto,
  JarvisChatMessageDto,
  JarvisDeviceSummary,
  JarvisSessionSummary
} from '../../../../src/contracts/jarvisWeb'
import { ApiError } from './api'

export type {
  KernelTurnClassification,
  PendingApprovalSummary
} from '../../../../src/contracts/agentKernel'
export type { DevicePlatformKind } from '../../../../src/contracts/deviceGateway'
export type { JarvisEvent } from '../../../../src/contracts/eventBus'
export type {
  JarvisApprovalItem,
  JarvisChatAttachmentDto,
  JarvisChatMessageDto,
  JarvisDeviceSummary,
  JarvisSessionSummary
} from '../../../../src/contracts/jarvisWeb'
export type { ActionRiskTier } from '../../../../src/contracts/unifiedStorage'

export type JarvisSseFrame = KernelStreamEvent | {
  readonly type: 'attachment_access'
  readonly attachments: readonly JarvisChatAttachmentDto[]
}

export interface JarvisChatAttachment {
  readonly kind: JarvisChatAttachmentDto['kind']
  readonly name?: string
  readonly mime?: string
  readonly base64?: string
}

export interface JarvisChatInput {
  readonly sessionId: string
  readonly text: string
  readonly clientTurnId?: string
  readonly attachments?: readonly JarvisChatAttachment[]
}

export interface JarvisApprovalReceipt {
  readonly ok: true
  readonly id: string
  readonly status: 'executed' | 'unknown' | 'failed' | 'cancelled'
  readonly output?: string | null
}

export interface JarvisDevicePairing {
  readonly ok: true
  readonly deviceId: string
  readonly pairingCode: string
  readonly expiresAt: number
}

interface QueryOptions {
  signal?: AbortSignal
}

interface JarvisMessagesChanged {
  lastSeq: number
  revision?: number
  changedMessages?: JarvisChatMessageDto[]
  reset?: boolean
}

function consoleToken(): string {
  try {
    return localStorage.getItem('shiloh-console-token') || ''
  } catch {
    return ''
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function jarvisFetch(path: string, init: RequestInit = {}, fetchImpl: typeof fetch = fetch) {
  const headers = new Headers(init.headers)
  const token = consoleToken()
  if (token) headers.set('x-console-token', token)
  if (!headers.has('accept')) headers.set('accept', 'application/json')
  if (init.body) headers.set('content-type', 'application/json')

  const response = await fetchImpl(path, {
    ...init,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error'
  })
  if (response.ok) return response

  const data: unknown = await response.json().catch(() => undefined)
  if (response.status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('console:unauthorized'))
  }
  const details = isRecord(data)
    ? { ...data, error: typeof data.error === 'string' ? data.error : undefined }
    : {}
  throw new ApiError(response.status, details)
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await jarvisFetch(path, init)
  return (await response.json()) as T
}

function postJson<T>(path: string, input: object) {
  return requestJson<T>(path, { method: 'POST', body: JSON.stringify(input) })
}

async function requestList<T>(path: string, key: string, options?: QueryOptions): Promise<T[]> {
  const data = await requestJson<unknown>(path, options)
  const items = isRecord(data) ? data[key] : data
  if (!Array.isArray(items)) throw new Error('Shiloh Hub 接口返回了无效的列表')
  return items as T[]
}

function withLimit(path: string, limit?: number) {
  return limit === undefined ? path : `${path}?${new URLSearchParams({ limit: String(limit) })}`
}

function queryPath(path: string, query: Record<string, string | number | undefined>) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) search.set(key, String(value))
  }
  return search.size ? `${path}?${search}` : path
}

export async function fetchJarvisSessions(
  options?: QueryOptions & { cursor?: string; q?: string }
) {
  const path = queryPath('/api/jarvis/sessions', { cursor: options?.cursor, q: options?.q })
  const data = await requestJson<{ sessions: JarvisSessionSummary[]; nextCursor?: string | null }>(
    path,
    { signal: options?.signal }
  )
  if (!Array.isArray(data.sessions)) throw new Error('Shiloh Hub 接口返回了无效的会话列表')
  return data
}

export function renameJarvisSession(sessionId: string, title: string, options?: QueryOptions) {
  return requestJson<{ session: JarvisSessionSummary }>(
    `/api/jarvis/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'PUT', body: JSON.stringify({ title }), signal: options?.signal }
  )
}

export async function fetchJarvisMessages(
  sessionId: string,
  limit: number,
  options?: QueryOptions & { beforeSeq?: number; afterSeq?: number }
) {
  const path = queryPath(`/api/jarvis/sessions/${encodeURIComponent(sessionId)}/messages`, {
    limit,
    beforeSeq: options?.beforeSeq,
    afterSeq: options?.afterSeq
  })
  const data = await requestJson<{
    session?: JarvisSessionSummary | null
    messages: JarvisChatMessageDto[]
    nextBeforeSeq?: number | null
    nextAfterSeq?: number | null
    revision?: number
  }>(path, { signal: options?.signal })
  if (!Array.isArray(data.messages)) throw new Error('Shiloh Hub 接口返回了无效的消息列表')
  return data
}

export function fetchJarvisApprovals(includeResolved = false, options?: QueryOptions) {
  const path = includeResolved
    ? '/api/jarvis/approvals?includeResolved=true'
    : '/api/jarvis/approvals'
  return requestList<JarvisApprovalItem>(path, 'approvals', options)
}

export function approveJarvisAction(id: string) {
  return postJson<JarvisApprovalReceipt>(
    `/api/jarvis/approvals/${encodeURIComponent(id)}/approve`,
    {}
  )
}

export function rejectJarvisAction(id: string, reason?: string) {
  return postJson<JarvisApprovalReceipt>(`/api/jarvis/approvals/${encodeURIComponent(id)}/reject`, {
    reason
  })
}

export function fetchJarvisDevices(options?: QueryOptions) {
  return requestList<JarvisDeviceSummary>('/api/jarvis/devices', 'devices', options)
}

export function pairJarvisDevice(input: { deviceId: string; name: string; platform: string }) {
  return postJson<JarvisDevicePairing>('/api/jarvis/devices/pair', input)
}

export function revokeJarvisDevice(deviceId: string, reason?: string) {
  return postJson<{ readonly ok: true; readonly deviceId: string; readonly revoked: boolean }>(
    `/api/jarvis/devices/${encodeURIComponent(deviceId)}/revoke`,
    { reason }
  )
}

export function fetchJarvisEvents(limit?: number, options?: QueryOptions) {
  return requestList<JarvisEvent>(withLimit('/api/jarvis/events', limit), 'events', options)
}

const frameTypes = new Set<string>([
  'attachment_access',
  'turn_classified',
  'skipped',
  'reasoning_delta',
  'text_delta',
  'tool_call_start',
  'tool_call_result',
  'approval_required',
  'turn_complete',
  'error'
] satisfies JarvisSseFrame['type'][])

function decodeFrame(eventName: string, data: string) {
  let payload: unknown
  try {
    payload = JSON.parse(data)
  } catch {
    return undefined
  }
  if (!isRecord(payload)) return undefined
  const type = eventName && eventName !== 'message' ? eventName : payload.type
  if (typeof type !== 'string') return undefined
  if (payload.type !== undefined && payload.type !== type) return undefined
  if (type === 'error' && typeof payload.error === 'string' && payload.message === undefined) {
    return { type, code: payload.error, message: '对话请求失败' }
  }
  return { ...payload, type }
}

async function streamJarvisSse(
  path: string,
  init: RequestInit,
  onEvent: (frame: NonNullable<ReturnType<typeof decodeFrame>>) => void,
  fetchImpl?: typeof fetch,
  onAccepted?: () => void
): Promise<void> {
  const { signal } = init
  if (signal?.aborted) return
  const decoder = new TextDecoder()
  let eventName = ''
  let dataLines: string[] = []
  let pendingLine = ''
  let skipLeadingLf = false
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let cancellation: Promise<void> | undefined
  let ended = false

  function cancel() {
    cancellation ??= reader?.cancel().catch(() => {})
  }

  function acceptLine(line: string) {
    if (!line) {
      const frame = dataLines.length ? decodeFrame(eventName, dataLines.join('\n')) : undefined
      eventName = ''
      dataLines = []
      if (frame) onEvent(frame)
      return
    }
    const separator = line.indexOf(':')
    const field = separator < 0 ? line : line.slice(0, separator)
    const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '')
    if (field === 'event') eventName = value
    if (field === 'data') dataLines.push(value)
  }

  function acceptChunk(chunk: string) {
    if (!chunk) return
    let from = skipLeadingLf && chunk.startsWith('\n') ? 1 : 0
    skipLeadingLf = chunk.endsWith('\r')
    for (const separator of chunk.matchAll(/\r\n|[\r\n]/g)) {
      if (separator.index < from) continue
      const line = pendingLine + chunk.slice(from, separator.index)
      pendingLine = ''
      from = separator.index + separator[0].length
      acceptLine(line)
      if (signal?.aborted) return
    }
    pendingLine += chunk.slice(from)
  }

  try {
    const response = await jarvisFetch(path, {
      ...init,
      headers: { accept: 'text/event-stream' }
    }, fetchImpl)
    reader = response.body?.getReader()
    if (!reader) throw new Error('接口未返回对话流')
    const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (mime && mime !== 'text/event-stream') throw new Error('接口未返回 SSE 响应')
    onAccepted?.()

    signal?.addEventListener('abort', cancel, { once: true })
    while (!signal?.aborted) {
      const { done, value } = await reader.read()
      if (signal?.aborted) break
      if (done) {
        ended = true
        acceptChunk(decoder.decode())
        break
      }
      acceptChunk(decoder.decode(value, { stream: true }))
    }
  } catch (error) {
    if (!signal?.aborted) throw error
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (reader) {
      if (!ended) cancel()
      await cancellation
      reader.releaseLock()
    }
  }
}

export function streamJarvisChat(
  input: JarvisChatInput,
  callbacks: { onAccepted?(): void; onEvent(event: JarvisSseFrame): void },
  { signal, fetchImpl }: QueryOptions & { fetchImpl?: typeof fetch } = {}
): Promise<void> {
  return streamJarvisSse(
    '/api/jarvis/chat/stream',
    { method: 'POST', body: JSON.stringify(input), signal },
    (frame) => {
      if (frameTypes.has(frame.type)) callbacks.onEvent(frame as JarvisSseFrame)
    },
    fetchImpl,
    callbacks.onAccepted
  )
}

export function streamJarvisMessages(
  sessionId: string,
  onChanged: (change: JarvisMessagesChanged) => void,
  { signal, afterRevision }: QueryOptions & { afterRevision?: number } = {}
) {
  return streamJarvisSse(
    queryPath(`/api/jarvis/sessions/${encodeURIComponent(sessionId)}/messages/stream`, { afterRevision }),
    { signal },
    (frame) => {
      if (
        frame.type === 'messages_changed' &&
        'lastSeq' in frame &&
        typeof frame.lastSeq === 'number' &&
        Number.isSafeInteger(frame.lastSeq)
      ) {
        onChanged({
          lastSeq: frame.lastSeq,
          revision: 'revision' in frame && typeof frame.revision === 'number' ? frame.revision : undefined,
          changedMessages: 'changedMessages' in frame && Array.isArray(frame.changedMessages)
            ? frame.changedMessages as JarvisChatMessageDto[]
            : undefined,
          reset: 'reset' in frame && frame.reset === true
        })
      }
    }
  )
}
