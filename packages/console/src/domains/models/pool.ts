import type { QuotaSummary } from '../../lib/taskCenterApi'
import type { DailyModelBudgets } from './platformAccounts'


export const poolPath = '/api/account-pool'
export const poolTag = 'account-pool'
export const scenes = ['reasoning', 'coding', 'vision', 'compression'] as const
export type Window = QuotaSummary['windows'][number]
export interface Pool {
  managedBy?: 'platform'
  dailyBudgets?: DailyModelBudgets
  hasPrivateChat?: boolean
  hasPublicChat?: boolean
  privateSelected?: boolean
  chatReady?: boolean
  settings: {
    current?: string
    cliStrategy: 'ordered' | 'most_remaining'
    apiStrategy: 'CacheFirst' | 'Balance' | 'PerformanceFirst'
    accountSwitch: 'auto_quiet' | 'auto_notify' | 'ask'
    scenes: Partial<Record<(typeof scenes)[number], string>>
  }
  entries: Entry[]
}
export interface Entry {
  id: string
  track: 'cli' | 'api'
  label: string
  provider: string
  quotaSubjectId: string
  enabled: boolean
  deviceId?: string
  profileId?: string
  confirmed?: boolean
  configured?: boolean
  model?: string
  localCooldownUntil: number | null
  windows: Window[]
}

export function remaining(window: Window): number | null {
  if (window.officialUsed == null || window.resetAt == null || window.resetAt <= Date.now()) return null
  return window.limit && Number.isFinite(window.remaining) ? Math.max(0, Math.min(100, 100 * window.remaining / window.limit)) : null
}

type Filter = 'codex' | 'claude' | 'gemini' | 'api'
interface QuotaTile {
  id: Filter
  label: 'models.codex' | 'models.claude' | 'models.gemini' | 'models.apiQuota'
  tone: 'brand' | 'purple' | 'ok' | 'warn'
}
export const quotaTiles: readonly QuotaTile[] = [
  { id: 'codex', label: 'models.codex', tone: 'brand' },
  { id: 'gemini', label: 'models.gemini', tone: 'ok' },
  { id: 'claude', label: 'models.claude', tone: 'purple' },
  { id: 'api', label: 'models.apiQuota', tone: 'warn' },
]

export function matchesFilter(entry: Entry, filter: Filter): boolean {
  return filter === 'api' ? entry.track === 'api' : entry.track === 'cli' && (entry.provider === filter || filter === 'gemini' && entry.provider === 'agy')
}

export function tileQuota(pool: Pool | undefined, filter: Filter): number | null {
  if (!pool) return null
  if (filter === 'api') {
    const budgets = pool.dailyBudgets
    if (!budgets) return null
    const limit = Math.min(budgets.public.limit, budgets.personal?.limit ?? budgets.public.limit)
    return limit ? 100 * budgets.publicRemaining / limit : 0
  }
  const subjects = new Map<string, number>()
  for (const entry of pool.entries.filter((item) => item.enabled && (item.localCooldownUntil ?? 0) <= Date.now() && matchesFilter(item, filter))) {
    const values = entry.windows.map(remaining)
    if (!values.length || values.some((value) => value === null)) continue
    const limit = Math.min(...values.filter((value) => value !== null))
    subjects.set(entry.quotaSubjectId, Math.min(limit, subjects.get(entry.quotaSubjectId) ?? 100))
  }
  return subjects.size ? Math.max(...subjects.values()) : null
}
