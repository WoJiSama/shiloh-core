import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ExecutionTask } from '../../../packages/core/contracts/execution.js'
import type {
  PlatformDelegationPolicies, PlatformDelegationPolicy, PlatformExecutionContext, PlatformIdentity,
} from '../../../packages/core/contracts/platformIdentity.js'
import type { ExecutionStore } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import { authorizePlatformDelegation, createPlatformDelegationParent } from '../modules/runtime/domain/platformIdentity.js'

export interface AutomationDispatchInput {
  readonly taskId: string
  readonly ruleId: string
  readonly idleTarget?: {deviceId:string;profileId:string;sessionId:string;provider:'codex';template:'review_pending_work'}
  readonly workspaceId: string
  readonly repositoryId: string
  readonly targetRef: string
  readonly event: string
  readonly sha?: string
  readonly untrusted: boolean
  readonly policyVersion: string
  readonly deadlineMs: number
}

interface Options {
  db: DatabaseSync
  identity: PlatformIdentity
  executions: ExecutionStore
  signal: AbortSignal
  now(): number
  allowsText(text: string): boolean
  policies?: Partial<PlatformDelegationPolicies>
}

type Result = 'succeeded' | 'failed' | 'unknown' | 'pending'
const operation = 'automation.inspect'
const risk = 'L0_READ'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

function metadata(input: AutomationDispatchInput) {
  return {
    taskId: input.taskId, ruleId: input.ruleId, workspaceId: input.workspaceId,
    repositoryId: input.repositoryId, targetRef: input.targetRef, event: input.event,...input.idleTarget?{idleTarget:input.idleTarget}:{},
    sha: input.sha ?? null, untrusted: input.untrusted, policyVersion: input.policyVersion,
    deadlineMs: input.deadlineMs,
  }
}

export function automationSubject(input: AutomationDispatchInput): string {
  return 'automation:' + digest(JSON.stringify([operation, metadata(input)]))
}

/** Rebuild the isolated evidence from the originally bound delivery metadata. */
export function automationInspectionReport(input: AutomationDispatchInput) {
  return {
    version: 1,
    operation,
    subject: automationSubject(input),
    metadata: metadata(input),
    revision: input.sha === undefined ? 'unspecified' : 'reported',
    acceptance: 'not_evaluated',
  } as const
}

export function createAutomationDispatcher(options: Options) {
  const { db, executions, signal, now, allowsText } = options
  const identity = Object.freeze({ ...options.identity })
  const { tenantId, ownerUserId, agentId, principalId } = identity
  const scope = { tenantId, ownerUserId }
  const revoked = db.prepare(`SELECT 1 FROM memory_redactions
    WHERE agent_id=? AND subject_id IN (?,?) AND disabled=1 AND scope_key=''`)
  const spend = db.prepare(`UPDATE execution_tasks SET remaining_budget=0
    WHERE tenant_id=? AND owner_user_id=? AND task_id=? AND remaining_budget=1`)

  function matches(task: ExecutionTask, input: AutomationDispatchInput) {
    return task.subject === automationSubject(input) && task.workspaceId === input.workspaceId &&
      task.policyVersion === input.policyVersion && task.deadlineMs === input.deadlineMs &&
      task.parentTaskId === null && task.parentExecutionId === null && task.commitmentId === null &&
      task.budgetUnits === 1 && task.maxAttempts === 1 &&
      task.agentId === agentId && task.deviceId === identity.deviceId && task.principalId === principalId
  }

  function authorize(task: ExecutionTask, input: AutomationDispatchInput, executionId: string) {
    const sensitivity = input.untrusted ? 'no_export' : 'ordinary'
    const policy: PlatformDelegationPolicy = {
      operations: [operation], risks: [risk], data: { execute: ['ordinary'], read: [sensitivity] },
    }
    const root: PlatformExecutionContext = {
      identity, trustDomain: input.untrusted ? 'public' : 'owner', taskId: 'owner-' + task.taskId,
      executionId: 'origin-' + executionId, sessionId: task.taskId, profileId: operation,
      workspaceId: task.workspaceId, correlationId: task.correlationId,
    }
    const limits = { deadlineMs: task.deadlineMs, budgetUnits: 1, signal }
    const decision = authorizePlatformDelegation({
      ...limits, parent: createPlatformDelegationParent(root, limits, policy),
      context: { ...root, taskId: task.taskId, executionId,
        parentTaskId: root.taskId, parentExecutionId: root.executionId },
      policies: { owner: policy, initiatingAgent: policy, receivingAgent: policy, task: policy,
        device: policy, trustDomain: policy, ...options.policies },
      operation, risk,
      dataAccess: [{ dimension: 'execute', sensitivity: 'ordinary' }, { dimension: 'read', sensitivity }],
    })
    if (!decision.allowed) throw new Error('automation delegation denied')
  }

  // ensureCurrent is supplied by the host and must confirm the rule's current approval.
  function execute(request: AutomationDispatchInput, ensureCurrent: () => void): Result {
    const input = Object.freeze({ ...request })
    const lookup = { ...scope, taskId: input.taskId }
    const approvalId = 'inspect-approval-' + digest(input.taskId)
    const executionId = 'inspect-execution-' + digest(input.taskId)
    const binding = { ...scope, executionId }
    let queued = false
    let started = false
    try {
      const task = executions.getTask(lookup)
      if (!task || !matches(task, input)) return 'failed'
      const previous = executions.getExecution(binding)
      if (previous && (previous.taskId !== task.taskId || previous.approvalId !== approvalId || previous.attempt !== 1)) return 'failed'
      if (previous?.status === 'failed' || previous?.status === 'unknown') return previous.status
      if (previous?.status === 'succeeded') {
        const evidence = digest(JSON.stringify(automationInspectionReport(input)))
        return executions.listReceipts(binding).some(receipt => receipt.source === 'device' &&
          receipt.status === 'succeeded' && receipt.evidenceSha256 === evidence) ? 'succeeded' : 'unknown'
      }
      if (previous?.status === 'running') return 'pending'
      if (previous?.status === 'cancelled') return 'failed'

      const guard = (remainingBudget: number) => {
        ensureCurrent()
        if (!allowsText(JSON.stringify(metadata(input)))) throw new Error('automation metadata denied')
        const current = executions.getTask(lookup)
        if (!current || !matches(current, input) || current.cancelledAt !== null ||
            current.remainingBudget !== remainingBudget ||
            signal.aborted || revoked.get(agentId, principalId, ownerUserId) || now() >= current.deadlineMs) {
          throw new Error('automation authority closed')
        }
        authorize(current, input, executionId)
      }

      let run = previous
      if (!run) {
        guard(1)
        const approval = executions.getApproval({ ...scope, approvalId }) ??
          executions.requestApproval({ ...lookup, approvalId, expectedAttempt: 1, now: now() })
        if (approval.status !== 'pending' || approval.taskId !== input.taskId || approval.attempt !== 1) return 'failed'
        guard(1)
        run = executions.approveAndDispatch({ ...binding, approvalId, leaseExpiresAt: task.deadlineMs, now: now() }, () => {
          if (!spend.run(tenantId, ownerUserId, task.taskId).changes) throw new Error('automation budget exhausted')
        })
      }
      if (run.taskId !== task.taskId || run.approvalId !== approvalId || run.attempt !== 1) return 'failed'
      queued = true
      guard(0)
      const lease = { ...binding, deviceId: run.deviceId, leaseGeneration: run.leaseGeneration }
      if (executions.startExecution({ ...lease, now: now() }) !== 'started') return 'pending'
      started = true
      guard(0)
      const report = JSON.stringify(automationInspectionReport(input))
      if (!allowsText(report)) throw new Error('automation evidence denied')
      guard(0)
      executions.acceptReceipt({ ...lease, now: now(), status: 'succeeded', evidenceSha256: digest(report) })
      return 'succeeded'
    } catch {
      if (queued) executions.cancelTask({ ...lookup, now: now() })
      return started ? 'unknown' : 'failed'
    }
  }

  return { execute }
}
