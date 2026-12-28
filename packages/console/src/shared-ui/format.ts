import { translate, type Locale } from './i18n'

export function formatNumber(locale: Locale, value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, options).format(value)
}

export function formatDate(locale: Locale, value: Date | number, options?: Intl.DateTimeFormatOptions): string {
  if (!Number.isFinite(Number(value))) return translate(locale, 'common.unknown')
  return new Intl.DateTimeFormat(locale, options ?? { dateStyle: 'medium', timeStyle: 'short' }).format(value)
}

export function formatCurrency(locale: Locale, value: number, currency: string): string {
  return formatNumber(locale, value, { style: 'currency', currency })
}

export function formatRelativeTime(locale: Locale, value: Date | number, now: Date | number = Date.now()): string {
  const seconds = (Number(value) - Number(now)) / 1000
  if (!Number.isFinite(seconds)) return translate(locale, 'common.unknown')
  const intervals = [
    ['year', 31_536_000], ['month', 2_592_000], ['week', 604_800], ['day', 86_400],
    ['hour', 3600], ['minute', 60], ['second', 1],
  ] as const
  const [unit, size] = intervals.find(([, duration]) => Math.abs(seconds) >= duration) ?? intervals[6]
  return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(Math.round(seconds / size), unit)
}
