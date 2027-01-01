import { createHash } from 'node:crypto'
import type { DataScope } from '../../../contracts/persistence.js'
import { AccountBudgetError, AccountRepository, capacityReservationPrefix, type Settlement } from './accounts.js'
import { AccountPoolRepository, type AccountChannel, type AccountKey, type KeyFailure,
  type PoolAlert } from './accountPool.js'
import { lockScope, scopeKey } from './scoped.js'

type ApiChannel = Extract<AccountChannel, { track: 'api' }>
type CliChannel = Extract<AccountChannel, { track: 'cli' }>

export interface AccountAffinityCache {
  get(key: string): Promise<string | undefined | null>
  set(key: string, channelId: string, ttlMs: number): Promise<unknown>
}

export interface ApiRoute {
  readonly channel: ApiChannel
  readonly key: AccountKey
  readonly model: string
}

export type ApiResult<T> =
  | { kind: 'success'; value: T; amount: number }
  | { kind: 'not_billed'; failure?: KeyFailure; retryAfterMs?: number }
  | { kind: 'unknown'; failure?: KeyFailure; retryAfterMs?: number }

export interface ApiTurn {
  reservationId: string
  budgetId: string
  model: string
  amount: number
  affinityId?: string
}

export interface ApiAttempt {
  readonly route: ApiRoute
  readonly reservationId: string
  /** Call before publishing any meaningful output or invoking a tool with side effects. */
  commitOutput(): void
}

interface ApiRouting {
  billingScope?: DataScope
  capacityBudgetId?: string
  pool?: Pick<AccountPoolRepository, 'snapshot' | 'recordFailure'>
  affinityPartition?: string
}

type Options = {
  now?: () => number
  random?: () => number
  cache?: AccountAffinityCache
  affinityTtlMs?: number
  cooldownMs?: number
  probeIntervalMs?: number
  probeTimeoutMs?: number
}

export function providerFailure(status: number, detail?: 'arrears' | 'banned'): KeyFailure | undefined {
  if (detail) return detail
  if (status === 401) return 'unauthorized'
  if (status === 402) return 'arrears'
  if (status === 429) return 'rate_limited'
  if (status === 503) return 'unavailable'
}

export class AccountRouteError extends Error {
  constructor(readonly code: 'no_route' | 'provider_rejected' | 'provider_usage_unknown', readonly failure?: KeyFailure) {
    super(code)
  }
}

export class AsyncAccountControlPlane {
  private readonly now: () => number
  private readonly random: () => number
  private readonly affinityTtlMs: number
  private readonly cooldownMs: number
  private readonly probeIntervalMs: number
  private readonly probeTimeoutMs: number

  constructor(readonly pool: AccountPoolRepository, readonly budgets: AccountRepository, private readonly options: Options = {}) {
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.affinityTtlMs = options.affinityTtlMs ?? 30 * 60_000
    this.cooldownMs = options.cooldownMs ?? 60_000
    this.probeIntervalMs = options.probeIntervalMs ?? 5 * 60_000
    this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000
  }

  private affinityKey(scope: DataScope, affinityId: string | undefined, model: string, track: 'api' | 'cli', partition?: string) {
    if (affinityId) return JSON.stringify([scope.tenantId, scope.ownerUserId, track, model, affinityId, ...(partition ? [partition] : [])])
  }

  private async readAffinity(key: string | undefined) {
    if (!key) return
    try { return await this.options.cache?.get(key) } catch { return }
  }

  private async writeAffinity(key: string | undefined, channelId: string) {
    if (!key) return
    try { await this.options.cache?.set(key, channelId, this.affinityTtlMs) } catch { return }
  }

  private choose<T extends AccountChannel>(channels: readonly T[], affinity: string | undefined | null) {
    if (!channels.length) return
    const priority = Math.min(...channels.map(channel => channel.priority))
    const current = channels.filter(channel => channel.priority === priority)
    const pinned = current.find(channel => channel.channelId === affinity)
    if (pinned) return pinned
    let draw = this.random() * current.reduce((total, channel) => total + channel.weight, 0)
    for (const candidate of current) {
      draw -= candidate.weight
      if (draw < 0) return candidate
    }
    return current.at(-1)
  }

  async selectCli(scope: DataScope, eligible: (channel: CliChannel) => boolean, affinityId?: string) {
    const affinityKey = this.affinityKey(scope, affinityId, '', 'cli')
    const snapshot = await this.pool.snapshot(scope)
    const candidates = snapshot.channels.filter((channel): channel is CliChannel =>
      channel.track === 'cli' && channel.enabled && eligible(channel))
    const route = this.choose(candidates, await this.readAffinity(affinityKey))
    if (route) await this.writeAffinity(affinityKey, route.channelId)
    return route
  }

  private async pickApi(pool: NonNullable<ApiRouting['pool']>, scope: DataScope, model: string,
    affinity: string | undefined | null, tried: ReadonlySet<string>,
    eligible?: (route: ApiRoute) => boolean) {
    const { channels, keys } = await pool.snapshot(scope)
    const at = this.now()
    const candidates: ApiChannel[] = []
    const available = new Map<string, AccountKey[]>()
    let failure: KeyFailure | undefined
    const byChannel = new Map(keys.map(key => [key.channelId, [] as AccountKey[]]))
    for (const key of keys) byChannel.get(key.channelId)!.push(key)
    for (const channel of channels) {
      if (channel.track !== 'api' || !channel.enabled || !Object.hasOwn(channel.aliases, model)) continue
      const siblings = (byChannel.get(channel.channelId) ?? []).filter(key =>
        key.state !== 'manual' && !tried.has(this.keyIdentity(key)) && (!eligible || eligible({ channel, key, model: channel.aliases[model]! })))
      const usable = siblings.filter(key => (key.state === 'active' || key.state === 'cooling') && key.cooldownUntil <= at)
      if (usable.length) {
        candidates.push(channel)
        available.set(channel.channelId, usable)
      } else if (siblings.some(key => key.reason === 'rate_limited' && key.cooldownUntil > at)) {
        failure = 'rate_limited'
      } else if (!failure && siblings.some(key => key.reason === 'unauthorized')) {
        failure = 'unauthorized'
      }
    }
    const channel = this.choose(candidates, affinity)
    if (!channel) return { failure }
    const siblings = available.get(channel.channelId)!
    const key = siblings[Math.min(siblings.length - 1, Math.floor(this.random() * siblings.length))]!
    return { route: { channel, key, model: channel.aliases[model]! } }
  }

  private keyIdentity(key: AccountKey) {
    return JSON.stringify([key.channelId, key.keyId])
  }

  private delay(failure: KeyFailure, hintMs?: number) {
    const delay = failure === 'rate_limited' || failure === 'unavailable' ? this.cooldownMs : this.probeIntervalMs
    return Number.isSafeInteger(hintMs) ? Math.min(15 * 60_000, Math.max(delay, hintMs!)) : delay
  }

  async runApi<T>(poolScope: DataScope, turn: ApiTurn, attempt: (input: ApiAttempt) => Promise<ApiResult<T>>,
    eligible?: (route: ApiRoute) => boolean, routing: ApiRouting = {}): Promise<T> {
    const billingScope = routing.billingScope ?? poolScope
    const pool = routing.pool ?? this.pool
    if (billingScope.tenantId !== poolScope.tenantId || turn.reservationId.startsWith(capacityReservationPrefix)) {
      throw new AccountBudgetError('reservation_conflict')
    }
    const affinityKey = this.affinityKey(billingScope, turn.affinityId, turn.model, 'api', routing.affinityPartition)
    const affinity = await this.readAffinity(affinityKey)
    const tried = new Set<string>()
    let { route, failure } = await this.pickApi(pool, poolScope, turn.model, affinity, tried, eligible)
    if (!route) throw new AccountRouteError('no_route', failure)
    const reservation = { ...turn, accountId: route.channel.channelId, nowMs: this.now() }
    const capacity = routing.capacityBudgetId === undefined ? undefined : {
      ...reservation,
      budgetId: routing.capacityBudgetId,
      reservationId: capacityReservationPrefix + createHash('sha256')
        .update(JSON.stringify([scopeKey(billingScope), turn.reservationId])).digest('hex'),
    }
    const lockLedgers = async (tx: Parameters<AccountRepository['reserveTx']>[0]) => {
      if (!capacity) return
      const [first, second] = billingScope.ownerUserId <= poolScope.ownerUserId ? [billingScope, poolScope] : [poolScope, billingScope]
      await lockScope(tx, first)
      if (first.ownerUserId !== second.ownerUserId) await lockScope(tx, second)
    }
    await this.budgets.db.transaction(async tx => {
      await lockLedgers(tx)
      await this.budgets.reserveTx(tx, billingScope, reservation)
      if (!await this.budgets.dispatchTx(tx, billingScope, turn.reservationId)) throw new AccountBudgetError('reservation_conflict')
      if (capacity) {
        await this.budgets.reserveTx(tx, poolScope, capacity)
        if (!await this.budgets.dispatchTx(tx, poolScope, capacity.reservationId)) throw new AccountBudgetError('reservation_conflict')
      }
    })
    const settle = (result: Settlement) => capacity ? this.budgets.db.transaction(async tx => {
      await lockLedgers(tx)
      await this.budgets.settleTx(tx, billingScope, turn.reservationId, result)
      await this.budgets.settleTx(tx, poolScope, capacity.reservationId, result)
    }) : this.budgets.settle(billingScope, turn.reservationId, result)

    let outputCommitted = false
    while (route) {
      tried.add(this.keyIdentity(route.key))
      let result: ApiResult<T>
      try {
        let live = true
        try {
          result = await attempt({ route, reservationId: turn.reservationId, commitOutput: () => {
            if (!live) throw new AccountRouteError('provider_usage_unknown')
            outputCommitted = true
          } })
        } finally { live = false }
      } catch {
        await settle({ kind: 'unknown', nowMs: this.now() })
        throw new AccountRouteError('provider_usage_unknown')
      }
      if (result.kind === 'success') {
        if (!Number.isSafeInteger(result.amount) || result.amount < 0) {
          await settle({ kind: 'unknown', nowMs: this.now() })
          throw new AccountRouteError('provider_usage_unknown')
        }
        await settle({ kind: 'settled', amount: result.amount,
          nowMs: this.now(), accountId: route.channel.channelId, model: turn.model })
        await this.writeAffinity(affinityKey, route.channel.channelId)
        return result.value
      }
      // After observed output a later rejection cannot prove that this turn
      // incurred no charge. Never refund or attempt a second route in this case.
      if (result.kind === 'unknown' || outputCommitted) {
        await settle({ kind: 'unknown', nowMs: this.now() })
        if (result.failure) {
          await pool.recordFailure(poolScope, route.key, result.failure, this.now(), this.delay(result.failure, result.retryAfterMs)).catch(() => {})
        }
        throw new AccountRouteError('provider_usage_unknown')
      }
      if (!result.failure) break
      failure = result.failure
      try {
        await pool.recordFailure(poolScope, route.key, result.failure, this.now(), this.delay(result.failure, result.retryAfterMs))
        const next = await this.pickApi(pool, poolScope, turn.model, affinity, tried, eligible)
        route = next.route
        failure = next.failure ?? failure
      } catch (error) {
        await settle({ kind: 'refunded', proof: 'not_billed', nowMs: this.now() })
        throw error
      }
    }
    await settle({ kind: 'refunded', proof: 'not_billed', nowMs: this.now() })
    throw new AccountRouteError('provider_rejected', failure)
  }

  async probe(scope: DataScope, channelId: string, keyId: string,
    check: (route: ApiRoute, signal: AbortSignal) => Promise<KeyFailure | undefined>, force = true) {
    const started = this.now()
    const candidate = await this.pool.claimProbe(scope, channelId, keyId, started, this.probeTimeoutMs, force)
    if (!candidate || candidate.channel.track !== 'api') return false
    const model = Object.values(candidate.channel.aliases)[0]
    if (!model) return false
    let failure: KeyFailure | undefined
    const signal = AbortSignal.timeout(this.probeTimeoutMs)
    let abort: (() => void) | undefined
    try {
      const timeout = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
      })
      failure = await Promise.race([check({ channel: candidate.channel, key: candidate.key, model }, signal), timeout])
    } catch {
      failure = 'unavailable'
    } finally {
      if (abort) signal.removeEventListener('abort', abort)
    }
    const now = this.now()
    await this.pool.finishProbe(scope, candidate.key, now, Math.max(0, now - started), failure,
      failure ? this.delay(failure) : this.cooldownMs)
    return !failure
  }

  /** Call from a periodic control-plane job. Each probe holds a short fenced lease. */
  async probeDue(scope: DataScope, check: Parameters<AsyncAccountControlPlane['probe']>[3]) {
    const { keys } = await this.pool.snapshot(scope)
    const due = keys.filter(key => key.state === 'disabled' && key.cooldownUntil <= this.now()).slice(0, 100)
    for (const key of due) await this.probe(scope, key.channelId, key.keyId, check, false)
  }

  flushAlerts(scope: DataScope, deliver: (alert: PoolAlert) => Promise<void>) {
    return this.pool.flushAlerts(scope, deliver)
  }
}
