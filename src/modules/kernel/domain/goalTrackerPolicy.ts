import type { GoalTrackFinding, GoalTrackingSettings, TrackedGoalDto } from '../../../contracts/butlerAutonomy.js'
import type { JarvisQuietHoursSettings } from '../../../contracts/jarvisSettings.js'
import { isSleeping, isValidRhythmWindow } from '../../simulation/domain/rhythm.js'

export const GOAL_TITLE_LIMIT = 120
export const GOAL_OBJECTIVE_LIMIT = 2000
export const GOAL_INTERVAL_LIMIT = 168
export const GOAL_FINDING_LIMIT = 1000
export const HOUR_MS = 3_600_000
export const DAY_MS = 24 * HOUR_MS

const controlCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u

function boundedText(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length > max || value.trim().length < min || controlCharacters.test(value)) {
    throw new TypeError(`Invalid goal ${field}`)
  }
  return value.trim()
}

export function validateGoalInput(input: {
  readonly title: unknown
  readonly objective: unknown
  readonly intervalHours?: unknown
  readonly notifyOnChange?: unknown
}) {
  const { intervalHours, notifyOnChange } = input
  if (intervalHours !== undefined && (typeof intervalHours !== 'number' || !Number.isSafeInteger(intervalHours) ||
    intervalHours < 1 || intervalHours > GOAL_INTERVAL_LIMIT)) throw new TypeError('Invalid goal intervalHours')
  if (notifyOnChange !== undefined && typeof notifyOnChange !== 'boolean') throw new TypeError('Invalid goal notifyOnChange')
  return {
    title: boundedText(input.title, 'title', 1, GOAL_TITLE_LIMIT),
    objective: boundedText(input.objective, 'objective', 4, GOAL_OBJECTIVE_LIMIT),
    ...(intervalHours === undefined ? {} : { intervalHours }),
    ...(notifyOnChange === undefined ? {} : { notifyOnChange }),
  }
}

export function isWithinOwnerQuietHours(at: number, hours: JarvisQuietHoursSettings): boolean {
  const localHour = new Date(at + hours.timezoneOffsetHours * HOUR_MS).getUTCHours()
  return hours.enabled && isValidRhythmWindow(hours) && isSleeping(localHour, hours)
}

export function hasGoalRunBudget(runsToday: number, settings: GoalTrackingSettings): boolean {
  return runsToday < settings.maxRunsPerDay
}

interface GoalTrackingPayload {
  readonly kind: 'shiloh_goal_track'
  readonly objective: string
  readonly intervalHours: number
  readonly notifyOnChange: boolean
  readonly runCount: number
  readonly lastFinding?: GoalTrackFinding
  readonly paused: boolean
}

export function serializeGoalTrackingPayload(goal: TrackedGoalDto): GoalTrackingPayload {
  const { objective, intervalHours, notifyOnChange, runCount, lastFinding, status } = goal
  return { kind: 'shiloh_goal_track', objective, intervalHours, notifyOnChange, runCount,
    ...(lastFinding === undefined ? {} : { lastFinding }), paused: status === 'paused' }
}

function readFinding(value: unknown): GoalTrackFinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid goal finding')
  const { ranAt, changed, summary, memoryId, error } = value as Record<string, unknown>
  if (typeof ranAt !== 'number' || !Number.isSafeInteger(ranAt) || ranAt < 0 || typeof changed !== 'boolean') {
    throw new TypeError('Invalid goal finding')
  }
  return { ranAt, changed, summary: boundedText(summary, 'finding summary', 1, GOAL_FINDING_LIMIT),
    ...(memoryId === undefined ? {} : { memoryId: boundedText(memoryId, 'finding memoryId', 1, 160) }),
    ...(error === undefined ? {} : { error: boundedText(error, 'finding error', 1, 160) }) }
}

export function parseGoalTrackingPayload(input: unknown): GoalTrackingPayload | null {
  try {
    const value: unknown = typeof input === 'string' ? JSON.parse(input) : input
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const { kind, objective, intervalHours, notifyOnChange, runCount, lastFinding, paused } = value as Record<string, unknown>
    if (kind !== 'shiloh_goal_track' || typeof paused !== 'boolean' || typeof runCount !== 'number' ||
        !Number.isSafeInteger(runCount) || runCount < 0) return null
    const goal = validateGoalInput({ title: 'Goal', objective, intervalHours, notifyOnChange })
    if (goal.intervalHours === undefined || goal.notifyOnChange === undefined) return null
    return { kind, objective: goal.objective, intervalHours: goal.intervalHours, notifyOnChange: goal.notifyOnChange, runCount,
      ...(lastFinding === undefined ? {} : { lastFinding: readFinding(lastFinding) }), paused }
  } catch {
    return null
  }
}
