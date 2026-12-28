import type { JarvisEvent, JarvisEventCategory, JarvisEventInput, JarvisEventRule, JarvisEventSeverity } from '../../../../plugin-sdk/contracts/eventBus.js'
import { isInHourWindow, isValidHourWindow, type HourWindow } from '../../../../plugin-sdk/modules/shared/domain/quietHours.js'

export const SEVERITY_RANK: Readonly<Record<JarvisEventSeverity, number>> = Object.freeze({ info: 1, warn: 2, critical: 3 })

const EVENT_CATEGORIES = new Set<JarvisEventCategory>([
  'schedule', 'webhook', 'device_alert', 'ops_metric', 'feed_update', 'approval_update', 'custom',
])

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const RECURRING_INTERVALS = new Map([
  ['@hourly', HOUR_MS],
  ['@daily', DAY_MS],
  ['@weekly', 7 * DAY_MS],
])
const INTERVAL_UNITS = { m: MINUTE_MS, h: HOUR_MS, d: DAY_MS }

export interface QuietHours extends HourWindow {
  readonly timezoneOffsetHours?: number
}

function isBoundedText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength
}

export function validateJarvisEventInput(input: JarvisEventInput, fallbackId: string, fallbackNow: number): JarvisEvent {
  const { category, severity, source, title, summary, agentId, trustDomain, scope, dedupeKey } = input
  for (const value of [input.id, dedupeKey]) {
    if (value !== undefined && (!isBoundedText(value, 512) || !value.trim() || /[\x00-\x1f]/u.test(value))) {
      throw new TypeError('Invalid event identity')
    }
  }
  if (!EVENT_CATEGORIES.has(category)) throw new TypeError('Invalid event category')
  if (typeof severity !== 'string' || !Object.hasOwn(SEVERITY_RANK, severity)) throw new TypeError('Invalid event severity')
  if (!isBoundedText(source, 120) || !source.trim()) throw new TypeError('Invalid event source')
  if (!isBoundedText(title, 160)) throw new TypeError('Invalid event title')
  if (!isBoundedText(summary, 2000)) throw new TypeError('Invalid event summary')
  if (typeof agentId !== 'string' || !agentId.trim()) throw new TypeError('Invalid event agentId')
  if (trustDomain !== 'owner' && trustDomain !== 'public') throw new TypeError('Invalid event trustDomain')

  const occurredAt = input.occurredAt === undefined ? fallbackNow : input.occurredAt
  if (!Number.isInteger(occurredAt)) throw new TypeError('Invalid event occurredAt')

  return Object.freeze({
    id: input.id ?? fallbackId,
    category, severity, source, title, summary, agentId, trustDomain, occurredAt,
    payload: Object.freeze({ ...input.payload }),
    ...(scope === undefined ? {} : { scope: Object.freeze({ ...scope }) }),
    ...(dedupeKey === undefined ? {} : { dedupeKey }),
  })
}

export function matchesEventRule(rule: JarvisEventRule, event: JarvisEvent): boolean {
  return (rule.categories === undefined || rule.categories.includes(event.category)) &&
    (rule.sources === undefined || rule.sources.includes(event.source)) &&
    (rule.minSeverity === undefined || SEVERITY_RANK[event.severity] >= SEVERITY_RANK[rule.minSeverity])
}

export function shouldDeferForQuietHours(input: {
  severity: JarvisEventSeverity
  respectQuietHours?: boolean
  now: number
  quietHours?: QuietHours | null
}): { defer: false; wakeAt?: never } | { defer: true; wakeAt: number } {
  const { severity, respectQuietHours, now, quietHours } = input
  if (severity === 'critical' || respectQuietHours === false || !quietHours || !isValidHourWindow(quietHours)) {
    return { defer: false }
  }

  const offsetMs = (quietHours.timezoneOffsetHours ?? 8) * HOUR_MS
  const localNow = now + offsetMs
  if (!Number.isFinite(localNow)) return { defer: false }
  const localDayStart = Math.floor(localNow / DAY_MS) * DAY_MS
  const localHour = Math.floor((localNow - localDayStart) / HOUR_MS)
  if (!isInHourWindow(localHour, quietHours)) return { defer: false }

  const localWakeAt = localDayStart + quietHours.sleepTo * HOUR_MS
  const nextWakeAt = localWakeAt > localNow ? localWakeAt : localWakeAt + DAY_MS
  return { defer: true, wakeAt: nextWakeAt - offsetMs }
}

const MAX_CRON_EXPRESSION_LENGTH = 256
const MAX_CRON_FIELD_SEGMENTS = 64
const MAX_CRON_SEARCH_DAYS = 1466

function parseCronField(
  field: string,
  min: number,
  max: number,
  normalize?: (value: number) => number,
): Set<number> | undefined {
  if (!field || field.length > 128) return undefined
  const segments = field.split(',')
  if (segments.length > MAX_CRON_FIELD_SEGMENTS) return undefined
  const values = new Set<number>()
  const add = (value: number) => { values.add(normalize ? normalize(value) : value) }

  for (const segment of segments) {
    if (!segment) return undefined
    const stepParts = segment.split('/')
    if (stepParts.length > 2) return undefined
    const [base = '', stepStr] = stepParts
    if (!base) return undefined

    let step = 1
    if (stepStr !== undefined) {
      if (!/^\d+$/u.test(stepStr)) return undefined
      step = Number(stepStr)
      if (!Number.isSafeInteger(step) || step < 1) return undefined
    }

    if (base === '*') {
      for (let value = min; value <= max; value += step) add(value)
      continue
    }

    const range = /^(\d+)-(\d+)$/u.exec(base)
    if (range) {
      const start = Number(range[1])
      const end = Number(range[2])
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < min || end > max || start > end) {
        return undefined
      }
      for (let value = start; value <= end; value += step) add(value)
      continue
    }

    if (/^\d+$/u.test(base)) {
      const single = Number(base)
      if (!Number.isSafeInteger(single) || single < min || single > max) return undefined
      if (stepStr === undefined) {
        add(single)
      } else {
        for (let value = single; value <= max; value += step) add(value)
      }
      continue
    }

    return undefined
  }

  return values.size > 0 ? values : undefined
}

export function computeNextRecurringSchedule(
  cronExpr: string | null,
  completedAt: number,
  timezoneOffsetHours = 0,
): number | undefined {
  if (cronExpr === null || !Number.isFinite(completedAt)) return undefined
  if (typeof timezoneOffsetHours !== 'number' || !Number.isFinite(timezoneOffsetHours) ||
      timezoneOffsetHours < -14 || timezoneOffsetHours > 14) {
    return undefined
  }
  const expression = cronExpr.trim()
  if (!expression || expression.length > MAX_CRON_EXPRESSION_LENGTH) return undefined
  let interval = RECURRING_INTERVALS.get(expression)
  const every = /^@every\s+(\d+)([mhd])$/.exec(expression)
  if (every) {
    const unit = every[2] as keyof typeof INTERVAL_UNITS
    interval = Number(every[1]) * INTERVAL_UNITS[unit]
  }
  if (interval !== undefined) {
    const next = completedAt + interval
    return Number.isFinite(next) && next > completedAt ? next : undefined
  }

  const parts = expression.split(/\s+/u)
  if (parts.length !== 5) return undefined
  const [minuteField = '', hourField = '', domField = '', monthField = '', dowField = ''] = parts
  const minutes = parseCronField(minuteField, 0, 59)
  const hours = parseCronField(hourField, 0, 23)
  const doms = parseCronField(domField, 1, 31)
  const months = parseCronField(monthField, 1, 12)
  const dows = parseCronField(dowField, 0, 7, value => (value === 7 ? 0 : value))
  if (!minutes || !hours || !doms || !months || !dows) return undefined

  const sortedHours = [...hours].sort((a, b) => a - b)
  const sortedMinutes = [...minutes].sort((a, b) => a - b)
  const domWildcard = domField === '*'
  const dowWildcard = dowField === '*'

  const offsetMs = Math.round(timezoneOffsetHours * HOUR_MS)
  const completedLocalMs = completedAt + offsetMs
  if (!Number.isFinite(completedLocalMs)) return undefined
  const startLocalMinuteMs = (Math.floor(completedLocalMs / MINUTE_MS) + 1) * MINUTE_MS
  const startDate = new Date(startLocalMinuteMs)
  const startDayMs = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate())
  const startHour = startDate.getUTCHours()
  const startMinute = startDate.getUTCMinutes()

  for (let dayOffset = 0; dayOffset <= MAX_CRON_SEARCH_DAYS; dayOffset++) {
    const dayMs = startDayMs + dayOffset * DAY_MS
    const dayDate = new Date(dayMs)
    const month = dayDate.getUTCMonth() + 1
    if (!months.has(month)) continue
    const dom = dayDate.getUTCDate()
    const dow = dayDate.getUTCDay()
    const dayMatches = !domWildcard && !dowWildcard
      ? (doms.has(dom) || dows.has(dow))
      : (doms.has(dom) && dows.has(dow))
    if (!dayMatches) continue

    const minHour = dayOffset === 0 ? startHour : 0
    for (const hour of sortedHours) {
      if (hour < minHour) continue
      const minMinute = dayOffset === 0 && hour === startHour ? startMinute : 0
      for (const minute of sortedMinutes) {
        if (minute < minMinute) continue
        const candidateUtcMs = dayMs + hour * HOUR_MS + minute * MINUTE_MS - offsetMs
        if (Number.isFinite(candidateUtcMs) && candidateUtcMs > completedAt) return candidateUtcMs
      }
    }
  }
  return undefined
}
