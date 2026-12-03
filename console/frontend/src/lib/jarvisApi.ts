import type { KernelStreamEvent } from '../../../../src/contracts/agentKernel'
import type { JarvisEvent } from '../../../../src/contracts/eventBus'
import type {
  JarvisApprovalItem,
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
  JarvisChatMessageDto,
  JarvisDeviceSummary,
  JarvisSessionSummary
} from '../../../../src/contracts/jarvisWeb'
export type { ActionRiskTier } from '../../../../src/contracts/unifiedStorage'

export type JarvisSseFrame = KernelStreamEvent

export interface JarvisChatAttachment {
  readonly kind: 'image' | 'file'
  readonly name?: string
  readonly mime?: string
  readonly base64?: string
}

export interface JarvisChatInput {
  readonly sessionId: string
  readonly text: string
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
  if (!Array.isArray(items)) throw new Error('贾维斯接口返回了无效的列表')
  return items as T[]
}

function withLimit(path: string, limit?: number) {
  return limit === undefined ? path : `${path}?${new URLSearchParams({ limit: String(limit) })}`
}

export function fetchJarvisSessions(options?: QueryOptions) {
  return requestList<JarvisSessionSummary>('/api/jarvis/sessions', 'sessions', options)
}

export function fetchJarvisMessages(sessionId: string, limit?: number, options?: QueryOptions) {
  const path = withLimit(`/api/jarvis/sessions/${encodeURIComponent(sessionId)}/messages`, limit)
  return requestList<JarvisChatMessageDto>(path, 'messages', options)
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

function decodeFrame(eventName: string, data: string): JarvisSseFrame | undefined {
  let payload: unknown
  try {
    payload = JSON.parse(data)
  } catch {
    return undefined
  }
  if (!isRecord(payload)) return undefined
  const type = eventName && eventName !== 'message' ? eventName : payload.type
  if (typeof type !== 'string' || !frameTypes.has(type)) return undefined
  if (payload.type !== undefined && payload.type !== type) return undefined
  if (type === 'error' && typeof payload.error === 'string' && payload.message === undefined) {
    return { type, code: payload.error, message: '贾维斯对话请求失败' }
  }
  return { ...payload, type } as JarvisSseFrame
}

export async function streamJarvisChat(
  input: JarvisChatInput,
  callbacks: { onEvent(event: JarvisSseFrame): void },
  { signal, fetchImpl }: QueryOptions & { fetchImpl?: typeof fetch } = {}
): Promise<void> {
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
      if (frame) callbacks.onEvent(frame)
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
    const response = await jarvisFetch(
      '/api/jarvis/chat/stream',
      {
        method: 'POST',
        headers: { accept: 'text/event-stream' },
        body: JSON.stringify(input),
        signal
      },
      fetchImpl
    )
    reader = response.body?.getReader()
    if (!reader) throw new Error('贾维斯接口未返回对话流')
    const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (mime && mime !== 'text/event-stream') throw new Error('贾维斯接口未返回 SSE 响应')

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
