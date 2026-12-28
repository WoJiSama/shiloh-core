import type { JarvisQuietHoursSettings } from '../../../contracts/jarvisSettings.js'

export interface HourWindow { sleepFrom: number; sleepTo: number }

export function isValidHourWindow(window: { sleepFrom: unknown; sleepTo: unknown }): window is HourWindow {
  const { sleepFrom, sleepTo } = window
  return typeof sleepFrom === 'number' && Number.isInteger(sleepFrom) && sleepFrom >= 0 && sleepFrom < 24 &&
    typeof sleepTo === 'number' && Number.isInteger(sleepTo) && sleepTo >= 0 && sleepTo <= 24 && sleepTo % 24 !== sleepFrom
}

/** Match a local-hour interval, including one that crosses midnight. */
export function isInHourWindow(hour: number, { sleepFrom, sleepTo }: HourWindow): boolean {
  if (sleepFrom < sleepTo) return hour >= sleepFrom && hour < sleepTo
  return hour >= sleepFrom || hour < sleepTo
}

export function isWithinOwnerQuietHours(at: number, hours: JarvisQuietHoursSettings): boolean {
  const localHour = new Date(at + hours.timezoneOffsetHours * 3_600_000).getUTCHours()
  return hours.enabled && isValidHourWindow(hours) && isInHourWindow(localHour, hours)
}
