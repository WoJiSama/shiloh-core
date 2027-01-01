import type { KernelStreamEvent } from '../../../plugin-sdk/contracts/agentKernel'
import type { JarvisEvent } from '../../../plugin-sdk/contracts/eventBus'
import type {
  JarvisApprovalItem,
  JarvisChatAttachmentDto,
  JarvisChatMessageDto,
  JarvisChatTurnStatus,
  JarvisChatWorkspaceCapabilities,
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
  JarvisChatTurnStatus,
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

export interface JarvisSessionBinding {
  sessionId: string
  personaId: string
  title: string
  focusDeviceId: string | null
  revision: number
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

export function bindJarvisSession(sessionId: string, personaId: string, revision: number, options?: QueryOptions) {
  return requestJson<{ sessions: JarvisSessionBinding[] }>('/api/workspace-sessions', {
    method: 'POST', signal: options?.signal, body: JSON.stringify({ action: 'bind', sessionId, personaId, revision })
  })
}

export function fetchJarvisWorkspaceCapabilities(options?: QueryOptions) {
  return requestJson<JarvisChatWorkspaceCapabilities>('/api/jarvis/workspace', options)
}

export function fetchJarvisTurnStatus(sessionId: string, turnId: string, options?: QueryOptions) {
  return requestJson<JarvisChatTurnStatus>(
    `/api/jarvis/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}`, options
  )
}

export function jarvisChatErrorMessage(locale: string, code: string, fallback: string) {
  const messages = {
    budget_exhausted: ['今日模型调用额度已用尽，请在额度重置后重试。', 'The daily model call budget is exhausted. Try again after it resets.'],
    no_model: ['当前没有可用于此会话的模型。请检查模型配置。', 'No model is available for this chat. Check your model configuration.'],
    unauthorized: ['模型提供方拒绝了凭据。请检查模型配置。', 'The model provider rejected its credentials. Check your model configuration.'],
    rate_limited: ['模型提供方暂时限制了请求频率，请稍后重试。', 'The model provider is rate limiting requests. Try again shortly.'],
    private_model_unavailable: ['私有模型不可用。请到模型页检查凭据状态和公网 HTTPS 服务地址。', 'No private model is available. Check its credential status and public HTTPS address in Models.'],
    provider_rejected: ['模型服务拒绝了请求。请检查服务地址和模型配置。', 'The model provider rejected the request. Check the endpoint and model configuration.'],
    provider_timeout: ['模型请求超时。', 'The model timed out before completing the request.'],
    turn_unknown: ['模型可能已经处理此请求。请先查询状态，再决定是否发送新消息。', 'The model may have processed this turn. Check its status before sending a new message.'],
    turn_inflight: ['此请求仍在处理，请稍后查询状态。', 'This turn is still running. Check its status shortly.'],
    turn_cancelled: ['此请求已取消，可以重试。', 'This turn was cancelled and can be retried.'],
    turn_lease_expired: ['此请求在联系模型前已停止，可以重试。', 'This turn stopped before reaching the model and can be retried.'],
  }
  return Object.hasOwn(messages, code) ? messages[code as keyof typeof messages][locale === 'zh-CN' ? 0 : 1] : fallback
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
    personaId?: string
    bindingRevision?: number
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
