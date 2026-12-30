import type {
  GroupGovernanceAuditEvent,
  GroupGovernanceChallengeResolution,
  GroupGovernancePendingVerification,
  GroupGovernanceGroupStatus
} from '../../../plugin-sdk/contracts/butlerAutonomy'
import { api } from './api'
import { queryPath } from './jarvisTransport'

interface RequestOptions {
  signal?: AbortSignal
  groupId?: string
}

function request<T>(path: string, options: RequestInit) {
  return api<T>(path, { ...options, cache: 'no-store', redirect: 'error' })
}

export type {
  GroupGovernanceChallengeResolution,
  GroupGovernancePendingVerification,
  GroupGovernanceRule,
  GroupGovernanceSettings,
  GroupGovernanceTrigger,
  GroupGovernanceOutcome,
  GroupGovernanceAuditEvent,
  GroupGovernanceGroupStatus,
  GroupGovernanceStatusSnapshot
} from '../../../plugin-sdk/contracts/butlerAutonomy'

export function fetchJarvisGovernanceStatus({ signal, groupId }: RequestOptions = {}) {
  return request<{
    available: boolean
    enabled: boolean
    groups: GroupGovernanceGroupStatus[]
    events: GroupGovernanceAuditEvent[]
    pendingVerifications: GroupGovernancePendingVerification[]
  }>(queryPath('/api/jarvis/governance/status', { groupId }), { method: 'GET', signal })
}

export function resolveJarvisGovernanceChallenge(input: GroupGovernanceChallengeResolution) {
  return request<{ ok: true }>('/api/jarvis/governance/challenges/resolve', {
    method: 'POST', body: JSON.stringify(input)
  })
}
