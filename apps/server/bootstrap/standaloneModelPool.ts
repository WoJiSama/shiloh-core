import type { StreamingModelProvider } from '../../../packages/plugin-sdk/contracts/agentKernel.js'
import { createStreamingModelRequestBudget } from '../../../packages/core/kernel/infrastructure/openaiStreamingProvider.js'

export const maxModelProviders = 8
export const maxModelWeight = 100

export interface Weighted<T> { readonly backend: T; readonly weight: number }

function cooldownMs(retryAfter: unknown, now: number, strikes: number) {
  const hint = typeof retryAfter === 'string' ? retryAfter.trim() : ''
  const delay = /^\d+$/u.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - now
  // Limit untrusted Retry-After values. A missing or stale hint uses 30s, 60s, ... 5min.
  return delay > 0 ? Math.min(900_000, Math.max(1000, delay)) : Math.min(300_000, 30_000 * 2 ** Math.min(4, strikes))
}

/** Smooth weighted round robin. Peeking at configuration must never consume a turn. */
export function createModelPool<T>(entries: readonly Weighted<T>[], now: () => number = Date.now) {
  if (!entries.length || entries.length > maxModelProviders ||
      entries.some(({ weight }) => !Number.isInteger(weight) || weight < 1 || weight > maxModelWeight)) throw new Error('模型渠道数量或权重无效')
  const rows = entries.map(entry => ({ ...entry, score: 0, until: 0, strikes: 0 }))
  function limited(backend: unknown, retryAfter?: unknown) {
    const row = rows.find(row => row.backend === backend)
    if (!row) return
    const at = now()
    row.until = Math.max(row.until, at + cooldownMs(retryAfter, at, row.strikes))
    row.strikes++
    row.score = 0
  }
  function succeeded(backend: unknown) {
    const row = rows.find(row => row.backend === backend)
    // A concurrent request that started before a 429 must not cancel the cooldown.
    if (row && row.until <= now()) row.strikes = 0
  }
  function available(exclude?: unknown) {
    const at = now()
    return rows.some(row => row.backend !== exclude && row.until <= at)
  }
  function pick(exclude?: unknown): T {
    const at = now()
    let best: typeof rows[number] | undefined
    let total = 0
    for (const row of rows) {
      if (row.backend === exclude || row.until > at) continue
      row.score += row.weight
      total += row.weight
      if (!best || row.score > best.score) best = row
    }
    if (!best) throw Object.assign(new Error('模型渠道限流中，请稍后重试'), { httpStatus: 429, cooling: true })
    best.score -= total
    return best.backend
  }
  // Compatibility clients consume HTTP errors internally. Record the status before they do.
  function fetchFor(backend: unknown, transport: typeof fetch = fetch): typeof fetch {
    const row = rows.find(row => row.backend === backend)
    if (!row) throw new Error('模型渠道未配置')
    return async (url, init) => {
      if (row.until > now()) throw Object.assign(new Error('模型渠道限流中，请稍后重试'), { httpStatus: 429, cooling: true })
      const response = await transport(url, init)
      if (response.status === 429) limited(backend, response.headers.get('retry-after'))
      else if (response.ok) succeeded(backend)
      return response
    }
  }
  // A compatibility client must be constructed even while cooling. Its fetchFor
  // rejects locally so it can reuse the client's normal async failure handling.
  function pickForFetch(): T { return available() ? pick() : rows[0]!.backend }
  return { entries, pick, limited, succeeded, available, fetchFor, pickForFetch }
}

export type ModelPool<T> = ReturnType<typeof createModelPool<T>>

export function routeModelCalls<T, Args extends unknown[], Result>(
  source: ModelPool<T> | undefined | (() => ModelPool<T> | undefined),
  create: (backend: T, pool: ModelPool<T>) => (...args: Args) => Result,
  settings?: () => unknown,
) {
  const read = typeof source === 'function' ? source : () => source
  if (!read()) return undefined
  let active: ModelPool<T> | undefined, previous: unknown
  const clients = new Map<T, (...args: Args) => Result>()
  return (...args: Args) => {
    const pool = read(), current = settings?.()
    if (!pool) throw new Error('模型渠道未配置')
    if (pool !== active || current !== previous) {
      clients.clear()
      active = pool
      previous = current
    }
    const backend = pool.pickForFetch()
    let call = clients.get(backend)
    if (!call) { call = create(backend, pool); clients.set(backend, call) }
    return call(...args)
  }
}

/** A rate-limited first request may switch once. Never replay a partial stream or a tool round. */
export function weightedStreamingProvider<T>(source: ModelPool<T> | (() => ModelPool<T>), provider: (backend: T, pool: ModelPool<T>) => StreamingModelProvider,
  onFailover?: () => void): StreamingModelProvider {
  function forTurn(): StreamingModelProvider {
    const pool = typeof source === 'function' ? source() : source
    let selected: T | undefined
    let started = false
    return {
      async *streamCompletion(request, options) {
        selected ??= pool.pick()
        const allowRetry = !started && options?.allowRetry !== false && !request.messages?.some(message => message.role === 'tool')
        started = true
        const requestBudget = options?.requestBudget ?? createStreamingModelRequestBudget(allowRetry)
        const routedOptions = { ...options, allowRetry, requestBudget }
        let failedOver = false
        let emitted = false
        for (;;) {
          const attemptsBefore = requestBudget.attempts
          try {
            for await (const chunk of provider(selected, pool).streamCompletion(request, routedOptions)) {
              emitted ||= chunk.type === 'tool_call_delta' ||
                (chunk.type === 'text_delta' || chunk.type === 'reasoning_delta') && !!chunk.delta ||
                chunk.type === 'usage' && Object.values(chunk.usage).some(value => value !== undefined)
              yield chunk
            }
            pool.succeeded(selected)
            return
          } catch (error) {
            const failure = error as { httpStatus?: unknown; retryAfter?: unknown } | null
            if (failure?.httpStatus !== 429) throw error
            pool.limited(selected, failure.retryAfter)
            // Providers that do not manage the transport budget represent one upstream attempt.
            if (requestBudget.attempts === attemptsBefore && requestBudget.remaining > 0) requestBudget.startAttempt()
            if (!allowRetry || failedOver || !requestBudget.remaining || emitted || !pool.available(selected) ||
                options?.signal?.aborted || options?.isCurrent?.() === false) throw error
            await options?.ensureCurrent?.()
            options?.signal?.throwIfAborted()
            if (options?.isCurrent?.() === false || !requestBudget.remaining || !pool.available(selected)) throw error
            selected = pool.pick(selected)
            failedOver = true
            onFailover?.()
          }
        }
      },
    }
  }
  return { forTurn, streamCompletion: (request, options) => forTurn().streamCompletion(request, options) }
}
