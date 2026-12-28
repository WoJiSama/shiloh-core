import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleJson, AgentConsoleService, AgentConsoleSseEvent } from '../../../packages/core/contracts/agentConsole.js'
import type { KernelMessageAttachment, KernelTurnInput } from '../../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceNodeGateway, DevicePlatformKind } from '../../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEvent, JarvisEventCategory, JarvisEventSeverity } from '../../../packages/plugin-sdk/contracts/eventBus.js'
import { WEB_CHAT_TITLE_LIMIT, WEB_SESSION_ID_PATTERN } from '../../../packages/plugin-sdk/contracts/jarvisWeb.js'
import type {
  JarvisApprovalItem, JarvisChatAttachmentDto, JarvisChatMessageDto, JarvisDeviceSummary, JarvisSessionSummary,
  JarvisTimelineNotification, JarvisWebServicePorts,
} from '../../../packages/plugin-sdk/contracts/jarvisWeb.js'
import { inspectWebChatAttachment, readWebChatAttachmentMetadata, WEB_CHAT_MAX_ATTACHMENTS, WEB_CHAT_MAX_REQUEST_BYTES } from '../../../packages/plugin-sdk/contracts/jarvisWebAttachments.js'
import type { UnifiedCommitmentStatus, UnifiedScopeKey, WorkingMessageRecord, WorkingSessionRecord } from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { validateDeviceId } from '../../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createSlidingStreamScreener, protectKernelText } from '../../../packages/plugin-sdk/modules/kernel/domain/kernelOutput.js'

const identifierPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u
const attachmentKinds = ['image', 'audio', 'video', 'file'] as const
const platforms = ['linux_server', 'nas', 'windows_pc', 'macos_pc', 'android', 'ios', 'smart_home', 'custom'] as const satisfies readonly DevicePlatformKind[]
const categories = ['schedule', 'webhook', 'device_alert', 'ops_metric', 'feed_update', 'approval_update', 'custom'] as const satisfies readonly JarvisEventCategory[]
const severities = ['info', 'warn', 'critical'] as const satisfies readonly JarvisEventSeverity[]
const pendingStatuses: readonly UnifiedCommitmentStatus[] = ['awaiting_approval', 'unknown']
const resolvedStatuses: readonly UnifiedCommitmentStatus[] = ['completed', 'cancelled', 'failed']
const recentResolvedLimit = 50
const clientTurnIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u

function invalidRequest(): never {
  throw new AgentConsoleError('invalid_request')
}

function jsonObject(value: AgentConsoleJson): Readonly<Record<string, AgentConsoleJson>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidRequest()
  return value as Readonly<Record<string, AgentConsoleJson>>
}

function text(value: unknown, maxLength = Infinity): string {
  if (typeof value !== 'string' || value.length > maxLength || !value.trim()) return invalidRequest()
  return value
}

function identifier(value: unknown, pattern = identifierPattern): string {
  if (typeof value !== 'string' || !pattern.test(value)) return invalidRequest()
  return value
}

function deviceId(value: unknown): string {
  if (typeof value !== 'string') return invalidRequest()
  try { return validateDeviceId(value) } catch { return invalidRequest() }
}

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  const match = choices.find(candidate => value === candidate)
  if (match === undefined) return invalidRequest()
  return match
}

function pageLimit(value: string | undefined): number {
  if (value === undefined) return 50
  if (!/^-?\d+$/u.test(value)) return invalidRequest()
  return Math.max(1, Math.min(200, Number(value)))
}

function pageSequence(value: string | undefined, minimum: number): number | undefined {
  if (value === undefined) return undefined
  const sequence = Number(value)
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(sequence) || sequence < minimum) return invalidRequest()
  return sequence
}

function chatAttachments(value: AgentConsoleJson | undefined): readonly KernelMessageAttachment[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > WEB_CHAT_MAX_ATTACHMENTS) return invalidRequest()
  return value.map((item: AgentConsoleJson) => {
    const attachment = jsonObject(item)
    if (Object.keys(attachment).some(key => !['kind', 'mime', 'name', 'url', 'base64'].includes(key))) return invalidRequest()
    const { mime, name, url, base64 } = attachment
    if (mime !== undefined && typeof mime !== 'string' || name !== undefined && typeof name !== 'string' ||
        url !== undefined && typeof url !== 'string' || base64 !== undefined && typeof base64 !== 'string') return invalidRequest()
    const attachmentInput = {
      kind: choice(attachment.kind, attachmentKinds),
      ...(mime === undefined ? {} : { mime }),
      ...(name === undefined ? {} : { name }),
      ...(url === undefined ? {} : { url }),
      ...(base64 === undefined ? {} : { base64 }),
    }
    const inspected = inspectWebChatAttachment(attachmentInput)
    if (!inspected) return invalidRequest()
    const { metadata } = inspected
    return {
      kind: metadata.kind,
      ...(metadata.name === undefined ? {} : { name: metadata.name }),
      ...(metadata.mime === undefined ? {} : { mime: metadata.mime }),
      ...(base64 === undefined || metadata.status === 'metadata_only' || metadata.status === 'unreadable' ? {} : { base64 }),
      webMetadata: metadata,
    }
  })
}

function pageCursor(value: string | undefined) {
  if (value === undefined) return undefined
  const [timestamp, id, ...rest] = value.split(':')
  const updatedAt = pageSequence(timestamp, 0)
  if (updatedAt === undefined || rest.length) return invalidRequest()
  return { updatedAt, scopeId: `web:${identifier(id, WEB_SESSION_ID_PATTERN)}` }
}

function parseStoredJson(value: string | null): unknown {
  if (value === null) return undefined
  try { return JSON.parse(value) as unknown } catch { return undefined }
}

function objectOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function compactText(value: string, limit: number): string {
  return value.trim().replace(/\s+/gu, ' ').slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')
}

function screenJsonValue(value: unknown, screen: (text: string) => string): unknown {
  if (typeof value === 'string') return screen(value)
  if (Array.isArray(value)) return value.map(item => screenJsonValue(item, screen))
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      result[screen(key)] = screenJsonValue(item, screen)
    }
    return result
  }
  return value
}

function screenEventRecord(event: JarvisEvent, screen: (text: string) => string): JarvisEvent {
  return {
    ...event,
    title: screen(event.title),
    summary: screen(event.summary),
    payload: screenJsonValue(event.payload, screen) as Readonly<Record<string, unknown>>,
  }
}

export function createStandaloneJarvisConsoleServices(ports: JarvisWebServicePorts & {workspaceSessions?:ReturnType<typeof import('./standaloneWorkspaceSessions.js').createWorkspaceSessions>}): readonly AgentConsoleService[] {
  const { agentId, ownerUserId, storage, kernel, deviceGateway, eventBus, allowsText, sanitizeText } = ports
  const now = ports.now ?? Date.now
  const knownSessionIds = new Set(['default'])
  const qualification = ports.scopedOwner ? { ownerUserId } : {}
  const roleScope = (id: string, personaId: string): UnifiedScopeKey =>
    ({trustDomain:'owner', agentId, ownerUserId, scopeKind:'owner', scopeId:'work:'+personaId+':'+id})
  const ownerScope = (id: string): UnifiedScopeKey => ({ trustDomain: 'owner', agentId, ...qualification, scopeKind: 'owner', scopeId: `web:${id}` })

  function screenText(text: string): string {
    return protectKernelText(text, allowsText)
  }

  function sanitizeReply(text: string): string {
    return protectKernelText(text, allowsText, sanitizeText)
  }

  function sessionSummary(id: string, session: WorkingSessionRecord & { firstUserText?: string; previewText?: string }) {
    const { scopeKey, activeSummary, lastSeq, updatedAt, createdAt, firstUserText, previewText } = session
    const savedTitle = objectOrUndefined(parseStoredJson(session.metadataJson))?.webTitle
    const rawTitle = (typeof savedTitle === 'string' && savedTitle.trim()) || firstUserText || (id === 'default' ? '默认会话' : id)
    return {
      ...(id==='default' && !firstUserText && !savedTitle ? {titleMessage:{code:'session_default',params:{},retryable:false}} : {}),
      sessionId: id, scopeKey, lastSeq, updatedAt, createdAt, activeSummary: sanitizeReply(activeSummary),
      title: compactText(screenText(rawTitle), WEB_CHAT_TITLE_LIMIT), preview: compactText(sanitizeReply(previewText ?? ''), 160),
    } satisfies JarvisSessionSummary
  }

  async function readSession(id: string) {
    const scope = ownerScope(id)
    const [stored] = await storage.working.listWebSessions?.({ agentId, ...qualification, scopeId: scope.scopeId, limit: 1, now: now() }) ?? []
    const session = stored ?? await storage.working.getSession(scope)
    return session && sessionSummary(id, session)
  }

  function toNotification(record: WorkingMessageRecord, metadata: Record<string, unknown> | undefined): JarvisTimelineNotification | undefined {
    if (record.role !== 'assistant') return undefined
    const kind = record.platformMessageId?.startsWith('jarvis-commitment:') ? 'reminder'
      : record.platformMessageId?.startsWith('jarvis-event:') ? 'event' : undefined
    if (!kind) return undefined
    const notification = objectOrUndefined(metadata?.notification)
    const channels = (value: unknown): string[] => Array.isArray(value) ? value.flatMap(item =>
      typeof item === 'string' ? [compactText(sanitizeReply(item), 120)] : []) : []
    return {
      kind, status: 'recorded', deliveredChannels: channels(notification?.deliveredChannels),
      failedChannels: channels(notification?.failedChannels), pendingChannels: channels(notification?.pendingChannels),
      ...(!notification ? { deliveryKnown: false } : {}),
      ...(notification?.settled === false ? { settled: false } : {}),
    }
  }

  function messageDto(record: WorkingMessageRecord): JarvisChatMessageDto {
    const { id, seq, role, senderId, senderName, text, createdAt, attachmentsJson } = record
    const parsed = parseStoredJson(attachmentsJson)
    const metadata = objectOrUndefined(parsed)
    const storedAttachments = Array.isArray(parsed) ? parsed : metadata?.attachments
    const attachments = role === 'user' && Array.isArray(storedAttachments)
      ? storedAttachments.slice(0, WEB_CHAT_MAX_ATTACHMENTS).flatMap(value => {
        const item = readWebChatAttachmentMetadata(value)
        if (!item) return []
        return [{ ...item, ...(item.name === undefined ? {} : { name: screenText(item.name) }),
          ...(item.mime === undefined ? {} : { mime: screenText(item.mime) }) }]
      }) : undefined
    const clientTurnId = metadata?.clientTurnId
    const notification = toNotification(record, metadata)
    return {
      id, seq, role, senderId, senderName: screenText(senderName), text: role === 'user' ? screenText(text) : sanitizeReply(text), createdAt,
      ...(attachments?.length ? { attachments } : {}),
      ...(typeof clientTurnId === 'string' && clientTurnIdPattern.test(clientTurnId) ? { clientTurnId } : {}),
      ...(notification ? { notification } : {}),
    }
  }

  async function* streamChat(input: KernelTurnInput, sessionId: string): AsyncGenerator<AgentConsoleSseEvent> {
    // Sliding-window screener streams long safe replies live while still catching credentials split across deltas.
    const textScreener = allowsText || sanitizeText
      ? createSlidingStreamScreener({
        ...(allowsText ? { allowsText } : {}),
        ...(sanitizeText ? { sanitizeText } : {}),
      })
      : undefined
    const reasoningScreener = allowsText
      ? createSlidingStreamScreener({ allowsText })
      : undefined
    const observer = ports.observeOwnerTurn?.()
    let updatedAttachments: readonly JarvisChatAttachmentDto[] | undefined
    const onAttachmentAccessChanged = (attachments: readonly JarvisChatAttachmentDto[]) => {
      updatedAttachments = attachments.map(item => ({ ...item,
        ...(item.name === undefined ? {} : { name: screenText(item.name) }),
        ...(item.mime === undefined ? {} : { mime: screenText(item.mime) }),
      }))
    }
    try {
      for await (let event of kernel.streamTurn({ ...input, onAttachmentAccessChanged })) {
        if (updatedAttachments) {
          yield { event: 'attachment_access', data: { type: 'attachment_access', attachments: updatedAttachments } as unknown as AgentConsoleJson }
          updatedAttachments = undefined
        }
        observer?.onEvent(event)
        switch (event.type) {
          case 'text_delta':
            if (textScreener) {
              for (const delta of textScreener.push(event.delta)) {
                yield { event: 'text_delta', data: { type: 'text_delta', delta } }
              }
              continue
            }
            break
          case 'reasoning_delta':
            if (reasoningScreener) {
              for (const delta of reasoningScreener.push(event.delta)) {
                yield { event: 'reasoning_delta', data: { type: 'reasoning_delta', delta } }
              }
              continue
            }
            break
          case 'tool_call_result':
            event = { ...event, content: sanitizeReply(event.content) }
            break
          case 'approval_required':
            event = { ...event, summary: screenText(event.summary) }
            break
          case 'skipped':
            event = { ...event, reason: screenText(event.reason) }
            break
          case 'error':
            event = { ...event, message: screenText(event.message) }
            break
          case 'turn_complete': {
            try { await ports.onSessionUpdated?.(sessionId) } catch { /* A device refresh can fail independently of the Web turn. */ }
            const { result } = event
            let screenedReplyText = sanitizeReply(result.replyText)
            if (result.status !== 'aborted' && result.errorMessage === undefined) {
              if (reasoningScreener) {
                for (const delta of reasoningScreener.flush().deltas) {
                  yield { event: 'reasoning_delta', data: { type: 'reasoning_delta', delta } }
                }
              }
              if (textScreener) {
                const flushedText = textScreener.flush()
                for (const delta of flushedText.deltas) {
                  yield { event: 'text_delta', data: { type: 'text_delta', delta } }
                }
                if (flushedText.blocked && flushedText.finalText) {
                  screenedReplyText = flushedText.finalText
                } else if (flushedText.finalText && allowsText?.(result.replyText) !== false) {
                  screenedReplyText = flushedText.finalText
                }
              }
            }
            event = { ...event, result: {
              ...result,
              replyText: screenedReplyText,
              ...(result.errorMessage === undefined ? {} : { errorMessage: screenText(result.errorMessage) }),
              pendingApprovals: result.pendingApprovals.map(approval => ({
                ...approval, argumentsJson: screenText(approval.argumentsJson), summary: screenText(approval.summary),
              })),
            } }
            break
          }
        }
        yield { event: event.type, data: event as unknown as AgentConsoleJson }
      }
    } catch (error) {
      if (!input.signal?.aborted && input.isCurrent?.() !== false) observer?.onEvent({ type: 'error', code: 'turn_failed', message: '' })
      throw error
    } finally {
      observer?.close()
    }
  }

  async function* streamMessageChanges(id: string, signal: AbortSignal, afterRevision: number | undefined): AsyncGenerator<AgentConsoleSseEvent> {
    let lastSeq: number | undefined
    let revision = afterRevision
    let unchangedChecks = 0
    const scope = ownerScope(id)
    const batchSize = 20
    try {
      while (!signal.aborted) {
        const session = await storage.working.getSession(scope)
        if (signal.aborted) break
        const nextSeq = session?.lastSeq ?? 0
        const head = session?.version ?? 0
        if (nextSeq !== lastSeq || head !== revision) {
          const reset = revision !== undefined && head < revision
          const changes = revision !== undefined && head > revision
            ? await storage.working.listWebMessageChanges?.(scope, { afterRevision: revision, throughRevision: head,
              now: now(), limit: batchSize }) ?? [] : []
          if (signal.aborted) break
          revision = changes.length === batchSize ? changes.at(-1)!.revision : head
          unchangedChecks = 0
          lastSeq = nextSeq
          yield { event: 'messages_changed', data: {
            sessionId: id, lastSeq, revision, ...(reset ? { reset: true } : {}),
            ...(changes.length ? { changedMessages: changes.map(({ record }) => messageDto(record)) } : {}),
          } as unknown as AgentConsoleJson }
          if (revision < head) continue
        } else if (++unchangedChecks >= 10) {
          unchangedChecks = 0
          yield { event: 'heartbeat', data: { sessionId: id } }
        }
        await delay(1500, undefined, { signal })
      }
    } catch (error) {
      if (!signal.aborted) throw error
    }
  }

  function approvalTarget(query:Readonly<Record<string,string>>) {
    if (query.sessionId===undefined && query.personaId===undefined) return undefined
    const id=identifier(query.sessionId,WEB_SESSION_ID_PATTERN)
    const bound=ports.workspaceSessions?.bind(id,query.personaId)
    if (!bound) throw new AgentConsoleError('forbidden')
    return roleScope(id,bound.personaId)
  }
  async function approvalForAgent(id: string, query:Readonly<Record<string,string>>) {
    const target=approvalTarget(query)
    const record = await storage.commitments.get(id)
    if (!record || record.agentId !== agentId || (target && (record.target.scopeId!==target.scopeId ||
        record.target.scopeKind!==target.scopeKind || record.target.trustDomain!==target.trustDomain ||
        record.target.ownerUserId!==target.ownerUserId || record.target.agentId!==target.agentId))) throw new AgentConsoleError('not_found')
    return record
  }

  async function publishApprovalUpdate(id: string, status: string, occurredAt: number) {
    await eventBus?.publish({
      category: 'approval_update', source: 'console', severity: status === 'unknown' || status === 'failed' ? 'warn' : 'info',
      title: 'Approval updated', summary: `Approval ${id} is ${status}`, payload: { id, status }, trustDomain: 'owner', agentId, occurredAt,
    })
  }

  function ensureDeviceOwner(gateway: DeviceNodeGateway, id: string) {
    const connected = gateway.listConnectedDevices().find(device => device.deviceId === id)
    if (connected && connected.ownerUserId !== ownerUserId) {
      throw new AgentConsoleError('not_found')
    }
    const known = gateway.listKnownDevices?.().find(device => device.deviceId === id)
    if (known && known.ownerUserId !== ownerUserId) {
      throw new AgentConsoleError('not_found')
    }
  }

  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'jarvis.sessions.read'({ query }) {
      const limit = pageLimit(query.limit)
      const after = pageCursor(query.cursor)
      const search = query.q?.trim()
      if (search && search.length > 160) return invalidRequest()
      let summaries: JarvisSessionSummary[]
      if (storage.working.listWebSessions) {
        const sessions = await storage.working.listWebSessions({ agentId, ...qualification, limit: limit + 1, now: now(),
          ...(after === undefined ? {} : { after }), ...(search ? { query: search } : {}) })
        summaries = sessions.flatMap(session => {
          const id = session.scope.scopeId.slice(4)
          return WEB_SESSION_ID_PATTERN.test(id) ? [sessionSummary(id, session)] : []
        })
      } else {
        for (const id of await ports.listSessionIds?.() ?? []) if (WEB_SESSION_ID_PATTERN.test(id)) knownSessionIds.add(id)
        const sessions = await Promise.all([...knownSessionIds].map(readSession))
        const searchable = search?.toLowerCase()
        summaries = sessions.filter((session): session is JarvisSessionSummary => Boolean(session &&
          (!after || session.updatedAt < after.updatedAt || session.updatedAt === after.updatedAt && `web:${session.sessionId}` > after.scopeId) &&
          (!searchable || [session.sessionId, session.title, session.preview].some(part => part.toLowerCase().includes(searchable)))))
          .sort((a, b) => b.updatedAt - a.updatedAt || (a.sessionId < b.sessionId ? -1 : 1))
      }
      const sessions = summaries.slice(0, limit)
      const boundary = sessions.at(-1)
      const nextCursor = boundary && summaries.length > limit ? `${boundary.updatedAt}:${boundary.sessionId}` : null
      return { kind: 'json', value: { sessions, nextCursor } as unknown as AgentConsoleJson }
    },

    async 'jarvis.sessions.rename'({ params, body }, context) {
      const id = identifier(params.sessionId, WEB_SESSION_ID_PATTERN)
      ports.workspaceSessions?.bind(id,undefined)
      const title = compactText(text(jsonObject(body).title, WEB_CHAT_TITLE_LIMIT), WEB_CHAT_TITLE_LIMIT)
      if (title !== screenText(title)) return invalidRequest()
      if (!storage.working.renameWebSession) throw new AgentConsoleError('unavailable')
      context.ensureCurrent()
      if (!await storage.working.renameWebSession(ownerScope(id), title)) throw new AgentConsoleError('not_found')
      return { kind: 'json', value: { session: await readSession(id) } }
    },

    async 'jarvis.messages.read'({ params, query }) {
      const id = identifier(params.sessionId, WEB_SESSION_ID_PATTERN)
      const bound = ports.workspaceSessions?.bind(id,query.personaId)
      const scope = bound ? roleScope(id,bound.personaId) : ownerScope(id)
      const limit = pageLimit(query.limit)
      const beforeSeq = pageSequence(query.beforeSeq, 1)
      const afterSeq = pageSequence(query.afterSeq, 0)
      if (beforeSeq !== undefined && afterSeq !== undefined) return invalidRequest()
      // Sample the revision first so changes committed during the history read will be replayed by the stream.
      const revision = (await storage.working.getSession(scope))?.version ?? 0
      const [session, records] = await Promise.all([
        bound ? null : readSession(id),
        storage.working.listRecentMessages(scope, { limit: limit + 1, roles: ['user', 'assistant'], now: now(),
          ...(beforeSeq === undefined ? {} : { beforeSeq }), ...(afterSeq === undefined ? {} : { afterSeq }) }),
      ])
      const hasMore = records.length > limit
      const page = afterSeq === undefined ? records.slice(-limit) : records.slice(0, limit)
      const messages = page.map(messageDto)
      return { kind: 'json', value: { sessionId: id, session, messages, revision,
        nextBeforeSeq: hasMore && afterSeq === undefined ? messages[0]!.seq : null,
        nextAfterSeq: hasMore && afterSeq !== undefined ? messages.at(-1)!.seq : null,
      } as unknown as AgentConsoleJson }
    },

    async 'jarvis.messages.stream'({ params, query }, context) {
      const id = identifier(params.sessionId, WEB_SESSION_ID_PATTERN)
      ports.workspaceSessions?.bind(id,undefined)
      return { kind: 'sse', stream: streamMessageChanges(id, context.signal, pageSequence(query.afterRevision, 0)) }
    },

    async 'jarvis.chat.stream'(request, context) {
      const body = jsonObject(request.body)
      const id = identifier(body.sessionId === undefined ? 'default' : body.sessionId, WEB_SESSION_ID_PATTERN)
      if (['targetDeviceId','agentId','ownerUserId','tenantId','focusDeviceId'].some(k=>Object.hasOwn(body,k))) return invalidRequest()
      const bound = ports.workspaceSessions?.bind(id,body.personaId,body.revision)
      if (bound && body.revision!==bound.revision) return invalidRequest()
      const valid = () => {
        if (!context.isCurrent()) return false
        try { return !bound || !!ports.workspaceSessions?.bind(id,bound.personaId,bound.revision) } catch { return false }
      }
      const message = text(body.text, 32_000)
      if (screenText(message) !== message) return invalidRequest()
      const attachments = chatAttachments(body.attachments)
      if (attachments?.some(({ name, mime }) => name && screenText(name) !== name || mime && screenText(mime) !== mime)) return invalidRequest()
      const clientTurnId = body.clientTurnId === undefined ? undefined : identifier(body.clientTurnId, clientTurnIdPattern)
      const occurredAt = now()
      context.ensureCurrent()
      if (!storage.working.listWebSessions) knownSessionIds.add(id)
      return { kind: 'sse', stream: streamChat({
        turnId: randomUUID(), platform: 'web', scope: bound ? roleScope(id,bound.personaId) : ownerScope(id),
        ...(bound ? {personaId:bound.personaId,...(bound.focusDeviceId?{targetDeviceId:bound.focusDeviceId}:{})} : {}), senderId: ownerUserId, senderName: context.principal.username ?? 'Owner',
        text: message, ...(attachments === undefined ? {} : { attachments }), directlyAddressed: true, occurredAt,
        ...(clientTurnId === undefined ? {} : { clientTurnId }),
        signal: context.signal, isCurrent: valid, ensureCurrent: async () => { context.ensureCurrent(); if (!valid()) throw new AgentConsoleError('conflict') },
      }, id) }
    },

    async 'jarvis.approvals.read'({ query }) {
      const includeResolved = query.includeResolved === 'true'
      const statuses = includeResolved ? [...pendingStatuses, ...resolvedStatuses] : pendingStatuses
      const target=approvalTarget(query)
      const records = await storage.commitments.list({ agentId, statuses, ...(target ? {target} : {}) })
      const pending = records.filter(record => pendingStatuses.includes(record.status))
      const resolved = includeResolved ? records.filter(record => resolvedStatuses.includes(record.status))
        .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, recentResolvedLimit) : []
      const approvals = [...pending, ...resolved].map(({ id, title, kind, riskTier, status, payloadJson, createdBy, scheduleAt,
        createdAt, updatedAt, failureReason, resultJson }) => ({
        id, title: screenText(title), kind, riskTier, status, payloadJson: screenText(payloadJson), createdBy, scheduleAt,
        createdAt, updatedAt,
        failureReason: failureReason === null ? null : screenText(failureReason),
        resultJson: resultJson === null ? null : screenText(resultJson),
        allowedActions: status === 'awaiting_approval' ? ['approve', 'reject'] : [],
      } satisfies JarvisApprovalItem))
      return { kind: 'json', value: { approvals } }
    },

    async 'jarvis.approvals.approve'({ params, body, query }, context) {
      const id = text(params.id)
      const resume = jsonObject(body).resume === true
      await approvalForAgent(id,query)
      const at = now()
      context.ensureCurrent()
      const { status, output, followUpReply } = await kernel.approvePendingAction(id, {
        approvedBy: context.principal.username ?? ownerUserId, now: at, ...(resume ? { resumeTurn: true } : {}),
      })
      if (status === 'not_found') throw new AgentConsoleError('not_found')
      if (status === 'not_awaiting_approval') throw new AgentConsoleError('conflict')
      await publishApprovalUpdate(id, status, at)
      const followUp = resume && followUpReply ? sanitizeReply(followUpReply) : ''
      return { kind: 'json', value: {
        ok: true, id, status, output: output === undefined ? null : screenText(output),
        ...(followUp ? { followUpReply: followUp } : {}),
      } }
    },

    async 'jarvis.approvals.reject'(request, context) {
      const id = text(request.params.id)
      const body = jsonObject(request.body)
      const reason = body.reason === undefined ? 'rejected_by_owner' : text(body.reason)
      const record = await approvalForAgent(id,request.query)
      if (record.status !== 'awaiting_approval') throw new AgentConsoleError('conflict')
      const at = now()
      context.ensureCurrent()
      const rejected = await storage.commitments.reject(id, reason, at)
      if (!rejected) throw new AgentConsoleError('conflict')
      await publishApprovalUpdate(id, 'cancelled', at)
      return { kind: 'json', value: { ok: true, id, status: 'cancelled' } }
    },

    async 'jarvis.devices.read'() {
      if (!deviceGateway) return { kind: 'json', value: { available: false, devices: [] } }
      const known = deviceGateway.listKnownDevices?.(ownerUserId)
      const devices = known
        ? known.filter(device => device.ownerUserId === ownerUserId).map(({
          deviceId, name, platform, version, online, connectedAt, lastHeartbeatAt, lastSeenAt, capabilities,
        }) => ({
          deviceId, name, platform, ownerUserId, version, online,
          connectedAt: connectedAt ?? lastSeenAt,
          lastHeartbeatAt: lastHeartbeatAt ?? lastSeenAt,
          lastSeenAt,
          capabilities: capabilities.map(({ name, description, declaredRiskTier, readOnly, reversible }) => ({
            name, description, ...(declaredRiskTier === undefined ? {} : { declaredRiskTier }),
            ...(readOnly === undefined ? {} : { readOnly }), ...(reversible === undefined ? {} : { reversible }),
          })),
        } satisfies JarvisDeviceSummary))
        : deviceGateway.listConnectedDevices().filter(device => device.ownerUserId === ownerUserId)
          .map(({ deviceId, name, platform, version, connectedAt, lastHeartbeatAt, capabilities }) => ({
            deviceId, name, platform, ownerUserId, version, online: true, connectedAt, lastHeartbeatAt, lastSeenAt: lastHeartbeatAt,
            capabilities: capabilities.map(({ name, description, declaredRiskTier, readOnly, reversible }) => ({
              name, description, ...(declaredRiskTier === undefined ? {} : { declaredRiskTier }),
              ...(readOnly === undefined ? {} : { readOnly }), ...(reversible === undefined ? {} : { reversible }),
            })),
          } satisfies JarvisDeviceSummary))
      return { kind: 'json', value: { available: true, devices } }
    },

    async 'jarvis.devices.pair'(request, context) {
      if (!deviceGateway) throw new AgentConsoleError('unavailable')
      const body = jsonObject(request.body)
      const id = deviceId(body.deviceId)
      const name = text(body.name, 256)
      const platform = choice(body.platform, platforms)
      const { ttlMs } = body
      const at = now()
      if (/[\u0000-\u001f\u007f]/u.test(name) || ttlMs !== undefined &&
          (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(at + ttlMs))) return invalidRequest()
      ensureDeviceOwner(deviceGateway, id)
      context.ensureCurrent()
      const ticket = deviceGateway.issuePairingTicket({ deviceId: id, name, platform, ownerUserId,
        ...(ttlMs === undefined ? {} : { ttlMs }), now: at })
      return { kind: 'json', value: { ok: true, deviceId: ticket.deviceId, pairingCode: ticket.token, expiresAt: ticket.expiresAt } }
    },

    async 'jarvis.devices.revoke'(request, context) {
      if (!deviceGateway) throw new AgentConsoleError('unavailable')
      const id = deviceId(request.params.deviceId)
      const body = jsonObject(request.body)
      const reason = body.reason === undefined ? undefined : text(body.reason)
      ensureDeviceOwner(deviceGateway, id)
      context.ensureCurrent()
      const revoked = deviceGateway.revokeDevice(id, reason)
      return { kind: 'json', value: { ok: true, deviceId: id, revoked } }
    },

    async 'jarvis.events.read'({ query }) {
      if (!eventBus) return { kind: 'json', value: { available: false, events: [], stats: null } }
      const category = query.category === undefined ? undefined : choice(query.category, categories)
      const severity = query.severity === undefined ? undefined : choice(query.severity, severities)
      const events = eventBus.listRecent({ agentId, limit: pageLimit(query.limit),
        ...(category === undefined ? {} : { category }), ...(severity === undefined ? {} : { severity }) })
        .map(event => screenEventRecord(event, screenText))
      return { kind: 'json', value: { available: true, events: events as unknown as AgentConsoleJson, stats: eventBus.getStats() } }
    },

    async 'jarvis.events.ingest'(request, context) {
      if (!eventBus) throw new AgentConsoleError('unavailable')
      const source = identifier(request.params.source)
      const body = jsonObject(request.body)
      const title = text(body.title, 160)
      const summary = text(body.summary, 2000)
      const severity = choice(body.severity === undefined ? 'info' : body.severity, severities)
      const category = choice(body.category === undefined ? 'webhook' : body.category, categories)
      const dedupeKey = body.dedupeKey === undefined ? undefined : text(body.dedupeKey)
      const payload = body.payload === undefined ? undefined : jsonObject(body.payload)
      if (allowsText?.(title) === false || allowsText?.(summary) === false ||
          (dedupeKey !== undefined && allowsText?.(dedupeKey) === false) ||
          (payload !== undefined && allowsText?.(JSON.stringify(payload)) === false)) {
        return invalidRequest()
      }
      const occurredAt = now()
      context.ensureCurrent()
      const receipt = await eventBus.publish({ trustDomain: 'owner', agentId, source, title, summary, severity, category,
        ...(dedupeKey === undefined ? {} : { dedupeKey }), ...(payload === undefined ? {} : { payload }), occurredAt })
      return { kind: 'json', value: { ok: true, receipt: receipt as unknown as AgentConsoleJson } }
    },
  }

  return AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    return handle ? [{ ...service, handle,
      ...(service.operation === 'jarvis.chat.stream' ? { maxBodyBytes: WEB_CHAT_MAX_REQUEST_BYTES } : {}),
    }] : []
  })
}
