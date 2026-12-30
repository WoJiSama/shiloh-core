import type { CommitmentRecord } from '../../../../../plugin-sdk/contracts/unifiedStorage.js'

export const commitmentRetentionMs = 90 * 24 * 60 * 60 * 1_000

export function canCancelCommitment(record: CommitmentRecord): boolean {
  return record.status === 'pending' || record.status === 'claimed' || record.status === 'awaiting_approval'
}

export function canRetryFailedReminder(record: CommitmentRecord, requirePlatformDispatch = false): boolean {
  return record.status === 'failed' && record.failureReason === 'owner_delivery_confirmed_failed' &&
    record.trustDomain === 'owner' && record.target.trustDomain === 'owner' &&
    record.target.agentId === record.agentId && record.executionClass === 'reminder' &&
    (record.kind === 'reminder' || record.kind === 'recurring_task') && (record.riskTier === 'L0_READ' || record.riskTier === 'L1_SAFE_WRITE') &&
    record.imported !== true && (!requirePlatformDispatch || record.platformDispatch === true)
}

export function isPlatformReminder(record: CommitmentRecord, agentId: string, ownerUserId: string): boolean {
  return !!ownerUserId && record.agentId === agentId && record.createdBy === ownerUserId &&
    record.target.agentId === agentId && record.target.ownerUserId === ownerUserId && record.target.scopeKind === 'owner' &&
    record.trustDomain === 'owner' && record.target.trustDomain === 'owner' &&
    record.executionClass === 'reminder' && (record.kind === 'reminder' || record.kind === 'recurring_task') &&
    (record.riskTier === 'L0_READ' || record.riskTier === 'L1_SAFE_WRITE') && record.platformDispatch === true && record.imported !== true
}

export function commitmentRetirementKeys(sha256: (text: string) => string, agentId: string, id?: string, idempotencyKey?: string | null): string[] {
  const digest = (value: string[]) => sha256(JSON.stringify(value))
  return [
    ...(id === undefined ? [] : [digest(['commitment-id', id])]),
    ...(idempotencyKey == null ? [] : [digest(['commitment-key', agentId, idempotencyKey])]),
  ]
}
