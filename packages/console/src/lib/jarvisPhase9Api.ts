import type {
  ButlerReflectionReport,
  GoalTrackFinding,
  GroupGovernanceAuditEvent,
  GroupGovernanceGroupStatus,
  TrackedGoalDto
} from '../../../plugin-sdk/contracts/butlerAutonomy'
import type { KernelTurnTrace, KernelTurnTraceStats } from '../../../plugin-sdk/contracts/agentKernel'
import type {
  OpenLoopRecord,
  OpenLoopStatus,
  ShilohJournalEntry,
  VibeFeedbackSample,
  VibeFeedbackSaveInput,
  VibeScopeKind
} from '../../../plugin-sdk/contracts/livingMemory'
import { api } from './api'
import { queryPath } from './jarvisTransport'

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
} from '../../../plugin-sdk/contracts/butlerAutonomy'
export type {
  KernelTurnTrace,
  KernelTurnTraceStats,
  OpenLoopRecord,
  OpenLoopStatus,
  ShilohJournalEntry,
  VibeFeedbackSample
}

interface RequestOptions {
  signal?: AbortSignal
}

const goalsPath = '/api/jarvis/goals'
const reflectionsPath = '/api/jarvis/reflections'
const journalPath = '/api/jarvis/journal'
const vibePath = '/api/jarvis/vibe-samples'
const openLoopsPath = '/api/jarvis/open-loops'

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
  return request<{ reports: ButlerReflectionReport[] }>(queryPath(reflectionsPath, { limit }), {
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

export function fetchJarvisJournal(limit?: number, options?: RequestOptions) {
  return request<{ entries: ShilohJournalEntry[] }>(queryPath(journalPath, { limit }), {
    method: 'GET',
    ...options
  })
}

export function generateJarvisJournal(force = true) {
  return post<{ ok: true; entry: ShilohJournalEntry | null }>(`${journalPath}/generate`, { force })
}

export function fetchJarvisVibeSamples({
  personaId,
  scopeKind,
  enabledOnly,
  limit,
  signal
}: RequestOptions & {
  personaId?: string
  scopeKind?: VibeScopeKind
  enabledOnly?: boolean
  limit?: number
} = {}) {
  const path = queryPath(vibePath, {
    personaId,
    scopeKind,
    enabledOnly: enabledOnly?.toString(),
    limit
  })
  return request<{ samples: VibeFeedbackSample[] }>(path, { method: 'GET', signal })
}

export function saveJarvisVibeSample(input: Omit<VibeFeedbackSaveInput, 'agentId' | 'createdAt'>) {
  return post<{ ok: true; sample: VibeFeedbackSample }>(vibePath, input)
}

export function deleteJarvisVibeSample(id: string) {
  return request<{ ok: true }>(`${vibePath}/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export function fetchJarvisOpenLoops({
  subjectId,
  status,
  limit,
  signal
}: RequestOptions & { subjectId?: string; status?: OpenLoopStatus; limit?: number } = {}) {
  return request<{ openLoops: OpenLoopRecord[] }>(
    queryPath(openLoopsPath, { subjectId, status, limit }),
    {
      method: 'GET',
      signal
    }
  )
}

export function setJarvisOpenLoopStatus(id: string, status: 'resolved' | 'dismissed' | 'open') {
  return post<{ ok: true; openLoop: OpenLoopRecord }>(
    `${openLoopsPath}/${encodeURIComponent(id)}/status`,
    { status }
  )
}

export function fetchJarvisTurnTraces({
  limit,
  platform,
  status,
  sinceHours,
  signal
}: RequestOptions & {
  limit?: number
  platform?: string
  status?: KernelTurnTrace['status']
  sinceHours?: number
} = {}) {
  return request<{
    available: boolean
    traces: KernelTurnTrace[]
    stats: KernelTurnTraceStats | null
  }>(queryPath('/api/jarvis/traces', { limit, platform, status, sinceHours }), {
    method: 'GET',
    signal
  })
}
