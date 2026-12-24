import { createHash, randomUUID } from 'node:crypto'

import type { AgentKernel, KernelMessageAttachment, ParticipationPreCheck, ParticipationPreCheckResult } from '../../../contracts/agentKernel.js'
import type { DeliveryReceipt } from '../../../contracts/delivery.js'
import type { JarvisEventBus } from '../../../contracts/eventBus.js'
import { MAX_QQ_TURN_IMAGES } from '../../../contracts/qqKernelChannel.js'
import type {
  QqApprovalCommand,
  QqIncomingNudgeInput,
  QqIncomingTurnInput,
  QqKernelRouteOutcome,
  QqKernelRouterPort,
  QqKernelSettings,
  QqNudgeRouteOutcome,
  QqParticipationDecision,
  QqReplyDeliveryReceipt,
} from '../../../contracts/qqKernelChannel.js'
import type { CommitmentRecord, UnifiedScopeKey, UnifiedStoragePort, WorkingMessageInput } from '../../../contracts/unifiedStorage.js'
import { sanitizeFinalReplyText } from '../../conversation/domain/replySanitizer.js'
import { attachmentMetadata } from '../../kernel/domain/attachmentMetadata.js'
import { serializeUnifiedScopeKey } from '../../storage/domain/unifiedStorageDomain.js'
import { createGroupHighlightDetector, type GroupHighlightTrigger } from '../domain/groupHighlightDetector.js'
import { createGroupFloorTracker, evaluateActiveFloorCandidate, shouldQuoteGroupReply } from '../domain/qqGroupFloor.js'
import {
  createQqMicroInteractionPolicy,
  isShortWakeSetupMessage,
  type QqMicroInteractionPolicy,
} from '../domain/qqMicroInteractionPolicy.js'
import {
  evaluateQqParticipation,
  parseNaturalQqApproval,
  parseQqApprovalCommand,
  resolveGroupPolicy,
} from '../domain/qqParticipationPolicy.js'
import { planQqReplyDelivery, resolveQqEmojiReactionId } from '../domain/qqReplyFormatter.js'
import {
  createQqMessageCoalescer,
  DEFAULT_NORMAL_WINDOW_MS,
  DEFAULT_WAKE_WINDOW_MS,
  mergeQqIncomingBatch,
} from './qqMessageCoalescer.js'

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
  readonly coalesce?: {
    readonly enabled?: boolean
    readonly wakeWindowMs?: number
    readonly normalWindowMs?: number
  }
  readonly multiBeat?: {
    readonly enabled?: boolean
    readonly maxBeats?: number
    readonly delayEnabled?: boolean
  }
  readonly floorWindowMs?: number
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly microInteractionPolicy?: QqMicroInteractionPolicy
  readonly onGroupHighlight?: (trigger: GroupHighlightTrigger, scope: UnifiedScopeKey) => void | Promise<void>
}

const approvalStatusText = {
  executed: '已批准并执行',
  not_found: '未找到操作',
  not_awaiting_approval: '操作已不在待审批列表中',
  unknown: '执行结果未确认',
  failed: '执行失败',
} as const

const NATURAL_APPROVAL_MAX_AGE_MS = 15 * 60_000
const NATURAL_APPROVAL_MAX_TEXT_LENGTH = 24
const MAX_APPROVAL_MESSAGE_LINKS = 256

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

function isCurrent(input: { readonly signal?: AbortSignal; readonly isCurrent?: () => boolean }): boolean {
  return !input.signal?.aborted && input.isCurrent?.() !== false
}

async function ensureCurrent(input: {
  readonly signal?: AbortSignal
  readonly isCurrent?: () => boolean
  readonly ensureCurrent?: () => Promise<void>
}): Promise<void> {
  if (!isCurrent(input)) throw new DOMException('QQ turn is no longer current', 'AbortError')
  await input.ensureCurrent?.()
  if (!isCurrent(input)) throw new DOMException('QQ turn is no longer current', 'AbortError')
}

async function sendSingleReply(
  input: {
    readonly signal?: AbortSignal
    readonly isCurrent?: () => boolean
    readonly ensureCurrent?: () => Promise<void>
    readonly sendReply: (text: string, options?: { readonly replyToMessageId?: string }) => Promise<QqReplyDeliveryReceipt | void>
  },
  text: string,
  replyToMessageId?: string,
): Promise<QqReplyDeliveryReceipt | undefined> {
  if (!text) return undefined
  try { await ensureCurrent(input) }
  catch { return { state: 'failed', code: 'qq_reply_cancelled' } }
  try {
    const receipt = replyToMessageId !== undefined
      ? await input.sendReply(text, { replyToMessageId })
      : await input.sendReply(text)
    return receipt ?? { state: 'unknown' }
  } catch {
    return { state: 'unknown' }
  }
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

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function buildMessageKey(
  receivingAccount: string,
  conversationKind: 'private' | 'group',
  conversationId: string,
  platformMessageId: string,
): string {
  return createHash('sha256').update(JSON.stringify([
    receivingAccount, conversationKind, conversationId, platformMessageId,
  ])).digest('hex')
}

export function createQqAgentKernelRouter(options: QqAgentKernelRouterOptions): QqKernelRouterPort {
  const { agentId, ownerUserId, ownerSessionId = 'default', kernel, storage, eventBus, getSettings, now = Date.now } = options
  const queues = new Map<string, Promise<void>>()
  const stats = { ownerTurns: 0, groupTurns: 0, ambientRecorded: 0, approvalsHandled: 0, bypassedAdminCommands: 0 }

  const floorTracker = createGroupFloorTracker(
    options.floorWindowMs !== undefined ? { floorWindowMs: options.floorWindowMs } : {},
  )
  const microPolicy = options.microInteractionPolicy ?? createQqMicroInteractionPolicy()
  const highlightDetector = createGroupHighlightDetector()
  const approvalMessageLinks = new Map<string, string>()

  const multiBeatEnabled = options.multiBeat?.enabled !== false
  const multiBeatMaxBeats = options.multiBeat?.maxBeats
  const multiBeatDelayEnabled = options.multiBeat?.delayEnabled ?? Boolean(options.sleep)
  const sleepFn = options.sleep ?? defaultSleep

  function recordApprovalMessageLink(scopeKey: string, messageId: string, commitmentId: string): void {
    const mapKey = `${scopeKey}\u0000${messageId}`
    if (approvalMessageLinks.has(mapKey)) approvalMessageLinks.delete(mapKey)
    approvalMessageLinks.set(mapKey, commitmentId)
    while (approvalMessageLinks.size > MAX_APPROVAL_MESSAGE_LINKS) {
      const oldest = approvalMessageLinks.keys().next().value
      if (oldest === undefined) break
      approvalMessageLinks.delete(oldest)
    }
  }

  function lookupApprovalMessageLink(scopeKey: string, replyToMessageId: string | undefined): string | undefined {
    if (!replyToMessageId) return undefined
    return approvalMessageLinks.get(`${scopeKey}\u0000${replyToMessageId}`)
  }

  function hasImageAttachment(input: QqIncomingTurnInput): boolean {
    return input.attachments?.some(attachment => attachment.kind === 'image') === true
  }

  function sharesGroupHistory(
    input: { readonly accountId?: string; readonly binding?: { readonly agentId: string }; readonly conversationKind: 'private' | 'group'; readonly conversationId: string },
    settings: QqKernelSettings,
  ): boolean {
    return input.accountId !== undefined && input.binding !== undefined && input.conversationKind === 'group' &&
      resolveGroupPolicy(settings, input.conversationId).shareHistoryAcrossAccounts === true
  }

  function resolveScopeInfo(
    input: {
      readonly conversationKind: 'private' | 'group'
      readonly conversationId: string
      readonly senderId: string
      readonly accountId?: string
      readonly binding?: { readonly agentId: string; readonly personaId: string }
    },
    settings: QqKernelSettings,
  ): { scope: UnifiedScopeKey; scopeKey: string; legacyScope: boolean; sharedGroup: boolean } {
    const trustDomain = input.conversationKind === 'private' && input.senderId === ownerUserId ? 'owner' : 'public'
    const role = input.binding?.agentId ?? agentId
    const sharedGroup = sharesGroupHistory(input, settings)
    const legacyScope = !sharedGroup && (input.accountId === undefined || storage.qq?.isLegacyOwner(input.accountId, role) === true)
    const scopeKind = trustDomain === 'owner' ? 'owner' : input.conversationKind
    const scopeId = sharedGroup
      ? `qq:shared:${input.conversationId}`
      : !legacyScope
        ? `qq:account:${input.accountId}:${input.conversationId}`
        : scopeKind === 'owner'
          ? `web:${ownerSessionId}`
          : input.conversationKind === 'group'
            ? input.conversationId
            : input.senderId
    const scope: UnifiedScopeKey = { trustDomain, agentId: role, scopeKind, scopeId }
    return { scope, scopeKey: serializeUnifiedScopeKey(scope), legacyScope, sharedGroup }
  }

  function evaluate(
    input: QqIncomingTurnInput,
    settings: QqKernelSettings,
    lastGroupReplyAt?: number,
    recentSpeakers?: readonly { readonly senderId: string; readonly senderName: string }[],
  ): QqParticipationDecision {
    const hasImage = hasImageAttachment(input)
    return evaluateQqParticipation({
      ...input,
      ownerUserId,
      settings,
      ...(lastGroupReplyAt === undefined ? {} : { lastGroupReplyAt }),
      ...(recentSpeakers === undefined ? {} : { recentSpeakers }),
      ...(input.accountId === undefined ? {} : { botAccountId: input.accountId }),
      ...(hasImage ? { hasImage: true } : {}),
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

  async function resolveOwnerApprovalCommand(
    text: string,
    scope: UnifiedScopeKey,
    scopeKey: string,
    replyToMessageId: string | undefined,
  ): Promise<QqApprovalCommand | null> {
    const command = parseQqApprovalCommand(text)
    const repliedToApprovalId = lookupApprovalMessageLink(scopeKey, replyToMessageId)

    if (command !== null) {
      if (command.kind !== 'list' && command.commitmentId !== undefined && /^\d+$/u.test(command.commitmentId)) {
        const pending = (await storage.commitments.list({ agentId: scope.agentId, statuses: ['awaiting_approval'] }))
          .filter(record => record.trustDomain === 'owner')
        const hasExact = pending.some(record => record.id === command.commitmentId)
        if (!hasExact && pending.length > 0) {
          const indexed = parseNaturalQqApproval(text, {
            pendingIds: pending.map(record => record.id),
            ...(repliedToApprovalId === undefined ? {} : { repliedToApprovalId }),
          })
          if (indexed) return indexed
        }
      }
      return command
    }

    if (text.trim().length > NATURAL_APPROVAL_MAX_TEXT_LENGTH) return null
    const currentNow = now()
    const pending = (await storage.commitments.list({ agentId: scope.agentId, statuses: ['awaiting_approval'] }))
      .filter(record =>
        record.trustDomain === 'owner' &&
        (record.id === repliedToApprovalId || currentNow - record.createdAt <= NATURAL_APPROVAL_MAX_AGE_MS),
      )
    if (pending.length === 0) return null
    return parseNaturalQqApproval(text, {
      pendingIds: pending.map(record => record.id),
      ...(repliedToApprovalId === undefined ? {} : { repliedToApprovalId }),
    })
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

  async function runStructuredPreCheck(
    input: QqIncomingTurnInput,
    scope: UnifiedScopeKey,
    sharedGroup: boolean,
    mode: 'floor_followup' | 'ambient',
    activeFloor?: {
      readonly lastInterlocutorId: string
      readonly lastInterlocutorName: string
      readonly lastBotTextExcerpt: string
      readonly secondsSinceBotReply: number
      readonly interveningOtherCount: number
    },
  ): Promise<{ cancelled: true } | { cancelled: false; result?: ParticipationPreCheckResult }> {
    const current = () => {
      const settings = getSettings()
      return isCurrent(input) &&
        sharesGroupHistory(input, settings) === sharedGroup &&
        settings.enabled &&
        settings.groupChatEnabled &&
        resolveGroupPolicy(settings, input.conversationId).enabled
    }
    if (!current()) return { cancelled: true }
    if (!options.addressPreCheck) return { cancelled: false }

    const currentNow = now()
    const recentMessages = await storage.working.listRecentMessages(scope, { roles: ['user', 'assistant'], limit: 8, now: currentNow })
    try { await ensureCurrent(input) } catch { return { cancelled: true } }
    if (!current()) return { cancelled: true }

    const hasImage = hasImageAttachment(input)
    let result: ParticipationPreCheckResult | undefined
    try {
      result = await options.addressPreCheck({
        scope,
        mode,
        senderId: input.senderId,
        senderName: input.senderName,
        text: input.text,
        ...(activeFloor === undefined ? {} : { activeFloor }),
        ...(input.quotedMessage ? { quotedTarget: input.quotedMessage.senderName ?? input.quotedMessage.text.slice(0, 80) } : {}),
        ...(hasImage ? { hasImage: true } : {}),
        recentMessages: recentMessages.map(message => ({
          senderName: message.senderName,
          role: message.role,
          text: message.text,
          secondsAgo: Math.max(0, Math.floor((currentNow - message.createdAt) / 1000)),
        })),
      }, {
        ...(input.signal ? { signal: input.signal } : {}),
        isCurrent: current,
        ensureCurrent: () => ensureCurrent(input),
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return { cancelled: true }
      return { cancelled: false }
    }
    try { await ensureCurrent(input) } catch { return { cancelled: true } }
    if (!current()) return { cancelled: true }
    return result === undefined ? { cancelled: false } : { cancelled: false, result }
  }

  async function enqueueScoped<T>(scopeKey: string, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(scopeKey)
    const turn = (previous ?? Promise.resolve()).then(work)
    const tail = turn.then(() => {}, () => {})
    queues.set(scopeKey, tail)
    try {
      return await turn
    } finally {
      if (queues.get(scopeKey) === tail) queues.delete(scopeKey)
    }
  }

  async function routeTurn(
    input: QqIncomingTurnInput,
    scope: UnifiedScopeKey,
    scopeKey: string,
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

    const outcome: {
      handled: boolean
      replied: boolean
      reason: string
      trustDomain: typeof trustDomain
      reactionSent?: boolean
      beatsSent?: number
    } = { handled: true, replied: false, reason, trustDomain }
    const { signal, senderId, senderName, text, platformMessageId, replyToMessageId, quotedMessage, occurredAt,
      connectionId, accountId, mentionedUserIds } = input
    if (!isCurrent(input)) return outcome
    const receivingAccount = accountId ?? ''
    const key = platformMessageId
      ? buildMessageKey(receivingAccount, input.conversationKind, input.conversationId, platformMessageId)
      : undefined
    await ensureCurrent(input)
    if (key !== undefined && platformMessageId !== undefined) {
      if (!storage.qq) throw new Error('QQ message processing storage is unavailable')
      const previous = storage.qq.claim({ key, scope, platformMessageId, legacyScope, now: now() })
      if (previous) return { ...outcome, reason: 'duplicate_message', previousProcessing: previous }
    }

    // Snapshot floor before recording the current incoming message so intervening counts remain accurate.
    const floorSnapshotBefore = scope.scopeKind === 'group' ? floorTracker.getSnapshot(scopeKey, now()) : null
    const recentSpeakersBefore = scope.scopeKind === 'group' ? floorTracker.getRecentSpeakers(scopeKey, now()) : []
    if (scope.scopeKind === 'group') {
      floorTracker.recordUserMessage({
        groupKey: scopeKey,
        senderId,
        senderName,
        ...(platformMessageId === undefined ? {} : { messageId: platformMessageId }),
        occurredAt,
      })
      const highlight = highlightDetector.observeMessage({
        groupKey: scopeKey,
        senderId,
        senderName,
        ...(platformMessageId === undefined ? {} : { messageId: platformMessageId }),
        text,
        occurredAt,
        isBot: false,
      })
      if (highlight && options.onGroupHighlight) {
        try {
          const maybePromise = options.onGroupHighlight(highlight, scope)
          if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
            (maybePromise as Promise<void>).catch(() => { /* Observers do not affect processing. */ })
          }
        } catch {
          /* Observers do not affect processing. */
        }
      }
    }
    const seqAtTurnStart = scope.scopeKind === 'group' ? floorTracker.getMessageCount(scopeKey) : 0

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

    async function appendAmbientUserMessage(): Promise<void> {
      const metadata = input.attachments?.map(attachmentMetadata) ?? []
      const { inserted } = await storage.working.appendMessage({
        scope, senderId, senderName, role: 'user', text, createdAt: occurredAt,
        ...(metadata.length ? { attachmentsJson: JSON.stringify(metadata) } : {}),
        ...workingIds,
      })
      if (inserted) stats.ambientRecorded++
    }

    async function finish(
      replyText = '',
      approvalAction?: 'list' | 'approve' | 'reject',
      finishOptions?: {
        readonly taskFirst?: boolean
        readonly hasPendingApproval?: boolean
        readonly pendingApprovalCommitmentId?: string
      },
    ): Promise<QqKernelRouteOutcome> {
      let lastSentReceipt: Extract<QqReplyDeliveryReceipt, { state: 'sent' }> | undefined
      let failedReceipt: Exclude<QqReplyDeliveryReceipt, { state: 'sent' }> | undefined
      const deliveredParts: string[] = []
      let beatsSent = 0

      if (replyText) {
        const plan = approvalAction !== undefined || !multiBeatEnabled
          ? { mode: 'single' as const, beats: [{ text: replyText, delayBeforeMs: 0 }] }
          : planQqReplyDelivery({
              text: replyText,
              userText: text,
              isGroup: scope.scopeKind === 'group',
              ...(finishOptions?.taskFirst === undefined ? {} : { isFormalOrTask: finishOptions.taskFirst }),
              ...(finishOptions?.hasPendingApproval === undefined ? {} : { hasPendingApproval: finishOptions.hasPendingApproval }),
              enabled: multiBeatEnabled,
              ...(multiBeatMaxBeats === undefined ? {} : { maxBeats: multiBeatMaxBeats }),
            })

        const intervening = scope.scopeKind === 'group'
          ? Math.max(0, floorTracker.getMessageCount(scopeKey) - seqAtTurnStart)
          : 0
        const shouldQuote = shouldQuoteGroupReply({
          isGroup: scope.scopeKind === 'group',
          interveningMessages: intervening,
          elapsedSinceTriggerMs: Math.max(0, now() - occurredAt),
          hasPlatformMessageId: Boolean(platformMessageId),
        })

        for (let i = 0; i < plan.beats.length; i += 1) {
          const beat = plan.beats[i]!
          if (i > 0 && multiBeatDelayEnabled && beat.delayBeforeMs > 0) {
            try {
              await sleepFn(beat.delayBeforeMs, input.signal)
            } catch {
              if (!lastSentReceipt) failedReceipt = { state: 'failed', code: 'qq_reply_cancelled' }
              break
            }
          }
          try {
            await ensureCurrent(input)
          } catch {
            if (!lastSentReceipt) failedReceipt = { state: 'failed', code: 'qq_reply_cancelled' }
            break
          }
          const quoteId = i === 0 && shouldQuote && platformMessageId !== undefined ? platformMessageId : undefined
          const receipt = await sendSingleReply(input, beat.text, quoteId)
          if (receipt?.state === 'sent') {
            lastSentReceipt = receipt
            beatsSent += 1
            deliveredParts.push(receipt.deliveredText ?? beat.text)
          } else {
            if (!lastSentReceipt) failedReceipt = receipt ?? { state: 'unknown' }
            break
          }
        }
      }

      const effectiveReceipt: QqReplyDeliveryReceipt | undefined = lastSentReceipt ?? failedReceipt
      const delivery: DeliveryReceipt | undefined = effectiveReceipt?.state === 'sent'
        ? { state: effectiveReceipt.state, messageId: effectiveReceipt.messageId }
        : effectiveReceipt
      const at = now()
      const deliveredCombinedText = deliveredParts.length > 0 ? deliveredParts.join('\n\n') : replyText
      const assistant: WorkingMessageInput | undefined = lastSentReceipt ? {
        scope, senderId: scope.agentId, senderName: 'assistant', role: 'assistant',
        text: deliveredCombinedText, createdAt: at,
        platformMessageId: workingId(lastSentReceipt.messageId),
        ...(workingPlatformMessageId === undefined ? {} : { replyToMessageId: workingPlatformMessageId }),
      } : undefined
      const cooldown = delivery?.state === 'sent' && scope.scopeKind === 'group' ? { scope, accountId: receivingAccount } : undefined

      if (scope.scopeKind === 'group' && delivery?.state === 'sent') {
        floorTracker.recordBotReply({
          groupKey: scopeKey,
          interlocutorId: senderId,
          interlocutorName: senderName,
          replyMessageId: delivery.messageId,
          replyTextExcerpt: deliveredCombinedText,
          repliedAt: at,
        })
      }
      if (finishOptions?.pendingApprovalCommitmentId !== undefined && delivery?.state === 'sent') {
        recordApprovalMessageLink(scopeKey, delivery.messageId, finishOptions.pendingApprovalCommitmentId)
      }
      if (delivery) {
        try { options.onDelivery?.(input, delivery) } catch { /* Observers do not affect processing. */ }
      }
      if (key !== undefined) {
        storage.qq!.finish({
          key, state: delivery?.state ?? 'no_reply', now: at,
          ...(delivery?.state === 'sent' ? { messageId: delivery.messageId } : {}),
          ...(assistant === undefined ? {} : { assistant }),
          ...(cooldown === undefined ? {} : { cooldown }),
        })
      } else {
        if (assistant) await storage.working.appendMessage(assistant)
        if (cooldown) storage.qq?.noteReply(scope, receivingAccount, at)
      }
      return {
        ...outcome,
        replied: delivery?.state === 'sent',
        ...(delivery === undefined ? {} : { delivery }),
        ...(beatsSent > 1 ? { beatsSent } : {}),
        ...(approvalAction === undefined ? {} : { reason: `approval_${approvalAction}`, approvalAction }),
      }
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

      // Active Floor Disambiguation for unaddressed follow-ups in a group.
      if (
        scope.scopeKind === 'group' &&
        !participate &&
        !candidateAlias &&
        (outcome.reason === 'group_addressed_only_ambient' || outcome.reason === 'group_ambient_not_relevant')
      ) {
        const settings = getSettings()
        const floorDecision = evaluateActiveFloorCandidate({
          snapshot: floorSnapshotBefore,
          recentSpeakers: recentSpeakersBefore,
          text,
          senderId,
          ...(accountId === undefined ? {} : { botAccountId: accountId }),
          ...(input.mentionedBot === undefined ? {} : { mentionedBot: input.mentionedBot }),
          ...(mentionedUserIds === undefined ? {} : { mentionedUserIds }),
          ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
          ...(input.repliedToBot === undefined ? {} : { repliedToBot: input.repliedToBot }),
          wakeAliases: settings.wakeAliases,
          now: now(),
          ...(options.floorWindowMs === undefined ? {} : { floorWindowMs: options.floorWindowMs }),
        })
        if (floorDecision.eligible && options.addressPreCheck && floorSnapshotBefore) {
          const check = await runStructuredPreCheck(input, scope, sharedGroup, 'floor_followup', {
            lastInterlocutorId: floorSnapshotBefore.lastInterlocutorId,
            lastInterlocutorName: floorSnapshotBefore.lastInterlocutorName,
            lastBotTextExcerpt: floorSnapshotBefore.lastBotTextExcerpt,
            secondsSinceBotReply: floorDecision.secondsSinceBotReply,
            interveningOtherCount: floorSnapshotBefore.interveningOtherCount,
          })
          if (check.cancelled) return await finish()
          if (check.result?.shouldRespond === true && check.result.action !== 'silent') {
            participate = true
            directlyAddressed = true
            outcome.reason = 'group_floor_followup'
          }
        }
      }

      // Ambient React-Only / Sticker Micro-Presence check (avoids calling main LLM for social moments).
      if (scope.scopeKind === 'group' && participate && !directlyAddressed) {
        const isSocialAmbient = outcome.reason === 'group_ambient_social'
        const shouldCheckRelevantAmbient =
          outcome.reason === 'group_ambient_relevant' && Boolean(options.addressPreCheck && input.sendReaction)

        if (isSocialAmbient) {
          if (!options.addressPreCheck || (!input.sendReaction && !input.sendSticker) || !microPolicy.canReact(scopeKey, now())) {
            await appendAmbientUserMessage()
            return await finish()
          }
          const check = await runStructuredPreCheck(input, scope, sharedGroup, 'ambient')
          if (check.cancelled) return await finish()
          const verdict = check.result
          if (verdict?.action === 'react' && verdict.shouldRespond === true) {
            await appendAmbientUserMessage()
            const emojiId = resolveQqEmojiReactionId(verdict.emojiCue)
            if (emojiId && platformMessageId && input.sendReaction && microPolicy.canReact(scopeKey, now())) {
              let reacted = false
              try {
                const res = await input.sendReaction(platformMessageId, emojiId)
                reacted = res !== false
              } catch {
                reacted = false
              }
              if (reacted) {
                microPolicy.recordReact(scopeKey, now())
                outcome.reactionSent = true
                outcome.reason = 'group_ambient_reacted'
              }
            }
            return await finish()
          }
          if (verdict?.action === 'sticker' && verdict.shouldRespond === true && verdict.emojiCue) {
            await appendAmbientUserMessage()
            if (input.sendSticker && microPolicy.canReact(scopeKey, now())) {
              let sent = false
              try {
                const res = await input.sendSticker(verdict.emojiCue)
                sent = res !== false
              } catch {
                sent = false
              }
              if (sent) {
                microPolicy.recordReact(scopeKey, now())
                outcome.reactionSent = true
                outcome.reason = 'group_ambient_reacted'
              }
            }
            return await finish()
          }
          if (verdict?.action !== 'reply' || verdict.shouldRespond !== true) {
            await appendAmbientUserMessage()
            return await finish()
          }
        } else if (shouldCheckRelevantAmbient) {
          const check = await runStructuredPreCheck(input, scope, sharedGroup, 'ambient')
          if (check.cancelled) return await finish()
          const verdict = check.result
          if (verdict?.action === 'react' && verdict.shouldRespond === true) {
            await appendAmbientUserMessage()
            const emojiId = resolveQqEmojiReactionId(verdict.emojiCue)
            if (emojiId && platformMessageId && input.sendReaction && microPolicy.canReact(scopeKey, now())) {
              let reacted = false
              try {
                const res = await input.sendReaction(platformMessageId, emojiId)
                reacted = res !== false
              } catch {
                reacted = false
              }
              if (reacted) {
                microPolicy.recordReact(scopeKey, now())
                outcome.reactionSent = true
                outcome.reason = 'group_ambient_reacted'
              }
            }
            return await finish()
          }
          if (verdict?.action === 'sticker' && verdict.shouldRespond === true && verdict.emojiCue) {
            await appendAmbientUserMessage()
            if (input.sendSticker && microPolicy.canReact(scopeKey, now())) {
              let sent = false
              try {
                const res = await input.sendSticker(verdict.emojiCue)
                sent = res !== false
              } catch {
                sent = false
              }
              if (sent) {
                microPolicy.recordReact(scopeKey, now())
                outcome.reactionSent = true
                outcome.reason = 'group_ambient_reacted'
              }
            }
            return await finish()
          }
          if (verdict?.action === 'silent' || verdict?.shouldRespond === false) {
            await appendAmbientUserMessage()
            return await finish()
          }
        }
      }

      const metadata = input.attachments?.map(attachmentMetadata) ?? []
      if (!participate) {
        await appendAmbientUserMessage()
        return await finish()
      }

      if (trustDomain === 'owner') {
        const command = await resolveOwnerApprovalCommand(text, scope, scopeKey, replyToMessageId)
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
      const singlePendingId = trustDomain === 'owner' && result.pendingApprovals.length === 1
        ? result.pendingApprovals[0]!.commitmentId
        : undefined
      return await finish(finalReply, undefined, {
        taskFirst: result.classification.taskFirst,
        hasPendingApproval: approvalInstructions.length > 0,
        ...(singlePendingId === undefined ? {} : { pendingApprovalCommitmentId: singlePendingId }),
      })
    } catch (error) {
      if (key !== undefined) storage.qq!.finish({ key, state: 'unknown', now: now() })
      throw error
    }
  }

  async function processSingleInput(input: QqIncomingTurnInput): Promise<QqKernelRouteOutcome> {
    const settings = getSettings()
    const { scope, scopeKey, legacyScope, sharedGroup } = resolveScopeInfo(input, settings)
    return enqueueScoped(scopeKey, () => {
      const liveSettings = getSettings()
      const lastReplyAt = scope.scopeKind === 'group' ? storage.qq?.lastReplyAt(scope, input.accountId ?? '') : undefined
      const recentSpeakers = scope.scopeKind === 'group' ? floorTracker.getRecentSpeakers(scopeKey, now()) : undefined
      return routeTurn(input, scope, scopeKey, evaluate(input, liveSettings, lastReplyAt, recentSpeakers), legacyScope, sharedGroup)
    })
  }

  const coalesceEnabled = options.coalesce?.enabled === true
  const wakeWindowMs = options.coalesce?.wakeWindowMs ?? DEFAULT_WAKE_WINDOW_MS
  const normalWindowMs = options.coalesce?.normalWindowMs ?? DEFAULT_NORMAL_WINDOW_MS

  const coalescer = coalesceEnabled
    ? createQqMessageCoalescer<QqIncomingTurnInput, QqKernelRouteOutcome>({
        wakeWindowMs,
        normalWindowMs,
        getKey(item) {
          const { scopeKey } = resolveScopeInfo(item, getSettings())
          return `${scopeKey}\u0000${item.senderId}`
        },
        getWindowMs(item, existing) {
          const settings = getSettings()
          const decision = evaluate(item, settings)
          if (decision.bypassToHostAdmin || decision.reason === 'qq_kernel_disabled' || decision.reason === 'group_disabled') {
            return 0
          }
          if (decision.trustDomain === 'owner' && parseQqApprovalCommand(item.text) !== null) {
            return 0
          }
          if (existing && existing.length > 0) {
            return normalWindowMs
          }
          if (item.conversationKind === 'group') {
            if (
              isShortWakeSetupMessage(item.text, settings.wakeAliases) &&
              (decision.directlyAddressed || decision.candidateAlias !== undefined)
            ) {
              return wakeWindowMs
            }
            if (decision.directlyAddressed || decision.candidateAlias !== undefined) {
              return normalWindowMs
            }
            return 0
          }
          return isShortWakeSetupMessage(item.text, settings.wakeAliases) ? wakeWindowMs : normalWindowMs
        },
        isItemCurrent: item => isCurrent(item),
        getTextLength: item => item.text.length,
        cancelledResult: { handled: false, replied: false, reason: 'coalesce_cancelled' },
        async onFlush(batch) {
          const { merged, mergedMessageIds } = mergeQqIncomingBatch(batch)
          const outcome = await processSingleInput(merged)
          if (mergedMessageIds.length > 1 && storage.qq && outcome.reason !== 'duplicate_message') {
            const { scope, legacyScope } = resolveScopeInfo(merged, getSettings())
            const receivingAccount = merged.accountId ?? ''
            const primaryId = merged.platformMessageId?.trim()
            const finishedAt = now()
            for (const messageId of mergedMessageIds) {
              if (messageId === primaryId) continue
              const memberKey = buildMessageKey(receivingAccount, merged.conversationKind, merged.conversationId, messageId)
              const claimed = storage.qq.claim({ key: memberKey, scope, platformMessageId: messageId, legacyScope, now: finishedAt })
              if (!claimed) {
                storage.qq.finish({ key: memberKey, state: 'no_reply', now: finishedAt })
              }
            }
          }
          return mergedMessageIds.length > 1 || batch.length > 1
            ? { ...outcome, mergedCount: Math.max(mergedMessageIds.length, batch.length) }
            : outcome
        },
      })
    : undefined

  return {
    async handleIncomingMessage(input) {
      const settings = getSettings()
      const decision = evaluate(input, settings)
      if (decision.bypassToHostAdmin) {
        stats.bypassedAdminCommands++
        return { handled: false, replied: false, reason: decision.reason, trustDomain: decision.trustDomain }
      }
      if (decision.reason === 'qq_kernel_disabled') return { handled: false, replied: false, reason: decision.reason }

      if (coalescer) {
        const { result } = await coalescer.enqueue(input)
        return result
      }
      return processSingleInput(input)
    },

    async handleIncomingNudge(input: QqIncomingNudgeInput): Promise<QqNudgeRouteOutcome> {
      const settings = getSettings()
        const { scope, scopeKey, sharedGroup } = resolveScopeInfo(input, settings)
      const trustDomain = scope.trustDomain
      if (!settings.enabled) return { handled: false, replied: false, reason: 'qq_kernel_disabled' }
      if (input.conversationKind === 'private' && trustDomain === 'owner' && !settings.ownerPrivateEnabled) {
        return { handled: false, replied: false, reason: 'owner_private_disabled', trustDomain }
      }
      if (input.conversationKind === 'group' && (!settings.groupChatEnabled || !resolveGroupPolicy(settings, input.conversationId).enabled)) {
        return { handled: false, replied: false, reason: 'group_disabled', trustDomain }
      }

      return enqueueScoped(scopeKey, async () => {
        const checkAt = now()
        const nudgeDecision = microPolicy.canRespondToNudge(scopeKey, input.senderId, checkAt)
        if (!nudgeDecision.allowed) {
          return { handled: true, replied: false, reason: `nudge_${nudgeDecision.reason}`, trustDomain }
        }
        try { await ensureCurrent(input) } catch {
          return { handled: true, replied: false, reason: 'nudge_cancelled', trustDomain }
        }

        const result = await kernel.runTurn({
          turnId: `qq:nudge:${randomUUID()}`,
          platform: 'qq',
          scope,
          senderId: input.senderId,
          senderName: input.senderName,
          text: '[戳了戳你]',
          directlyAddressed: true,
          forcedIntent: 'casual_chat',
          deferAssistantPersistence: true,
          conversationId: input.conversationId,
          occurredAt: input.occurredAt,
          ...(input.binding === undefined ? {} : { personaId: input.binding.personaId }),
          ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
          ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          isCurrent: () => isCurrent(input),
          ensureCurrent: () => ensureCurrent(input),
        })
        if (result.status !== 'completed' && result.status !== 'awaiting_approval') {
          return { handled: true, replied: false, reason: `nudge_${result.status}`, trustDomain }
        }

        const replyText = result.errorMessage === undefined ? sanitizeFinalReplyText(result.replyText).trim() : ''
        if (!replyText) return { handled: true, replied: false, reason: 'nudge_empty_reply', trustDomain }

        const receipt = await sendSingleReply(input, replyText)
        const delivery: DeliveryReceipt | undefined = receipt?.state === 'sent'
          ? { state: receipt.state, messageId: receipt.messageId }
          : receipt
        const at = now()
        if (receipt?.state === 'sent') {
          microPolicy.recordNudgeResponse(scopeKey, input.senderId, at)
          const deliveredText = receipt.deliveredText ?? replyText
          await storage.working.appendMessage({
            scope,
            senderId: scope.agentId,
            senderName: 'assistant',
            role: 'assistant',
            text: deliveredText,
            createdAt: at,
            platformMessageId: sharedGroup ? `qq:${input.accountId ?? ''}:${receipt.messageId}` : receipt.messageId,
          })
          let pokedBack = false
          if (input.sendPoke && microPolicy.canPokeBack(scopeKey, at)) {
            try {
              const pokeResult = await input.sendPoke(input.senderId)
              if (pokeResult !== false) {
                microPolicy.recordPokeBack(scopeKey, at)
                pokedBack = true
              }
            } catch {
              /* Poke-back is best effort. */
            }
          }
          if (trustDomain === 'owner') stats.ownerTurns++
          if (scope.scopeKind === 'group') stats.groupTurns++
          return {
            handled: true,
            replied: true,
            ...(pokedBack ? { pokedBack: true } : {}),
            reason: 'nudge_replied',
            trustDomain,
            ...(delivery === undefined ? {} : { delivery }),
          }
        }
        return {
          handled: true,
          replied: false,
          reason: 'nudge_delivery_failed',
          trustDomain,
          ...(delivery === undefined ? {} : { delivery }),
        }
      })
    },

    close(): void {
      coalescer?.close()
    },

    getStats() {
      return { ...stats }
    },
  }
}
