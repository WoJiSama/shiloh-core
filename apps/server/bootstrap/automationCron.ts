import type { DatabaseSync } from 'node:sqlite'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'

export interface CronSpec {
  expression: string
  timezone: string
  missed: 'skip' | 'latest'
  retrigger: 'skip' | 'queue_one'
  concurrency: 1
}

const MINUTE = 60_000
const DAY_MINUTES = 24 * 60
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']

function parseField(field: string, min: number, max: number, names: string[] = []): Set<number> {
  const values = new Set<number>()
  const number = (part: string): number => {
    const index = names.indexOf(part)
    if (index !== -1) return min + index
    if (/^\d+$/.test(part)) return Number(part)
    throw new Error('Invalid Cron field: ' + field)
  }
  for (const entry of field.split(',')) {
    const [range, stride, ...extra] = entry.split('/')
    const step = stride === undefined ? 1 : number(stride)
    if (extra.length || !Number.isSafeInteger(step) || step < 1 || (stride !== undefined && !/^\d+$/.test(stride))) {
      throw new Error('Invalid Cron step: ' + field)
    }
    const [first, last, ...extraEnds] = range!.split('-')
    const from = first === '*' ? min : number(first!)
    const to = first === '*' || (last === undefined && stride !== undefined) ? max : last === undefined ? from : number(last)
    if (extraEnds.length || (first === '*' && last !== undefined) || from < min || to > max || from > to) {
      throw new Error('Invalid Cron range: ' + field)
    }
    for (let value = from; value <= to; value += step) values.add(value)
  }
  return values
}

function compile(spec: CronSpec) {
  if (typeof spec.expression !== 'string' || spec.expression.length > 256 || typeof spec.timezone !== 'string'
      || !/^[a-z][a-z0-9_+-]*(?:\/[a-z0-9_+-]+)*$/i.test(spec.timezone)
      || !['skip', 'latest'].includes(spec.missed) || !['skip', 'queue_one'].includes(spec.retrigger)
      || spec.concurrency !== 1) {
    throw new Error('Invalid Cron specification')
  }
  const fields = spec.expression.trim().toUpperCase().split(/\s+/)
  if (fields.length !== 5) throw new Error('Cron requires five fields')
  const minutes = parseField(fields[0]!, 0, 59)
  const hours = parseField(fields[1]!, 0, 23)
  const monthDays = parseField(fields[2]!, 1, 31)
  const months = parseField(fields[3]!, 1, 12, MONTHS)
  const weekdays = parseField(fields[4]!, 0, 7, WEEKDAYS)
  if (weekdays.delete(7)) weekdays.add(0)
  const monthDayWildcard = fields[2]!.startsWith('*')
  const weekdayWildcard = fields[4]!.startsWith('*')
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: spec.timezone, weekday: 'short', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
  })
  const key = JSON.stringify([fields.join(' '), formatter.resolvedOptions().timeZone])

  function matchesDate(month: number, monthDay: number, weekday: number): boolean {
    if (!months.has(month)) return false
    const matchesMonthDay = monthDays.has(monthDay)
    const matchesWeekday = weekdays.has(weekday)
    return monthDayWildcard || weekdayWildcard
      ? matchesMonthDay && matchesWeekday
      : matchesMonthDay || matchesWeekday
  }

  function latest(after: number, through: number): number | null {
    for (let minute = through; minute > after;) {
      const utcDay = Math.floor(minute / DAY_MINUTES) * DAY_MINUTES
      // IANA offsets are under 24 hours. Only these three local dates can
      // occur during this UTC day, even if its offset changes.
      const possible = [-DAY_MINUTES, 0, DAY_MINUTES].some(offset => {
        const date = new Date((utcDay + offset) * MINUTE)
        return matchesDate(date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay())
      })
      if (possible) {
        for (; minute >= utcDay && minute > after; minute--) {
          // Compare actual local time at each UTC minute. A gap has no
          // occurrence and both instants in a fold remain independently due.
          const parts = formatter.formatToParts(minute * MINUTE)
          const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value
          if (minutes.has(Number(part('minute'))) && hours.has(Number(part('hour')))
              && matchesDate(Number(part('month')), Number(part('day')), WEEKDAYS.indexOf(part('weekday')!.toUpperCase()))) {
            return minute * MINUTE
          }
        }
      } else {
        minute = utcDay - 1
      }
    }
    return null
  }

  return { key, latest }
}

interface CronState {
  schedule_key: string
  cursor_minute: number
  pending_at: number | null
  queued_at: number | null
  active_task_id: string | null
}

const ticksByConnection = new WeakMap<DatabaseSync, Set<string>>()

export function createAutomationCron({ db, scope, now }: {
  db: DatabaseSync
  scope: { tenantId: string; ownerUserId: string }
  now: () => number
}) {
  const key = [scope.tenantId, scope.ownerUserId] as const
  const select = db.prepare(`
    SELECT schedule_key, cursor_minute, pending_at, queued_at, active_task_id
    FROM automation_cron_state WHERE tenant_id = ? AND owner_user_id = ? AND rule_id = ?
  `)
  const save = db.prepare(`
    INSERT INTO automation_cron_state
      (tenant_id, owner_user_id, rule_id, schedule_key, cursor_minute, pending_at, queued_at, active_task_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (tenant_id, owner_user_id, rule_id) DO UPDATE SET
      schedule_key = excluded.schedule_key, cursor_minute = excluded.cursor_minute,
      pending_at = excluded.pending_at, queued_at = excluded.queued_at, active_task_id = excluded.active_task_id
  `)
  const finish = db.prepare(`
    UPDATE automation_cron_state SET active_task_id = ?, pending_at = NULL
    WHERE tenant_id = ? AND owner_user_id = ? AND rule_id = ? AND pending_at = ?
  `)
  const ticking = ticksByConnection.get(db) ?? new Set<string>()
  ticksByConnection.set(db, ticking)

  return {
    validate(spec: CronSpec): void {
      compile(spec)
    },

    tick(ruleId: string, spec: CronSpec, submit: (scheduledAt: number) => string, isActive: (taskId: string) => boolean): void {
      const scopeKey = [...key, ruleId] as const
      const tickKey = JSON.stringify(scopeKey)
      if (ticking.has(tickKey)) return
      ticking.add(tickKey)
      try {
        const schedule = compile(spec)
        const minute = Math.floor(now() / MINUTE)
        if (!Number.isFinite(minute) || Math.abs(minute) >= 144_000_000_000) throw new Error('Invalid Cron clock')
        const observed = select.get(...scopeKey) as CronState | undefined
        const completedTaskId = observed?.active_task_id && !isActive(observed.active_task_id)
          ? observed.active_task_id : null

        const pending = runSqliteTransaction(db, () => {
          const state = select.get(...scopeKey) as CronState | undefined
          const sameSchedule = state?.schedule_key === schedule.key
          const cursor = sameSchedule ? state.cursor_minute : minute - 1
          const from = spec.missed === 'skip' ? Math.max(cursor, minute - 1) : cursor
          const due = schedule.latest(from, minute)
          let active = state?.active_task_id ?? null
          if (active === completedTaskId) active = null
          let pending = state?.pending_at ?? null
          let queued = sameSchedule && spec.retrigger === 'queue_one' ? state.queued_at : null
          if (active === null && pending === null) {
            pending = queued ?? due
            if (queued !== null) queued = due
          } else if (queued === null && spec.retrigger === 'queue_one') {
            queued = due
          }
          save.run(...scopeKey, schedule.key, Math.max(cursor, minute), pending, queued, active)
          return pending
        })

        if (pending !== null) {
          // The reservation survives both a failed submission and a crash
          // after submission. The host must deduplicate retries by occurrence.
          const taskId = submit(pending)
          if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('Cron submission must return a task id')
          finish.run(taskId, ...scopeKey, pending)
        }
      } finally {
        ticking.delete(tickKey)
      }
    },
  }
}
