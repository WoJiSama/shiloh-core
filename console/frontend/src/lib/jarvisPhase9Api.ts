import type {
  ButlerReflectionReport,
  GoalTrackFinding,
  GroupGovernanceAuditEvent,
  GroupGovernanceGroupStatus,
  TrackedGoalDto
} from '../../../../src/contracts/butlerAutonomy'
import { api } from './api'

export type {
  GoalTrackingSettings,
  WeeklyReflectionSettings,
  GroupGovernanceRule,
  GroupGovernanceSettings,
  TrackedGoalStatus,
  GoalTrackFinding,
  TrackedGoalDto,
  ReflectionSuggestionKind,
  ReflectionSuggestionStatus,
  ReflectionSuggestion,
  MemoryHealthMetrics,
  ExecutionHealthMetrics,
  ButlerReflectionReport,
  GroupGovernanceTrigger,
  GroupGovernanceOutcome,
  GroupGovernanceAuditEvent,
  GroupGovernanceGroupStatus,
  GroupGovernanceStatusSnapshot
} from '../../../../src/contracts/butlerAutonomy'

interface RequestOptions {
  signal?: AbortSignal
}

const goalsPath = '/api/jarvis/goals'
const reflectionsPath = '/api/jarvis/reflections'

function request<T>(path: string, options: RequestInit) {
  return api<T>(path, { ...options, cache: 'no-store', redirect: 'error' })
}

function post<T>(path: string, input: object) {
  return request<T>(path, { method: 'POST', body: JSON.stringify(input) })
}

export function fetchJarvisGoals(options?: RequestOptions) {
  return request<{ goals: TrackedGoalDto[]; runsToday: number; maxRunsPerDay: number }>(goalsPath, {
    method: 'GET',
    ...options
  })
}

export function createJarvisGoal(input: {
  title: string
  objective: string
  intervalHours?: number
  notifyOnChange?: boolean
}) {
  return post<{ ok: true; goal: TrackedGoalDto }>(goalsPath, input)
}

export function runJarvisGoal(id: string, force = true) {
  return post<{ ok: true; goal: TrackedGoalDto; finding: GoalTrackFinding }>(
    `${goalsPath}/${encodeURIComponent(id)}/run`,
    { force }
  )
}

export function setJarvisGoalStatus(id: string, status: 'active' | 'paused' | 'cancelled') {
  return post<{ ok: true; goal: TrackedGoalDto }>(`${goalsPath}/${encodeURIComponent(id)}/status`, {
    status
  })
}

export function fetchJarvisReflections(limit?: number, options?: RequestOptions) {
  const query = limit === undefined ? '' : `?${new URLSearchParams({ limit: String(limit) })}`
  return request<{ reports: ButlerReflectionReport[] }>(`${reflectionsPath}${query}`, {
    method: 'GET',
    ...options
  })
}

export function runJarvisReflection(
  input: { kind?: 'weekly' | 'manual'; deliver?: boolean; force?: boolean } = {}
) {
  return post<{ ok: true; report: ButlerReflectionReport }>(`${reflectionsPath}/run`, input)
}

export function resolveJarvisReflectionSuggestion(
  reportId: string,
  suggestionId: string,
  action: 'apply' | 'dismiss'
) {
  return post<{ ok: boolean; report?: ButlerReflectionReport; detail?: string }>(
    `${reflectionsPath}/${encodeURIComponent(reportId)}/suggestions/${encodeURIComponent(suggestionId)}`,
    { action }
  )
}

export function fetchJarvisGovernanceStatus(options?: RequestOptions) {
  return request<{
    available: boolean
    enabled: boolean
    groups: GroupGovernanceGroupStatus[]
    events: GroupGovernanceAuditEvent[]
  }>('/api/jarvis/governance/status', { method: 'GET', ...options })
}
