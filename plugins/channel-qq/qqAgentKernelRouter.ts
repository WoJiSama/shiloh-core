import { createHash, randomUUID } from 'node:crypto'

import type {
  AgentKernel,
  KernelMessageAttachment,
  KernelTurnResult,
  ParticipationPreCheck,
  ParticipationPreCheckInput,
  ParticipationPreCheckResult,
} from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeliveryReceipt } from '../../packages/plugin-sdk/contracts/delivery.js'
import type { JarvisEventBus } from '../../packages/plugin-sdk/contracts/eventBus.js'
import { MAX_QQ_TURN_IMAGES } from '../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import type {
  QqApprovalCommand,
  QqIncomingNudgeInput,
  QqIncomingRecallInput,
  QqIncomingTurnInput,
  QqKernelRouteOutcome,
  QqKernelRouterPort,
  QqKernelSettings,
  QqNudgeRouteOutcome,
  QqParticipationDecision,
  QqReplyDeliveryReceipt,
} from '../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import type { CommitmentRecord, UnifiedScopeKey, UnifiedStoragePort, WorkingMessageInput } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { sanitizeFinalReplyText } from '../../packages/plugin-sdk/modules/conversation/domain/replySanitizer.js'
import { attachmentMetadata } from '../../packages/plugin-sdk/modules/kernel/domain/attachmentMetadata.js'
import { classifyKernelTurn } from '../../packages/plugin-sdk/modules/kernel/domain/turnClassifier.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createGroupHighlightDetector, type GroupHighlightTrigger } from './modules/qqChannel/domain/groupHighlightDetector.js'
import {
  createGroupFloorTracker,
  DEFAULT_AMBIENT_GLANCE_DEBOUNCE_MS,
  DEFAULT_AMBIENT_GLANCE_INTERVAL_MS,
  DEFAULT_AMBIENT_GLANCE_MAX_DEBOUNCE_MS,
  DEFAULT_AMBIENT_GLANCE_MIN_CHARS,
  detectExplicitOtherTarget,
  evaluateActiveFloorCandidate,
  shouldQuoteGroupReply,
} from './modules/qqChannel/domain/qqGroupFloor.js'
import {
  createQqMicroInteractionPolicy,
  isShortWakeSetupMessage,
  type QqMicroInteractionPolicy,
} from './modules/qqChannel/domain/qqMicroInteractionPolicy.js'
import {
  evaluateQqParticipation,
  parseNaturalQqApproval,
  parseQqApprovalCommand,
  resolveGroupPolicy,
} from './modules/qqChannel/domain/qqParticipationPolicy.js'
import { looksFormalOrStructuredReply, naturalQqReplyDelayMs, planQqReplyDelivery, resolveQqEmojiReactionId } from './modules/qqChannel/domain/qqReplyFormatter.js'
import {
  createQqMessageCoalescer,
  DEFAULT_NORMAL_WINDOW_MS,
  DEFAULT_WAKE_WINDOW_MS,
  mergeQqIncomingBatch,
} from './modules/qqChannel/infrastructure/qqMessageCoalescer.js'

export interface QqAmbientDecisionEvent {
  readonly trigger: 'cue' | 'social' | 'glance'
  readonly action: 'silent' | 'react' | 'sticker' | 'reply' | 'none'
  readonly addressee?: 'bot' | 'other_human' | 'group_open' | 'unclear'
  readonly outcome: 'reply' | 'reacted' | 'sticker' | 'silent' | 'paced' | 'quiet'
  readonly reason: string
}

export interface QqAmbientGlanceOptions {
  /** Pause-debounced, keyword-free room-glance sampling for open group chat. */
  readonly enabled?: boolean
  /** Natural pause after the latest open message before glancing (default 6_000 ms). */
  readonly debounceMs?: number
  /** Hard cap on burst wait from the first message in a burst (default 15_000 ms). */
  readonly maxDebounceMs?: number
  /** Minimum interval between glances per group before unanswered backoff (default 240_000 ms). */
  readonly intervalMs?: number
}

export interface QqAgentKernelRouterOptions {
  readonly scopedOwner?: boolean
  readonly personaLiving?: boolean
  readonly agentId: string
  readonly ownerUserId: string
  readonly ownerSessionId?: string
  readonly kernel: AgentKernel
  readonly storage: UnifiedStoragePort
  readonly eventBus?: JarvisEventBus
  readonly getSettings: () => QqKernelSettings
  readonly addressPreCheck?: ParticipationPreCheck
  readonly onAddressCheck?: (input: QqIncomingTurnInput, reason: string) => void
  readonly onAmbientDecision?: (input: QqIncomingTurnInput, event: QqAmbientDecisionEvent) => void
  readonly resumeAfterApproval?: boolean
  readonly now?: () => number
  readonly onDelivery?: (input: QqIncomingTurnInput, receipt: DeliveryReceipt) => void
  readonly coalesce?: {
    readonly enabled?: boolean
    readonly wakeWindowMs?: number
    readonly normalWindowMs?: number
  }
  readonly ambientGlance?: QqAmbientGlanceOptions
  readonly multiBeat?: {
    readonly enabled?: boolean
    readonly maxBeats?: number
    readonly delayEnabled?: boolean
  }
  readonly floorWindowMs?: number
  readonly maxAmbientRepliesPerHour?: number
  readonly maxConsecutiveUnansweredAmbient?: number
  readonly allowAmbientReply?: () => boolean
  readonly naturalDelayEnabled?: boolean
  readonly timezoneOffsetHours?: () => number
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

const NATURAL_APPROVAL_MAX_AGE_MS = 3 * 60_000
const NATURAL_APPROVAL_MAX_TEXT_LENGTH = 24
const MAX_APPROVAL_MESSAGE_LINKS = 256
const COMPLETE_STANDALONE_END_RE = /[?？。!！]$/u
const COMPLETE_STANDALONE_MIN_CHARS = 20

function requiresImmediateReply(result: KernelTurnResult): boolean {
  return result.classification.taskFirst || result.toolCallsExecuted > 0 || result.rounds > 1 ||
    result.pendingApprovals.length > 0 || result.status === 'awaiting_approval'
}

function isCompleteStandaloneMessage(text: string, wakeAliases: readonly string[]): boolean {
  const trimmed = text.trim()
  if (!trimmed || isShortWakeSetupMessage(trimmed, wakeAliases)) return false
  return Array.from(trimmed).length >= COMPLETE_STANDALONE_MIN_CHARS || COMPLETE_STANDALONE_END_RE.test(trimmed)
}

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
    const receipt = await input.sendReply(
      text,
      replyToMessageId !== undefined ? { replyToMessageId } : {},
    )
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
  const activeMessages = new Map<string, Set<AbortController>>()
  const closeSignal = new AbortController()

  const multiBeatEnabled = options.multiBeat?.enabled !== false
  const multiBeatMaxBeats = options.multiBeat?.maxBeats
  const multiBeatDelayEnabled = options.multiBeat?.delayEnabled ?? Boolean(options.sleep)
  const sleepFn = options.sleep ?? defaultSleep

  const ambientGlanceEnabled = options.ambientGlance?.enabled === true
  const ambientGlanceDebounceMs = options.ambientGlance?.debounceMs !== undefined && Number.isFinite(options.ambientGlance.debounceMs)
    ? Math.max(0, options.ambientGlance.debounceMs)
    : DEFAULT_AMBIENT_GLANCE_DEBOUNCE_MS
  const ambientGlanceMaxDebounceMs = options.ambientGlance?.maxDebounceMs !== undefined && Number.isFinite(options.ambientGlance.maxDebounceMs)
    ? Math.max(ambientGlanceDebounceMs, options.ambientGlance.maxDebounceMs)
    : Math.max(DEFAULT_AMBIENT_GLANCE_MAX_DEBOUNCE_MS, ambientGlanceDebounceMs)
  const ambientGlanceIntervalMs = options.ambientGlance?.intervalMs !== undefined && Number.isFinite(options.ambientGlance.intervalMs)
    ? Math.max(0, options.ambientGlance.intervalMs)
    : DEFAULT_AMBIENT_GLANCE_INTERVAL_MS

  type AmbientGlanceStatus = 'ready' | 'superseded' | 'cancelled'
  interface PendingAmbientGlance {
    readonly openedAt: number
    readonly hasPlatformMessageId: boolean
    readonly flushUserMessage: () => Promise<void>
    readonly resolve: (status: AmbientGlanceStatus) => void
    timer?: ReturnType<typeof setTimeout>
    settled: boolean
  }
  type RouteTurnResult =
    | { readonly kind: 'done'; readonly outcome: QqKernelRouteOutcome }
    | {
        readonly kind: 'pending_glance'
        readonly wait: () => Promise<AmbientGlanceStatus>
        readonly resume: (status: AmbientGlanceStatus) => Promise<QqKernelRouteOutcome>
      }
  const pendingGlances = new Map<string, PendingAmbientGlance>()

  function settlePendingGlance(
    scopeKey: string,
    expected: PendingAmbientGlance | undefined,
    status: AmbientGlanceStatus,
  ): PendingAmbientGlance | undefined {
    const current = pendingGlances.get(scopeKey)
    if (!current || (expected !== undefined && current !== expected) || current.settled) return undefined
    current.settled = true
    if (current.timer !== undefined) {
      clearTimeout(current.timer)
      delete current.timer
    }
    pendingGlances.delete(scopeKey)
    current.resolve(status)
    return current
  }

  async function waitForReply(input: Pick<QqIncomingTurnInput, 'signal' | 'isCurrent' | 'ensureCurrent'>, delay: number): Promise<void> {
    await ensureCurrent(input)
    if (delay <= 0) return
    const cancellation = new AbortController()
    const signal = AbortSignal.any([closeSignal.signal, cancellation.signal, ...(input.signal ? [input.signal] : [])])
    signal.throwIfAborted()
    const ticker = input.isCurrent ? setInterval(() => {
      try { if (!isCurrent(input)) cancellation.abort() }
      catch { cancellation.abort() }
    }, 100) : undefined
    ticker?.unref()
    let abortWait: () => void = () => {}
    try {
      const cancelled = new Promise<never>((_resolve, reject) => {
        abortWait = () => reject(signal.reason)
        signal.addEventListener('abort', abortWait, { once: true })
      })
      await Promise.race([sleepFn(delay, signal), cancelled])
      signal.throwIfAborted()
      await ensureCurrent(input)
    } finally {
      signal.removeEventListener('abort', abortWait)
      clearInterval(ticker)
    }
  }

  async function firstReplyDelay(scope: UnifiedScopeKey, text: string, incoming = ''): Promise<number> {
    if (options.personaLiving === false) return 0
    const state = await storage.living?.getInnerState(scope.agentId).catch(() => null)
    return naturalQqReplyDelayMs(text, now(), options.timezoneOffsetHours?.(), state?.energy, incoming)
  }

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
    const sharedGroup = !options.scopedOwner && sharesGroupHistory(input, settings)
    const legacyScope = !options.scopedOwner && !sharedGroup && (input.accountId === undefined || storage.qq?.isLegacyOwner(input.accountId, role) === true)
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
    const scope: UnifiedScopeKey = { trustDomain, agentId: role, scopeKind, scopeId,
      ...(options.scopedOwner && trustDomain === 'owner' ? { ownerUserId } : {}) }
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
        (record.id === repliedToApprovalId || (
          record.targetScopeKey === scopeKey &&
          currentNow - record.createdAt <= NATURAL_APPROVAL_MAX_AGE_MS
        )),
      )
    if (pending.length === 0) return null
    if (repliedToApprovalId === undefined) {
      const recent = await storage.working.listRecentMessages(scope, { roles: ['user', 'assistant'], limit: 2, now: currentNow })
      const latest = recent.at(-1)
      if (!latest || latest.role !== 'assistant') return null
      if (pending.length === 1) {
        if (!latest.text.includes(pending[0]!.id)) return null
      } else if (!pending.every(record => latest.text.includes(record.id))) {
        return null
      }
    }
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
    ambientRhythm?: ParticipationPreCheckInput['ambientRhythm'],
    ambientTrigger?: 'cue' | 'social' | 'glance',
    excludeWorkingMessageId?: string,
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
    const rawRecent = await storage.working.listRecentMessages(scope, {
      roles: ['user', 'assistant'],
      limit: mode === 'ambient' ? 10 : 8,
      now: currentNow,
    })
    const recentMessages = excludeWorkingMessageId !== undefined
      ? rawRecent.filter(message => message.platformMessageId !== excludeWorkingMessageId)
      : rawRecent
    try { await ensureCurrent(input) } catch { return { cancelled: true } }
    if (!current()) return { cancelled: true }

    const hasImage = hasImageAttachment(input)
    let result: ParticipationPreCheckResult | undefined
    try {
      result = await options.addressPreCheck({
        scope,
        mode,
        ...(ambientTrigger === undefined ? {} : { ambientTrigger }),
        senderId: input.senderId,
        senderName: input.senderName,
        text: input.text,
        ...(activeFloor === undefined ? {} : { activeFloor }),
        ...(ambientRhythm === undefined ? {} : { ambientRhythm }),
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
  ): Promise<RouteTurnResult> {
    const { reason, trustDomain, candidateAlias } = decision
    let { participate, directlyAddressed } = decision
    const ambientBlocked = () => scope.scopeKind === 'group' && !directlyAddressed && options.allowAmbientReply?.() === false
    if (reason === 'qq_kernel_disabled') return { kind: 'done', outcome: { handled: false, replied: false, reason } }
    if (!participate && (scope.scopeKind !== 'group' || reason === 'group_disabled')) {
      return { kind: 'done', outcome: { handled: false, replied: false, reason, trustDomain } }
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
    if (!isCurrent(input)) return { kind: 'done', outcome }
    const receivingAccount = accountId ?? ''
    const key = platformMessageId
      ? buildMessageKey(receivingAccount, input.conversationKind, input.conversationId, platformMessageId)
      : undefined
    await ensureCurrent(input)
    if (key !== undefined && platformMessageId !== undefined) {
      if (!storage.qq) throw new Error('QQ message processing storage is unavailable')
      const previous = storage.qq.claim({ key, scope, platformMessageId, legacyScope, now: now() })
      if (previous) return { kind: 'done', outcome: { ...outcome, reason: 'duplicate_message', previousProcessing: previous } }
    }

    // Flush any pending glance leader to working memory first to preserve exact chronological order.
    let inheritedGlanceOpenedAt: number | undefined
    if (scope.scopeKind === 'group') {
      const existingGlance = pendingGlances.get(scopeKey)
      if (existingGlance) {
        await existingGlance.flushUserMessage()
        if (reason === 'group_directed_elsewhere') {
          if (!existingGlance.hasPlatformMessageId) {
            settlePendingGlance(scopeKey, existingGlance, 'cancelled')
          }
        } else {
          inheritedGlanceOpenedAt = existingGlance.openedAt
          settlePendingGlance(scopeKey, existingGlance, 'superseded')
        }
      }
    }

    // Snapshot floor before recording the current incoming message so intervening counts remain accurate.
    const observedNow = now()
    const floorSnapshotBefore = scope.scopeKind === 'group' ? floorTracker.getSnapshot(scopeKey, observedNow) : null
    const recentSpeakersBefore = scope.scopeKind === 'group' ? floorTracker.getRecentSpeakers(scopeKey, observedNow) : []
    if (scope.scopeKind === 'group') {
      floorTracker.recordUserMessage({
        groupKey: scopeKey,
        senderId,
        senderName,
        ...(platformMessageId === undefined ? {} : { messageId: platformMessageId }),
        addressedBot: Boolean(input.mentionedBot || input.repliedToBot),
        alreadyCountedIngress: true,
        occurredAt: observedNow,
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

    let ambientUserMessageAppended = false
    async function appendAmbientUserMessage(): Promise<void> {
      if (ambientUserMessageAppended) return
      ambientUserMessageAppended = true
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
        readonly immediateReply?: boolean
        readonly hasPendingApproval?: boolean
        readonly pendingApprovalCommitmentId?: string
      },
    ): Promise<QqKernelRouteOutcome> {
      let lastSentReceipt: Extract<QqReplyDeliveryReceipt, { state: 'sent' }> | undefined
      let failedReceipt: Exclude<QqReplyDeliveryReceipt, { state: 'sent' }> | undefined
      const deliveredParts: string[] = []
      let beatsSent = 0

      if (replyText) {
        const casual = approvalAction === undefined && finishOptions?.immediateReply === false &&
          !looksFormalOrStructuredReply(replyText, text)
        const plan = approvalAction !== undefined
          ? { mode: 'single' as const, beats: [{ text: replyText, delayBeforeMs: 0 }] }
          : planQqReplyDelivery({
              text: replyText,
              userText: text,
              isGroup: scope.scopeKind === 'group',
              ...(finishOptions?.immediateReply === undefined ? {} : { isFormalOrTask: finishOptions.immediateReply }),
              ...(finishOptions?.hasPendingApproval === undefined ? {} : { hasPendingApproval: finishOptions.hasPendingApproval }),
              enabled: multiBeatEnabled,
              ...(multiBeatMaxBeats === undefined ? {} : { maxBeats: multiBeatMaxBeats }),
            })

        for (let i = 0; i < plan.beats.length; i += 1) {
          const beat = plan.beats[i]!
          try {
            const delay = casual && i === 0 && options.naturalDelayEnabled !== false
              ? await firstReplyDelay(scope, plan.beats.map(part => part.text).join('\n'), text)
              : casual && i > 0 && multiBeatDelayEnabled ? beat.delayBeforeMs : 0
            await waitForReply(input, delay)
            if (ambientBlocked()) break
          } catch {
            if (!lastSentReceipt) failedReceipt = { state: 'failed', code: 'qq_reply_cancelled' }
            break
          }
          const quoteId = i === 0 && shouldQuoteGroupReply({
            isGroup: scope.scopeKind === 'group',
            interveningMessages: Math.max(0, floorTracker.getMessageCount(scopeKey) - seqAtTurnStart),
            elapsedSinceTriggerMs: Math.max(0, now() - occurredAt),
            hasPlatformMessageId: Boolean(platformMessageId),
          }) ? platformMessageId : undefined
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
          wasAmbient: !directlyAddressed,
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

    const emitAmbientDecision = (event: QqAmbientDecisionEvent): void => {
      try { options.onAmbientDecision?.(input, event) } catch { /* Diagnostics are best effort. */ }
    }

    async function executeKernelTurn(structuredAmbientPreChecked: boolean): Promise<QqKernelRouteOutcome> {
      const metadata = input.attachments?.map(attachmentMetadata) ?? []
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
        ...(input.sourceMessageText === undefined ? {} : { sourceMessageText: input.sourceMessageText }),
        ...(input.sourceOccurredAt === undefined ? {} : { sourceOccurredAt: input.sourceOccurredAt }),
        ...(structuredAmbientPreChecked ? { skipParticipationPreCheck: true } : {}),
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
      const approvalInstructions = trustDomain === 'owner' ? result.pendingApprovals.map(({ commitmentId, toolName, summary }) =>
        `[待确认操作 ${commitmentId}] ${summary.startsWith('设备 ') ? summary : approvalTitle(toolName)}\n回复「批准 ${commitmentId}」或「拒绝 ${commitmentId}」`) : []
      const replyText = result.errorMessage === undefined ? sanitizeFinalReplyText(result.replyText).trim() : ''
      const finalReply = [replyText, ...approvalInstructions].filter(Boolean).join('\n\n')
      if (trustDomain === 'owner') stats.ownerTurns++
      if (scope.scopeKind === 'group') stats.groupTurns++
      const singlePendingId = trustDomain === 'owner' && result.pendingApprovals.length === 1
        ? result.pendingApprovals[0]!.commitmentId
        : undefined
      return await finish(finalReply, undefined, {
        immediateReply: requiresImmediateReply(result) || /^[/#]/u.test((input.sourceMessageText ?? text).trim()),
        hasPendingApproval: approvalInstructions.length > 0,
        ...(singlePendingId === undefined ? {} : { pendingApprovalCommitmentId: singlePendingId }),
      })
    }

    async function runAmbientEvaluationAndTurn(ambientTrigger: 'cue' | 'social' | 'glance'): Promise<QqKernelRouteOutcome> {
      if (ambientBlocked()) {
        await appendAmbientUserMessage()
        outcome.reason = 'group_ambient_quiet'
        emitAmbientDecision({ trigger: ambientTrigger, action: 'none', outcome: 'quiet', reason: 'group_ambient_quiet' })
        return await finish()
      }
      const ambientRhythmSnapshot = floorTracker.getAmbientRhythm(
        scopeKey,
        now(),
        options.maxAmbientRepliesPerHour !== undefined ? { hourlyLimit: options.maxAmbientRepliesPerHour } : undefined,
      )
      const ambientRhythm: NonNullable<ParticipationPreCheckInput['ambientRhythm']> = {
        ...(ambientRhythmSnapshot.secondsSinceLastAmbientReply === undefined
          ? {}
          : { secondsSinceLastAmbientReply: ambientRhythmSnapshot.secondsSinceLastAmbientReply }),
        consecutiveUnansweredAmbient: ambientRhythmSnapshot.consecutiveUnansweredAmbient,
        ambientRepliesInLastHour: ambientRhythmSnapshot.ambientRepliesInLastHour,
        hourlyAmbientLimit: ambientRhythmSnapshot.hourlyAmbientLimit,
      }
      const maxUnanswered = options.maxConsecutiveUnansweredAmbient !== undefined && Number.isFinite(options.maxConsecutiveUnansweredAmbient)
        ? Math.max(0, Math.floor(options.maxConsecutiveUnansweredAmbient))
        : 2
      const textReplyPacedReason = ambientRhythmSnapshot.hourlyLimitReached
        ? 'group_ambient_hourly_cap'
        : ambientRhythmSnapshot.consecutiveUnansweredAmbient >= maxUnanswered
          ? 'group_ambient_self_paced'
          : undefined
      const canMicroAct = Boolean((input.sendReaction || input.sendSticker) && microPolicy.canReact(scopeKey, now()))

      const trySendReaction = async (emojiCue: string | undefined): Promise<boolean> => {
        const emojiId = resolveQqEmojiReactionId(emojiCue)
        if (!emojiId || !platformMessageId || !input.sendReaction || ambientBlocked() || !microPolicy.canReact(scopeKey, now())) {
          return false
        }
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
        return reacted
      }

      const trySendSticker = async (emojiCue: string | undefined): Promise<boolean> => {
        if (!emojiCue || !input.sendSticker || ambientBlocked() || !microPolicy.canReact(scopeKey, now())) {
          return false
        }
        let sent = false
        try {
          const res = await input.sendSticker(emojiCue)
          sent = res !== false
        } catch {
          sent = false
        }
        if (sent) {
          microPolicy.recordReact(scopeKey, now())
          outcome.reactionSent = true
          outcome.reason = 'group_ambient_reacted'
        }
        return sent
      }

      if (options.addressPreCheck) {
        if (textReplyPacedReason && !canMicroAct) {
          floorTracker.markAmbientGlanced(scopeKey, now())
          await appendAmbientUserMessage()
          outcome.reason = textReplyPacedReason
          emitAmbientDecision({ trigger: ambientTrigger, action: 'none', outcome: 'paced', reason: textReplyPacedReason })
          return await finish()
        }
        floorTracker.markAmbientGlanced(scopeKey, now())
        const check = await runStructuredPreCheck(
          input,
          scope,
          sharedGroup,
          'ambient',
          undefined,
          ambientRhythm,
          ambientTrigger,
          ambientUserMessageAppended ? workingPlatformMessageId : undefined,
        )
        if (check.cancelled) return await finish()
        const verdict = check.result
        if (verdict?.action === 'react' && verdict.shouldRespond === true) {
          await appendAmbientUserMessage()
          const reacted = await trySendReaction(verdict.emojiCue)
          emitAmbientDecision({
            trigger: ambientTrigger,
            action: 'react',
            ...(verdict.addressee === undefined ? {} : { addressee: verdict.addressee }),
            outcome: reacted ? 'reacted' : 'silent',
            reason: reacted ? 'group_ambient_reacted' : 'react_unavailable',
          })
          return await finish()
        }
        if (verdict?.action === 'sticker' && verdict.shouldRespond === true && verdict.emojiCue) {
          await appendAmbientUserMessage()
          const sent = await trySendSticker(verdict.emojiCue)
          emitAmbientDecision({
            trigger: ambientTrigger,
            action: 'sticker',
            ...(verdict.addressee === undefined ? {} : { addressee: verdict.addressee }),
            outcome: sent ? 'sticker' : 'silent',
            reason: sent ? 'group_ambient_reacted' : 'sticker_unavailable',
          })
          return await finish()
        }
        if (!verdict || verdict.action === 'silent' || verdict.shouldRespond !== true) {
          await appendAmbientUserMessage()
          const silentReason =
            !verdict || verdict.reason === 'precheck_failed_closed' || verdict.reason === 'precheck_model_unconfigured'
              ? (verdict?.reason ?? 'precheck_failed_closed')
              : 'precheck_silent'
          emitAmbientDecision({
            trigger: ambientTrigger,
            action: verdict?.action ?? 'silent',
            ...(verdict?.addressee === undefined ? {} : { addressee: verdict.addressee }),
            outcome: 'silent',
            reason: silentReason,
          })
          return await finish()
        }
        if (textReplyPacedReason) {
          await appendAmbientUserMessage()
          if (verdict.emojiCue && await trySendReaction(verdict.emojiCue)) {
            emitAmbientDecision({
              trigger: ambientTrigger,
              action: 'react',
              ...(verdict.addressee === undefined ? {} : { addressee: verdict.addressee }),
              outcome: 'reacted',
              reason: 'group_ambient_reacted',
            })
            return await finish()
          }
          outcome.reason = textReplyPacedReason
          emitAmbientDecision({
            trigger: ambientTrigger,
            action: 'reply',
            ...(verdict.addressee === undefined ? {} : { addressee: verdict.addressee }),
            outcome: 'paced',
            reason: textReplyPacedReason,
          })
          return await finish()
        }
        emitAmbientDecision({
          trigger: ambientTrigger,
          action: 'reply',
          ...(verdict.addressee === undefined ? {} : { addressee: verdict.addressee }),
          outcome: 'reply',
          reason: outcome.reason,
        })
        return await executeKernelTurn(true)
      }

      if (outcome.reason === 'group_ambient_social') {
        await appendAmbientUserMessage()
        return await finish()
      }
      if (textReplyPacedReason) {
        await appendAmbientUserMessage()
        outcome.reason = textReplyPacedReason
        emitAmbientDecision({ trigger: ambientTrigger, action: 'none', outcome: 'paced', reason: textReplyPacedReason })
        return await finish()
      }
      return await executeKernelTurn(false)
    }

    try {
      if (trustDomain === 'owner' && senderId === ownerUserId) {
        if (options.personaLiving !== false) await storage.living?.recordOwnerReplied(scope.agentId, now()).catch(() => {})
      }
      // Check only after the message claim. A rejected name must not trigger another ambient check.
      if (candidateAlias) {
        outcome.reason = await checkAddress(input, scope, sharedGroup, candidateAlias)
        try { options.onAddressCheck?.(input, outcome.reason) } catch { /* Diagnostics are best effort. */ }
        if (outcome.reason === 'group_alias_cancelled') return { kind: 'done', outcome: await finish() }
        directlyAddressed = outcome.reason === 'group_alias_addressed'
        participate = directlyAddressed
      }

      // Active Floor Disambiguation for unaddressed follow-ups in a group.
      if (
        scope.scopeKind === 'group' &&
        !participate &&
        !candidateAlias &&
        (
          outcome.reason === 'group_addressed_only_ambient' ||
          outcome.reason === 'group_ambient_not_relevant' ||
          outcome.reason === 'group_cooldown'
        )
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
        const allowFloorInState =
          floorDecision.eligible &&
          (outcome.reason !== 'group_cooldown' || floorDecision.kind === 'same_interlocutor_followup')
        if (allowFloorInState && options.addressPreCheck && floorSnapshotBefore) {
          const check = await runStructuredPreCheck(input, scope, sharedGroup, 'floor_followup', {
            lastInterlocutorId: floorSnapshotBefore.lastInterlocutorId,
            lastInterlocutorName: floorSnapshotBefore.lastInterlocutorName,
            lastBotTextExcerpt: floorSnapshotBefore.lastBotTextExcerpt,
            secondsSinceBotReply: floorDecision.secondsSinceBotReply,
            interveningOtherCount: floorSnapshotBefore.interveningOtherCount,
          })
          if (check.cancelled) return { kind: 'done', outcome: await finish() }
          if (check.result?.shouldRespond === true && check.result.action !== 'silent') {
            participate = true
            directlyAddressed = true
            outcome.reason = 'group_floor_followup'
          }
        }
      }

      if (scope.scopeKind === 'group' && directlyAddressed) {
        floorTracker.recordDirectEngagement(scopeKey)
      }

      // Pause-debounced, keyword-free ambient glance for open group chat.
      if (
        scope.scopeKind === 'group' &&
        !directlyAddressed &&
        !candidateAlias &&
        ambientGlanceEnabled && options.personaLiving !== false &&
        options.addressPreCheck &&
        (
          outcome.reason === 'group_ambient_not_relevant' ||
          outcome.reason === 'group_ambient_relevant' ||
          outcome.reason === 'group_ambient_social'
        )
      ) {
        const liveSettings = getSettings()
        const groupPolicy = resolveGroupPolicy(liveSettings, input.conversationId)
        if (groupPolicy.participationMode === 'lightweight_natural') {
          const visibleChars = Array.from(text.replace(/\s+/gu, '')).length
          const hasMedia = hasImageAttachment(input) || input.attachments?.some(attachment => attachment.kind === 'video') === true
          const worthGlancing = hasMedia || visibleChars >= DEFAULT_AMBIENT_GLANCE_MIN_CHARS || inheritedGlanceOpenedAt !== undefined
          if (!worthGlancing) {
            await appendAmbientUserMessage()
            return { kind: 'done', outcome: await finish() }
          }
          if (ambientBlocked()) {
            await appendAmbientUserMessage()
            outcome.reason = 'group_ambient_quiet'
            emitAmbientDecision({ trigger: 'glance', action: 'none', outcome: 'quiet', reason: 'group_ambient_quiet' })
            return { kind: 'done', outcome: await finish() }
          }
          if (!floorTracker.canGlanceAmbient(scopeKey, now(), ambientGlanceIntervalMs)) {
            await appendAmbientUserMessage()
            outcome.reason = 'group_ambient_glance_cooldown'
            return { kind: 'done', outcome: await finish() }
          }
          const rhythmSnap = floorTracker.getAmbientRhythm(
            scopeKey,
            now(),
            options.maxAmbientRepliesPerHour !== undefined ? { hourlyLimit: options.maxAmbientRepliesPerHour } : undefined,
          )
          const maxUnanswered = options.maxConsecutiveUnansweredAmbient !== undefined && Number.isFinite(options.maxConsecutiveUnansweredAmbient)
            ? Math.max(0, Math.floor(options.maxConsecutiveUnansweredAmbient))
            : 2
          const pacedReason = rhythmSnap.hourlyLimitReached
            ? 'group_ambient_hourly_cap'
            : rhythmSnap.consecutiveUnansweredAmbient >= maxUnanswered
              ? 'group_ambient_self_paced'
              : undefined
          const canMicro = Boolean((input.sendReaction || input.sendSticker) && microPolicy.canReact(scopeKey, now()))
          if (pacedReason && !canMicro) {
            await appendAmbientUserMessage()
            outcome.reason = pacedReason
            emitAmbientDecision({ trigger: 'glance', action: 'none', outcome: 'paced', reason: pacedReason })
            return { kind: 'done', outcome: await finish() }
          }

          const openedAt = inheritedGlanceOpenedAt ?? now()
          const elapsedBurst = Math.max(0, now() - openedAt)
          const waitMs = Math.min(ambientGlanceDebounceMs, Math.max(0, ambientGlanceMaxDebounceMs - elapsedBurst))
          outcome.reason = 'group_ambient_glance'
          if (waitMs > 0) {
            let resolveWait!: (status: AmbientGlanceStatus) => void
            const waitPromise = new Promise<AmbientGlanceStatus>(resolve => { resolveWait = resolve })
            const pending: PendingAmbientGlance = {
              openedAt,
              hasPlatformMessageId: workingPlatformMessageId !== undefined,
              flushUserMessage: appendAmbientUserMessage,
              resolve: resolveWait,
              settled: false,
            }
            const onAbort = () => { settlePendingGlance(scopeKey, pending, 'cancelled') }
            const waitSignal = input.signal
              ? AbortSignal.any([closeSignal.signal, input.signal])
              : closeSignal.signal
            if (waitSignal.aborted) {
              if (isCurrent(input)) await appendAmbientUserMessage()
              outcome.reason = 'group_ambient_cancelled'
              return { kind: 'done', outcome: await finish() }
            }
            waitSignal.addEventListener('abort', onAbort, { once: true })
            const timer = setTimeout(() => { settlePendingGlance(scopeKey, pending, 'ready') }, waitMs)
            timer.unref?.()
            pending.timer = timer
            pendingGlances.set(scopeKey, pending)

            return {
              kind: 'pending_glance',
              async wait() {
                try {
                  return await waitPromise
                } finally {
                  waitSignal.removeEventListener('abort', onAbort)
                }
              },
              async resume(status) {
                try {
                  if (status === 'superseded') {
                    await appendAmbientUserMessage()
                    outcome.reason = 'group_ambient_coalesced'
                    return await finish()
                  }
                  if (status === 'cancelled' || !isCurrent(input)) {
                    if (isCurrent(input)) await appendAmbientUserMessage()
                    outcome.reason = 'group_ambient_cancelled'
                    return await finish()
                  }
                  const currentSettings = getSettings()
                  const currentPolicy = resolveGroupPolicy(currentSettings, input.conversationId)
                  const currentCooldown = currentPolicy.cooldownMs ?? currentSettings.groupCooldownMs
                  const lastReply = storage.qq?.lastReplyAt(scope, receivingAccount)
                  if (
                    !currentSettings.enabled ||
                    !currentSettings.groupChatEnabled ||
                    !currentPolicy.enabled ||
                    currentPolicy.participationMode !== 'lightweight_natural' ||
                    ambientBlocked() ||
                    (lastReply !== undefined && now() - lastReply < currentCooldown) ||
                    !floorTracker.canGlanceAmbient(scopeKey, now(), ambientGlanceIntervalMs)
                  ) {
                    await appendAmbientUserMessage()
                    outcome.reason = ambientBlocked() ? 'group_ambient_quiet' : 'group_ambient_glance_cooldown'
                    return await finish()
                  }
                  return await runAmbientEvaluationAndTurn('glance')
                } catch (error) {
                  if (key !== undefined) storage.qq!.finish({ key, state: 'unknown', now: now() })
                  throw error
                }
              },
            }
          }
          return { kind: 'done', outcome: await runAmbientEvaluationAndTurn('glance') }
        }
      }

      if (scope.scopeKind === 'group' && participate && !directlyAddressed) {
        const ambientTrigger: 'cue' | 'social' = outcome.reason === 'group_ambient_social' ? 'social' : 'cue'
        return { kind: 'done', outcome: await runAmbientEvaluationAndTurn(ambientTrigger) }
      }

      if (!participate) {
        await appendAmbientUserMessage()
        return { kind: 'done', outcome: await finish() }
      }

      return { kind: 'done', outcome: await executeKernelTurn(false) }
    } catch (error) {
      if (key !== undefined) storage.qq!.finish({ key, state: 'unknown', now: now() })
      throw error
    }
  }

  async function hydrateQuotedReply(
    input: QqIncomingTurnInput,
    scope: UnifiedScopeKey,
    scopeKey: string,
    sharedGroup: boolean,
  ): Promise<QqIncomingTurnInput> {
    const replyId = input.replyToMessageId?.trim()
    if (!replyId) return input
    const needsBotCheck = input.repliedToBot !== true
    const needsQuoteText = !input.quotedMessage?.text.trim()
    if (!needsBotCheck && !needsQuoteText) return input

    let repliedToBot = input.repliedToBot === true
    if (needsBotCheck && scope.scopeKind === 'group' && floorTracker.isRecentBotReplyMessage(scopeKey, replyId)) {
      repliedToBot = true
    }

    let quotedMessage = input.quotedMessage
    if ((needsBotCheck && !repliedToBot) || needsQuoteText) {
      const receivingAccount = input.accountId ?? ''
      const workingReplyId = sharedGroup ? `qq:${receivingAccount}:${replyId}` : replyId
      const recent = await storage.working.listRecentMessages(scope, { roles: ['user', 'assistant'], limit: 30, now: now() })
      const target = recent.find(message =>
        message.platformMessageId === workingReplyId ||
        message.platformMessageId === replyId ||
        message.id === replyId,
      )
      if (target) {
        if (target.role === 'assistant') repliedToBot = true
        if (needsQuoteText && target.text.trim()) {
          quotedMessage = {
            messageId: replyId,
            ...(target.senderId ? { senderId: target.senderId } : {}),
            ...(target.senderName ? { senderName: target.senderName } : {}),
            text: target.text.trim().slice(0, 200),
          }
        }
      }
    }

    if (repliedToBot === input.repliedToBot && quotedMessage === input.quotedMessage) return input
    return {
      ...input,
      repliedToBot,
      ...(quotedMessage === undefined ? {} : { quotedMessage }),
    }
  }

  async function processSingleInput(input: QqIncomingTurnInput): Promise<QqKernelRouteOutcome> {
    const settings = getSettings()
    const { scope, scopeKey, legacyScope, sharedGroup } = resolveScopeInfo(input, settings)
    const initial = await enqueueScoped(scopeKey, async () => {
      const hydrated = await hydrateQuotedReply(input, scope, scopeKey, sharedGroup)
      const liveSettings = getSettings()
      const lastReplyAt = scope.scopeKind === 'group' ? storage.qq?.lastReplyAt(scope, hydrated.accountId ?? '') : undefined
      const recentSpeakers = scope.scopeKind === 'group' ? floorTracker.getRecentSpeakers(scopeKey, now()) : undefined
      return routeTurn(hydrated, scope, scopeKey, evaluate(hydrated, liveSettings, lastReplyAt, recentSpeakers), legacyScope, sharedGroup)
    })
    if (initial.kind === 'done') return initial.outcome
    const status = await initial.wait()
    return enqueueScoped(scopeKey, () => initial.resume(status))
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
        canMerge(existing, incoming) {
          const settings = getSettings()
          const { scopeKey } = resolveScopeInfo(incoming, settings)
          const incomingDecision = evaluate(incoming, settings)
          if (incomingDecision.bypassToHostAdmin || incomingDecision.reason === 'qq_kernel_disabled' || incomingDecision.reason === 'group_disabled') {
            return false
          }
          if (incomingDecision.trustDomain === 'owner' && parseQqApprovalCommand(incoming.text) !== null) {
            return false
          }
          if (existing.some(item => item.conversationKind === 'private' && item.senderId === ownerUserId && parseQqApprovalCommand(item.text) !== null)) {
            return false
          }
          const existingReplyId = existing.find(item => item.replyToMessageId?.trim())?.replyToMessageId?.trim()
          const incomingReplyId = incoming.replyToMessageId?.trim()
          if (incomingReplyId && existingReplyId && incomingReplyId !== existingReplyId) {
            return false
          }
          if (incoming.conversationKind === 'group') {
            const recentSpeakers = floorTracker.getRecentSpeakers(scopeKey, now())
            const incomingRepliedToBot = incoming.repliedToBot === true ||
              (incomingReplyId !== undefined && floorTracker.isRecentBotReplyMessage(scopeKey, incomingReplyId))
            const incomingOther = detectExplicitOtherTarget({
              text: incoming.text,
              senderId: incoming.senderId,
              ...(incoming.accountId === undefined ? {} : { botAccountId: incoming.accountId }),
              ...(incoming.mentionedBot === undefined ? {} : { mentionedBot: incoming.mentionedBot }),
              ...(incoming.mentionedUserIds === undefined ? {} : { mentionedUserIds: incoming.mentionedUserIds }),
              ...(incomingReplyId === undefined ? {} : { replyToMessageId: incomingReplyId }),
              repliedToBot: incomingRepliedToBot,
              recentSpeakers,
              wakeAliases: settings.wakeAliases,
            })
            if (incomingOther.directedElsewhere) return false
          }
          return true
        },
        getWindowMs(item, existing) {
          const settings = getSettings()
          const { scope, scopeKey } = resolveScopeInfo(item, settings)
          const replyId = item.replyToMessageId?.trim()
          const effectiveItem = item.conversationKind === 'group' && !item.repliedToBot && replyId && floorTracker.isRecentBotReplyMessage(scopeKey, replyId)
            ? { ...item, repliedToBot: true }
            : item
          const decision = evaluate(effectiveItem, settings)
          if (decision.bypassToHostAdmin || decision.reason === 'qq_kernel_disabled' || decision.reason === 'group_disabled') {
            return 0
          }
          if (decision.trustDomain === 'owner' && parseQqApprovalCommand(item.text) !== null) {
            return 0
          }
          if (/^[/#]/u.test(item.text.trim()) ||
              (!isShortWakeSetupMessage(item.text, settings.wakeAliases) &&
                classifyKernelTurn({ scope, text: item.text, directlyAddressed: decision.directlyAddressed }).taskFirst)) return 0
          if (existing && existing.length > 0) {
            return normalWindowMs
          }
          if (isCompleteStandaloneMessage(item.text, settings.wakeAliases)) {
            return 0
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
          const signals = batch.flatMap(item => item.signal ? [item.signal] : [])
          const outcome = await processSingleInput(signals.length > 1 ? { ...merged, signal: AbortSignal.any(signals) } : merged)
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
      if (closeSignal.signal.aborted) return { handled: false, replied: false, reason: 'qq_kernel_disabled' }
      const settings = getSettings()
      const decision = evaluate(input, settings)
      if (decision.bypassToHostAdmin) {
        stats.bypassedAdminCommands++
        return { handled: false, replied: false, reason: decision.reason, trustDomain: decision.trustDomain }
      }
      if (decision.reason === 'qq_kernel_disabled') return { handled: false, replied: false, reason: decision.reason }
      const messageId = input.platformMessageId?.trim()
      const recallKey = messageId ? buildMessageKey(input.accountId ?? '', input.conversationKind, input.conversationId, messageId) : undefined
      const controller = recallKey ? new AbortController() : undefined
      const controllers = recallKey ? activeMessages.get(recallKey) ?? new Set<AbortController>() : undefined
      if (recallKey && controller && controllers) {
        controllers.add(controller)
        activeMessages.set(recallKey, controllers)
        input = { ...input, signal: AbortSignal.any([controller.signal, ...(input.signal ? [input.signal] : [])]) }
      }

      try {
        if (input.conversationKind === 'group' && decision.reason !== 'group_disabled') {
          const { scopeKey } = resolveScopeInfo(input, settings)
          floorTracker.observeGroupIngress(scopeKey)
        }

        if (coalescer) {
          if (decision.trustDomain === 'owner') {
            const { scope, scopeKey } = resolveScopeInfo(input, settings)
            if (await resolveOwnerApprovalCommand(input.text, scope, scopeKey, input.replyToMessageId)) {
              return await processSingleInput(input)
            }
          }
          const { result } = await coalescer.enqueue(input)
          return result
        }
        return await processSingleInput(input)
      } finally {
        if (recallKey && controller && controllers) {
          controllers.delete(controller)
          if (!controllers.size) activeMessages.delete(recallKey)
        }
      }
    },

    async handleRecall(input: QqIncomingRecallInput): Promise<void> {
      const messageId = input.messageId.trim()
      if (!messageId) return
      const recallKey = buildMessageKey(input.accountId ?? '', input.conversationKind, input.conversationId, messageId)
      for (const controller of activeMessages.get(recallKey) ?? []) controller.abort()
      const settings = getSettings()
      const { scope, scopeKey, sharedGroup } = resolveScopeInfo({
        conversationKind: input.conversationKind,
        conversationId: input.conversationId,
        senderId: input.conversationKind === 'private' ? input.conversationId : '',
        ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
        ...(input.binding === undefined ? {} : { binding: input.binding }),
      }, settings)
      const recalledAt = input.recalledAt ?? now()
      const workingMessageId = sharedGroup ? `qq:${input.accountId ?? ''}:${messageId}` : messageId
      await storage.working.markRecalled(scope, workingMessageId, recalledAt)
      if (workingMessageId !== messageId) {
        await storage.working.markRecalled(scope, messageId, recalledAt)
      }
      if (scope.scopeKind === 'group') {
        highlightDetector.removeMessage(scopeKey, messageId)
      }
    },

    async handleIncomingNudge(input: QqIncomingNudgeInput): Promise<QqNudgeRouteOutcome> {
      if (closeSignal.signal.aborted) return { handled: false, replied: false, reason: 'qq_kernel_disabled' }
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
        if (scope.scopeKind === 'group') {
          floorTracker.recordDirectEngagement(scopeKey)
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

        const rawReplyText = result.errorMessage === undefined ? sanitizeFinalReplyText(result.replyText).trim() : ''
        const replyText = planQqReplyDelivery({
          text: rawReplyText,
          isGroup: scope.scopeKind === 'group',
          isFormalOrTask: requiresImmediateReply(result),
          enabled: false,
        }).beats[0]?.text ?? ''
        if (!replyText) return { handled: true, replied: false, reason: 'nudge_empty_reply', trustDomain }
        if (options.naturalDelayEnabled !== false && !requiresImmediateReply(result) && !looksFormalOrStructuredReply(replyText)) {
          try { await waitForReply(input, await firstReplyDelay(scope, replyText)) }
          catch { return { handled: true, replied: false, reason: 'nudge_cancelled', trustDomain } }
        }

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
          if (scope.scopeKind === 'group') {
            floorTracker.recordBotReply({
              groupKey: scopeKey,
              interlocutorId: input.senderId,
              interlocutorName: input.senderName,
              replyMessageId: receipt.messageId,
              replyTextExcerpt: deliveredText,
              repliedAt: at,
              wasAmbient: false,
            })
            storage.qq?.noteReply(scope, input.accountId ?? '', at)
          }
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
        if (receipt?.state === 'unknown') {
          microPolicy.recordNudgeResponse(scopeKey, input.senderId, at)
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
      closeSignal.abort()
      for (const [scopeKey, pending] of [...pendingGlances.entries()]) {
        settlePendingGlance(scopeKey, pending, 'cancelled')
      }
      for (const controllers of activeMessages.values()) for (const controller of controllers) controller.abort()
    },

    async sendAmbientGroupText(input) {
      if (closeSignal.signal.aborted) return false
      const { scope, accountId, groupId, personaId, text } = input
      const key = serializeUnifiedScopeKey(scope)
      if (!input.isCurrent() || scope.trustDomain !== 'public' || scope.scopeKind !== 'group' || !text.trim()) return false
      return enqueueScoped(key, async () => {
        const settings = getSettings()
        const policy = resolveGroupPolicy(settings, groupId)
        const live = resolveScopeInfo({ accountId, conversationKind: 'group', conversationId: groupId, senderId: '',
          binding: { agentId: scope.agentId, personaId } }, settings)
        if (options.allowAmbientReply?.() === false || live.scopeKey !== key || !settings.enabled || !settings.groupChatEnabled || !policy.enabled ||
            policy.participationMode !== 'lightweight_natural') return false
        const at = now()
        const last = storage.qq?.lastReplyAt(scope, accountId)
        const rhythm = floorTracker.getAmbientRhythm(key, at, { hourlyLimit: options.maxAmbientRepliesPerHour ?? 8 })
        if ((last !== undefined && at - last < (policy.cooldownMs ?? settings.groupCooldownMs)) ||
            rhythm.hourlyLimitReached || rhythm.consecutiveUnansweredAmbient >= (options.maxConsecutiveUnansweredAmbient ?? 2)) return false
        const latest = (await storage.working.listRecentMessages(scope, { limit: 1, now: at })).at(-1)
        if (!latest || latest.role !== 'user' || !await input.verify() || !input.isCurrent()) return false
        const current = getSettings()
        const currentPolicy = resolveGroupPolicy(current, groupId)
        if (options.allowAmbientReply?.() === false || !current.enabled || !current.groupChatEnabled || !currentPolicy.enabled ||
            currentPolicy.participationMode !== 'lightweight_natural' ||
            (last !== undefined && now() - last < (currentPolicy.cooldownMs ?? current.groupCooldownMs)) ||
            resolveScopeInfo({ accountId, conversationKind: 'group', conversationId: groupId, senderId: '',
              binding: { agentId: scope.agentId, personaId } }, current).scopeKey !== key) return false
        const receipt = await input.send()
        if (receipt.state !== 'sent') return false
        const sentAt = now()
        storage.qq?.noteReply(scope, accountId, sentAt)
        floorTracker.recordBotReply({ groupKey: key, interlocutorId: latest.senderId, interlocutorName: latest.senderName,
          replyMessageId: receipt.messageId, replyTextExcerpt: text, repliedAt: sentAt, wasAmbient: true })
        await storage.working.appendMessage({ scope, role: 'assistant', text, senderId: scope.agentId, senderName: 'assistant',
          createdAt: sentAt, platformMessageId: receipt.messageId })
        return true
      })
    },

    getStats() {
      return { ...stats }
    },
  }
}
