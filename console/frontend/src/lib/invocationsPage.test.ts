import { describe, expect, it } from 'vitest'
import {
  buildInvocationsQueryPath,
  filterInvocationItems,
  invocationStatusMeta,
  parseInvocationReport
} from './standaloneInvocations'
import { workspaceFeatureEntries, workspaceFeaturePath } from './navigation'

const sampleRaw = {
  startedAt: 1_764_500_000_000,
  timezone: 'Asia/Shanghai',
  days: 7,
  dates: ['2026-12-01', '2026-11-30'],
  scope: { kind: 'global' },
  summary: {
    totalTools: 2,
    enabledTools: 2,
    activeTools: 1,
    droppedTools: 1,
    failingTools: 0,
    unusedTools: 0,
    totalJobs: 1,
    enabledJobs: 1,
    activeJobs: 1,
    droppedJobs: 0,
    failingJobs: 1,
    unusedJobs: 0
  },
  items: [
    {
      kind: 'tool',
      name: 'webParserTool',
      label: '网页解析读取',
      category: '内置工具',
      enabled: true,
      status: 'dropped',
      window: { total: 0, succeeded: 0, failed: 0, unknown: 0, cancelled: 0 },
      recent7d: { total: 0, succeeded: 0, failed: 0, unknown: 0, cancelled: 0 },
      baseline30d: { total: 12, succeeded: 12, failed: 0, unknown: 0, cancelled: 0 },
      daily: [
        { date: '2026-12-01', total: 0, succeeded: 0, failed: 0, unknown: 0, cancelled: 0 }
      ],
      lastSucceededAt: 1_763_600_000_000
    },
    {
      kind: 'job',
      name: 'simulation_meme_extract',
      label: '群梗提取',
      category: '记忆与提取',
      enabled: true,
      status: 'failing',
      window: { total: 4, succeeded: 1, failed: 3, unknown: 0, cancelled: 0 },
      recent7d: { total: 4, succeeded: 1, failed: 3, unknown: 0, cancelled: 0 },
      baseline30d: { total: 10, succeeded: 7, failed: 3, unknown: 0, cancelled: 0 },
      daily: [
        { date: '2026-12-01', total: 4, succeeded: 1, failed: 3, unknown: 0, cancelled: 0 }
      ],
      lastFailedAt: 1_764_550_000_000,
      lastFailureCode: 'provider_timeout'
    }
  ]
}

describe('standaloneInvocations helpers', () => {
  it('parses a valid report and rejects malformed payloads', () => {
    const parsed = parseInvocationReport(sampleRaw)
    expect(parsed.summary.droppedTools).toBe(1)
    expect(parsed.items).toHaveLength(2)
    expect(parsed.items[1].lastFailureCode).toBe('provider_timeout')
    expect(() => parseInvocationReport({ ...sampleRaw, items: [{ bad: true }] })).toThrow()
  })

  it('filters by kind, issue status, zero calls, and search query', () => {
    const report = parseInvocationReport(sampleRaw)
    expect(
      filterInvocationItems(report.items, { kind: 'tool', statusFilter: 'all', query: '' }).map(
        (item) => item.name
      )
    ).toEqual(['webParserTool'])
    expect(
      filterInvocationItems(report.items, { kind: 'all', statusFilter: 'issues', query: '' })
    ).toHaveLength(2)
    expect(
      filterInvocationItems(report.items, { kind: 'all', statusFilter: 'zero', query: '' }).map(
        (item) => item.name
      )
    ).toEqual(['webParserTool'])
    expect(
      filterInvocationItems(report.items, {
        kind: 'all',
        statusFilter: 'all',
        query: 'provider_timeout'
      }).map((item) => item.name)
    ).toEqual(['simulation_meme_extract'])
  })

  it('builds scoped API URLs and exposes invocations under /runtime navigation', () => {
    expect(buildInvocationsQueryPath({ days: 7, scopeSelection: 'global' })).toBe(
      '/api/runtime/invocations?days=7'
    )
    expect(buildInvocationsQueryPath({ days: 30, scopeSelection: 'agent:daily' })).toBe(
      '/api/runtime/invocations?days=30&agentId=daily'
    )
    expect(buildInvocationsQueryPath({ days: 1, scopeSelection: 'scope:qq:group:10001' })).toBe(
      '/api/runtime/invocations?days=1&scopeKey=qq%3Agroup%3A10001'
    )
    expect(invocationStatusMeta('dropped')).toEqual({ label: '疑似静默失效', type: 'error' })
    expect(workspaceFeaturePath('invocations')).toBe('/invocations')
    expect(workspaceFeatureEntries('/runtime').map(([key]) => key)).toContain('invocations')
  })
})
