import type { CommitmentCreateInput, CommitmentExecutionClass, CommitmentWorker } from '../../../../../plugin-sdk/contracts/unifiedStorage.js'

export const workerClasses: Readonly<Record<CommitmentWorker, CommitmentExecutionClass>> = Object.freeze({
  scheduler: 'reminder',
  event: 'event_deferred_action',
  device: 'device_deferred_action',
})

type RoutingInput = Pick<CommitmentCreateInput, 'kind' | 'createdBy' | 'title' | 'riskTier' | 'payloadJson' | 'idempotencyKey' | 'trustDomain' | 'agentId'>

/** Classify pre-v9 rows using producer-specific provenance. Ambiguity must never authorize dispatch. */
export function legacyExecutionClass(row: RoutingInput): CommitmentExecutionClass {
  if (row.kind !== 'deferred_action') return 'reminder'
  try {
    const p = JSON.parse(row.payloadJson)
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      if (row.riskTier === 'L2_CONFIRM_REQUIRED' && p.toolName === row.title &&
          [p.turnId, p.callId, p.argumentsJson, p.platform].every(value => typeof value === 'string' && value.length > 0) &&
          row.idempotencyKey === `kernel-l2:${p.turnId}:${p.callId}`) return 'approval_deferred_action'
      if (row.createdBy === 'jarvis-event-bus' && row.riskTier === 'L1_SAFE_WRITE' && p.action === 'enqueue_commitment' &&
          p.event?.agentId === row.agentId && typeof p.event.id === 'string' && typeof p.ruleId === 'string' &&
          row.idempotencyKey === `jarvis-event:${JSON.stringify([p.event.trustDomain, p.event.id, p.ruleId, p.action])}`) {
        return 'event_deferred_action'
      }
      if (row.trustDomain === 'owner' && typeof p.action === 'string' && p.action.trim() &&
          p.params && typeof p.params === 'object' && !Array.isArray(p.params) &&
          Object.keys(p).every(key => key === 'action' || key === 'params') &&
          !row.idempotencyKey?.startsWith('kernel-l2:') && row.createdBy !== 'jarvis-event-bus') return 'device_deferred_action'
    }
  } catch { /* Bad historical JSON must not abort the upgrade. */ }
  return 'unclassified'
}

export function executionClassFor(input: CommitmentCreateInput): CommitmentExecutionClass {
  const route = input.executionClass ?? (input.kind === 'deferred_action' && input.riskTier === 'L2_CONFIRM_REQUIRED'
    ? 'approval_deferred_action' : legacyExecutionClass(input))
  if ((input.kind === 'deferred_action') === (route === 'reminder') ||
      (route === 'approval_deferred_action' && input.riskTier !== 'L2_CONFIRM_REQUIRED') ||
      (route === 'device_deferred_action' && input.trustDomain !== 'owner') ||
      (route === 'event_deferred_action' && legacyExecutionClass(input) !== route)) {
    throw new Error('Commitment execution class does not match producer or risk')
  }
  return route
}
