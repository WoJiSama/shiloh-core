import {
  canCancelCommitment, canRetryFailedReminder, isPlatformReminder,
} from '../../../packages/core/contracts/modules/storage/domain/commitmentManagement.js'
import type {
  CommitmentRecord, UnifiedCommitmentStore,
} from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'

type OwnerCommitmentAction = 'cancel' | 'retry' | 'reconcile'
type CommitmentErrorCode = 'invalid_request' | 'not_found' | 'conflict' | 'unavailable'

export class OwnerCommitmentRequestError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409 | 503, readonly code: CommitmentErrorCode) {
    super(code)
  }
}

export interface OwnerCommitmentDto {
  readonly id: string
  readonly title: string
  readonly kind: CommitmentRecord['kind']
  readonly status: CommitmentRecord['status']
  readonly version: number
  readonly scheduleAt: number
  readonly occurrenceAt: number
  readonly recurring: boolean
  readonly attempts: number
  readonly maxAttempts: number
  readonly updatedAt: number
  readonly allowedActions: readonly OwnerCommitmentAction[]
}

export interface OwnerCommitmentServiceOptions {
  readonly commitments: UnifiedCommitmentStore
  readonly agentId: string
  readonly ownerUserId: string
  readonly legacyAgentIds?: readonly string[]
  readonly isLegacyOwnerReminderAgent?: (agentId: string) => boolean
  readonly ensureCurrent?: () => void | Promise<void>
  readonly requirePlatformDispatch?: boolean
  readonly now?: () => number
}

function validAction(action: string): action is OwnerCommitmentAction {
  return action === 'cancel' || action === 'retry' || action === 'reconcile'
}

export function createOwnerCommitmentService(options: OwnerCommitmentServiceOptions) {
  const { commitments, agentId, ownerUserId, legacyAgentIds = [], requirePlatformDispatch, now = Date.now } = options
  const legacyAgents = new Set(legacyAgentIds)
  const ownerRecord = (record: CommitmentRecord) => {
    const { target } = record
    if (!ownerUserId || record.trustDomain !== 'owner' || target.trustDomain !== 'owner' ||
        target.agentId !== record.agentId || target.scopeKind !== 'owner' ||
        (target.ownerUserId !== undefined && target.ownerUserId !== ownerUserId)) return false
    const ownerBinding = target.scopeId === ownerUserId && record.createdBy === ownerUserId
    if (record.agentId === agentId) return target.ownerUserId === ownerUserId || ownerBinding
    return ownerBinding && legacyAgents.has(record.agentId) && options.isLegacyOwnerReminderAgent?.(record.agentId) !== false &&
      record.executionClass === 'reminder' && (record.kind === 'reminder' || record.kind === 'recurring_task')
  }

  function dto(record: CommitmentRecord): OwnerCommitmentDto {
    const allowedActions: OwnerCommitmentAction[] = []
    if (canCancelCommitment(record)) allowedActions.push('cancel')
    if (commitments.retryFailedReminder && canRetryFailedReminder(record, requirePlatformDispatch) &&
        (!requirePlatformDispatch || isPlatformReminder(record, agentId, ownerUserId))) allowedActions.push('retry')
    if (record.status === 'unknown') allowedActions.push('reconcile')
    return {
      id: record.id, title: record.title, kind: record.kind, status: record.status, version: record.version,
      scheduleAt: record.scheduleAt, occurrenceAt: record.occurrenceAt ?? record.scheduleAt,
      recurring: record.cronExpr !== null, attempts: record.attempts, maxAttempts: record.maxAttempts,
      updatedAt: record.updatedAt, allowedActions,
    }
  }

  return {
    async list(): Promise<{ commitments: OwnerCommitmentDto[] }> {
      await options.ensureCurrent?.()
      const records = (await Promise.all([...new Set([agentId, ...legacyAgents])].map(
        id => commitments.list({ agentId: id }),
      ))).flat().filter(ownerRecord)
      await options.ensureCurrent?.()
      return { commitments: records.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).map(dto) }
    },

    async mutate(id: string, action: string, body: unknown, actorId: string): Promise<OwnerCommitmentDto> {
      if (!actorId || actorId !== ownerUserId) throw new OwnerCommitmentRequestError(404, 'not_found')
      if (!id.trim() || [...id].length > 128 || /[\u0000-\u001f\u007f]/u.test(id) || !validAction(action) ||
          body === null || typeof body !== 'object' || Array.isArray(body)) {
        throw new OwnerCommitmentRequestError(400, 'invalid_request')
      }
      const { expectedVersion, evidenceSha256, outcome } = body as Record<string, unknown>
      const fields = action === 'reconcile' ? ['expectedVersion', 'evidenceSha256', 'outcome'] : ['expectedVersion']
      if (Object.keys(body).some(key => !fields.includes(key)) ||
          typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
        throw new OwnerCommitmentRequestError(400, 'invalid_request')
      }
      await options.ensureCurrent?.()
      const record = await commitments.get(id)
      if (!record || !ownerRecord(record)) throw new OwnerCommitmentRequestError(404, 'not_found')
      if (expectedVersion !== record.version || !dto(record).allowedActions.includes(action)) {
        throw new OwnerCommitmentRequestError(409, 'conflict')
      }
      await options.ensureCurrent?.()
      if (!ownerRecord(record)) throw new OwnerCommitmentRequestError(404, 'not_found')

      const at = now()
      let result: CommitmentRecord | null
      if (action === 'cancel') {
        result = await commitments.cancel(id, 'owner_cancelled', at, expectedVersion)
      } else if (action === 'retry') {
        if (!commitments.retryFailedReminder) throw new OwnerCommitmentRequestError(503, 'unavailable')
        result = await commitments.retryFailedReminder({
          id, expectedVersion, now: at, ...(requirePlatformDispatch ? { requirePlatformDispatch: true } : {}),
        })
      } else {
        if ((outcome !== 'completed' && outcome !== 'failed') || typeof evidenceSha256 !== 'string' ||
            !/^[a-f0-9]{64}$/iu.test(evidenceSha256)) throw new OwnerCommitmentRequestError(400, 'invalid_request')
        result = await commitments.reconcile({
          id, expectedVersion, actorId, source: 'manual', evidenceSha256: evidenceSha256.toLowerCase(), outcome, now: at,
        })
      }
      if (!result) throw new OwnerCommitmentRequestError(409, 'conflict')
      return dto(result)
    },
  }
}

export type OwnerCommitmentService = ReturnType<typeof createOwnerCommitmentService>
