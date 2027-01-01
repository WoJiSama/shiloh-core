import { platformPolicy, persistRun } from './platformPolicy.js'
import { createHash } from 'node:crypto'
import type { PlatformIdentity } from '../../../packages/core/contracts/platformIdentity.js'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import type { WorkflowClaim, WorkflowCompletion, WorkflowDecision, WorkflowStep } from '../../../packages/core/contracts/workflows.js'
import type { PlatformAuthority } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { createSqlExecutionStore, ExecutionReceiptConflict, transactionExecutions, type ExecutionHooks, type HostFence } from '../../../packages/core/storage-sql/execution/infrastructure/execution.js'
import type { AccountRepository } from '../../../packages/core/storage-sql/accounts/infrastructure/accounts.js'
import { WorkflowEngine, WorkflowError } from '../../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'

export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export async function platformDispatch(db: SqlDatabase, auth: PlatformAuthority, identity: PlatformIdentity,
  lease: HostFence, budgets: AccountRepository, units: number) {
  const budgetId = 'workflow-units'
  const owner = auth.scope
  await budgets.configureBudget(owner, budgetId, units)
  const checkScope=(scope:DataScope)=>{
    if (scope.tenantId!==owner.tenantId || scope.ownerUserId!==owner.ownerUserId || scope.actorUserId!==owner.actorUserId)
      throw new Error('Execution partition mismatch')
  }
  const hooks: ExecutionHooks = {
    async budget(tx, run, event, amount, nowMs) {
      if (!amount) return
      const reservationId = run.executionId
      if (event === 'reserve') await budgets.reserveTx(tx, owner, {
        reservationId, budgetId, amount, nowMs, accountId: run.deviceId, model: run.policyVersion,
      })
      else if (event === 'dispatch') {
        if (!await budgets.dispatchTx(tx, owner, reservationId)) throw new Error('Reservation no longer current')
      } else await budgets.settleTx(tx, owner, reservationId, event === 'refund' ?
        { kind: 'refunded', proof: 'not_billed', nowMs } : event === 'freeze' ?
        { kind: 'unknown', nowMs } : { kind: 'settled', amount, nowMs })
    },
  }
  const executions = createSqlExecutionStore(db, hooks)
  await executions.recover({ ...owner, hostLease: lease, now: Date.now() })
  async function claimTx(tx: SqlExecutor, scope: DataScope, claim: WorkflowClaim, now: number) {
    const store = transactionExecutions(tx, hooks)
    const { node, runId, stepId, leaseId: executionId, leaseUntilMs } = claim
    const target = node.target, deviceId = target?.deviceId ?? identity.deviceId
    const workspaceId = target?.workspaceId ?? identity.agentId
    const physical = claim.workspace ? [deviceId,claim.workspace.projectId,runId,claim.workspace.childId,claim.workspace.repositoryId] : [deviceId,workspaceId]
    const resource = digest(JSON.stringify(physical))
    checkScope(scope)
    const binding = { ...owner, now }
    const budgetUnits = node.cost ?? 1
    const subject = digest(JSON.stringify({ runId, stepId, node, blackboard: claim.blackboard }))
    await store.createTask({ ...identity, ...binding, principalId:scope.actorUserId, deviceId, taskId:stepId, workspaceId,
      correlationId:runId, policyVersion:target?.tool ?? 'agent', subject, maxAttempts:1, deadlineMs:leaseUntilMs, budgetUnits })
    await store.requestApproval({ ...binding, taskId:stepId, approvalId:stepId, expectedAttempt:1 })
    const exec = await store.approveAndDispatch({ ...binding, executionId, approvalId:stepId, hostLease:lease,
      leaseExpiresAt:leaseUntilMs, budgetUnits, dispatchPayload:{ runId, stepId, subject, workflowBriefing:'pending' },
      ...(target?.permission === 'worktree' ? { writeLocks:{ worktree:resource, refs:digest(JSON.stringify(['ref',...physical])),
        session:digest(JSON.stringify([deviceId,target.tool,workspaceId,claim.sessionRef ?? [runId,claim.laneId,claim.childId]])) } } : {}),
    })
    // All intent, approval and reservation state is durable before any external invocation.
    await store.startExecution({ ...binding, executionId, deviceId, leaseGeneration:exec.leaseGeneration, hostLease:lease })
  }
  async function completeTx(tx: SqlExecutor, scope: DataScope, claim: WorkflowClaim, result: WorkflowCompletion, now: number) {
    checkScope(scope)
    return transactionExecutions(tx, hooks).completeWorkflow({ ...owner, now, executionId: claim.leaseId,
      runId: claim.runId, stepId: claim.stepId, leaseUntilMs: claim.leaseUntilMs,
      status: result.status === 'unknown' ? 'unknown' : result.status === 'success' ? 'succeeded' : 'failed',
      planRejected: result.output?.errors?.[0] === 'workflow_plan_rejected',
      ...(result.notStarted ? { notStarted: true } : {}), evidenceSha256: digest(JSON.stringify(result)) })
  }
  const executionsIn = (tx: SqlExecutor) => transactionExecutions(tx, hooks)
  async function reconcileTx(tx: SqlExecutor, scope: DataScope, runId: string, step: WorkflowStep, decision: WorkflowDecision, now: number) {
    checkScope(scope)
    if (!step.leaseId || step.id !== decision.stepId) throw new WorkflowError('conflict')
    try {
      await executionsIn(tx).reconcile({ ...owner, executionId: step.leaseId, now, source: 'manual',
        ...(decision.action === 'mark_not_executed'
          ? { status: 'failed' as const, notExecuted: true as const }
          : decision.action === 'settle_executed_failure' ? { status: 'failed' as const, executedFailure: true as const }
          : { status: 'succeeded' as const, requireLateSuccess: true as const }),
        verifiedBy: scope.actorUserId, evidenceSha256: digest(JSON.stringify([scope.actorUserId, runId, decision])) })
    } catch (error) {
      if (error instanceof ExecutionReceiptConflict) throw new WorkflowError('conflict', error.message)
      throw error
    }
  }
  return { executions, executionsIn,
    engine: new WorkflowEngine(db, { authorizer: auth, policy: platformPolicy(db, auth).read, persistRun,
      onClaimTx: claimTx, onCompleteTx: completeTx, onReconcileTx: reconcileTx }) }
}

export class WorkflowLive {
  private readonly watchers = new Set<(key: string, text: string) => void>()
  private readonly epoch = crypto.randomUUID()
  constructor(private allows: (text: string) => boolean, private readonly partition = '') {}
  publish(runId: string, nodeId: string, text: string) {
    if (!text || Buffer.byteLength(text) > 4096 || !this.allows(text) ||
      /(?:bearer\s+|sk-[\w-]{8,}|eyJ[\w.-]{12,}|(?:token|password|api[_ -]?key|secret)\s*[:=]|[\x00-\x08\x0b-\x1f])/iu.test(text)) return
    for (const fn of this.watchers) fn(this.partition + runId + '\0' + nodeId, text)
  }
  async *stream(runId: string, nodeId: string, signal: AbortSignal) {
    if (this.watchers.size >= 32) throw new Error('Too many watchers')
    const key = this.partition + runId + '\0' + nodeId
    const pending: { data:{ epoch:string; seq:number; text:string } }[] = []
    let seq = 0, wake: (() => void) | undefined
    const accept = (source:string,text:string) => {
      if (source !== key) return
      if (pending.length === 32) pending.shift()
      pending.push({ data:{ epoch:this.epoch, seq:++seq, text } })
      wake?.()
    }
    const stop = () => wake?.()
    this.watchers.add(accept)
    signal.addEventListener('abort', stop, {once:true})
    try {
      while (!signal.aborted) {
        if (!pending.length) await new Promise<void>(resolve => { wake = resolve })
        wake = undefined
        if (pending.length && !signal.aborted) yield pending.shift()!
      }
    } finally {
      pending.length = 0
      this.watchers.delete(accept)
      signal.removeEventListener('abort', stop)
    }
  }
}
