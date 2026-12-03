import type { JarvisEvent, JarvisEventCategory, JarvisEventInput, JarvisEventRule, JarvisEventSeverity } from '../../../contracts/eventBus.js'
import { isSleeping, isValidRhythmWindow, type RhythmWindow } from '../../simulation/domain/rhythm.js'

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

export interface QuietHours extends RhythmWindow {
  readonly timezoneOffsetHours?: number
}

function isBoundedText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength
}

export function validateJarvisEventInput(input: JarvisEventInput, fallbackId: string, fallbackNow: number): JarvisEvent {
  const { category, severity, source, title, summary, agentId, trustDomain, scope, dedupeKey } = input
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
  if (severity === 'critical' || respectQuietHours === false || !quietHours || !isValidRhythmWindow(quietHours)) {
    return { defer: false }
  }

  const offsetMs = (quietHours.timezoneOffsetHours ?? 8) * HOUR_MS
  const localNow = now + offsetMs
  if (!Number.isFinite(localNow)) return { defer: false }
  const localDayStart = Math.floor(localNow / DAY_MS) * DAY_MS
  const localHour = Math.floor((localNow - localDayStart) / HOUR_MS)
  if (!isSleeping(localHour, quietHours)) return { defer: false }

  const localWakeAt = localDayStart + quietHours.sleepTo * HOUR_MS
  const nextWakeAt = localWakeAt > localNow ? localWakeAt : localWakeAt + DAY_MS
  return { defer: true, wakeAt: nextWakeAt - offsetMs }
}

export function computeNextRecurringSchedule(cronExpr: string | null, completedAt: number): number | undefined {
  if (cronExpr === null || !Number.isFinite(completedAt)) return undefined
  const expression = cronExpr.trim()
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

  const cron = /^(\d{1,2}|\*\/\d+)\s+(\d{1,2}|\*)\s+\*\s+\*\s+\*$/.exec(expression)
  if (!cron) return undefined
  const [, minuteField = '', hourField] = cron
  const stepped = minuteField.startsWith('*/')
  const firstMinute = stepped ? 0 : Number(minuteField)
  const minuteStep = stepped ? Number(minuteField.slice(2)) : 60
  const targetHour = hourField === '*' ? undefined : Number(hourField)
  if (firstMinute > 59 || !Number.isSafeInteger(minuteStep) || minuteStep < 1 || (targetHour !== undefined && targetHour > 23)) {
    return undefined
  }

  const currentHour = Math.floor(completedAt / HOUR_MS)
  for (let offset = 0; offset <= 24; offset++) {
    const hour = currentHour + offset
    const utcHour = ((hour % 24) + 24) % 24
    if (targetHour !== undefined && utcHour !== targetHour) continue
    const hourStart = hour * HOUR_MS
    for (let minute = firstMinute; minute < 60; minute += minuteStep) {
      const next = hourStart + minute * MINUTE_MS
      if (next > completedAt && Number.isFinite(next)) return next
    }
  }
  return undefined
}
