import type {
  ButlerBriefingKind,
  ButlerBriefingReport,
  JarvisMemoryConsolidationResponse,
  JarvisMemoryDto,
  JarvisMemoryScopeDto,
  McpKernelServerStatus
} from '../../../../src/contracts/butlerBrain'
import { api as apiRequest } from './api'

export type {
  ButlerBriefingSettings,
  ButlerBriefingReport,
  ButlerConsolidationRunResult,
  ButlerMemoryConsolidationSettings,
  JarvisMcpServerSetting,
  JarvisMemoryDto,
  McpKernelServerStatus
} from '../../../../src/contracts/butlerBrain'

interface MemoryQuery {
  q?: string
  kind?: string
  trustDomain?: 'owner' | 'public'
  scopeId?: string
  limit?: number
}

interface RequestOptions {
  signal?: AbortSignal
}

interface MemoryListResponse {
  readonly memories: readonly JarvisMemoryDto[]
  readonly embeddingConfigured: boolean
  readonly embeddingModel?: string | null
}

const memoriesPath = '/api/jarvis/memories'
const mcpServersPath = '/api/jarvis/mcp/servers'

export function fetchJarvisMemories(params: MemoryQuery = {}, options?: RequestOptions) {
  const { q, kind, trustDomain, scopeId, limit } = params
  const query = new URLSearchParams()
  if (q) query.set('q', q)
  if (kind) query.set('kind', kind)
  if (trustDomain) query.set('trustDomain', trustDomain)
  if (scopeId) query.set('scopeId', scopeId)
  if (limit !== undefined) query.set('limit', String(limit))
  const search = query.toString()
  return apiRequest<MemoryListResponse>(search ? `${memoriesPath}?${search}` : memoriesPath, {
    method: 'GET',
    ...options
  })
}

export function updateJarvisMemory(
  id: string,
  payload: { content: string; tags?: string[]; importance?: number; kind?: string }
) {
  return apiRequest<{ readonly memory: JarvisMemoryDto }>(
    `${memoriesPath}/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify(payload)
    }
  )
}

export function deleteJarvisMemory(id: string) {
  return apiRequest<{ readonly ok: true; readonly scope: JarvisMemoryScopeDto }>(`${memoriesPath}/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  })
}

export function consolidateJarvisMemories(payload: { sessionId?: string; force?: boolean } = {}) {
  return apiRequest<JarvisMemoryConsolidationResponse>(
    `${memoriesPath}/consolidate`,
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  )
}

export function fetchJarvisMcpServers(options?: RequestOptions) {
  return apiRequest<{ readonly servers: readonly McpKernelServerStatus[] }>(mcpServersPath, {
    method: 'GET',
    ...options
  })
}

export function probeJarvisMcpServer(name: string) {
  return apiRequest<{ readonly server: McpKernelServerStatus }>(
    `${mcpServersPath}/${encodeURIComponent(name)}/probe`,
    { method: 'POST' }
  )
}

export function runJarvisBriefing(
  payload: { kind?: ButlerBriefingKind; deliver?: boolean; force?: boolean } = {}
) {
  return apiRequest<{ readonly report: ButlerBriefingReport }>('/api/jarvis/briefing/run', {
    method: 'POST',
    body: JSON.stringify(payload)
  })
}
