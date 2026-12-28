import type { JarvisQuietHoursSettings } from '../../../../../packages/plugin-sdk/contracts/jarvisSettings.js'
import type { ShilohInnerState } from '../../../../../packages/plugin-sdk/contracts/livingMemory.js'
import { HOUR_MS, DAY_MS, isWithinOwnerQuietHours } from '../../../../../packages/plugin-sdk/modules/kernel/domain/goalTrackerPolicy.js'
import { MOOD_AXES, type MoodAxis } from '../../../../../packages/plugin-sdk/modules/persona/domain/mood.js'
import { activityFactor } from '../../persona/domain/rhythm.js'

export type FocusState = 'normal' | 'deep_focus' | 'fullscreen_game' | 'away'
export interface LifeBoundaries {
  readonly quietHours: JarvisQuietHoursSettings
  readonly doNotDisturb?: boolean
  readonly focus: FocusState
}

export const MAX_DAILY_WAKES = 24
const actions = ['continue_life', 'explore_interest', 'browse_group', 'reach_out_owner', 'publish_qzone', 'write_journal'] as const
export interface LifeDecision {
  readonly action: typeof actions[number]
  readonly activity?: string
  readonly thought?: string
  readonly mood?: Partial<Record<MoodAxis, number>>
  readonly message?: string
  readonly loopId?: string
  readonly interestId?: string
}

export function parseLifeDecision(raw: string, allows: (value: string) => boolean): LifeDecision | null {
  if (!raw || !allows(raw)) return null
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const value = parsed as Record<string, unknown>
  if (!actions.some(action => action === value.action)) return null
  for (const [key, field] of Object.entries(value)) {
    if (key === 'action') continue
    if (key === 'mood') {
      if (!field || typeof field !== 'object' || Array.isArray(field) ||
        Object.entries(field).some(([axis, delta]) => !MOOD_AXES.some(a => a === axis) ||
          typeof delta !== 'number' || !Number.isInteger(delta) || Math.abs(delta) > 2)) return null
      continue
    }
    if (!['activity', 'thought', 'message', 'loopId', 'interestId'].includes(key) ||
        typeof field !== 'string' || !field.trim() || field.length > 200 || !allows(field)) return null
    if (key === 'message' && value.action !== 'reach_out_owner' && value.action !== 'write_journal') return null
    if (key === 'loopId' && value.action !== 'reach_out_owner') return null
    if (key === 'interestId' && value.action !== 'explore_interest') return null
  }
  if (value.action === 'reach_out_owner' && !value.message) return null
  return parsed as LifeDecision
}

export function lifeClock(at: number, hours: JarvisQuietHoursSettings) {
  const offset = hours.timezoneOffsetHours * HOUR_MS
  const local = new Date(at + offset)
  const dayStart = Math.floor((at + offset) / DAY_MS) * DAY_MS - offset
  const hour = local.getUTCHours()
  const awakeAt = dayStart + hours.sleepTo * HOUR_MS
  const bedtime = hours.enabled ? hours.sleepFrom : 23
  return {
    dayKey: local.toISOString().slice(0, 10), localTime: local.toISOString().slice(0, 16), hour, dayStart,
    quiet: isWithinOwnerQuietHours(at, hours),
    nextMorning: awakeAt <= at ? awakeAt + DAY_MS : awakeAt,
    bedtimeSoon: (bedtime - hour + 24) % 24 <= 3 && hour !== bedtime,
  }
}

export function nextWakeDelay(random: number): number {
  return Math.round((45 + 75 * Math.min(1, Math.max(0, random))) * 60_000)
}

export function nextEnergy(current: number, hour: number, sleeping: boolean): number {
  const target = sleeping ? 10 : Math.min(95, 22 + 62 * activityFactor(hour))
  return Math.round(current + (target - current) * (sleeping ? 0.7 : 0.35))
}

export function canActPublicly(at: number, bounds: LifeBoundaries): boolean {
  return !bounds.doNotDisturb && !isWithinOwnerQuietHours(at, bounds.quietHours)
}

export function canInterrupt(at: number, bounds: LifeBoundaries): boolean {
  return canActPublicly(at, bounds) && bounds.focus !== 'deep_focus' && bounds.focus !== 'fullscreen_game'
}

export function canContactOwner(state: ShilohInnerState, at: number, bounds: LifeBoundaries): boolean {
  return canInterrupt(at, bounds) && state.consecutiveUnansweredOutreach < 2 &&
    (state.dailyOutreachDayKey !== lifeClock(at, bounds.quietHours).dayKey || state.dailyOutreachCount < 3) &&
    (state.lastOutreachAt === null || at - state.lastOutreachAt >= 2.5 * HOUR_MS)
}
