import { randomUUID } from 'node:crypto'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../contracts/agentConsole.js'
import type { AgentConsoleJson, AgentConsoleService, AgentConsoleSseEvent } from '../contracts/agentConsole.js'
import type { KernelMessageAttachment, KernelTurnInput } from '../contracts/agentKernel.js'
import type { DeviceNodeGateway, DevicePlatformKind } from '../contracts/deviceGateway.js'
import type { JarvisEventCategory, JarvisEventSeverity } from '../contracts/eventBus.js'
import { WEB_SESSION_ID_PATTERN } from '../contracts/jarvisWeb.js'
import type {
  JarvisApprovalItem, JarvisChatMessageDto, JarvisDeviceSummary, JarvisSessionSummary, JarvisWebServicePorts,
} from '../contracts/jarvisWeb.js'
import type { UnifiedCommitmentStatus, UnifiedScopeKey, WorkingSessionRecord } from '../contracts/unifiedStorage.js'
import { validateDeviceId } from '../modules/devices/domain/deviceProtocol.js'
import { protectKernelText, screenedKernelDeltas } from '../modules/kernel/domain/kernelOutput.js'

const identifierPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u
const attachmentKinds = ['image', 'audio', 'video', 'file'] as const
const platforms = ['linux_server', 'nas', 'windows_pc', 'macos_pc', 'android', 'ios', 'smart_home', 'custom'] as const satisfies readonly DevicePlatformKind[]
const categories = ['schedule', 'webhook', 'device_alert', 'ops_metric', 'feed_update', 'approval_update', 'custom'] as const satisfies readonly JarvisEventCategory[]
const severities = ['info', 'warn', 'critical'] as const satisfies readonly JarvisEventSeverity[]
const pendingStatuses: readonly UnifiedCommitmentStatus[] = ['awaiting_approval', 'unknown']
const resolvedStatuses: readonly UnifiedCommitmentStatus[] = ['completed', 'cancelled', 'failed']
const recentResolvedLimit = 50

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

function beforeSequence(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const sequence = Number(value)
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(sequence) || sequence < 1) return invalidRequest()
  return sequence
}

function chatAttachments(value: AgentConsoleJson | undefined): readonly KernelMessageAttachment[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return invalidRequest()
  return value.map((item: AgentConsoleJson) => {
    const attachment = jsonObject(item)
    if (Object.keys(attachment).some(key => !['kind', 'mime', 'name', 'url', 'base64'].includes(key))) return invalidRequest()
    const { mime, name, url, base64 } = attachment
    if (mime !== undefined && typeof mime !== 'string' || name !== undefined && typeof name !== 'string' ||
        url !== undefined && typeof url !== 'string' || base64 !== undefined && typeof base64 !== 'string') return invalidRequest()
    return {
      kind: choice(attachment.kind, attachmentKinds),
      ...(mime === undefined ? {} : { mime }),
      ...(name === undefined ? {} : { name }),
      ...(url === undefined ? {} : { url }),
      ...(base64 === undefined ? {} : { base64 }),
    }
  })
}

function sessionSummary(id: string, session: WorkingSessionRecord) {
  const { scopeKey, activeSummary, lastSeq, updatedAt, createdAt } = session
  return { sessionId: id, scopeKey, activeSummary, lastSeq, updatedAt, createdAt } satisfies JarvisSessionSummary
}

export function createStandaloneJarvisConsoleServices(ports: JarvisWebServicePorts): readonly AgentConsoleService[] {
  const { agentId, ownerUserId, storage, kernel, deviceGateway, eventBus, allowsText, sanitizeText } = ports
  const now = ports.now ?? Date.now
  const knownSessionIds = new Set(['default'])
  const ownerScope = (id: string): UnifiedScopeKey => ({ trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: `web:${id}` })

  function screenText(text: string): string {
    return protectKernelText(text, allowsText)
  }

  function sanitizeReply(text: string): string {
    return protectKernelText(text, allowsText, sanitizeText)
  }

  async function* streamChat(input: KernelTurnInput, sessionId: string): AsyncGenerator<AgentConsoleSseEvent> {
    // Assemble guarded text before sending it so credentials split across deltas are caught.
    const buffer = allowsText || sanitizeText ? { text: [] as string[], reasoning: [] as string[] } : undefined
    const observer = ports.observeOwnerTurn?.()
    try {
      for await (let event of kernel.streamTurn(input)) {
        observer?.onEvent(event)
        switch (event.type) {
          case 'text_delta':
            if (buffer) {
              buffer.text.push(event.delta)
              continue
            }
            break
          case 'reasoning_delta':
            if (buffer) {
              buffer.reasoning.push(event.delta)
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
            if (buffer) {
              const reasoning = screenText(buffer.reasoning.join(''))
              for (const delta of screenedKernelDeltas('reasoning_delta', buffer.reasoning, reasoning)) {
                yield { event: delta.type, data: delta }
              }
              const reply = sanitizeReply(buffer.text.join(''))
              for (const delta of screenedKernelDeltas('text_delta', buffer.text, reply)) {
                yield { event: delta.type, data: delta }
              }
            }
            const { result } = event
            event = { ...event, result: {
              ...result,
              replyText: sanitizeReply(result.replyText),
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

  async function approvalForAgent(id: string) {
    const record = await storage.commitments.get(id)
    if (!record || record.agentId !== agentId) throw new AgentConsoleError('not_found')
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
    async 'jarvis.sessions.read'() {
      for (const id of await ports.listSessionIds?.() ?? []) {
        if (typeof id === 'string' && WEB_SESSION_ID_PATTERN.test(id)) knownSessionIds.add(id)
      }
      const sessions = await Promise.all([...knownSessionIds].map(async id => {
        const session = await storage.working.getSession(ownerScope(id))
        return session && sessionSummary(id, session)
      }))
      return { kind: 'json', value: { sessions: sessions.filter(session => session !== null).sort((a, b) => b.updatedAt - a.updatedAt) } }
    },

    async 'jarvis.messages.read'({ params, query }) {
      const id = identifier(params.sessionId, WEB_SESSION_ID_PATTERN)
      const scope = ownerScope(id)
      const limit = pageLimit(query.limit)
      const beforeSeq = beforeSequence(query.beforeSeq)
      const [session, records] = await Promise.all([
        storage.working.getSession(scope),
        storage.working.listRecentMessages(scope, { limit, roles: ['user', 'assistant'], ...(beforeSeq === undefined ? {} : { beforeSeq }), now: now() }),
      ])
      const messages = records.filter(record => record.role === 'user' || record.role === 'assistant')
        .map(({ id, seq, role, senderId, senderName, text, createdAt }) =>
        ({ id, seq, role, senderId, senderName: sanitizeReply(senderName), text: sanitizeReply(text), createdAt } satisfies JarvisChatMessageDto))
      return { kind: 'json', value: { sessionId: id, session: session && sessionSummary(id, session), messages } }
    },

    async 'jarvis.chat.stream'(request, context) {
      const body = jsonObject(request.body)
      const id = identifier(body.sessionId === undefined ? 'default' : body.sessionId, WEB_SESSION_ID_PATTERN)
      const message = text(body.text, 32_000)
      const attachments = chatAttachments(body.attachments)
      const occurredAt = now()
      context.ensureCurrent()
      knownSessionIds.add(id)
      return { kind: 'sse', stream: streamChat({
        turnId: randomUUID(), platform: 'web', scope: ownerScope(id), senderId: ownerUserId, senderName: context.principal.username ?? 'Owner',
        text: message, ...(attachments === undefined ? {} : { attachments }), directlyAddressed: true, occurredAt,
        signal: context.signal, isCurrent: () => context.isCurrent(), ensureCurrent: async () => { context.ensureCurrent() },
      }, id) }
    },

    async 'jarvis.approvals.read'({ query }) {
      const includeResolved = query.includeResolved === 'true'
      const statuses = includeResolved ? [...pendingStatuses, ...resolvedStatuses] : pendingStatuses
      const records = await storage.commitments.list({ agentId, statuses })
      const pending = records.filter(record => pendingStatuses.includes(record.status))
      const resolved = includeResolved ? records.filter(record => resolvedStatuses.includes(record.status))
        .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, recentResolvedLimit) : []
      const approvals = [...pending, ...resolved].map(({ id, title, kind, riskTier, status, payloadJson, createdBy, scheduleAt,
        createdAt, updatedAt, failureReason, resultJson }) => ({ id, title, kind, riskTier, status, payloadJson, createdBy, scheduleAt,
        createdAt, updatedAt, failureReason, resultJson } satisfies JarvisApprovalItem))
      return { kind: 'json', value: { approvals } }
    },

    async 'jarvis.approvals.approve'({ params, body }, context) {
      const id = text(params.id)
      const resume = jsonObject(body).resume === true
      await approvalForAgent(id)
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
      const record = await approvalForAgent(id)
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
      const occurredAt = now()
      context.ensureCurrent()
      const receipt = await eventBus.publish({ trustDomain: 'owner', agentId, source, title, summary, severity, category,
        ...(dedupeKey === undefined ? {} : { dedupeKey }), ...(payload === undefined ? {} : { payload }), occurredAt })
      return { kind: 'json', value: { ok: true, receipt: receipt as unknown as AgentConsoleJson } }
    },
  }

  return AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    return handle ? [{ ...service, handle }] : []
  })
}
