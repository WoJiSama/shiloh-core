import type { KernelTurnTrace, KernelTurnTraceStats } from '../../../plugin-sdk/contracts/agentKernel'
import { queryPath } from './jarvisTransport'
import { api } from './api'

interface RequestOptions {
  signal?: AbortSignal
}

function request<T>(path: string, options: RequestInit) {
  return api<T>(path, { ...options, cache: 'no-store', redirect: 'error' })
}

export type { KernelTurnTrace, KernelTurnTraceStats }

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
