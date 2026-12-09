import { randomUUID } from 'node:crypto'

import type { AgentKernel, KernelMessageAttachment } from '../../../contracts/agentKernel.js'
import type { JarvisEventBus } from '../../../contracts/eventBus.js'
import { MAX_QQ_TURN_IMAGES } from '../../../contracts/qqKernelChannel.js'
import type {
  QqApprovalCommand,
  QqIncomingTurnInput,
  QqKernelRouteOutcome,
  QqKernelRouterPort,
  QqKernelSettings,
  QqParticipationDecision,
} from '../../../contracts/qqKernelChannel.js'
import type { CommitmentRecord, UnifiedScopeKey, UnifiedStoragePort } from '../../../contracts/unifiedStorage.js'
import { sanitizeFinalReplyText } from '../../conversation/domain/replySanitizer.js'
import { attachmentMetadata } from '../../kernel/domain/attachmentMetadata.js'
import { serializeUnifiedScopeKey } from '../../storage/domain/unifiedStorageDomain.js'
import { evaluateQqParticipation, parseQqApprovalCommand } from '../domain/qqParticipationPolicy.js'

export interface QqAgentKernelRouterOptions {
  readonly agentId: string
  readonly ownerUserId: string
  readonly ownerSessionId?: string
  readonly kernel: AgentKernel
  readonly storage: UnifiedStoragePort
  readonly eventBus?: JarvisEventBus
  readonly getSettings: () => QqKernelSettings
  readonly resumeAfterApproval?: boolean
  readonly now?: () => number
}

const approvalStatusText = {
  executed: '已批准并执行',
  not_found: '未找到操作',
  not_awaiting_approval: '操作已不在待审批列表中',
  unknown: '执行结果未确认',
  failed: '执行失败',
} as const

function truncateText(text: string, limit: number): string {
  const characters = Array.from(text)
  return characters.length <= limit ? text : `${characters.slice(0, limit - 1).join('')}…`
}

function approvalTitle(title: string): string {
  return truncateText(sanitizeFinalReplyText(title).replace(/\s+/gu, ' ').trim(), 80)
}

function matchingApprovals(pending: readonly CommitmentRecord[], commitmentId: string | undefined): readonly CommitmentRecord[] {
  if (commitmentId === undefined) return pending
  const exact = pending.find(record => record.id === commitmentId)
  if (exact) return [exact]
  return commitmentId.length >= 6 ? pending.filter(record => record.id.startsWith(commitmentId)) : []
}

async function sendReply(input: QqIncomingTurnInput, text: string): Promise<boolean> {
  if (!text || input.signal?.aborted) return false
  await input.sendReply(text)
  return true
}

async function loadInlineImages({ loadTurnImages, signal }: QqIncomingTurnInput): Promise<readonly KernelMessageAttachment[]> {
  if (!loadTurnImages || signal?.aborted) return []
  const deadline = AbortSignal.timeout(6_000)
  const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  let onAbort!: () => void
  const cancelled = new Promise<readonly KernelMessageAttachment[]>(resolve => {
    onAbort = () => resolve([])
    readSignal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const images = await Promise.race([loadTurnImages(readSignal), cancelled])
    return readSignal.aborted ? [] : images.filter(image => image.kind === 'image' && image.base64)
      .slice(0, MAX_QQ_TURN_IMAGES).map(({ url: _url, ...image }) => image)
  } catch {
    return []
  } finally {
    readSignal.removeEventListener('abort', onAbort)
  }
}

export function createQqAgentKernelRouter(options: QqAgentKernelRouterOptions): QqKernelRouterPort {
  const { agentId, ownerUserId, ownerSessionId = 'default', kernel, storage, eventBus, getSettings, now = Date.now } = options
  const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: `web:${ownerSessionId}` }
  const queues = new Map<string, Promise<void>>()
  const groupReplyTimes = new Map<string, number>()
  const stats = { ownerTurns: 0, groupTurns: 0, ambientRecorded: 0, approvalsHandled: 0, bypassedAdminCommands: 0 }

  function evaluate(input: QqIncomingTurnInput): QqParticipationDecision {
    const lastGroupReplyAt = input.conversationKind === 'group' ? groupReplyTimes.get(input.conversationId.trim()) : undefined
    return evaluateQqParticipation({
      ...input,
      ownerUserId,
      settings: getSettings(),
      ...(lastGroupReplyAt === undefined ? {} : { lastGroupReplyAt }),
      now: now(),
    })
  }

  async function publishApprovalUpdate(id: string, status: string, at: number): Promise<void> {
    await eventBus?.publish({
      category: 'approval_update',
      source: 'qq',
      severity: status === 'unknown' || status === 'failed' ? 'warn' : 'info',
      title: '审批状态更新',
      summary: `操作 ${id} 的审批状态为 ${status}。`,
      payload: { id, status },
      trustDomain: 'owner',
      agentId,
      scope: ownerScope,
      occurredAt: at,
    })
  }

  async function approvalReply(command: QqApprovalCommand, signal: AbortSignal | undefined): Promise<string> {
    const pending = await storage.commitments.list({ agentId, statuses: ['awaiting_approval'] })
    if (pending.length === 0) return '当前没有待审批操作。'
    if (command.kind === 'list') {
      return [`待审批操作（${pending.length} 项）`, ...pending.map(({ id, title }) => `${id} ${approvalTitle(title)}`)].join('\n')
    }

    const [target, other] = matchingApprovals(pending, command.commitmentId)
    if (!target) return '未找到指定的待审批操作。请回复「待审批」查看操作编号。'
    if (other) return '有多项待审批操作。请回复「待审批」查看列表，再附上完整操作编号。'
    if (signal?.aborted) return ''

    const { id } = target
    const at = now()
    if (command.kind === 'reject') {
      const rejected = await storage.commitments.reject(id, command.reason, at)
      if (!rejected) return `操作 ${id} 已不在待审批列表中。`
      await publishApprovalUpdate(id, rejected.status, at)
      return `已拒绝操作 ${id}。`
    }

    const { status, output, followUpReply } = await kernel.approvePendingAction(id, {
      approvedBy: `qq:${ownerUserId}`, now: at,
      ...(options.resumeAfterApproval ? { resumeTurn: true } : {}),
    })
    if (status !== 'not_found' && status !== 'not_awaiting_approval') await publishApprovalUpdate(id, status, at)
    const receipt = `${approvalStatusText[status]}（${id}）。`
    const detail = truncateText(sanitizeFinalReplyText(output).trim(), 500)
    const followUp = options.resumeAfterApproval ? sanitizeFinalReplyText(followUpReply).trim() : ''
    return [[receipt, detail].filter(Boolean).join('\n'), followUp].filter(Boolean).join('\n\n')
  }

  async function routeTurn(
    input: QqIncomingTurnInput,
    scope: UnifiedScopeKey,
    decision: QqParticipationDecision,
  ): Promise<QqKernelRouteOutcome> {
    const { reason, trustDomain, participate, directlyAddressed } = decision
    if (reason === 'qq_kernel_disabled') return { handled: false, replied: false, reason }
    if (!participate && (scope.scopeKind !== 'group' || reason === 'group_disabled')) {
      return { handled: false, replied: false, reason, trustDomain }
    }

    const outcome = { handled: true, replied: false, reason, trustDomain }
    const { signal, senderId, senderName, text, platformMessageId, replyToMessageId, quotedMessage, occurredAt,
      connectionId, accountId, mentionedUserIds } = input
    if (signal?.aborted) return outcome
    const metadata = input.attachments?.map(attachmentMetadata) ?? []
    const messageIdFields = {
      ...(platformMessageId === undefined ? {} : { platformMessageId }),
      ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
    }
    if (!participate) {
      const { inserted } = await storage.working.appendMessage({
        scope, senderId, senderName, role: 'user', text, createdAt: occurredAt,
        ...(metadata.length ? { attachmentsJson: JSON.stringify(metadata) } : {}),
        ...messageIdFields,
      })
      if (inserted) stats.ambientRecorded++
      return outcome
    }

    if (trustDomain === 'owner') {
      const command = parseQqApprovalCommand(text)
      if (command) {
        const reply = await approvalReply(command, signal)
        stats.approvalsHandled++
        return { ...outcome, replied: await sendReply(input, reply), reason: `approval_${command.kind}`, approvalAction: command.kind }
      }
    }

    let replyText = ''
    const approvalInstructions: string[] = []
    const images = await loadInlineImages(input)
    if (signal?.aborted) return outcome
    const attachments = images.length ? [...images, ...metadata.filter(item => item.kind !== 'image')] : metadata
    for await (const event of kernel.streamTurn({
      turnId: randomUUID(), platform: 'qq', scope, senderId, senderName, text, directlyAddressed, occurredAt,
      ...(attachments.length ? { attachments } : {}),
      ...messageIdFields,
      ...(connectionId === undefined ? {} : { connectionId }),
      ...(accountId === undefined ? {} : { accountId }),
      ...(mentionedUserIds === undefined ? {} : { mentionedUserIds }),
      ...(quotedMessage === undefined ? {} : { quotedMessage }),
      ...(signal === undefined ? {} : { signal }),
      isCurrent: () => !signal?.aborted,
      ensureCurrent: async () => { signal?.throwIfAborted() },
    })) {
      if (event.type === 'turn_complete' && event.result.status === 'skipped') return outcome
      if (event.type === 'text_delta') replyText += event.delta
      if (event.type === 'approval_required' && trustDomain === 'owner') {
        const { commitmentId, toolName } = event
        approvalInstructions.push(`[待确认操作 ${commitmentId}] ${approvalTitle(toolName)}\n回复「批准 ${commitmentId}」或「拒绝 ${commitmentId}」`)
      }
    }

    const finalReply = [sanitizeFinalReplyText(replyText).trim(), ...approvalInstructions].filter(Boolean).join('\n\n')
    const replied = await sendReply(input, finalReply)
    if (trustDomain === 'owner') stats.ownerTurns++
    if (scope.scopeKind === 'group') {
      stats.groupTurns++
      if (replied) groupReplyTimes.set(input.conversationId.trim(), now())
    }
    return { ...outcome, replied }
  }

  return {
    async handleIncomingMessage(input) {
      const decision = evaluate(input)
      if (decision.bypassToHostAdmin) {
        stats.bypassedAdminCommands++
        return { handled: false, replied: false, reason: decision.reason, trustDomain: decision.trustDomain }
      }
      if (decision.reason === 'qq_kernel_disabled') return { handled: false, replied: false, reason: decision.reason }

      const scope: UnifiedScopeKey = decision.trustDomain === 'owner' ? ownerScope : {
        trustDomain: 'public',
        agentId,
        scopeKind: input.conversationKind,
        scopeId: input.conversationKind === 'group' ? input.conversationId : input.senderId,
      }
      const scopeKey = serializeUnifiedScopeKey(scope)
      const previous = queues.get(scopeKey)
      // A queued group message must see any cooldown started by the previous turn.
      const turn = (previous ?? Promise.resolve()).then(() => routeTurn(input, scope, previous ? evaluate(input) : decision))
      const tail = turn.then(() => {}, () => {})
      queues.set(scopeKey, tail)
      try {
        return await turn
      } finally {
        if (queues.get(scopeKey) === tail) queues.delete(scopeKey)
      }
    },

    getStats() {
      return { ...stats }
    },
  }
}
