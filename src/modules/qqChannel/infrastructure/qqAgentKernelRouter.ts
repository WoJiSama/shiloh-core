import { createHash, randomUUID } from 'node:crypto'

import type { AgentKernel, KernelMessageAttachment, ParticipationPreCheck } from '../../../contracts/agentKernel.js'
import type { DeliveryReceipt } from '../../../contracts/delivery.js'
import type { JarvisEventBus } from '../../../contracts/eventBus.js'
import { MAX_QQ_TURN_IMAGES } from '../../../contracts/qqKernelChannel.js'
import type {
  QqApprovalCommand,
  QqIncomingTurnInput,
  QqKernelRouteOutcome,
  QqKernelRouterPort,
  QqKernelSettings,
  QqParticipationDecision,
  QqReplyDeliveryReceipt,
} from '../../../contracts/qqKernelChannel.js'
import type { CommitmentRecord, UnifiedScopeKey, UnifiedStoragePort, WorkingMessageInput } from '../../../contracts/unifiedStorage.js'
import { sanitizeFinalReplyText } from '../../conversation/domain/replySanitizer.js'
import { attachmentMetadata } from '../../kernel/domain/attachmentMetadata.js'
import { serializeUnifiedScopeKey } from '../../storage/domain/unifiedStorageDomain.js'
import { evaluateQqParticipation, parseQqApprovalCommand, resolveGroupPolicy } from '../domain/qqParticipationPolicy.js'

export interface QqAgentKernelRouterOptions {
  readonly agentId: string
  readonly ownerUserId: string
  readonly ownerSessionId?: string
  readonly kernel: AgentKernel
  readonly storage: UnifiedStoragePort
  readonly eventBus?: JarvisEventBus
  readonly getSettings: () => QqKernelSettings
  readonly addressPreCheck?: ParticipationPreCheck
  readonly onAddressCheck?: (input: QqIncomingTurnInput, reason: string) => void
  readonly resumeAfterApproval?: boolean
  readonly now?: () => number
  readonly onDelivery?: (input: QqIncomingTurnInput, receipt: DeliveryReceipt) => void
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

function isCurrent(input: QqIncomingTurnInput): boolean {
  return !input.signal?.aborted && input.isCurrent?.() !== false
}

async function ensureCurrent(input: QqIncomingTurnInput): Promise<void> {
  if (!isCurrent(input)) throw new DOMException('QQ turn is no longer current', 'AbortError')
  await input.ensureCurrent?.()
  if (!isCurrent(input)) throw new DOMException('QQ turn is no longer current', 'AbortError')
}

async function sendReply(input: QqIncomingTurnInput, text: string): Promise<QqReplyDeliveryReceipt | undefined> {
  if (!text) return undefined
  try { await ensureCurrent(input) }
  catch { return { state: 'failed', code: 'qq_reply_cancelled' } }
  try { return await input.sendReply(text) ?? { state: 'unknown' } }
  catch { return { state: 'unknown' } }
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
  const queues = new Map<string, Promise<void>>()
  const stats = { ownerTurns: 0, groupTurns: 0, ambientRecorded: 0, approvalsHandled: 0, bypassedAdminCommands: 0 }

  function evaluate(input: QqIncomingTurnInput, settings: QqKernelSettings, lastGroupReplyAt?: number): QqParticipationDecision {
    return evaluateQqParticipation({
      ...input,
      ownerUserId,
      settings,
      ...(lastGroupReplyAt === undefined ? {} : { lastGroupReplyAt }),
      now: now(),
    })
  }

  async function publishApprovalUpdate(scope: UnifiedScopeKey, id: string, status: string, at: number): Promise<void> {
    await eventBus?.publish({
      category: 'approval_update',
      source: 'qq',
      severity: status === 'unknown' || status === 'failed' ? 'warn' : 'info',
      title: '审批状态更新',
      summary: `操作 ${id} 的审批状态为 ${status}。`,
      payload: { id, status },
      trustDomain: 'owner',
      agentId: scope.agentId,
      scope,
      occurredAt: at,
    })
  }

  async function approvalReply(command: QqApprovalCommand, scope: UnifiedScopeKey, input: QqIncomingTurnInput): Promise<string> {
    const pending = (await storage.commitments.list({ agentId: scope.agentId, statuses: ['awaiting_approval'] }))
      .filter(record => record.trustDomain === 'owner')
    if (pending.length === 0) return '当前没有待审批操作。'
    if (command.kind === 'list') {
      return [`待审批操作（${pending.length} 项）`, ...pending.map(({ id, title }) => `${id} ${approvalTitle(title)}`)].join('\n')
    }

    const [target, other] = matchingApprovals(pending, command.commitmentId)
    if (!target) return '未找到指定的待审批操作。请回复「待审批」查看操作编号。'
    if (other) return '有多项待审批操作。请回复「待审批」查看列表，再附上完整操作编号。'
    await ensureCurrent(input)

    const { id } = target
    const at = now()
    if (command.kind === 'reject') {
      const rejected = await storage.commitments.reject(id, command.reason, at)
      if (!rejected) return `操作 ${id} 已不在待审批列表中。`
      await publishApprovalUpdate(scope, id, rejected.status, at)
      return `已拒绝操作 ${id}。`
    }

    const { status, output, followUpReply } = await kernel.approvePendingAction(id, {
      approvedBy: `qq:${ownerUserId}`, now: at,
      deferAssistantPersistence: true,
      ...(options.resumeAfterApproval ? { resumeTurn: true } : {}),
    })
    if (status !== 'not_found' && status !== 'not_awaiting_approval') await publishApprovalUpdate(scope, id, status, at)
    const receipt = `${approvalStatusText[status]}（${id}）。`
    const detail = truncateText(sanitizeFinalReplyText(output).trim(), 500)
    const followUp = options.resumeAfterApproval ? sanitizeFinalReplyText(followUpReply).trim() : ''
    return [[receipt, detail].filter(Boolean).join('\n'), followUp].filter(Boolean).join('\n\n')
  }

  function sharesGroupHistory(input: QqIncomingTurnInput, settings: QqKernelSettings): boolean {
    return input.accountId !== undefined && input.binding !== undefined && input.conversationKind === 'group' &&
      resolveGroupPolicy(settings, input.conversationId).shareHistoryAcrossAccounts === true
  }

  async function checkAddress(input: QqIncomingTurnInput, scope: UnifiedScopeKey, sharedGroup: boolean, candidateAlias: string) {
    const current = () => {
      const settings = getSettings()
      return isCurrent(input) && sharesGroupHistory(input, settings) === sharedGroup &&
        evaluate(input, settings).candidateAlias === candidateAlias
    }
    if (!current()) return 'group_alias_cancelled'
    if (!options.addressPreCheck) return 'group_alias_unavailable'
    const recentMessages = await storage.working.listRecentMessages(scope, { roles: ['user', 'assistant'], limit: 8, now: now() })
    try { await ensureCurrent(input) } catch { return 'group_alias_cancelled' }
    if (!current()) return 'group_alias_cancelled'
    let result
    try {
      result = await options.addressPreCheck({
        scope, senderId: input.senderId, senderName: input.senderName, text: input.text, candidateAlias,
        recentMessages: recentMessages.map(({ senderName, role, text }) => ({ senderName, role, text })),
      }, {
        ...(input.signal ? { signal: input.signal } : {}),
        isCurrent: current, ensureCurrent: () => ensureCurrent(input),
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return 'group_alias_cancelled'
    }
    try { await ensureCurrent(input) } catch { return 'group_alias_cancelled' }
    if (!current()) return 'group_alias_cancelled'
    if (result?.shouldRespond === true) return 'group_alias_addressed'
    return !result || result.reason === 'precheck_failed_closed' || result.reason === 'precheck_model_unconfigured'
      ? 'group_alias_unavailable' : 'group_alias_not_addressed'
  }

  async function routeTurn(
    input: QqIncomingTurnInput,
    scope: UnifiedScopeKey,
    decision: QqParticipationDecision,
    legacyScope: boolean,
    sharedGroup: boolean,
  ): Promise<QqKernelRouteOutcome> {
    const { reason, trustDomain, candidateAlias } = decision
    let { participate, directlyAddressed } = decision
    if (reason === 'qq_kernel_disabled') return { handled: false, replied: false, reason }
    if (!participate && (scope.scopeKind !== 'group' || reason === 'group_disabled')) {
      return { handled: false, replied: false, reason, trustDomain }
    }

    const outcome = { handled: true, replied: false, reason, trustDomain }
    const { signal, senderId, senderName, text, platformMessageId, replyToMessageId, quotedMessage, occurredAt,
      connectionId, accountId, mentionedUserIds } = input
    if (!isCurrent(input)) return outcome
    const receivingAccount = accountId ?? ''
    const key = platformMessageId ? createHash('sha256').update(JSON.stringify([
      receivingAccount, input.conversationKind, input.conversationId, platformMessageId,
    ])).digest('hex') : undefined
    await ensureCurrent(input)
    if (key !== undefined && platformMessageId !== undefined) {
      if (!storage.qq) throw new Error('QQ message processing storage is unavailable')
      const previous = storage.qq.claim({ key, scope, platformMessageId, legacyScope, now: now() })
      if (previous) return { ...outcome, reason: 'duplicate_message', previousProcessing: previous }
    }

    const workingId = (id: string) => sharedGroup ? `qq:${receivingAccount}:${id}` : id
    const workingPlatformMessageId = platformMessageId === undefined ? undefined : workingId(platformMessageId)
    const workingReplyToMessageId = replyToMessageId === undefined ? undefined : workingId(replyToMessageId)
    const nativeIds = {
      ...(platformMessageId === undefined ? {} : { platformMessageId }),
      ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
    }
    const workingIds = {
      ...(workingPlatformMessageId === undefined ? {} : { platformMessageId: workingPlatformMessageId }),
      ...(workingReplyToMessageId === undefined ? {} : { replyToMessageId: workingReplyToMessageId }),
    }

    async function finish(replyText = '', approvalAction?: 'list' | 'approve' | 'reject'): Promise<QqKernelRouteOutcome> {
      const receipt = await sendReply(input, replyText)
      const delivery = receipt?.state === 'sent' ? { state: receipt.state, messageId: receipt.messageId } : receipt
      const at = now()
      const assistant: WorkingMessageInput | undefined = receipt?.state === 'sent' ? {
        scope, senderId: scope.agentId, senderName: 'assistant', role: 'assistant',
        text: receipt.deliveredText ?? replyText, createdAt: at,
        platformMessageId: workingId(receipt.messageId),
        ...(workingPlatformMessageId === undefined ? {} : { replyToMessageId: workingPlatformMessageId }),
      } : undefined
      const cooldown = delivery?.state === 'sent' && scope.scopeKind === 'group' ? { scope, accountId: receivingAccount } : undefined
      if (delivery) {
        try { options.onDelivery?.(input, delivery) } catch { /* Observers do not affect processing. */ }
      }
      if (key !== undefined) {
        storage.qq!.finish({ key, state: delivery?.state ?? 'no_reply', now: at,
          ...(delivery?.state === 'sent' ? { messageId: delivery.messageId } : {}),
          ...(assistant === undefined ? {} : { assistant }), ...(cooldown === undefined ? {} : { cooldown }) })
      } else {
        if (assistant) await storage.working.appendMessage(assistant)
        if (cooldown) storage.qq?.noteReply(scope, receivingAccount, at)
      }
      return { ...outcome, replied: delivery?.state === 'sent', ...(delivery === undefined ? {} : { delivery }),
        ...(approvalAction === undefined ? {} : { reason: `approval_${approvalAction}`, approvalAction }) }
    }

    try {
      // Check only after the message claim. A rejected name must not trigger another ambient check.
      if (candidateAlias) {
        outcome.reason = await checkAddress(input, scope, sharedGroup, candidateAlias)
        try { options.onAddressCheck?.(input, outcome.reason) } catch { /* Diagnostics are best effort. */ }
        if (outcome.reason === 'group_alias_cancelled') return await finish()
        directlyAddressed = outcome.reason === 'group_alias_addressed'
        participate = directlyAddressed
      }
      const metadata = input.attachments?.map(attachmentMetadata) ?? []
      if (!participate) {
        const { inserted } = await storage.working.appendMessage({
          scope, senderId, senderName, role: 'user', text, createdAt: occurredAt,
          ...(metadata.length ? { attachmentsJson: JSON.stringify(metadata) } : {}),
          ...workingIds,
        })
        if (inserted) stats.ambientRecorded++
        return await finish()
      }

      if (trustDomain === 'owner') {
        const command = parseQqApprovalCommand(text)
        if (command) {
          const reply = await approvalReply(command, scope, input)
          stats.approvalsHandled++
          return await finish(reply, command.kind)
        }
      }

      const images = await loadInlineImages(input)
      if (!isCurrent(input)) return await finish()
      const attachments = images.length ? [...images, ...metadata.filter(item => item.kind !== 'image')] : metadata
      const result = await kernel.runTurn({
        turnId: key === undefined ? randomUUID() : `qq:${key}`, platform: 'qq', scope, senderId, senderName, text, directlyAddressed, occurredAt,
        deferAssistantPersistence: true, conversationId: input.conversationId,
        ...(input.binding === undefined ? {} : { personaId: input.binding.personaId }),
        ...(attachments.length ? { attachments } : {}),
        ...nativeIds,
        ...(workingPlatformMessageId === undefined ? {} : { workingPlatformMessageId }),
        ...(workingReplyToMessageId === undefined ? {} : { workingReplyToMessageId }),
        ...(connectionId === undefined ? {} : { connectionId }),
        ...(accountId === undefined ? {} : { accountId }),
        ...(mentionedUserIds === undefined ? {} : { mentionedUserIds }),
        ...(quotedMessage === undefined ? {} : { quotedMessage }),
        ...(signal === undefined ? {} : { signal }),
        isCurrent: () => isCurrent(input),
        ensureCurrent: () => ensureCurrent(input),
      })
      if (result.status === 'skipped' || result.status === 'aborted') return await finish()
      if (result.status === 'failed') {
        if (key !== undefined) storage.qq!.finish({ key, state: 'failed', now: now() })
        return { ...outcome, reason: 'kernel_turn_failed' }
      }

      // A saved approval survives an interrupted explanation. Never deliver the unfinished text.
      const approvalInstructions = trustDomain === 'owner' ? result.pendingApprovals.map(({ commitmentId, toolName }) =>
        `[待确认操作 ${commitmentId}] ${approvalTitle(toolName)}\n回复「批准 ${commitmentId}」或「拒绝 ${commitmentId}」`) : []
      const replyText = result.errorMessage === undefined ? sanitizeFinalReplyText(result.replyText).trim() : ''
      const finalReply = [replyText, ...approvalInstructions].filter(Boolean).join('\n\n')
      if (trustDomain === 'owner') stats.ownerTurns++
      if (scope.scopeKind === 'group') stats.groupTurns++
      return await finish(finalReply)
    } catch (error) {
      if (key !== undefined) storage.qq!.finish({ key, state: 'unknown', now: now() })
      throw error
    }
  }

  return {
    async handleIncomingMessage(input) {
      const settings = getSettings()
      const decision = evaluate(input, settings)
      if (decision.bypassToHostAdmin) {
        stats.bypassedAdminCommands++
        return { handled: false, replied: false, reason: decision.reason, trustDomain: decision.trustDomain }
      }
      if (decision.reason === 'qq_kernel_disabled') return { handled: false, replied: false, reason: decision.reason }

      const role = input.binding?.agentId ?? agentId
      const sharedGroup = sharesGroupHistory(input, settings)
      const legacyScope = !sharedGroup && (input.accountId === undefined || storage.qq?.isLegacyOwner(input.accountId, role) === true)
      const scopeKind = decision.trustDomain === 'owner' ? 'owner' : input.conversationKind
      const scopeId = sharedGroup ? `qq:shared:${input.conversationId}` : !legacyScope ? `qq:account:${input.accountId}:${input.conversationId}` :
        scopeKind === 'owner' ? `web:${ownerSessionId}` : input.conversationKind === 'group' ? input.conversationId : input.senderId
      const scope: UnifiedScopeKey = { trustDomain: decision.trustDomain, agentId: role, scopeKind, scopeId }
      const scopeKey = serializeUnifiedScopeKey(scope)
      const previous = queues.get(scopeKey)
      // A queued group message must see any cooldown started by the previous turn.
      const turn = (previous ?? Promise.resolve()).then(() => {
        const lastReplyAt = scopeKind === 'group' ? storage.qq?.lastReplyAt(scope, input.accountId ?? '') : undefined
        return routeTurn(input, scope, evaluate(input, getSettings(), lastReplyAt), legacyScope, sharedGroup)
      })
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
