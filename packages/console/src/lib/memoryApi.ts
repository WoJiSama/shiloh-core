import type {
  JarvisMemoryConsolidationResponse,
  JarvisMemoryDto,
  JarvisMemoryScopeDto,
  McpKernelServerStatus
} from '../../../plugin-sdk/contracts/butlerBrain'
import { api as apiRequest } from './api'

export type {
  ButlerConsolidationRunResult,
  ButlerMemoryConsolidationSettings,
  JarvisMcpServerSetting,
  JarvisMemoryDto,
  McpKernelServerStatus
} from '../../../plugin-sdk/contracts/butlerBrain'

export type MemoryStatus = 'active' | 'archived' | 'superseded'

interface MemoryQuery {
  id?: string
  sessionId?: string
  status?: MemoryStatus
  offset?: number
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
  readonly total: number
  readonly limit: number
  readonly offset: number
  readonly health?: { readonly active: number; readonly missingEmbeddings: number; readonly peakScopeEntries?: number; readonly softQuota: number; readonly canBackfill: boolean }
  readonly embeddingConfigured: boolean
  readonly embeddingModel?: string | null
}

const memoriesPath = '/api/jarvis/memories'
const mcpServersPath = '/api/jarvis/mcp/servers'

export function fetchMemoryWorkspaceSessions(options?: RequestOptions) {
  return apiRequest<{
    readonly roles: readonly { readonly personaId: string; readonly name: string }[]
    readonly sessions: readonly { readonly sessionId: string; readonly personaId: string; readonly title: string }[]
  }>('/api/workspace-sessions', { method: 'GET', ...options })
}

export function fetchJarvisMemories(params: MemoryQuery = {}, options?: RequestOptions) {
  const { q, kind, trustDomain, scopeId, limit, id, sessionId, status, offset } = params
  const query = new URLSearchParams()
  if (q) query.set('q', q)
  if (kind) query.set('kind', kind)
  if (trustDomain) query.set('trustDomain', trustDomain)
  if (scopeId) query.set('scopeId', scopeId)
  if (limit !== undefined) query.set('limit', String(limit))
  if (offset !== undefined) query.set('offset', String(offset))
  if (id) query.set('id', id)
  if (sessionId) query.set('sessionId', sessionId)
  if (status) query.set('status', status)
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

export function changeJarvisMemoryStatus(id: string, payload: { status: 'active' | 'archived'; expectedVersion: number }) {
  return apiRequest<{ readonly memory: JarvisMemoryDto }>(`${memoriesPath}/${encodeURIComponent(id)}/status`, {
    method: 'PATCH',
    body: JSON.stringify(payload)
  })
}

export function backfillJarvisMemoryEmbeddings(payload: { confirmed: true; sessionId?: string }, options?: RequestOptions) {
  return apiRequest<{ readonly attempted: number; readonly embedded: number }>(`${memoriesPath}/backfill`, {
    method: 'POST',
    body: JSON.stringify(payload),
    ...options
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
