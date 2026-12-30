import { post, useDomainResource } from '../resource'

export type CommitmentAction = 'cancel' | 'retry' | 'reconcile'
export type CommitmentStatus = 'pending' | 'awaiting_approval' | 'claimed' | 'executing' | 'completed' | 'failed' | 'unknown' | 'cancelled'
export interface CommitmentItem {
  id: string
  title: string
  status: CommitmentStatus
  version: number
  scheduleAt: number
  occurrenceAt: number
  recurring: boolean
  attempts: number
  maxAttempts: number
  updatedAt: number
  allowedActions: readonly CommitmentAction[]
}

const path = '/api/jarvis/commitments'
const tag = 'jarvis-commitments'

export function useOwnerCommitments() {
  return useDomainResource<{ commitments: CommitmentItem[] }>(path, tag)
}

export function mutateCommitment(item: CommitmentItem,
  action: { type: 'cancel' | 'retry' } | { type: 'reconcile'; outcome: 'completed' | 'failed'; evidenceSha256: string }) {
  const body = action.type === 'reconcile'
    ? { expectedVersion: item.version, outcome: action.outcome, evidenceSha256: action.evidenceSha256 }
    : { expectedVersion: item.version }
  return post<CommitmentItem>(`${path}/${encodeURIComponent(item.id)}/${action.type}`, body, [tag])
}
