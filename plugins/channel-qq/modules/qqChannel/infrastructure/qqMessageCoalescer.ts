import type { KernelMessageAttachment, KernelQuotedMessage } from '../../../../../packages/plugin-sdk/contracts/agentKernel.js'
import { MAX_QQ_TURN_IMAGES } from '../../../../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import type { QqIncomingTurnInput } from '../../../../../packages/plugin-sdk/contracts/qqKernelChannel.js'

export interface QqMessageCoalescerOptions<TInput, TResult> {
  readonly wakeWindowMs?: number
  readonly normalWindowMs?: number
  readonly maxTotalWaitMs?: number
  readonly maxBatchMessages?: number
  readonly maxCombinedChars?: number
  readonly getKey: (item: TInput) => string
  readonly getWindowMs: (item: TInput, existing?: readonly TInput[]) => number
  readonly canMerge?: (existing: readonly TInput[], incoming: TInput) => boolean
  readonly isItemCurrent?: (item: TInput) => boolean
  readonly getTextLength?: (item: TInput) => number
  readonly onFlush: (batch: readonly TInput[]) => Promise<TResult>
  readonly cancelledResult: TResult
}

export interface QqCoalescedEnqueueResult<TResult> {
  readonly result: TResult
  readonly leader: boolean
  readonly batchSize: number
}

export interface QqMessageCoalescer<TInput, TResult> {
  enqueue(item: TInput): Promise<QqCoalescedEnqueueResult<TResult>>
  hasPending(key: string): boolean
  flushKey(key: string): Promise<void>
  close(): void
}

interface PendingWaiter<TResult> {
  resolve: (value: QqCoalescedEnqueueResult<TResult>) => void
  reject: (reason?: unknown) => void
}

interface PendingEntry<TInput, TResult> {
  readonly item: TInput
  readonly waiter: PendingWaiter<TResult>
}

interface PendingBuffer<TInput, TResult> {
  readonly openedAt: number
  readonly entries: PendingEntry<TInput, TResult>[]
  totalChars: number
  timer?: ReturnType<typeof setTimeout>
}

export const DEFAULT_WAKE_WINDOW_MS = 2_200
export const DEFAULT_NORMAL_WINDOW_MS = 1_100
const DEFAULT_MAX_TOTAL_WAIT_MS = 4_000
const DEFAULT_MAX_BATCH_MESSAGES = 5
const DEFAULT_MAX_COMBINED_CHARS = 2_000

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

function normalizeNonNegativeMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, value)
}

export function createQqMessageCoalescer<TInput, TResult>(
  options: QqMessageCoalescerOptions<TInput, TResult>,
): QqMessageCoalescer<TInput, TResult> {
  const wakeWindowMs = normalizeNonNegativeMs(options.wakeWindowMs, DEFAULT_WAKE_WINDOW_MS)
  const normalWindowMs = normalizeNonNegativeMs(options.normalWindowMs, DEFAULT_NORMAL_WINDOW_MS)
  const maxTotalWaitMs = normalizeNonNegativeMs(
    options.maxTotalWaitMs,
    Math.max(DEFAULT_MAX_TOTAL_WAIT_MS, wakeWindowMs, normalWindowMs),
  )
  const maxBatchMessages = normalizePositiveInt(options.maxBatchMessages, DEFAULT_MAX_BATCH_MESSAGES)
  const maxCombinedChars = normalizePositiveInt(options.maxCombinedChars, DEFAULT_MAX_COMBINED_CHARS)

  const {
    getKey,
    getWindowMs,
    canMerge,
    isItemCurrent,
    getTextLength,
    onFlush,
    cancelledResult,
  } = options

  const buffers = new Map<string, PendingBuffer<TInput, TResult>>()
  const inFlightByKey = new Map<string, Set<Promise<void>>>()
  let closed = false

  function cancelledOutcome(): QqCoalescedEnqueueResult<TResult> {
    return { result: cancelledResult, leader: false, batchSize: 0 }
  }

  function itemTextLength(item: TInput): number {
    if (!getTextLength) return 0
    const length = getTextLength(item)
    return Number.isFinite(length) && length > 0 ? length : 0
  }

  function trackInFlight(key: string, promise: Promise<void>): void {
    let set = inFlightByKey.get(key)
    if (!set) {
      set = new Set()
      inFlightByKey.set(key, set)
    }
    set.add(promise)
    const cleanup = () => {
      const active = inFlightByKey.get(key)
      if (!active) return
      active.delete(promise)
      if (active.size === 0) inFlightByKey.delete(key)
    }
    void promise.then(cleanup, cleanup)
  }

  function clearBufferTimer(buffer: PendingBuffer<TInput, TResult>): void {
    if (buffer.timer !== undefined) {
      clearTimeout(buffer.timer)
      delete buffer.timer
    }
  }

  function flushBuffer(key: string, buffer: PendingBuffer<TInput, TResult>): Promise<void> {
    clearBufferTimer(buffer)
    if (buffers.get(key) === buffer) {
      buffers.delete(key)
    }

    const liveEntries: PendingEntry<TInput, TResult>[] = []
    for (const entry of buffer.entries) {
      if (isItemCurrent?.(entry.item) === false) {
        entry.waiter.resolve(cancelledOutcome())
      } else {
        liveEntries.push(entry)
      }
    }

    if (liveEntries.length === 0) {
      return Promise.resolve()
    }

    const batch = liveEntries.map(entry => entry.item)
    const batchSize = batch.length
    const completion = (async () => {
      try {
        const result = await onFlush(batch)
        for (let i = 0; i < liveEntries.length; i += 1) {
          const entry = liveEntries[i]
          if (!entry) continue
          entry.waiter.resolve({ result, leader: i === 0, batchSize })
        }
      } catch (error) {
        for (const entry of liveEntries) {
          entry.waiter.reject(error)
        }
      }
    })()

    trackInFlight(key, completion)
    return completion
  }

  function scheduleOrFlush(key: string, buffer: PendingBuffer<TInput, TResult>, nextWindowMs: number): void {
    const elapsed = Math.max(0, Date.now() - buffer.openedAt)
    const remainingCap = Math.max(0, maxTotalWaitMs - elapsed)
    const delay = Math.min(remainingCap, Math.max(0, nextWindowMs))

    if (
      delay <= 0
      || buffer.entries.length >= maxBatchMessages
      || buffer.totalChars >= maxCombinedChars
    ) {
      void flushBuffer(key, buffer)
      return
    }

    clearBufferTimer(buffer)
    const timer = setTimeout(() => {
      void flushBuffer(key, buffer)
    }, delay)
    timer.unref?.()
    buffer.timer = timer
  }

  function startImmediate(key: string, item: TInput): Promise<QqCoalescedEnqueueResult<TResult>> {
    if (isItemCurrent?.(item) === false) {
      return Promise.resolve(cancelledOutcome())
    }
    return new Promise<QqCoalescedEnqueueResult<TResult>>((resolve, reject) => {
      const completion = (async () => {
        try {
          const result = await onFlush([item])
          resolve({ result, leader: true, batchSize: 1 })
        } catch (error) {
          reject(error)
        }
      })()
      trackInFlight(key, completion)
    })
  }

  return {
    enqueue(item: TInput): Promise<QqCoalescedEnqueueResult<TResult>> {
      if (closed) {
        return Promise.resolve(cancelledOutcome())
      }

      const key = getKey(item)
      const existing = buffers.get(key)
      const existingItems = existing?.entries.map(entry => entry.item)
      const rawWindowMs = getWindowMs(item, existingItems)
      const windowMs = Number.isFinite(rawWindowMs) ? Math.max(0, rawWindowMs) : 0

      if (existing && existingItems) {
        if (canMerge && !canMerge(existingItems, item)) {
          void flushBuffer(key, existing)
          const freshWindowMs = getWindowMs(item, undefined)
          const effectiveWindow = Number.isFinite(freshWindowMs) ? Math.max(0, freshWindowMs) : 0
          if (effectiveWindow <= 0) {
            return startImmediate(key, item)
          }
          return new Promise<QqCoalescedEnqueueResult<TResult>>((resolve, reject) => {
            const buffer: PendingBuffer<TInput, TResult> = {
              openedAt: Date.now(),
              entries: [{ item, waiter: { resolve, reject } }],
              totalChars: itemTextLength(item),
            }
            buffers.set(key, buffer)
            scheduleOrFlush(key, buffer, effectiveWindow)
          })
        } else {
          return new Promise<QqCoalescedEnqueueResult<TResult>>((resolve, reject) => {
            existing.entries.push({ item, waiter: { resolve, reject } })
            existing.totalChars += itemTextLength(item)
            scheduleOrFlush(key, existing, windowMs)
          })
        }
      } else if (windowMs <= 0) {
        return startImmediate(key, item)
      }

      return new Promise<QqCoalescedEnqueueResult<TResult>>((resolve, reject) => {
        const buffer: PendingBuffer<TInput, TResult> = {
          openedAt: Date.now(),
          entries: [{ item, waiter: { resolve, reject } }],
          totalChars: itemTextLength(item),
        }
        buffers.set(key, buffer)
        scheduleOrFlush(key, buffer, windowMs)
      })
    },

    hasPending(key: string): boolean {
      return buffers.has(key)
    },

    async flushKey(key: string): Promise<void> {
      const buffer = buffers.get(key)
      if (buffer) {
        await flushBuffer(key, buffer)
      }
      const inFlight = inFlightByKey.get(key)
      if (inFlight && inFlight.size > 0) {
        await Promise.allSettled([...inFlight])
      }
    },

    close(): void {
      if (closed) return
      closed = true
      const pending = [...buffers.values()]
      buffers.clear()
      for (const buffer of pending) {
        clearBufferTimer(buffer)
        for (const entry of buffer.entries) {
          entry.waiter.resolve(cancelledOutcome())
        }
      }
    },
  }
}

function hasNonEmptyQuote(quoted: KernelQuotedMessage | undefined): quoted is KernelQuotedMessage {
  if (!quoted) return false
  return quoted.text.trim().length > 0 || (quoted.messageId?.trim().length ?? 0) > 0
}

export function mergeQqIncomingBatch(batch: readonly QqIncomingTurnInput[]): {
  merged: QqIncomingTurnInput
  mergedMessageIds: readonly string[]
} {
  if (batch.length === 0) {
    throw new Error('Cannot merge an empty QQ incoming batch')
  }

  const first = batch[0]!
  const last = batch[batch.length - 1]!

  const mergedMessageIds = batch
    .map(item => item.platformMessageId?.trim())
    .filter((id): id is string => id !== undefined && id.length > 0)

  if (batch.length === 1) {
    return { merged: first, mergedMessageIds }
  }

  const text = batch
    .map(item => item.text.trim())
    .filter(part => part.length > 0)
    .join('\n')

  const mentionedBot = batch.some(item => item.mentionedBot === true)
  const repliedToBot = batch.some(item => item.repliedToBot === true)

  const mentionedUserIdSet = new Set<string>()
  for (const item of batch) {
    for (const userId of item.mentionedUserIds ?? []) {
      if (userId) mentionedUserIdSet.add(userId)
    }
  }
  const mentionedUserIds = [...mentionedUserIdSet]

  const attachments: KernelMessageAttachment[] = []
  for (const item of batch) {
    if (item.attachments && item.attachments.length > 0) {
      attachments.push(...item.attachments)
    }
  }

  let primaryItem: QqIncomingTurnInput = last
  let latestPlatformMessageId: string | undefined
  for (let i = batch.length - 1; i >= 0; i -= 1) {
    const candidate = batch[i]!
    const id = candidate.platformMessageId?.trim()
    if (id) {
      latestPlatformMessageId = id
      primaryItem = candidate
      break
    }
  }
  const sourceMessageText = primaryItem.sourceMessageText ?? primaryItem.text
  const sourceOccurredAt = primaryItem.sourceOccurredAt ?? primaryItem.occurredAt

  let earliestReplyToMessageId: string | undefined
  let earliestQuotedMessage: KernelQuotedMessage | undefined
  let latestOccurredAt = last.occurredAt

  for (const item of batch) {
    if (item.occurredAt > latestOccurredAt) latestOccurredAt = item.occurredAt
    if (earliestReplyToMessageId === undefined) {
      const replyId = item.replyToMessageId?.trim()
      if (replyId) earliestReplyToMessageId = replyId
    }
    if (earliestQuotedMessage === undefined && hasNonEmptyQuote(item.quotedMessage)) {
      earliestQuotedMessage = item.quotedMessage
    }
  }

  const imageLoaders = batch
    .map(item => item.loadTurnImages)
    .filter((loader): loader is NonNullable<QqIncomingTurnInput['loadTurnImages']> => loader !== undefined)

  const loadTurnImages: QqIncomingTurnInput['loadTurnImages'] = imageLoaders.length === 0
    ? undefined
    : async (signal?: AbortSignal): Promise<readonly KernelMessageAttachment[]> => {
        const collected: KernelMessageAttachment[] = []
        for (const loader of imageLoaders) {
          if (signal?.aborted || collected.length >= MAX_QQ_TURN_IMAGES) break
          try {
            const loaded = await loader(signal)
            for (const image of loaded) {
              if (collected.length >= MAX_QQ_TURN_IMAGES) break
              collected.push(image)
            }
          } catch {
            // Ignore failing loader so remaining images in the merged batch can still be fetched.
          }
        }
        return signal?.aborted ? [] : collected
      }

  const mergedIsCurrent = batch.some(item => item.isCurrent !== undefined)
    ? () => batch.every(item => !item.signal?.aborted && item.isCurrent?.() !== false)
    : undefined
  const mergedEnsureCurrent = batch.some(item => item.ensureCurrent !== undefined)
    ? async () => {
        for (const item of batch) {
          if (item.signal?.aborted) throw new DOMException('QQ turn aborted', 'AbortError')
          await item.ensureCurrent?.()
        }
      }
    : undefined

  const {
    platformMessageId: _oldPlatformMessageId,
    sourceMessageText: _oldSourceMessageText,
    sourceOccurredAt: _oldSourceOccurredAt,
    replyToMessageId: _oldReplyToMessageId,
    quotedMessage: _oldQuotedMessage,
    mentionedUserIds: _oldMentionedUserIds,
    attachments: _oldAttachments,
    loadTurnImages: _oldLoadTurnImages,
    isCurrent: _oldIsCurrent,
    ensureCurrent: _oldEnsureCurrent,
    ...base
  } = last

  const merged: QqIncomingTurnInput = {
    ...base,
    text,
    sourceMessageText,
    sourceOccurredAt,
    mentionedBot,
    repliedToBot,
    occurredAt: latestOccurredAt,
    ...(latestPlatformMessageId === undefined ? {} : { platformMessageId: latestPlatformMessageId }),
    ...(earliestReplyToMessageId === undefined ? {} : { replyToMessageId: earliestReplyToMessageId }),
    ...(earliestQuotedMessage === undefined ? {} : { quotedMessage: earliestQuotedMessage }),
    ...(mentionedUserIds.length === 0 ? {} : { mentionedUserIds }),
    ...(attachments.length === 0 ? {} : { attachments }),
    ...(loadTurnImages === undefined ? {} : { loadTurnImages }),
    ...(mergedIsCurrent === undefined ? {} : { isCurrent: mergedIsCurrent }),
    ...(mergedEnsureCurrent === undefined ? {} : { ensureCurrent: mergedEnsureCurrent }),
  }

  return { merged, mergedMessageIds }
}
