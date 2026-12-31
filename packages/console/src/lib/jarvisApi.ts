import type { KernelStreamEvent } from '../../../plugin-sdk/contracts/agentKernel'
import type { JarvisEvent } from '../../../plugin-sdk/contracts/eventBus'
import type {
  JarvisApprovalItem,
  JarvisChatAttachmentDto,
  JarvisChatMessageDto,
  JarvisDeviceSummary,
  JarvisSessionSummary
} from '../../../plugin-sdk/contracts/jarvisWeb'
import { createJarvisTransport, isRecord, queryPath } from './jarvisTransport'

export type {
  KernelTurnClassification,
  PendingApprovalSummary
} from '../../../plugin-sdk/contracts/agentKernel'
export type { DevicePlatformKind } from '../../../plugin-sdk/contracts/deviceGateway'
export type { JarvisEvent } from '../../../plugin-sdk/contracts/eventBus'
export type {
  JarvisApprovalItem,
  JarvisChatAttachmentDto,
  JarvisChatMessageDto,
  JarvisDeviceSummary,
  JarvisSessionSummary
} from '../../../plugin-sdk/contracts/jarvisWeb'
export type { ActionRiskTier } from '../../../plugin-sdk/contracts/unifiedStorage'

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
  readonly personaId?: string
  readonly revision?: number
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

const { requestJson, postJson, streamSse } = createJarvisTransport({
  announceUnauthorizedAfterAbort: true,
  missingStreamMessage: '接口未返回对话流'
})

async function requestList<T>(path: string, key: string, options?: QueryOptions): Promise<T[]> {
  const data = await requestJson<unknown>(path, options)
  const items = isRecord(data) ? data[key] : data
  if (!Array.isArray(items)) throw new Error('Hespera Hub 接口返回了无效的列表')
  return items as T[]
}


export async function fetchJarvisSessions(
  options?: QueryOptions & { cursor?: string; q?: string }
) {
  const path = queryPath('/api/jarvis/sessions', { cursor: options?.cursor, q: options?.q })
  const data = await requestJson<{ sessions: JarvisSessionSummary[]; nextCursor?: string | null }>(
    path,
    { signal: options?.signal }
  )
  if (!Array.isArray(data.sessions)) throw new Error('Hespera Hub 接口返回了无效的会话列表')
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
  options?: QueryOptions & { beforeSeq?: number; afterSeq?: number; personaId?:string }
) {
  const path = queryPath(`/api/jarvis/sessions/${encodeURIComponent(sessionId)}/messages`, {
    limit,
    personaId: options?.personaId,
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
  if (!Array.isArray(data.messages)) throw new Error('Hespera Hub 接口返回了无效的消息列表')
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
  return requestList<JarvisEvent>(queryPath('/api/jarvis/events', { limit }), 'events', options)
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


export function streamJarvisChat(
  input: JarvisChatInput,
  callbacks: { onAccepted?(): void; onEvent(event: JarvisSseFrame): void },
  { signal, fetchImpl }: QueryOptions & { fetchImpl?: typeof fetch } = {}
): Promise<void> {
  return streamSse(
    '/api/jarvis/chat/stream',
    { method: 'POST', body: JSON.stringify(input), signal },
    (type, payload) => {
      if (!frameTypes.has(type)) return
      if (type === 'error' && typeof payload.error === 'string' && payload.message === undefined) {
        callbacks.onEvent({ type, code: payload.error, message: '对话请求失败' })
        return
      }
      callbacks.onEvent({ ...payload, type } as JarvisSseFrame)
    },
    { fetchImpl, onAccepted: callbacks.onAccepted }
  )
}

export function streamJarvisMessages(
  sessionId: string,
  onChanged: (change: JarvisMessagesChanged) => void,
  { signal, afterRevision }: QueryOptions & { afterRevision?: number } = {}
) {
  return streamSse(
    queryPath(`/api/jarvis/sessions/${encodeURIComponent(sessionId)}/messages/stream`, { afterRevision }),
    { signal },
    (type, frame) => {
      if (type === 'messages_changed' && typeof frame.lastSeq === 'number' && Number.isSafeInteger(frame.lastSeq)) {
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
