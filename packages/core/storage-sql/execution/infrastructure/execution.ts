import { isDeepStrictEqual } from 'node:util'
import type {
  ExecutionApproval, ExecutionLease, ExecutionReceipt, ExecutionReceiptInput, ExecutionRecord,
  ExecutionScope, ExecutionStatus, ExecutionTask, ExecutionTaskInput, ReconcileExecutionInput,
} from '../../../contracts/execution.js'
import type { DataScope, SqlDatabase, SqlExecutor, SqlValue, TableSpec } from '../../../contracts/persistence.js'
import { hostTables, id, int, requireHost, scoped, seed, type HostFence } from './platformHost.js'
export { createSqlPlatformHostStore, type HostFence, type HostLease } from './platformHost.js'

export const executionTables: readonly TableSpec[] = [
  ...hostTables,
  { name: 'sql_exec_scope', key: ['scope_slot'], fields: { scope_slot: 'id' } },
  { name: 'sql_exec_tasks', key: ['task_id'], fields: {
    task_id: 'id', parent_task_id: 'id', task_json: 'text', remaining_budget: 'int', cancelled_at: 'int',
  }, indexes: [['parent_task_id']] },
  { name: 'sql_exec_approvals', key: ['approval_id'], fields: {
    approval_id: 'id', task_id: 'id', attempt_no: 'int', approval_state: 'id', requested_at: 'int', decided_at: 'int',
  }, indexes: [['task_id', 'attempt_no']] },
  { name: 'sql_exec_runs', key: ['execution_id'], fields: {
    execution_id: 'id', task_id: 'id', approval_id: 'id', attempt_no: 'int', lease_generation: 'int',
    artifact_id: 'id', execution_state: 'id', queued_at: 'int', started_at: 'int', finished_at: 'int', budget_units: 'int',
  }, indexes: [['task_id', 'attempt_no']] },
  { name: 'sql_exec_leases', key: ['execution_id', 'lease_generation'], fields: {
    execution_id: 'id', lease_generation: 'int', device_id: 'id', expires_at: 'int', revoked_at: 'int',
    host_id: 'id', host_generation: 'int',
  }, indexes: [['device_id'], ['expires_at']] },
  { name: 'sql_exec_write_locks', key: ['lock_domain', 'resource_id'], fields: {
    lock_domain: 'id', resource_id: 'id', execution_id: 'id',
  }, indexes: [['execution_id']] },
  { name: 'sql_exec_dispatch', key: ['execution_id'], fields: {
    execution_id: 'id', payload_json: 'text', dispatch_state: 'id',
  }, indexes: [['dispatch_state']] },
  { name: 'sql_exec_receipts', key: ['execution_id', 'receipt_kind'], fields: {
    execution_id: 'id', receipt_kind: 'id', device_id: 'id', lease_generation: 'int', receipt_state: 'id',
    evidence_sha256: 'id', artifact_id: 'id', receipt_source: 'id', verified_by: 'id', received_at: 'int',
  } },
]

const key = 'tenant_id=? AND owner_user_id=?'
const absent = -1
const optionalTime = (value: number) => Number(value) === absent ? null : int(Number(value))
const optionalId = (value: string | null | undefined) => value == null ? '' : id(value)
type TaskLookup = ExecutionScope & { taskId: string }
type RunLookup = ExecutionScope & { executionId: string }
type Clock = DataScope & { now: number }
type Binding = RunLookup & Clock & Pick<ExecutionLease, 'deviceId' | 'leaseGeneration'>
type HostClock = Clock & { hostLease?: HostFence }
export type ExecutionWriteLocks = Readonly<Record<'session' | 'worktree' | 'refs', string>>
export type ExecutionBudgetEvent = 'reserve' | 'dispatch' | 'settle' | 'refund' | 'freeze'
type WorkflowBriefingPhase = 'plan' | 'execute' | 'run'
export class ExecutionReceiptConflict extends Error {}
export interface ExecutionHooks {
  /** DB-only callbacks. All changes roll back when either callback rejects. */
  readonly budget?: (tx: SqlExecutor, run: ExecutionRecord, event: ExecutionBudgetEvent, units: number, nowMs: number) => Promise<void>
  readonly evidence?: (tx: SqlExecutor, receipt: ExecutionReceipt) => Promise<void>
}
interface TaskRow { task_json: string; remaining_budget: number; cancelled_at: number }
interface ApprovalRow { approval_id: string; task_id: string; attempt_no: number; approval_state: ExecutionApproval['status']; requested_at: number; decided_at: number }
interface RunRow {
  actor_user_id: string
  execution_id: string; task_id: string; approval_id: string; attempt_no: number; lease_generation: number
  artifact_id: string; execution_state: ExecutionStatus; queued_at: number; started_at: number; finished_at: number; budget_units: number
}
interface LeaseRow {
  execution_id: string; lease_generation: number; device_id: string; expires_at: number; revoked_at: number
  host_id: string; host_generation: number
}
interface ReceiptRow {
  execution_id: string; device_id: string; lease_generation: number; receipt_state: ExecutionReceipt['status']
  evidence_sha256: string; artifact_id: string; receipt_source: ExecutionReceipt['source']; verified_by: string; received_at: number
}

function readTask(row: TaskRow): ExecutionTask {
  return { ...JSON.parse(row.task_json), remainingBudget: int(Number(row.remaining_budget)), cancelledAt: optionalTime(row.cancelled_at) }
}
function runRecord(task: ExecutionTask, row: RunRow): ExecutionRecord {
  const { remainingBudget, cancelledAt, createdAt, maxAttempts, budgetUnits, ...authority } = task
  return { ...authority, executionId: row.execution_id, approvalId: row.approval_id, attempt: Number(row.attempt_no),
    leaseGeneration: Number(row.lease_generation), artifactId: row.artifact_id || null, status: row.execution_state,
    queuedAt: Number(row.queued_at), startedAt: optionalTime(row.started_at), finishedAt: optionalTime(row.finished_at) }
}
function receiptRecord(scope: ExecutionScope, row: ReceiptRow): ExecutionReceipt {
  return { tenantId: scope.tenantId, ownerUserId: scope.ownerUserId,
    executionId: row.execution_id, deviceId: row.device_id, leaseGeneration: Number(row.lease_generation),
    status: row.receipt_state, evidenceSha256: row.evidence_sha256, artifactId: row.artifact_id || null,
    source: row.receipt_source, verifiedBy: row.verified_by || null, receivedAt: Number(row.received_at) }
}
function insert(tx: SqlExecutor, scope: DataScope, table: string, values: Record<string, SqlValue>) {
  const columns = Object.keys(values)
  return tx.execute('INSERT INTO ' + table + ' (tenant_id,owner_user_id,actor_user_id,' + columns.join(',') +
    ') VALUES (' + columns.map(() => '?').concat('?', '?', '?').join(',') + ')',
  [...scoped(scope), id(scope.actorUserId), ...Object.values(values)])
}

export function createSqlExecutionStore(db: SqlDatabase, defaults: ExecutionHooks = {}) {
  function write<T>(scope: Clock, operation: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    int(scope.now)
    return db.transaction(async tx => {
      // One owner's state transitions (including ancestor checks) are serialized across hosts.
      const scopeKeys = scoped(scope)
      await seed(tx, 'sql_exec_scope', ['tenant_id', 'owner_user_id', 'actor_user_id', 'scope_slot'],
        ['tenant_id', 'owner_user_id', 'scope_slot'], [...scopeKeys, id(scope.actorUserId), 'execution'])
      await tx.one('SELECT scope_slot FROM sql_exec_scope WHERE ' + key + ' AND scope_slot=?' + tx.forUpdate,
        [...scopeKeys, 'execution'])
      return operation(tx)
    })
  }

  async function getTask(input: TaskLookup, tx: SqlExecutor = db) {
    const row = await tx.one<TaskRow>('SELECT * FROM sql_exec_tasks WHERE ' + key + ' AND task_id=?',
      [...scoped(input), id(input.taskId)])
    return row ? readTask(row) : null
  }

  async function getApproval(input: ExecutionScope & { approvalId: string }, tx: SqlExecutor = db): Promise<ExecutionApproval | null> {
    const row = await tx.one<ApprovalRow>('SELECT * FROM sql_exec_approvals WHERE ' + key + ' AND approval_id=?',
      [...scoped(input), id(input.approvalId)])
    return row ? { tenantId: input.tenantId, ownerUserId: input.ownerUserId, approvalId: row.approval_id, taskId: row.task_id,
      attempt: Number(row.attempt_no), status: row.approval_state, requestedAt: Number(row.requested_at),
      decidedAt: optionalTime(row.decided_at) } : null
  }

  function readRun(input: RunLookup, tx: SqlExecutor) {
    return tx.one<RunRow>('SELECT * FROM sql_exec_runs WHERE ' + key + ' AND execution_id=?',
      [...scoped(input), id(input.executionId)])
  }

  async function getExecution(input: RunLookup, tx?: SqlExecutor): Promise<ExecutionRecord | null> {
    if (!tx) return db.transaction(conn => getExecution(input, conn), { mode: 'read' })
    const row = await readRun(input, tx)
    if (!row) return null
    const task = await getTask({ ...input, taskId: row.task_id }, tx)
    if (!task) throw new Error('Execution task authority missing')
    return runRecord(task, row)
  }

  function readLease(input: RunLookup & { leaseGeneration: number }, tx: SqlExecutor) {
    return tx.one<LeaseRow>('SELECT * FROM sql_exec_leases WHERE ' + key + ' AND execution_id=? AND lease_generation=?',
      [...scoped(input), id(input.executionId), int(input.leaseGeneration, 1)])
  }

  async function getLease(input: RunLookup & { leaseGeneration: number }): Promise<ExecutionLease | null> {
    const row = await readLease(input, db)
    return row ? { tenantId: input.tenantId, ownerUserId: input.ownerUserId, deviceId: row.device_id,
      executionId: row.execution_id, leaseGeneration: Number(row.lease_generation),
      expiresAt: Number(row.expires_at), revokedAt: optionalTime(row.revoked_at) } : null
  }

  async function liveLease(tx: SqlExecutor, input: Omit<Binding, 'actorUserId'>): Promise<LeaseRow> {
    const row = await readLease(input, tx)
    if (!row || row.device_id !== input.deviceId || Number(row.revoked_at) !== absent || Number(row.expires_at) <= input.now) {
      throw new Error('Execution lease expired, revoked, or bound to a different device')
    }
    return row
  }

  async function taskDeadline(tx: SqlExecutor, task: ExecutionTask, now: number): Promise<number> {
    let current = task
    let deadline = task.deadlineMs
    for (;;) {
      if (current.cancelledAt !== null || current.deadlineMs <= now) throw new Error('Execution task authority closed')
      if (current.parentTaskId === null) return deadline
      const parent = await getTask({ ...current, taskId: current.parentTaskId }, tx)
      const run = current.parentExecutionId && await getExecution({ ...current, executionId: current.parentExecutionId }, tx)
      if (!parent || !run || run.taskId !== parent.taskId || run.status !== 'running' ||
          parent.principalId !== current.principalId || parent.workspaceId !== current.workspaceId ||
          parent.correlationId !== current.correlationId || parent.policyVersion !== current.policyVersion ||
          parent.commitmentId !== current.commitmentId || current.deadlineMs > parent.deadlineMs) {
        throw new Error('Matching live parent execution required')
      }
      deadline = Math.min(deadline, Number((await liveLease(tx, { ...run, now })).expires_at))
      current = parent
    }
  }

  async function checkAttempt(tx: SqlExecutor, task: ExecutionTask, attempt: number) {
    const prior = await tx.one<RunRow>('SELECT * FROM sql_exec_runs WHERE ' + key +
      ' AND task_id=? ORDER BY attempt_no DESC LIMIT 1', [...scoped(task), task.taskId])
    if (attempt !== Number(prior?.attempt_no ?? 0) + 1 || attempt > task.maxAttempts ||
        (prior && prior.execution_state !== 'failed')) throw new Error('Execution attempt requires confirmed failure within attempt budget')
    return int(Number(prior?.lease_generation ?? 0) + 1, 1)
  }

  async function consume(tx: SqlExecutor, input: DataScope, taskId: string, units: number) {
    if (!units) return
    const changed = await tx.execute('UPDATE sql_exec_tasks SET remaining_budget=remaining_budget-? WHERE ' +
      key + ' AND task_id=? AND remaining_budget>=?', [units, ...scoped(input), taskId, units])
    if (changed !== 1) throw new Error('Execution task budget exceeded')
  }

  function createTask(input: ExecutionTaskInput & DataScope, attach?: (tx: SqlExecutor, task: ExecutionTask) => Promise<void>) {
    return write(input, async tx => {
      const task: ExecutionTask = {
        tenantId: id(input.tenantId), ownerUserId: id(input.ownerUserId), taskId: id(input.taskId),
        parentTaskId: input.parentTaskId === undefined ? null : id(input.parentTaskId),
        parentExecutionId: input.parentExecutionId === undefined ? null : id(input.parentExecutionId),
        commitmentId: input.commitmentId === undefined ? null : id(input.commitmentId),
        agentId: id(input.agentId), principalId: id(input.principalId), deviceId: id(input.deviceId),
        subject: input.subject, workspaceId: id(input.workspaceId), correlationId: id(input.correlationId),
        policyVersion: id(input.policyVersion), deadlineMs: int(input.deadlineMs, input.now + 1),
        budgetUnits: int(input.budgetUnits), remainingBudget: input.budgetUnits, maxAttempts: int(input.maxAttempts, 1),
        cancelledAt: null, createdAt: input.now,
      }
      if (typeof task.subject !== 'string' || !task.subject.trim() || task.subject.includes('\0') ||
          (task.parentTaskId === null) !== (task.parentExecutionId === null) || task.parentTaskId === task.taskId) {
        throw new Error('Invalid execution task authority')
      }
      await taskDeadline(tx, task, input.now)
      if (task.parentTaskId !== null) await consume(tx, input, task.parentTaskId, int(task.budgetUnits, 1))
      await insert(tx, input, 'sql_exec_tasks', { task_id: task.taskId, parent_task_id: task.parentTaskId ?? '',
        task_json: JSON.stringify(task), remaining_budget: task.remainingBudget, cancelled_at: absent })
      await attach?.(tx, task)
      return task
    })
  }

  function requestApproval(input: TaskLookup & Clock & { approvalId: string; expectedAttempt: number }) {
    return write(input, async tx => {
      const task = await getTask(input, tx)
      if (!task) throw new Error('Execution task missing')
      await taskDeadline(tx, task, input.now)
      const attempt = int(input.expectedAttempt, 1)
      await checkAttempt(tx, task, attempt)
      if (await tx.one('SELECT approval_id FROM sql_exec_approvals WHERE ' + key +
          " AND task_id=? AND attempt_no=? AND approval_state IN ('pending','approved')",
      [...scoped(input), task.taskId, attempt])) throw new Error('Execution attempt already has an approval')
      await insert(tx, input, 'sql_exec_approvals', { approval_id: id(input.approvalId), task_id: task.taskId,
        attempt_no: attempt, approval_state: 'pending', requested_at: input.now, decided_at: absent })
      return (await getApproval(input, tx))!
    })
  }

  function approveAndDispatch(input: RunLookup & HostClock & {
    approvalId: string; leaseExpiresAt: number; dispatchPayload: unknown; writeLocks?: ExecutionWriteLocks; budgetUnits?: number
  }, hooks: ExecutionHooks = defaults) {
    return write(input, async tx => {
      if (input.hostLease) await requireHost(tx, input, input.hostLease, input.now)
      const approval = await getApproval(input, tx)
      const task = approval && await getTask(approval, tx)
      if (!approval || !task || approval.status !== 'pending') throw new Error('Pending execution approval required')
      const now = int(input.now, approval.requestedAt)
      const expiresAt = int(input.leaseExpiresAt, now + 1)
      if (expiresAt > await taskDeadline(tx, task, now)) throw new Error('Execution lease exceeds authority deadline')
      const generation = await checkAttempt(tx, task, approval.attempt)
      const executionId = id(input.executionId)
      const payload = JSON.stringify(input.dispatchPayload)
      if (payload === undefined || Buffer.byteLength(payload) > 64 * 1024) throw new Error('Invalid execution dispatch payload')
      const updated = await tx.execute("UPDATE sql_exec_approvals SET approval_state='approved',decided_at=?,actor_user_id=? WHERE " +
        key + " AND approval_id=? AND approval_state='pending'", [now, input.actorUserId, ...scoped(input), approval.approvalId])
      if (updated !== 1) throw new Error('Execution approval already decided')
      const units = int(input.budgetUnits ?? 0)
      await consume(tx, input, task.taskId, units)
      if (input.writeLocks) {
        for (const domain of ['session', 'worktree', 'refs'] as const) {
          await insert(tx, input, 'sql_exec_write_locks', {
            lock_domain: domain, resource_id: id(input.writeLocks[domain]), execution_id: executionId,
          })
        }
      }
      await insert(tx, input, 'sql_exec_runs', { execution_id: executionId, task_id: task.taskId,
        approval_id: approval.approvalId, attempt_no: approval.attempt, lease_generation: generation, execution_state: 'queued',
        artifact_id: '', queued_at: now, started_at: absent, finished_at: absent, budget_units: units })
      await insert(tx, input, 'sql_exec_leases', { execution_id: executionId, device_id: task.deviceId,
        lease_generation: generation, expires_at: expiresAt, revoked_at: absent,
        host_id: input.hostLease?.hostId ?? '', host_generation: input.hostLease?.generation ?? 0 })
      await insert(tx, input, 'sql_exec_dispatch', { execution_id: executionId, payload_json: payload, dispatch_state: 'ready' })
      const run = (await getExecution(input, tx))!
      await (hooks.budget ?? defaults.budget)?.(tx, run, 'reserve', units, input.now)
      return run
    })
  }

  function startExecution(input: Binding & HostClock & { dispatchPayload?: unknown }, hooks: ExecutionHooks = defaults) {
    return write(input, async tx => {
      const lease = await liveLease(tx, input)
      if (lease.host_id !== (input.hostLease?.hostId ?? '') || Number(lease.host_generation) !== (input.hostLease?.generation ?? 0)) {
        throw new Error('Execution belongs to a different host lease')
      }
      if (input.hostLease) await requireHost(tx, input, input.hostLease, input.now)
      const row = await readRun(input, tx)
      if (!row) throw new Error('Execution missing')
      if (row.execution_state === 'running') return 'duplicate' as const
      if (row.execution_state !== 'queued') throw new Error('Execution is not queued')
      const run = (await getExecution(input, tx))!
      await taskDeadline(tx, (await getTask(run, tx))!, int(input.now, run.queuedAt))
      if (input.dispatchPayload !== undefined) {
        const intent = await tx.one<{ payload_json: string }>('SELECT payload_json FROM sql_exec_dispatch WHERE ' +
          key + ' AND execution_id=?', [...scoped(input), input.executionId])
        if (!intent || !isDeepStrictEqual(JSON.parse(intent.payload_json), input.dispatchPayload)) {
          throw new Error('Execution frame does not match committed dispatch intent')
        }
      }
      const changed = await tx.execute("UPDATE sql_exec_dispatch SET dispatch_state='started' WHERE " +
        key + " AND execution_id=? AND dispatch_state='ready'", [...scoped(input), input.executionId])
      if (changed !== 1) throw new Error('Committed dispatch intent required')
      await tx.execute("UPDATE sql_exec_runs SET execution_state='running',started_at=? WHERE " +
        key + " AND execution_id=? AND execution_state='queued'", [input.now, ...scoped(input), input.executionId])
      await (hooks.budget ?? defaults.budget)?.(tx, { ...run, status: 'running', startedAt: input.now }, 'dispatch', Number(row.budget_units), input.now)
      return 'started' as const
    })
  }

  async function settle(tx: SqlExecutor, input: Clock, row: RunRow, outcome: ExecutionStatus, artifactId: string,
    hooks: ExecutionHooks, notExecuted = false) {
    const executionId = row.execution_id
    const bindings = [...scoped(input), executionId]
    await tx.execute('UPDATE sql_exec_runs SET execution_state=?, finished_at=?, artifact_id=? WHERE ' +
      key + ' AND execution_id=? AND execution_state=?', [outcome, input.now, artifactId, ...bindings, row.execution_state])
    await tx.execute('UPDATE sql_exec_leases SET revoked_at=? WHERE ' + key + ' AND execution_id=? AND revoked_at=?',
      [input.now, ...bindings, absent])
    await tx.execute('UPDATE sql_exec_dispatch SET dispatch_state=? WHERE ' + key + ' AND execution_id=?',
      [outcome === 'unknown' ? 'frozen' : 'closed', ...bindings])
    if (outcome !== 'unknown') await tx.execute('DELETE FROM sql_exec_write_locks WHERE ' + key + ' AND execution_id=?', bindings)
    const units = Number(row.budget_units)
    const event = notExecuted || outcome === 'cancelled' ? 'refund' : outcome === 'unknown' ? 'freeze' : 'settle'
    if (event === 'refund' && units) await tx.execute('UPDATE sql_exec_tasks SET remaining_budget=remaining_budget+? WHERE ' +
      key + ' AND task_id=?', [units, ...scoped(input), row.task_id])
    await (hooks.budget ?? defaults.budget)?.(tx, (await getExecution({ ...input, executionId }, tx))!, event, units, input.now)
  }

  async function appendReceipt(tx: SqlExecutor, input: Clock & ExecutionReceiptInput,
    source: ExecutionReceipt['source'], verifiedBy: string, hooks: ExecutionHooks,
    kind = source === 'device' ? 'device' : 'reconcile') {
    if (!/^[a-f0-9]{64}$/.test(input.evidenceSha256)) throw new Error('Invalid evidence digest')
    const row: ReceiptRow = { execution_id: input.executionId, device_id: input.deviceId, lease_generation: input.leaseGeneration,
      receipt_state: input.status, evidence_sha256: input.evidenceSha256, artifact_id: optionalId(input.artifactId),
      receipt_source: source, verified_by: verifiedBy, received_at: input.now }
    await (hooks.evidence ?? defaults.evidence)?.(tx, receiptRecord(input, row))
    await insert(tx, input, 'sql_exec_receipts', { ...row, receipt_kind: kind })
  }

  /** Record the release before returning the briefing to the device. */
  function releaseWorkflowBriefing(input: Binding & { phase: WorkflowBriefingPhase }) {
    return write(input, async tx => {
      await liveLease(tx, input)
      const run = await readRun(input, tx)
      const intent = await getDispatchIntent(input, tx)
      if (!run || run.execution_state !== 'running' || Number(run.lease_generation) !== input.leaseGeneration ||
          run.actor_user_id !== input.actorUserId || intent?.state !== 'started' ||
          !isDispatchObject(intent.payload) ||
          (intent.payload.workflowBriefing !== undefined && intent.payload.workflowBriefing !== 'pending')) {
        throw new Error('Workflow briefing release is unavailable')
      }
      await tx.execute('UPDATE sql_exec_dispatch SET payload_json=? WHERE ' + key + ' AND execution_id=?',
        [JSON.stringify({ ...intent.payload, workflowBriefing: input.phase }), ...scoped(input), input.executionId])
    })
  }

  function isDispatchObject(payload: unknown): payload is Record<string, unknown> {
    return !!payload && typeof payload === 'object' && !Array.isArray(payload)
  }

  // The reason and receipt must commit together, including when no live step
  // remains to hold the failure. Never write the rejected plan into the intent.
  async function recordPlanRejection(tx: SqlExecutor, input: RunLookup & { status: string }, payload: unknown) {
    if (input.status !== 'failed' || !isDispatchObject(payload) || payload.workflowBriefing !== 'plan') {
      throw new ExecutionReceiptConflict('Rejected plan has no matching briefing release')
    }
    await tx.execute('UPDATE sql_exec_dispatch SET payload_json=? WHERE ' + key + ' AND execution_id=?',
      [JSON.stringify({ ...payload, rejectionReason: 'workflow_plan_rejected' }), ...scoped(input), input.executionId])
  }

  /** Archive a detached workflow receipt without changing execution state, locks or billing. */
  function archiveWorkflowReceipt(input: ExecutionReceiptInput & DataScope & { hasPlan: boolean; planRejected?: boolean }) {
    return write(input, async tx => {
      const row = await readRun(input, tx)
      const lease = await readLease(input, tx)
      const intent = await getDispatchIntent(input, tx)
      const task = row && await getTask({ ...input, taskId: row.task_id }, tx)
      if (!row || !task || optionalTime(row.started_at) === null || Number(row.lease_generation) !== input.leaseGeneration ||
          row.actor_user_id !== input.actorUserId || task.deviceId !== input.deviceId ||
          lease?.device_id !== input.deviceId || !intent || intent.state === 'ready' ||
          !isDispatchObject(intent.payload) || !['succeeded', 'failed', 'unknown'].includes(input.status)) {
        throw new Error('Workflow receipt binding mismatch')
      }
      const { workflowBriefing, runId, stepId, subject } = intent.payload
      // Earlier hosts committed the workflow dispatch binding without a separate briefing marker.
      const legacy = workflowBriefing === undefined && runId === task.correlationId &&
        stepId === task.taskId && subject === task.subject
      if ((!legacy && workflowBriefing !== 'plan' && workflowBriefing !== 'execute' && workflowBriefing !== 'run') ||
          (!legacy && input.status === 'succeeded' && input.hasPlan !== (workflowBriefing === 'plan'))) {
        throw new Error('Workflow receipt has no matching briefing release')
      }
      int(input.now, Number(row.started_at))
      const previous = await tx.query<ReceiptRow & { receipt_kind: string }>(
        "SELECT * FROM sql_exec_receipts WHERE " + key + " AND execution_id=? AND receipt_kind IN ('device','late_device')",
        [...scoped(input), input.executionId])
      if (previous.some(prior => prior.receipt_state === input.status && prior.evidence_sha256 === input.evidenceSha256 &&
          prior.artifact_id === (input.artifactId ?? ''))) return 'duplicate' as const
      if (previous.some(prior => prior.receipt_kind === 'late_device' || prior.receipt_state !== 'unknown')) {
        throw new ExecutionReceiptConflict('Conflicting execution receipt')
      }
      if (input.planRejected) await recordPlanRejection(tx, input, intent.payload)
      // A disconnect can produce an UNKNOWN receipt in the primary slot before archival.
      await appendReceipt(tx, input, 'device', '', defaults, 'late_device')
      return 'accepted' as const
    })
  }

  function acceptReceipt(input: ExecutionReceiptInput & DataScope, hooks: ExecutionHooks = defaults) {
    return write(input, async tx => {
      const row = await readRun(input, tx)
      const lease = await readLease(input, tx)
      if (!row || !lease || lease.device_id !== input.deviceId || Number(row.lease_generation) !== input.leaseGeneration ||
          !['succeeded', 'failed', 'unknown'].includes(input.status)) throw new Error('Execution receipt binding or outcome mismatch')
      const prior = await tx.one<ReceiptRow>('SELECT * FROM sql_exec_receipts WHERE ' + key +
        " AND execution_id=? AND receipt_kind='device'", [...scoped(input), input.executionId])
      if (prior) {
        if (prior.receipt_state === input.status && prior.evidence_sha256 === input.evidenceSha256 &&
            prior.artifact_id === (input.artifactId ?? '')) return 'duplicate' as const
        throw new Error('Conflicting execution receipt')
      }
      await liveLease(tx, input)
      if (row.execution_state !== 'running') throw new Error('Execution is not running')
      int(input.now, Number(row.started_at))
      await appendReceipt(tx, input, 'device', '', hooks)
      await settle(tx, input, row, input.status, optionalId(input.artifactId), hooks)
      return 'accepted' as const
    })
  }

  /** Internal completion only. Detached devices must prove briefing release via archiveWorkflowReceipt. */
  function completeWorkflow(input: Clock & {
    executionId: string; runId: string; stepId: string; leaseUntilMs: number
    status: ExecutionReceiptInput['status']; evidenceSha256: string; notStarted?: true; planRejected?: boolean
  }) {
    return write(input, async tx => {
      const row = await readRun(input, tx)
      if (!row || row.task_id !== input.stepId || row.actor_user_id !== input.actorUserId ||
          !['running', 'unknown'].includes(row.execution_state) || optionalTime(row.started_at) === null ||
          (input.notStarted && input.status !== 'failed')) throw new ExecutionReceiptConflict('Workflow execution mismatch')
      const task = await getTask({ ...input, taskId: row.task_id }, tx)
      const leaseGeneration = Number(row.lease_generation)
      const lease = await readLease({ ...input, leaseGeneration }, tx)
      if (!task || !lease || task.correlationId !== input.runId || task.deviceId !== lease.device_id ||
          input.leaseUntilMs !== Number(lease.expires_at)) throw new ExecutionReceiptConflict('Workflow lease mismatch')
      int(input.now, Number(row.started_at))
      if (input.planRejected) await recordPlanRejection(tx, input, (await getDispatchIntent(input, tx))?.payload)
      const receipt = { ...input, leaseGeneration, deviceId: task.deviceId }
      // A late result is evidence only. Do not release locks or authorize a successor.
      if (row.execution_state === 'unknown' || input.now >= input.leaseUntilMs || Number(lease.revoked_at) !== absent) {
        if (row.execution_state === 'running') await settle(tx, input, row, 'unknown', '', defaults)
        if (input.status !== 'unknown' && !input.notStarted) {
          const prior = await tx.one<ReceiptRow>('SELECT * FROM sql_exec_receipts WHERE ' + key +
            " AND execution_id=? AND receipt_kind='late_device'" + tx.forUpdate, [...scoped(input), input.executionId])
          if (!prior) await appendReceipt(tx, receipt, 'device', '', defaults, 'late_device')
          else if (prior.evidence_sha256 !== input.evidenceSha256 || prior.receipt_state !== input.status)
            throw new ExecutionReceiptConflict('Conflicting late completion')
        }
        return { outcome: 'expired_unknown' } as const
      }
      await appendReceipt(tx, receipt, 'device', '', defaults)
      await settle(tx, input, row, input.status, '', defaults, input.notStarted)
      return { outcome: 'settled' } as const
    })
  }

  async function lateOutcomes(scope: ExecutionScope, executionIds: readonly string[]) {
    const found = new Map<string, 'failed' | 'succeeded'>()
    for (let offset = 0; offset < executionIds.length; offset += 100) {
      const batch = executionIds.slice(offset, offset + 100)
      const rows = await db.query<{ execution_id: string; receipt_state: 'failed' | 'succeeded' }>('SELECT execution_id,receipt_state FROM sql_exec_receipts WHERE ' + key +
        " AND receipt_kind='late_device' AND receipt_state IN ('succeeded','failed') AND execution_id IN (" + batch.map(() => '?').join(',') + ')',
        [...scoped(scope), ...batch])
      for (const row of rows) found.set(row.execution_id, row.receipt_state)
    }
    return found
  }

  function reconcile(input: ReconcileExecutionInput & DataScope & { notExecuted?: true; requireLateSuccess?: true; executedFailure?: true }, hooks: ExecutionHooks = defaults) {
    return write(input, async tx => {
      const row = await readRun(input, tx)
      if (!row || row.execution_state !== 'unknown' || !['manual', 'read_only'].includes(input.source) ||
          !['succeeded', 'failed'].includes(input.status) ||
          (input.notExecuted && (input.source !== 'manual' || input.status !== 'failed'))) {
        throw new Error('Unknown execution and valid reconciliation required')
      }
      if (input.notExecuted || input.requireLateSuccess || input.executedFailure) {
        const late = await tx.one<ReceiptRow>('SELECT * FROM sql_exec_receipts WHERE ' + key +
          " AND execution_id=? AND receipt_kind='late_device'" + tx.forUpdate, [...scoped(input), input.executionId])
        const success = late?.receipt_state === 'succeeded'
        if (input.executedFailure && (input.notExecuted || input.source !== 'manual' || input.status !== 'failed' ||
            optionalTime(row.started_at) === null)) throw new ExecutionReceiptConflict('Manual confirmation of execution required')
        if ((input.notExecuted || input.executedFailure) && success) throw new ExecutionReceiptConflict('Late device receipt reports successful execution')
        if (input.notExecuted && late?.receipt_state === 'failed') throw new ExecutionReceiptConflict('Late device receipt reports failed execution')
        if (input.requireLateSuccess && (!success || input.status !== 'succeeded' || input.source !== 'manual')) {
          throw new ExecutionReceiptConflict('A successful late device receipt is required')
        }
      }
      int(input.now, Number(row.finished_at))
      const leaseGeneration = Number(row.lease_generation)
      const lease = await readLease({ ...input, leaseGeneration }, tx)
      if (!lease) throw new Error('Execution lease missing')
      await appendReceipt(tx, { ...input, deviceId: lease.device_id, leaseGeneration }, input.source, id(input.verifiedBy), hooks)
      await settle(tx, input, row, input.status, optionalId(input.artifactId), hooks, input.notExecuted)
      return (await getExecution(input, tx))!
    })
  }

  async function listTasks(input: ExecutionScope, tx: SqlExecutor = db) {
    return (await tx.query<TaskRow>('SELECT * FROM sql_exec_tasks WHERE ' + key + ' ORDER BY task_id', scoped(input)))
      .map(readTask).sort((a, b) => a.createdAt - b.createdAt)
  }

  function listExecutions(input: ExecutionScope & { deviceId?: string }) {
    return db.transaction(async tx => {
      const tasks = new Map((await listTasks(input, tx)).map(task => [task.taskId, task]))
      const rows = await tx.query<RunRow>('SELECT * FROM sql_exec_runs WHERE ' + key + ' ORDER BY queued_at,execution_id', scoped(input))
      return rows.map(row => runRecord(tasks.get(row.task_id)!, row)).filter(run => !input.deviceId || run.deviceId === input.deviceId)
    }, { mode: 'read' })
  }

  async function listReceipts(input: RunLookup) {
    const rows = await db.query<ReceiptRow>('SELECT * FROM sql_exec_receipts WHERE ' + key +
      ' AND execution_id=? ORDER BY receipt_kind', [...scoped(input), id(input.executionId)])
    return rows.map(row => receiptRecord(input, row))
  }

  /** Build the console projection in a read transaction, bounded independently of accumulated history. */
  function recentTaskCenter(input: ExecutionScope) {
    return db.transaction(async tx => {
      const runs = await tx.query<RunRow>('SELECT * FROM sql_exec_runs WHERE ' + key +
        ' ORDER BY queued_at DESC,execution_id DESC LIMIT 100', scoped(input))
      if (!runs.length) return []
      const placeholders = runs.map(() => '?').join(',')
      const tasks = await tx.query<TaskRow & { task_id: string }>('SELECT * FROM sql_exec_tasks WHERE ' + key +
        ' AND task_id IN (' + placeholders + ')', [...scoped(input), ...runs.map(row => row.task_id)])
      const receipts = await tx.query<ReceiptRow>('SELECT * FROM sql_exec_receipts WHERE ' + key +
        ' AND execution_id IN (' + placeholders + ') ORDER BY received_at,receipt_kind',
        [...scoped(input), ...runs.map(row => row.execution_id)])
      const byId = new Map(tasks.map(row => [row.task_id, readTask(row)]))
      return [...new Set(runs.map(row => row.task_id))].map(taskId => {
        const task = byId.get(taskId)
        if (!task) throw new Error('Execution history missing task')
        const attempts = runs.filter(row => row.task_id === taskId).sort((a,b) => Number(b.attempt_no)-Number(a.attempt_no))
        return { ...task, status: attempts[0]!.execution_state, runs: attempts.map(row => ({
          ...runRecord(task, row),
          receipts: receipts.filter(item => item.execution_id === row.execution_id).map(item => receiptRecord(input,item)),
        })) }
      })
    }, {mode:'read'})
  }

  async function getDispatchIntent(input: RunLookup, tx: SqlExecutor = db) {
    const row = await tx.one<{ payload_json: string; dispatch_state: 'ready' | 'started' | 'frozen' | 'closed' }>(
      'SELECT payload_json,dispatch_state FROM sql_exec_dispatch WHERE ' + key + ' AND execution_id=?',
      [...scoped(input), id(input.executionId)])
    return row ? { payload: JSON.parse(row.payload_json) as unknown, state: row.dispatch_state } : null
  }

  async function listDispatchIntents(input: ExecutionScope & { limit?: number }) {
    const rows = await db.query<{ execution_id: string; payload_json: string }>(
      'SELECT execution_id,payload_json FROM sql_exec_dispatch WHERE ' + key +
      " AND dispatch_state='ready' ORDER BY execution_id LIMIT ?", [...scoped(input), int(input.limit ?? 100, 1)])
    return rows.map(row => ({ executionId: row.execution_id, payload: JSON.parse(row.payload_json) as unknown }))
  }

  async function outstanding(tx: SqlExecutor, input: ExecutionScope) {
    return tx.query<RunRow>('SELECT * FROM sql_exec_runs WHERE ' + key +
      " AND execution_state IN ('queued','running') ORDER BY execution_id", scoped(input))
  }

  function expireLeases(input: Clock & { deviceId?: string }, hooks: ExecutionHooks = defaults) {
    return write(input, async tx => {
      let expired = 0
      for (const row of await outstanding(tx, input)) {
        const lease = await readLease({ ...input, executionId: row.execution_id, leaseGeneration: Number(row.lease_generation) }, tx)
        if (lease && (input.deviceId === undefined ? Number(lease.expires_at) <= input.now : lease.device_id === input.deviceId)) {
          await settle(tx, input, row, row.execution_state === 'running' ? 'unknown' : 'cancelled', '', hooks)
          expired++
        }
      }
      return expired
    })
  }

  function recover(input: HostClock, hooks: ExecutionHooks = defaults) {
    return write(input, async tx => {
      if (input.hostLease) await requireHost(tx, input, input.hostLease, input.now)
      let recovered = 0
      for (const row of await outstanding(tx, input)) {
        const lease = await readLease({ ...input, executionId: row.execution_id, leaseGeneration: Number(row.lease_generation) }, tx)
        if (!lease || lease.host_id !== (input.hostLease?.hostId ?? '') ||
            (input.hostLease && Number(lease.host_generation) >= input.hostLease.generation)) continue
        // A ready intent could not have left the server. A started intent may have been delivered.
        await settle(tx, input, row, row.execution_state === 'running' ? 'unknown' : 'cancelled', '', hooks)
        recovered++
      }
      return recovered
    })
  }

  function getTaskStatus(input: TaskLookup): Promise<ExecutionStatus | 'pending' | null> {
    return db.transaction(async tx => {
      const tasks = await listTasks(input, tx)
      if (!tasks.some(task => task.taskId === id(input.taskId))) return null
      const descendants = taskTree(tasks, input.taskId)
      const rows = await tx.query<RunRow>('SELECT * FROM sql_exec_runs WHERE ' + key + ' ORDER BY attempt_no', scoped(input))
      const latest = new Map(rows.map(row => [row.task_id, row.execution_state]))
      const statuses = tasks.filter(task => descendants.has(task.taskId)).map(task => {
        const status = latest.get(task.taskId)
        if (status === 'unknown' || status === 'failed' || status === 'succeeded') return status
        return task.cancelledAt === null ? status ?? 'pending' : 'cancelled'
      })
      return (['unknown', 'failed', 'cancelled', 'running', 'queued', 'pending', 'succeeded'] as const)
        .find(status => statuses.includes(status)) ?? null
    }, { mode: 'read' })
  }

  function taskTree(tasks: readonly ExecutionTask[], root: string) {
    const descendants = new Set([root])
    for (const taskId of descendants) {
      for (const task of tasks) if (task.parentTaskId === taskId) descendants.add(task.taskId)
    }
    return descendants
  }

  function cancelTask(input: TaskLookup & Clock, hooks: ExecutionHooks = defaults) {
    return write(input, async tx => {
      const tasks = await listTasks(input, tx)
      if (!tasks.some(task => task.taskId === id(input.taskId))) return 0
      const descendants = taskTree(tasks, input.taskId)
      let changed = 0
      for (const taskId of descendants) {
        changed += await tx.execute('UPDATE sql_exec_tasks SET cancelled_at=? WHERE ' + key + ' AND task_id=? AND cancelled_at=?',
          [input.now, ...scoped(input), taskId, absent])
        await tx.execute("UPDATE sql_exec_approvals SET approval_state='cancelled',decided_at=?,actor_user_id=? WHERE " +
          key + " AND task_id=? AND approval_state='pending'", [input.now, input.actorUserId, ...scoped(input), taskId])
      }
      for (const row of await outstanding(tx, input)) {
        if (descendants.has(row.task_id)) {
          await settle(tx, input, row, row.execution_state === 'running' ? 'unknown' : 'cancelled', '', hooks)
        }
      }
      return changed
    })
  }

  return { createTask, getTask, listTasks, getTaskStatus, recentTaskCenter, requestApproval, getApproval, approveAndDispatch,
    getExecution, listExecutions, getLease, getDispatchIntent, listDispatchIntents, startExecution, acceptReceipt, listReceipts,
    releaseWorkflowBriefing, archiveWorkflowReceipt, completeWorkflow, lateOutcomes, reconcile, cancelTask, expireLeases, recover }
}

export type SqlExecutionStore = ReturnType<typeof createSqlExecutionStore>

/** Compose execution changes into an enclosing workflow transaction without opening another connection. */
export function transactionExecutions(tx: SqlExecutor, hooks: ExecutionHooks) {
  return createSqlExecutionStore({ ...tx, transaction: work => work(tx),
    async close() { throw new Error('Borrowed SQL connection') } }, hooks)
}
