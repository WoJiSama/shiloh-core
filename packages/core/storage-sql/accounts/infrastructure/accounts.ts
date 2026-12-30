import type { DataScope, SqlDatabase, SqlExecutor } from '../../../contracts/persistence.js'
import { checkId, checkUnits, lockScope, put, scopeFilter, scopeKey } from './scoped.js'
export { accountLogTables, accountTables } from './accountSchema.js'

export type Reservation = {
  reservationId: string
  budgetId: string
  accountId: string
  model: string
  amount: number
  nowMs: number
}

export type Settlement =
  | { kind: 'settled'; amount: number; nowMs: number; accountId?: string; model?: string }
  | { kind: 'refunded'; proof: 'not_billed'; nowMs: number }
  | { kind: 'unknown'; nowMs: number }

type State = 'RESERVED' | 'DISPATCHED' | 'SETTLED' | 'REFUNDED' | 'UNKNOWN'
type Numeric = string | number | bigint
type ReservationRow = {
  reservation_id: string; budget_id: string; account_id: string; model_id: string
  reserved_units: Numeric; settled_units: Numeric; finalized_ms: Numeric; state_code: State
  settled_account_id: string; settled_model_id: string; actor_user_id: string
}
type BudgetRow = { limit_units: Numeric; held_units: Numeric; used_units: Numeric }
type Usage = { account_id: string; model_id: string; hour_ms: Numeric; used_units: Numeric }
type OutboxEvent = Usage & { event_id: string; actor_user_id: string }
type Hourly = Usage & { call_count: Numeric }

const hourMs = 3_600_000
const hour = (timestamp: Numeric) => Math.floor(Number(timestamp) / hourMs) * hourMs
export const capacityReservationPrefix = 'capacity-v1:'

export class AccountBudgetError extends Error {
  constructor(readonly code: 'budget_missing' | 'budget_exhausted' | 'reservation_missing' | 'reservation_conflict') {
    super(code)
  }
}

async function addUsage(tx: SqlExecutor, scope: DataScope,
  table: 'usage_hourly_rollup' | 'usage_log_hourly_rollup', event: Usage) {
  const args = [...scopeKey(scope), event.account_id, event.model_id, Number(event.hour_ms)]
  const row = await tx.one<Hourly>(`SELECT used_units,call_count FROM ${table} WHERE ${scopeFilter}
    AND account_id=? AND model_id=? AND hour_ms=?` + tx.forUpdate, args)
  const units = Number(row?.used_units ?? 0) + Number(event.used_units)
  const calls = Number(row?.call_count ?? 0) + 1
  checkUnits(units)
  checkUnits(calls)
  await put(tx, table, scope, { account_id: event.account_id, model_id: event.model_id, hour_ms: Number(event.hour_ms) },
    { used_units: units, call_count: calls })
}

export class AccountRepository {
  constructor(readonly db: SqlDatabase) {}

  private budgetTx(tx: SqlExecutor, scope: DataScope, budgetId: string) {
    return tx.one<BudgetRow>('SELECT limit_units,held_units,used_units FROM account_budgets WHERE ' +
      scopeFilter + ' AND budget_id=?' + tx.forUpdate, [...scopeKey(scope), budgetId])
  }

  private async reservationTx(tx: SqlExecutor, scope: DataScope, reservationId: string) {
    checkId(reservationId)
    return tx.one<ReservationRow>('SELECT * FROM account_reservations WHERE ' +
      scopeFilter + ' AND reservation_id=?' + tx.forUpdate, [...scopeKey(scope), reservationId])
  }

  async configureBudget(scope: DataScope, budgetId: string, limit: number) {
    checkId(budgetId)
    checkUnits(limit)
    return this.db.transaction(async tx => {
      await lockScope(tx, scope)
      const existing = await this.budgetTx(tx, scope, budgetId)
      await put(tx, 'account_budgets', scope, { budget_id: budgetId }, {
        limit_units: limit, held_units: Number(existing?.held_units ?? 0), used_units: Number(existing?.used_units ?? 0),
      })
    })
  }

  async budget(scope: DataScope, budgetId: string) {
    const row = await this.db.one<BudgetRow>('SELECT limit_units,held_units,used_units FROM account_budgets WHERE ' +
      scopeFilter + ' AND budget_id=?', [...scopeKey(scope), budgetId])
    if (!row) return
    return { limit: Number(row.limit_units), held: Number(row.held_units), used: Number(row.used_units) }
  }

  async reserveTx(tx: SqlExecutor, scope: DataScope, input: Reservation): Promise<State> {
    const { reservationId, budgetId, accountId, model, amount, nowMs } = input
    for (const id of [reservationId, budgetId, accountId, model]) checkId(id)
    checkUnits(amount, 1)
    checkUnits(nowMs)
    await lockScope(tx, scope)
    const existing = await this.reservationTx(tx, scope, reservationId)
    if (existing) {
      if (existing.budget_id !== budgetId || existing.account_id !== accountId ||
          existing.model_id !== model || Number(existing.reserved_units) !== amount) {
        throw new AccountBudgetError('reservation_conflict')
      }
      return existing.state_code
    }
    const budget = await this.budgetTx(tx, scope, budgetId)
    if (!budget) throw new AccountBudgetError('budget_missing')
    if (amount > Number(budget.limit_units) - Number(budget.held_units) - Number(budget.used_units)) {
      throw new AccountBudgetError('budget_exhausted')
    }
    await tx.execute('UPDATE account_budgets SET held_units=held_units+?,actor_user_id=? WHERE ' +
      scopeFilter + ' AND budget_id=?', [amount, scope.actorUserId, ...scopeKey(scope), budgetId])
    await put(tx, 'account_reservations', scope, { reservation_id: reservationId }, {
      budget_id: budgetId, account_id: accountId, model_id: model, reserved_units: amount, settled_units: 0,
      settled_account_id: accountId, settled_model_id: model,
      created_ms: nowMs, finalized_ms: 0, state_code: 'RESERVED',
    })
    return 'RESERVED'
  }

  reserve(scope: DataScope, input: Reservation) {
    return this.db.transaction(tx => this.reserveTx(tx, scope, input))
  }

  /** True elects the single dispatcher for a new call. */
  async dispatchTx(tx: SqlExecutor, scope: DataScope, reservationId: string) {
    await lockScope(tx, scope)
    const row = await this.reservationTx(tx, scope, reservationId)
    if (!row) throw new AccountBudgetError('reservation_missing')
    if (row.state_code !== 'RESERVED') return false
    await tx.execute(`UPDATE account_reservations SET state_code='DISPATCHED',actor_user_id=? WHERE
      ${scopeFilter} AND reservation_id=?`, [scope.actorUserId, ...scopeKey(scope), reservationId])
    return true
  }

  dispatch(scope: DataScope, reservationId: string) {
    return this.db.transaction(tx => this.dispatchTx(tx, scope, reservationId))
  }

  async settleTx(tx: SqlExecutor, scope: DataScope, reservationId: string, result: Settlement): Promise<State> {
    checkUnits(result.nowMs)
    if (result.kind === 'refunded' && result.proof !== 'not_billed') throw new AccountBudgetError('reservation_conflict')
    const amount = result.kind === 'settled' ? result.amount : 0
    checkUnits(amount)
    const next: State = result.kind === 'settled' ? 'SETTLED' : result.kind === 'refunded' ? 'REFUNDED' : 'UNKNOWN'
    await lockScope(tx, scope)
    const row = await this.reservationTx(tx, scope, reservationId)
    if (!row) throw new AccountBudgetError('reservation_missing')
    const accountId = result.kind === 'settled' ? result.accountId ?? row.account_id : row.account_id
    const model = result.kind === 'settled' ? result.model ?? row.model_id : row.model_id
    checkId(accountId)
    checkId(model)
    if (row.state_code === next && Number(row.settled_units) === amount &&
        row.settled_account_id === accountId && row.settled_model_id === model) return next
    if (!(row.state_code === 'DISPATCHED' || (row.state_code === 'RESERVED' && next === 'REFUNDED') ||
          (row.state_code === 'UNKNOWN' && next !== 'UNKNOWN'))) throw new AccountBudgetError('reservation_conflict')
    if (next !== 'UNKNOWN') {
      const budget = await this.budgetTx(tx, scope, row.budget_id)
      if (!budget) throw new AccountBudgetError('budget_missing')
      checkUnits(Number(budget.used_units) + amount)
      // Charge observed usage even when a provider exceeds the estimate. Future reservations see the debit.
      await tx.execute('UPDATE account_budgets SET held_units=held_units-?,used_units=used_units+?,actor_user_id=? WHERE ' +
        scopeFilter + ' AND budget_id=?', [Number(row.reserved_units), amount, scope.actorUserId, ...scopeKey(scope), row.budget_id])
    }
    await tx.execute(`UPDATE account_reservations SET state_code=?,settled_units=?,finalized_ms=?,actor_user_id=?,
      settled_account_id=?,settled_model_id=? WHERE ${scopeFilter} AND reservation_id=?`,
    [next, amount, result.nowMs, scope.actorUserId, accountId, model, ...scopeKey(scope), reservationId])
    if (next === 'SETTLED' && !reservationId.startsWith(capacityReservationPrefix)) {
      const event = { account_id: accountId, model_id: model, hour_ms: hour(result.nowMs), used_units: amount }
      await put(tx, 'usage_projection_outbox', scope, { event_id: reservationId }, { ...event, delivered_flag: 0 })
      await addUsage(tx, scope, 'usage_hourly_rollup', event)
    }
    return next
  }

  settle(scope: DataScope, reservationId: string, result: Settlement) {
    return this.db.transaction(tx => this.settleTx(tx, scope, reservationId, result))
  }

  async rebuildHourly(scope: DataScope) {
    await this.db.transaction(async tx => {
      await lockScope(tx, scope)
      await tx.execute('DELETE FROM usage_hourly_rollup WHERE ' + scopeFilter, scopeKey(scope))
      const rows = await tx.query<ReservationRow>(`SELECT * FROM account_reservations WHERE ${scopeFilter}
        AND state_code='SETTLED' AND reservation_id NOT LIKE ?` + tx.forUpdate, [...scopeKey(scope), capacityReservationPrefix + '%'])
      for (const row of rows) {
        await addUsage(tx, { ...scope, actorUserId: row.actor_user_id }, 'usage_hourly_rollup', {
          account_id: row.settled_account_id, model_id: row.settled_model_id,
          hour_ms: hour(row.finalized_ms), used_units: row.settled_units,
        })
      }
    })
  }

  async hourly(scope: DataScope, fromMs: number, untilMs: number, logDb?: SqlDatabase) {
    checkUnits(fromMs)
    checkUnits(untilMs)
    const table = logDb ? 'usage_log_hourly_rollup' : 'usage_hourly_rollup'
    const rows = await (logDb ?? this.db).query<Hourly>(`SELECT * FROM ${table} WHERE ${scopeFilter}
      AND hour_ms>=? AND hour_ms<? ORDER BY hour_ms,account_id,model_id`, [...scopeKey(scope), fromMs, untilMs])
    return rows.map(row => ({ accountId: row.account_id, model: row.model_id, hourMs: Number(row.hour_ms),
      units: Number(row.used_units), calls: Number(row.call_count) }))
  }

  /** Owner-controlled reconciliation can inspect frozen and in-flight reservations without exposing provider data. */
  async reservations(scope: DataScope, state?: State) {
    const args = state ? [...scopeKey(scope), state] : scopeKey(scope)
    const rows = await this.db.query<ReservationRow>('SELECT * FROM account_reservations WHERE ' + scopeFilter +
      (state ? ' AND state_code=?' : '') + ' ORDER BY created_ms DESC,reservation_id LIMIT 100', args)
    return rows.map(row => ({ reservationId: row.reservation_id, budgetId: row.budget_id, accountId: row.account_id,
      model: row.model_id, reserved: Number(row.reserved_units), settled: Number(row.settled_units),
      state: row.state_code, finalizedMs: Number(row.finalized_ms) }))
  }

  /** Flush one bounded batch. A failure between databases leaves a replayable event. */
  async flushUsage(scope: DataScope, logDb: SqlDatabase, batchSize = 100) {
    checkUnits(batchSize, 1)
    const events = await this.db.query<OutboxEvent>(`SELECT * FROM usage_projection_outbox WHERE ${scopeFilter}
      AND delivered_flag=0 ORDER BY event_id LIMIT ${Math.min(batchSize, 1000)}`, scopeKey(scope))
    for (const { event_id, actor_user_id, account_id, model_id, hour_ms, used_units } of events) {
      const sourceScope = { ...scope, actorUserId: actor_user_id }
      await logDb.transaction(async tx => {
        await lockScope(tx, sourceScope)
        const previous = await tx.one('SELECT event_id FROM usage_projected_events WHERE ' + scopeFilter +
          ' AND event_id=?' + tx.forUpdate, [...scopeKey(scope), event_id])
        if (previous) return
        const usage = { account_id, model_id, hour_ms: Number(hour_ms), used_units: Number(used_units) }
        await put(tx, 'usage_projected_events', sourceScope, { event_id }, usage)
        await addUsage(tx, sourceScope, 'usage_log_hourly_rollup', usage)
      })
      await this.db.execute('UPDATE usage_projection_outbox SET delivered_flag=1 WHERE ' + scopeFilter +
        ' AND event_id=?', [...scopeKey(scope), event_id])
    }
    return events.length
  }
}

export { AccountPoolRepository } from './accountPool.js'
