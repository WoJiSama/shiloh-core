import type { AccountPoolScene, createStandaloneAccountPool } from './standaloneAccountPool.js'
import type { ModelStreamChunk, StreamingModelProvider } from '../../../packages/plugin-sdk/contracts/agentKernel.js'
import { createStreamingModelRequestBudget } from '../../../packages/core/kernel/infrastructure/openaiStreamingProvider.js'

export const maxModelProviders = 8
export const maxModelWeight = 100
const maxStickyRoutes = 2048
const routeCooldownMs = 60_000

export interface Weighted<T> { readonly backend: T; readonly weight: number }

export type ModelRouting = {
  strategy: 'CacheFirst' | 'Balance' | 'PerformanceFirst'
  stickiness: 'Session' | 'Agent'
}

type TurnContext = { agentId: string; sessionId: string }

function retryDelay(retryAfter: unknown, now: number) {
  const hint = typeof retryAfter === 'string' ? retryAfter.trim() : ''
  return /^\d+$/u.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - now
}

function cooldownMs(retryAfter: unknown, now: number, strikes: number, routing?: ModelRouting) {
  const delay = retryDelay(retryAfter, now)
  if (routing) return Math.max(routeCooldownMs, Math.min(Number.MAX_SAFE_INTEGER - now, delay || 0))
  // Preserve the v1 cooldown schedule for existing callers.
  return delay > 0 ? Math.min(900_000, Math.max(1000, delay)) : Math.min(300_000, 30_000 * 2 ** Math.min(4, strikes))
}

function coolingError() {
  return Object.assign(new Error('模型渠道限流中，请稍后重试'), { httpStatus: 429, cooling: true })
}

export function createModelPool<T>(entries: readonly Weighted<T>[], now: () => number = Date.now, routing?: ModelRouting) {
  if (!entries.length || entries.length > maxModelProviders ||
      entries.some(({ weight }) => !Number.isInteger(weight) || weight < 1 || weight > maxModelWeight)) throw new Error('模型渠道数量或权重无效')
  const rows = entries.map(entry => ({ ...entry, score: 0, until: 0, strikes: 0, active: 0, latency: undefined as number | undefined }))
  const sticky = new Map<string, typeof rows[number]>()

  function limited(backend: unknown, retryAfter?: unknown, configured = !!routing) {
    const row = rows.find(row => row.backend === backend)
    if (!row) return
    const at = now()
    row.until = Math.max(row.until, at + cooldownMs(retryAfter, at, row.strikes, configured ? routing : undefined))
    row.strikes = Math.min(4, row.strikes + 1)
    row.score = 0
  }

  function succeeded(backend: unknown) {
    const row = rows.find(row => row.backend === backend)
    // A concurrent request that started before a failure must not cancel its cooldown.
    if (row && row.until <= now()) row.strikes = 0
  }

  function candidates(exclude?: unknown, eligible?: (backend: T) => boolean) {
    const at = now()
    return rows.filter(row => row.backend !== exclude && row.until <= at && eligible?.(row.backend) !== false)
  }

  function available(exclude?: unknown, eligible?: (backend: T) => boolean) {
    return candidates(exclude, eligible).length > 0
  }

  function pick(exclude?: unknown, eligible?: (backend: T) => boolean, context?: TurnContext): T {
    const current = candidates(exclude, eligible)
    if (!current.length) throw coolingError()
    const strategy = context && routing?.strategy
    const key = context && routing && (routing.stickiness === 'Agent'
      ? context.agentId : JSON.stringify([context.agentId, context.sessionId]))
    const pinned = key === undefined ? undefined : sticky.get(key)
    let best = pinned && current.includes(pinned) ? pinned : undefined
    if (!best) {
      let preferred = current
      if (strategy === 'Balance' || strategy === 'PerformanceFirst') {
        const unmeasured = strategy === 'PerformanceFirst'
          ? current.filter(row => row.latency === undefined && row.active === 0) : []
        const measured = current.flatMap(row => row.latency === undefined ? [] : [row.latency])
        const estimatedLatency = measured.length ? Math.min(...measured) : 1
        const load = (row: typeof rows[number]) => strategy === 'Balance'
          ? row.active / row.weight
          : (row.active + 1) * (row.latency ?? estimatedLatency) / row.weight
        const minimum = Math.min(...current.map(load))
        preferred = unmeasured.length ? unmeasured : current.filter(row => load(row) === minimum)
      }
      let total = 0
      for (const row of preferred) {
        // Eligibility and cooldown can change the smooth round robin's candidate set.
        const scoreLimit = maxModelProviders * maxModelWeight
        row.score = Math.max(-scoreLimit, Math.min(scoreLimit, row.score + row.weight))
        total += row.weight
        if (!best || row.score > best.score) best = row
      }
      best!.score -= total
    }
    if (key !== undefined) {
      sticky.delete(key)
      sticky.set(key, best!)
      if (sticky.size > maxStickyRoutes) sticky.delete(sticky.keys().next().value!)
    }
    return best!.backend
  }

  function begin(backend: unknown) {
    const row = rows.find(row => row.backend === backend)!
    const started = now()
    row.active++
    return {
      sample() {
        const elapsed = Math.max(1, now() - started)
        row.latency = row.latency === undefined ? elapsed : (3 * row.latency + elapsed) / 4
      },
      release() { row.active-- },
    }
  }

  // Compatibility clients consume HTTP errors internally. Record the status before they do.
  function fetchFor(backend: unknown, transport: typeof fetch = fetch): typeof fetch {
    const row = rows.find(row => row.backend === backend)
    if (!row) throw new Error('模型渠道未配置')
    return async (url, init) => {
      if (row.until > now()) throw coolingError()
      const response = await transport(url, init)
      if (response.status === 429) limited(backend, response.headers.get('retry-after'))
      else if (response.ok) succeeded(backend)
      return response
    }
  }

  // A compatibility client must be constructed even while cooling. Its fetchFor
  // rejects locally so it can reuse the client's normal async failure handling.
  function pickForFetch(): T { return available() ? pick() : rows[0]!.backend }
  return { entries, routing, pick, limited, succeeded, available, fetchFor, pickForFetch, begin,
    healthy: (backend: unknown) => rows.some(row => row.backend === backend && row.until <= now()),
    hasRetryDelay: (value: unknown) => retryDelay(value, now()) > 0 }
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

function commitsStream(chunk: ModelStreamChunk) {
  return chunk.type === 'done' || chunk.type === 'tool_call_delta' ||
    (chunk.type === 'text_delta' || chunk.type === 'reasoning_delta') && !!chunk.delta ||
    chunk.type === 'usage' && Object.values(chunk.usage).some(value => value !== undefined)
}

const transientStatuses = new Set([408, 429, 500, 502, 503, 504])

/** Bind the selected backend for all tool rounds. Share the physical attempt budget across every retry. */
export function weightedStreamingProvider<T>(
  source: ModelPool<T> | (() => ModelPool<T>),
  provider: (backend: T, pool: ModelPool<T>) => StreamingModelProvider,
  onFailover?: (httpStatus?: number) => void,
  eligible?: (backend: T) => boolean,
  preferred?: (backend: T) => boolean,
): StreamingModelProvider {
  function forTurn(context?: TurnContext): StreamingModelProvider {
    const pool = typeof source === 'function' ? source() : source
    const strategy = pool.routing?.strategy
    let selected: T | undefined
    let started = false
    return {
      async *streamCompletion(request, options) {
        if (strategy) {
          options?.signal?.throwIfAborted()
          if (options?.isCurrent?.() === false) throw new DOMException('Model request authority revoked', 'AbortError')
        }
        selected ??= preferred && pool.available(undefined,backend=>preferred(backend) && eligible?.(backend)!==false)
          ? pool.pick(undefined,backend=>preferred(backend) && eligible?.(backend)!==false,context)
          : pool.pick(undefined,eligible,context)
        const allowRetry = !started && options?.allowRetry !== false && !request.messages?.some(message => message.role === 'tool')
        started = true
        const requestBudget = options?.requestBudget ?? createStreamingModelRequestBudget(allowRetry)
        if (strategy) requestBudget.limitTime(120_000)
        const routedOptions = { ...options, allowRetry, requestBudget }
        let failedOver = false
        let graceRetries = 0
        let emitted = false
        for (;;) {
          const backend: T = selected
          const attemptsBefore = requestBudget.attempts
          const attempt = pool.begin(backend)
          try {
            if (eligible?.(backend) === false || strategy && !pool.healthy(backend)) throw coolingError()
            for await (const chunk of provider(backend, pool).streamCompletion(request, routedOptions)) {
              if (!emitted && commitsStream(chunk)) {
                emitted = true
                attempt.sample()
              }
              yield chunk
            }
            pool.succeeded(backend)
            return
          } catch (error) {
            const failure = error as { httpStatus?: number; retryAfter?: unknown; name?: string; cooling?: boolean } | null
            const transient = failure?.name !== 'AbortError' && failure?.name !== 'TimeoutError' &&
              (strategy ? transientStatuses.has(failure?.httpStatus ?? 0) : failure?.httpStatus === 429)
            if (!transient) throw error

            // A provider without budget-aware transport represents one physical attempt.
            if (!failure?.cooling && requestBudget.attempts === attemptsBefore && requestBudget.remaining > 0) requestBudget.startAttempt()
            const canReplay = () => allowRetry && !emitted && requestBudget.remaining > 0 &&
              !options?.signal?.aborted && options?.isCurrent?.() !== false
            const canSwitch = () => !failedOver &&
              (strategy !== 'CacheFirst' || failure?.httpStatus === 429 || eligible?.(backend) === false) &&
              pool.available(backend, eligible)
            const mayGraceRetry = strategy === 'CacheFirst' && !failure?.cooling && graceRetries < 2 &&
              pool.healthy(backend) && eligible?.(backend) !== false && !pool.hasRetryDelay(failure?.retryAfter) &&
              (failure?.httpStatus !== 429 || !canSwitch())
            if (!mayGraceRetry || !canReplay()) {
              if (!failure?.cooling || !strategy) pool.limited(backend, failure?.retryAfter, !!strategy)
            }
            if (!canReplay() || (!mayGraceRetry && !canSwitch())) throw error

            await options?.ensureCurrent?.()
            options?.signal?.throwIfAborted()
            if (!canReplay()) throw error
            if (mayGraceRetry && pool.healthy(backend) && eligible?.(backend) !== false) {
              graceRetries++
              continue
            }

            if (!canSwitch()) throw error
            selected = pool.pick(backend, eligible, context)
            failedOver = true
            onFailover?.(failure?.httpStatus)
          } finally {
            attempt.release()
          }
        }
      },
    }
  }
  return { forTurn, streamCompletion: (request, options) => forTurn().streamCompletion(request, options) }
}

type AccountPool = ReturnType<typeof createStandaloneAccountPool>
type AccountBackend = ReturnType<AccountPool['apiEntries']>['entries'][number]['backend']

/** Lazily capture one scene and one provider for every round of a turn. */
export function accountPoolStreamingProvider(
  accountPool:AccountPool,
  scene:AccountPoolScene,
  fallback:StreamingModelProvider,
  create:(backend:AccountBackend,pool:ModelPool<AccountBackend>)=>StreamingModelProvider,
  now:()=>number=Date.now,
  onFailover?:(httpStatus?:number)=>void,
):StreamingModelProvider {
  const pools=new Map<AccountPoolScene,{signature:string;provider:StreamingModelProvider}>()
  function resolve(routeScene:AccountPoolScene) {
    const route=accountPool.apiEntries(routeScene)
    if (!route.managed) return fallback
    if (!route.entries.length) throw coolingError()
    const signature=JSON.stringify([route.strategy,route.preferred,route.entries.map(({id,backend,weight})=>
      [id,backend.apiUrl,backend.apiKeyEnv,backend.model,weight])])
    const cached=pools.get(routeScene)
    if (cached?.signature===signature) return cached.provider
    const entries=route.entries.map(({backend,weight})=>({backend,weight}))
    const pool=createModelPool(entries,now,{strategy:route.strategy,stickiness:'Session'})
    const preferred=route.entries.find(entry=>entry.id===route.preferred)?.backend
    const provider=weightedStreamingProvider(pool,create,onFailover,accountPool.eligibleApi,
      preferred ? backend=>backend===preferred : undefined)
    pools.set(routeScene,{signature,provider})
    return provider
  }
  function forTurn(context?:TurnContext):StreamingModelProvider {
    let selected:StreamingModelProvider|undefined
    return {streamCompletion(request,options) {
      if (!selected) {
        const routeScene=request.messages.some(message=>message.attachments?.some(attachment=>attachment.kind==='image'))?'vision':scene
        const provider=resolve(routeScene)
        selected=provider.forTurn?.(context)??provider
      }
      return selected.streamCompletion(request,options)
    }}
  }
  return {forTurn,streamCompletion:(request,options)=>forTurn().streamCompletion(request,options)}
}
