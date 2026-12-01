export type InvocationKind = 'tool' | 'job'
export type InvocationHealthStatus = 'dropped' | 'failing' | 'unused' | 'healthy' | 'disabled'

export interface InvocationCounts {
  total: number
  succeeded: number
  failed: number
  unknown: number
  cancelled: number
}

export interface InvocationDailyCounts extends InvocationCounts {
  date: string
}

export interface InvocationItem {
  kind: InvocationKind
  name: string
  label: string
  category: string
  enabled: boolean
  status: InvocationHealthStatus
  window: InvocationCounts
  recent7d: InvocationCounts
  baseline30d: InvocationCounts
  daily: InvocationDailyCounts[]
  lastAt?: number
  lastSucceededAt?: number
  lastFailedAt?: number
  lastFailureCode?: string
}

export interface InvocationSummary {
  totalTools: number
  enabledTools: number
  activeTools: number
  droppedTools: number
  failingTools: number
  unusedTools: number
  totalJobs: number
  enabledJobs: number
  activeJobs: number
  droppedJobs: number
  failingJobs: number
  unusedJobs: number
}

export interface InvocationReport {
  startedAt: number
  timezone: string
  days: number
  dates: string[]
  scope:
    | { kind: 'global' }
    | { kind: 'agent'; agentId: string }
    | { kind: 'scope'; scopeKey: string; agentId: string }
  summary: InvocationSummary
  items: InvocationItem[]
}

const fail = (): never => {
  throw new Error('调用统计响应格式不完整，请刷新重试')
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail()
}

function text(value: unknown, max = 256): string {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : fail()
}

function integer(value: unknown): number {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : fail()
}

function optionalInteger(value: unknown): number | undefined {
  return value === undefined ? undefined : integer(value)
}

function parseCounts(raw: unknown): InvocationCounts {
  const row = object(raw)
  return {
    total: integer(row.total),
    succeeded: integer(row.succeeded),
    failed: integer(row.failed),
    unknown: integer(row.unknown),
    cancelled: integer(row.cancelled)
  }
}

const HEALTH_STATUSES: readonly InvocationHealthStatus[] = [
  'dropped',
  'failing',
  'unused',
  'healthy',
  'disabled'
]

export function parseInvocationReport(raw: unknown): InvocationReport {
  const root = object(raw)
  const summaryRow = object(root.summary)
  const scopeRow = object(root.scope)
  const scopeKind = scopeRow.kind
  const scope =
    scopeKind === 'global'
      ? ({ kind: 'global' } as const)
      : scopeKind === 'agent'
        ? ({ kind: 'agent', agentId: text(scopeRow.agentId, 128) } as const)
        : scopeKind === 'scope'
          ? ({
              kind: 'scope',
              scopeKey: text(scopeRow.scopeKey, 256),
              agentId: text(scopeRow.agentId, 128)
            } as const)
          : fail()

  if (!Array.isArray(root.dates) || !Array.isArray(root.items)) return fail()
  const dates = root.dates.map((item: unknown) => text(item, 32))
  const items: InvocationItem[] = root.items.map((entry: unknown) => {
    const row = object(entry)
    const kind = row.kind === 'tool' || row.kind === 'job' ? row.kind : fail()
    const status =
      typeof row.status === 'string' &&
      HEALTH_STATUSES.includes(row.status as InvocationHealthStatus)
        ? (row.status as InvocationHealthStatus)
        : fail()
    if (typeof row.enabled !== 'boolean' || !Array.isArray(row.daily)) return fail()
    const daily = row.daily.map((point: unknown) => {
      const cell = object(point)
      return { date: text(cell.date, 32), ...parseCounts(cell) }
    })
    const lastAt = optionalInteger(row.lastAt)
    const lastSucceededAt = optionalInteger(row.lastSucceededAt)
    const lastFailedAt = optionalInteger(row.lastFailedAt)
    const lastFailureCode =
      row.lastFailureCode === undefined ? undefined : text(row.lastFailureCode, 128)
    return {
      kind,
      name: text(row.name, 128),
      label: text(row.label, 128),
      category: text(row.category, 64),
      enabled: row.enabled,
      status,
      window: parseCounts(row.window),
      recent7d: parseCounts(row.recent7d),
      baseline30d: parseCounts(row.baseline30d),
      daily,
      ...(lastAt !== undefined ? { lastAt } : {}),
      ...(lastSucceededAt !== undefined ? { lastSucceededAt } : {}),
      ...(lastFailedAt !== undefined ? { lastFailedAt } : {}),
      ...(lastFailureCode !== undefined ? { lastFailureCode } : {})
    }
  })

  return {
    startedAt: integer(root.startedAt),
    timezone: text(root.timezone, 64),
    days: integer(root.days),
    dates,
    scope,
    summary: {
      totalTools: integer(summaryRow.totalTools),
      enabledTools: integer(summaryRow.enabledTools),
      activeTools: integer(summaryRow.activeTools),
      droppedTools: integer(summaryRow.droppedTools),
      failingTools: integer(summaryRow.failingTools),
      unusedTools: integer(summaryRow.unusedTools),
      totalJobs: integer(summaryRow.totalJobs),
      enabledJobs: integer(summaryRow.enabledJobs),
      activeJobs: integer(summaryRow.activeJobs),
      droppedJobs: integer(summaryRow.droppedJobs),
      failingJobs: integer(summaryRow.failingJobs),
      unusedJobs: integer(summaryRow.unusedJobs)
    },
    items
  }
}

export function invocationStatusMeta(status: InvocationHealthStatus): {
  label: string
  type: 'error' | 'warning' | 'success' | 'default'
} {
  switch (status) {
    case 'dropped':
      return { label: '疑似静默失效', type: 'error' }
    case 'failing':
      return { label: '失败异常', type: 'warning' }
    case 'unused':
      return { label: '尚无调用', type: 'default' }
    case 'healthy':
      return { label: '正常', type: 'success' }
    case 'disabled':
      return { label: '未启用', type: 'default' }
  }
}

export type InvocationStatusFilter = 'all' | 'issues' | 'zero' | 'enabled'

export function filterInvocationItems(
  items: readonly InvocationItem[],
  options: {
    kind: 'all' | InvocationKind
    statusFilter: InvocationStatusFilter
    query: string
  }
): InvocationItem[] {
  const search = options.query.trim().toLowerCase()
  return items.filter((item) => {
    if (options.kind !== 'all' && item.kind !== options.kind) return false
    if (
      options.statusFilter === 'issues' &&
      item.status !== 'dropped' &&
      item.status !== 'failing'
    ) {
      return false
    }
    if (
      options.statusFilter === 'zero' &&
      (!item.enabled || item.window.total > 0)
    ) {
      return false
    }
    if (options.statusFilter === 'enabled' && !item.enabled) return false
    if (!search) return true
    return `${item.name} ${item.label} ${item.category} ${item.lastFailureCode ?? ''}`
      .toLowerCase()
      .includes(search)
  })
}

export function formatInvocationTime(at: number | undefined): string {
  if (!at) return '—'
  return new Date(at).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false
  })
}

export function buildInvocationsQueryPath(input: {
  days: number
  scopeSelection: string
}): string {
  const params = new URLSearchParams({ days: String(input.days) })
  if (input.scopeSelection.startsWith('agent:')) {
    params.set('agentId', input.scopeSelection.slice(6))
  } else if (input.scopeSelection.startsWith('scope:')) {
    params.set('scopeKey', input.scopeSelection.slice(6))
  }
  return `/api/runtime/invocations?${params.toString()}`
}
