import type { DatabaseSync } from 'node:sqlite'

import type {
  ExecutionApproval, ExecutionLease, ExecutionReceipt, ExecutionReceiptInput, ExecutionRecord,
  ExecutionScope, ExecutionStatus, ExecutionTask, ExecutionTaskInput, ReconcileExecutionInput,
} from '../../../contracts/execution.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

export const EXECUTION_SCHEMA_SQL = `
  CREATE TABLE execution_tasks (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    parent_task_id TEXT,
    parent_execution_id TEXT,
    commitment_id TEXT,
    agent_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    policy_version TEXT NOT NULL,
    deadline_ms INTEGER NOT NULL,
    budget_units INTEGER NOT NULL CHECK (budget_units >= 0),
    remaining_budget INTEGER NOT NULL CHECK (remaining_budget BETWEEN 0 AND budget_units),
    max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
    cancelled_at INTEGER,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, owner_user_id, task_id),
    CHECK ((parent_task_id IS NULL) = (parent_execution_id IS NULL)),
    CHECK (parent_task_id IS NULL OR parent_task_id <> task_id),
    FOREIGN KEY (tenant_id, owner_user_id, parent_task_id) REFERENCES execution_tasks (tenant_id, owner_user_id, task_id)
  ) STRICT;

  CREATE INDEX execution_tasks_parent ON execution_tasks (tenant_id, owner_user_id, parent_task_id);
  CREATE TRIGGER execution_tasks_immutable_subject BEFORE UPDATE OF
    tenant_id, owner_user_id, task_id, parent_task_id, parent_execution_id, commitment_id,
    agent_id, principal_id, subject, workspace_id, device_id, correlation_id, policy_version,
    deadline_ms, budget_units, max_attempts, created_at ON execution_tasks
    BEGIN SELECT RAISE(ABORT, 'immutable execution task authority'); END;

  CREATE TABLE execution_approvals (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK (attempt > 0),
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'cancelled')),
    requested_at INTEGER NOT NULL,
    decided_at INTEGER,
    PRIMARY KEY (tenant_id, owner_user_id, approval_id),
    FOREIGN KEY (tenant_id, owner_user_id, task_id) REFERENCES execution_tasks (tenant_id, owner_user_id, task_id)
  ) STRICT;

  CREATE UNIQUE INDEX execution_approvals_attempt ON execution_approvals (tenant_id, owner_user_id, task_id, attempt)
    WHERE status IN ('pending', 'approved');

  CREATE TABLE executions (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK (attempt > 0),
    lease_generation INTEGER NOT NULL CHECK (lease_generation > 0),
    artifact_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'unknown', 'cancelled')),
    queued_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    PRIMARY KEY (tenant_id, owner_user_id, execution_id),
    UNIQUE (tenant_id, owner_user_id, task_id, attempt),
    UNIQUE (tenant_id, owner_user_id, approval_id),
    FOREIGN KEY (tenant_id, owner_user_id, task_id) REFERENCES execution_tasks (tenant_id, owner_user_id, task_id),
    FOREIGN KEY (tenant_id, owner_user_id, approval_id) REFERENCES execution_approvals (tenant_id, owner_user_id, approval_id)
  ) STRICT;

  CREATE TABLE execution_leases (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    lease_generation INTEGER NOT NULL CHECK (lease_generation > 0),
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    PRIMARY KEY (tenant_id, owner_user_id, execution_id, lease_generation),
    FOREIGN KEY (tenant_id, owner_user_id, execution_id) REFERENCES executions (tenant_id, owner_user_id, execution_id)
  ) STRICT;

  CREATE INDEX execution_leases_live ON execution_leases (tenant_id, owner_user_id, expires_at) WHERE revoked_at IS NULL;

  CREATE TABLE execution_receipts (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    lease_generation INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'unknown')),
    evidence_sha256 TEXT NOT NULL,
    artifact_id TEXT,
    source TEXT NOT NULL CHECK (source IN ('device', 'manual', 'read_only')),
    verified_by TEXT,
    received_at INTEGER NOT NULL,
    FOREIGN KEY (tenant_id, owner_user_id, execution_id, lease_generation)
      REFERENCES execution_leases (tenant_id, owner_user_id, execution_id, lease_generation)
  ) STRICT;

  CREATE UNIQUE INDEX execution_receipts_from_device ON execution_receipts (tenant_id, owner_user_id, execution_id)
    WHERE source = 'device';
  CREATE UNIQUE INDEX execution_receipts_reconciliation ON execution_receipts (tenant_id, owner_user_id, execution_id)
    WHERE source IN ('manual', 'read_only');

  CREATE TRIGGER execution_receipts_no_update BEFORE UPDATE ON execution_receipts
    BEGIN SELECT RAISE(ABORT, 'immutable execution receipt'); END;
  CREATE TRIGGER execution_receipts_no_delete BEFORE DELETE ON execution_receipts
    BEGIN SELECT RAISE(ABORT, 'immutable execution receipt'); END;
`

const taskFields = `t.tenant_id AS tenantId, t.owner_user_id AS ownerUserId, t.task_id AS taskId,
  t.parent_task_id AS parentTaskId, t.parent_execution_id AS parentExecutionId, t.commitment_id AS commitmentId,
  t.agent_id AS agentId, t.principal_id AS principalId, t.subject, t.workspace_id AS workspaceId,
  t.device_id AS deviceId, t.correlation_id AS correlationId, t.policy_version AS policyVersion,
  t.deadline_ms AS deadlineMs`
const selectTask = `SELECT ${taskFields}, t.budget_units AS budgetUnits, t.remaining_budget AS remainingBudget,
  t.max_attempts AS maxAttempts, t.cancelled_at AS cancelledAt, t.created_at AS createdAt FROM execution_tasks t`
const selectExecution = `SELECT ${taskFields}, e.execution_id AS executionId, e.approval_id AS approvalId,
  e.attempt, e.lease_generation AS leaseGeneration, e.artifact_id AS artifactId, e.status,
  e.queued_at AS queuedAt, e.started_at AS startedAt, e.finished_at AS finishedAt
  FROM executions e JOIN execution_tasks t USING (tenant_id, owner_user_id, task_id)`
const selectApproval = `SELECT tenant_id AS tenantId, owner_user_id AS ownerUserId, approval_id AS approvalId,
  task_id AS taskId, attempt, status, requested_at AS requestedAt, decided_at AS decidedAt FROM execution_approvals`
const selectLease = `SELECT tenant_id AS tenantId, owner_user_id AS ownerUserId, execution_id AS executionId,
  device_id AS deviceId, lease_generation AS leaseGeneration, expires_at AS expiresAt, revoked_at AS revokedAt
  FROM execution_leases`
const selectReceipt = `SELECT tenant_id AS tenantId, owner_user_id AS ownerUserId, execution_id AS executionId,
  device_id AS deviceId, lease_generation AS leaseGeneration, status, evidence_sha256 AS evidenceSha256,
  artifact_id AS artifactId, source, verified_by AS verifiedBy, received_at AS receivedAt FROM execution_receipts`

const scopeSql = 'tenant_id = ? AND owner_user_id = ?'
const taskScopeSql = 't.tenant_id = ? AND t.owner_user_id = ?'

function identity(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.includes('\0')) {
    throw new Error('invalid execution identity')
  }
  return value
}

function scopeKeys(input: ExecutionScope): [string, string] {
  return [identity(input.tenantId), identity(input.ownerUserId)]
}

function integer(value: number, minimum = 0): number {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error('invalid execution number')
  return value
}

function evidence(value: string): string {
  if (typeof value !== 'string' || !/^[\da-f]{64}$/.test(value)) throw new Error('invalid execution evidence digest')
  return value
}

type TaskLookup = ExecutionScope & { readonly taskId: string }
type ExecutionLookup = ExecutionScope & { readonly executionId: string }
type ClockInput = ExecutionScope & { readonly now: number }
type LeaseBinding = ExecutionLookup & Pick<ExecutionLease, 'deviceId' | 'leaseGeneration'> & ClockInput

export function createExecutionStore(db: DatabaseSync) {
  function getTask(input: TaskLookup): ExecutionTask | null {
    return (db.prepare(`${selectTask} WHERE ${taskScopeSql} AND t.task_id = ?`)
      .get(...scopeKeys(input), identity(input.taskId)) as ExecutionTask | undefined) ?? null
  }

  function getExecution(input: ExecutionLookup): ExecutionRecord | null {
    return (db.prepare(`${selectExecution} WHERE ${taskScopeSql} AND e.execution_id = ?`)
      .get(...scopeKeys(input), identity(input.executionId)) as ExecutionRecord | undefined) ?? null
  }

  function latestExecution(input: TaskLookup): ExecutionRecord | null {
    return (db.prepare(`${selectExecution} WHERE ${taskScopeSql} AND t.task_id = ? ORDER BY e.attempt DESC LIMIT 1`)
      .get(...scopeKeys(input), identity(input.taskId)) as ExecutionRecord | undefined) ?? null
  }

  function getApproval(input: ExecutionScope & { readonly approvalId: string }): ExecutionApproval | null {
    return (db.prepare(`${selectApproval} WHERE ${scopeSql} AND approval_id = ?`)
      .get(...scopeKeys(input), identity(input.approvalId)) as ExecutionApproval | undefined) ?? null
  }

  function getLease(input: ExecutionLookup & { readonly leaseGeneration: number }): ExecutionLease | null {
    return (db.prepare(`${selectLease} WHERE ${scopeSql} AND execution_id = ? AND lease_generation = ?`)
      .get(...scopeKeys(input), identity(input.executionId), integer(input.leaseGeneration, 1)) as ExecutionLease | undefined) ?? null
  }

  function listReceipts(input: ExecutionLookup): ExecutionReceipt[] {
    return db.prepare(`${selectReceipt} WHERE ${scopeSql} AND execution_id = ?
      ORDER BY CASE source WHEN 'device' THEN 0 ELSE 1 END`)
      .all(...scopeKeys(input), identity(input.executionId)) as unknown as ExecutionReceipt[]
  }

  function requireLiveLease(input: LeaseBinding): ExecutionLease {
    const lease = getLease(input)
    if (!lease || lease.deviceId !== input.deviceId || lease.revokedAt !== null || lease.expiresAt <= integer(input.now)) {
      throw new Error('execution lease expired or revoked')
    }
    return lease
  }

  function requireTaskAuthority(task: ExecutionTask, now: number): number {
    let current = task
    let deadline = task.deadlineMs
    for (;;) {
      if (current.cancelledAt !== null || current.deadlineMs <= now) throw new Error('execution task authority closed')
      if (current.parentTaskId === null) return deadline
      const parent = getTask({ ...current, taskId: current.parentTaskId })
      const run = current.parentExecutionId === null ? null : getExecution({ ...current, executionId: current.parentExecutionId })
      if (!parent || !run || run.taskId !== parent.taskId || run.status !== 'running' ||
          parent.principalId !== current.principalId || parent.workspaceId !== current.workspaceId ||
          parent.correlationId !== current.correlationId || parent.policyVersion !== current.policyVersion ||
          parent.commitmentId !== current.commitmentId || current.deadlineMs > parent.deadlineMs) {
        throw new Error('matching live parent execution required')
      }
      deadline = Math.min(deadline, requireLiveLease({ ...run, now }).expiresAt)
      current = parent
    }
  }

  function verifyAttempt(task: ExecutionTask, attempt: number): ExecutionRecord | null {
    const previous = latestExecution(task)
    if (attempt !== (previous?.attempt ?? 0) + 1 || attempt > task.maxAttempts ||
        (previous && previous.status !== 'failed')) {
      throw new Error('execution attempt requires confirmed failure within attempt budget')
    }
    return previous
  }

  function createTask(input: ExecutionTaskInput, attach?: (task: ExecutionTask) => void): ExecutionTask {
    return runSqliteTransaction(db, () => {
      const now = integer(input.now)
      const task: ExecutionTask = {
        tenantId: identity(input.tenantId), ownerUserId: identity(input.ownerUserId), taskId: identity(input.taskId),
        parentTaskId: input.parentTaskId === undefined ? null : identity(input.parentTaskId),
        parentExecutionId: input.parentExecutionId === undefined ? null : identity(input.parentExecutionId),
        commitmentId: input.commitmentId === undefined ? null : identity(input.commitmentId),
        agentId: identity(input.agentId), principalId: identity(input.principalId), subject: identity(input.subject),
        workspaceId: identity(input.workspaceId), deviceId: identity(input.deviceId),
        correlationId: identity(input.correlationId), policyVersion: identity(input.policyVersion),
        deadlineMs: integer(input.deadlineMs, now + 1), budgetUnits: integer(input.budgetUnits),
        remainingBudget: input.budgetUnits, maxAttempts: integer(input.maxAttempts, 1),
        cancelledAt: null, createdAt: now,
      }
      if ((task.parentTaskId === null) !== (task.parentExecutionId === null) || task.parentTaskId === task.taskId) {
        throw new Error('independent child task requires an identified parent execution')
      }
      requireTaskAuthority(task, now)
      if (task.parentTaskId !== null) {
        integer(task.budgetUnits, 1)
        const updated = db.prepare(`UPDATE execution_tasks SET remaining_budget = remaining_budget - ?
          WHERE ${scopeSql} AND task_id = ? AND remaining_budget >= ?`)
          .run(task.budgetUnits, ...scopeKeys(task), task.parentTaskId, task.budgetUnits)
        if (!updated.changes) throw new Error('parent execution budget exceeded')
      }
      db.prepare(`INSERT INTO execution_tasks (
        tenant_id, owner_user_id, task_id, parent_task_id, parent_execution_id, commitment_id, agent_id,
        principal_id, subject, workspace_id, device_id, correlation_id, policy_version, deadline_ms,
        budget_units, remaining_budget, max_attempts, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        ...scopeKeys(task), task.taskId, task.parentTaskId, task.parentExecutionId, task.commitmentId,
        task.agentId, task.principalId, task.subject, task.workspaceId, task.deviceId, task.correlationId,
        task.policyVersion, task.deadlineMs, task.budgetUnits, task.remainingBudget, task.maxAttempts, now,
      )
      if (attach && attach(task) !== undefined) throw new Error('synchronous task attachment required')
      return task
    })
  }

  function requestApproval(input: TaskLookup & ClockInput & { readonly approvalId: string; readonly expectedAttempt: number }): ExecutionApproval {
    return runSqliteTransaction(db, () => {
      const task = getTask(input)
      if (!task) throw new Error('execution task missing')
      const now = integer(input.now)
      const attempt = integer(input.expectedAttempt, 1)
      requireTaskAuthority(task, now)
      verifyAttempt(task, attempt)
      db.prepare(`INSERT INTO execution_approvals (tenant_id, owner_user_id, approval_id, task_id, attempt, status, requested_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)`)
        .run(...scopeKeys(input), identity(input.approvalId), input.taskId, attempt, now)
      return getApproval(input)!
    })
  }

  function approveAndDispatch(input: ClockInput & {
    readonly approvalId: string; readonly executionId: string; readonly leaseExpiresAt: number;
  }, reserve?: (run: ExecutionRecord) => void): ExecutionRecord {
    return runSqliteTransaction(db, () => {
      const approval = getApproval(input)
      const task = approval && getTask(approval)
      if (!approval || !task || approval.status !== 'pending') throw new Error('pending execution approval required')
      const now = integer(input.now, approval.requestedAt)
      const deadline = requireTaskAuthority(task, now)
      const previous = verifyAttempt(task, approval.attempt)
      const generation = (previous?.leaseGeneration ?? 0) + 1
      const expiresAt = integer(input.leaseExpiresAt, now + 1)
      if (expiresAt > deadline) throw new Error('execution lease exceeds task authority deadline')
      const executionId = identity(input.executionId)
      const updated = db.prepare(`UPDATE execution_approvals SET status = 'approved', decided_at = ?
        WHERE ${scopeSql} AND approval_id = ? AND status = 'pending'`).run(now, ...scopeKeys(input), input.approvalId)
      if (!updated.changes) throw new Error('execution approval already decided')
      db.prepare(`INSERT INTO executions (tenant_id, owner_user_id, execution_id, task_id, approval_id, attempt,
        lease_generation, status, queued_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`)
        .run(...scopeKeys(input), executionId, task.taskId, approval.approvalId, approval.attempt, generation, now)
      db.prepare(`INSERT INTO execution_leases (tenant_id, owner_user_id, execution_id, device_id, lease_generation, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(...scopeKeys(input), executionId, task.deviceId, generation, expiresAt)
      const dispatched = getExecution(input)!
      if (reserve && reserve(dispatched) !== undefined) throw new Error('synchronous lease reservation required')
      return dispatched
    })
  }

  function startExecution(input: LeaseBinding): 'started' | 'duplicate' {
    return runSqliteTransaction(db, () => {
      const run = getExecution(input)
      if (!run || run.deviceId !== input.deviceId || run.leaseGeneration !== input.leaseGeneration) {
        throw new Error('execution binding mismatch')
      }
      requireLiveLease(input)
      if (run.status === 'running') return 'duplicate'
      if (run.status !== 'queued') throw new Error('execution is not queued')
      requireTaskAuthority(getTask(run)!, integer(input.now, run.queuedAt))
      const updated = db.prepare(`UPDATE executions SET status = 'running', started_at = ?
        WHERE ${scopeSql} AND execution_id = ? AND status = 'queued'`).run(input.now, ...scopeKeys(input), input.executionId)
      if (!updated.changes) throw new Error('execution already started')
      return 'started'
    })
  }

  function appendReceipt(input: ExecutionReceiptInput, source: ExecutionReceipt['source'], verifiedBy: string | null): void {
    db.prepare(`INSERT INTO execution_receipts (
      tenant_id, owner_user_id, execution_id, device_id, lease_generation, status, evidence_sha256, artifact_id,
      source, verified_by, received_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...scopeKeys(input), input.executionId,
      input.deviceId, input.leaseGeneration, input.status, evidence(input.evidenceSha256),
      input.artifactId === undefined ? null : identity(input.artifactId), source, verifiedBy, integer(input.now))
  }

  function settle(run: ExecutionRecord, status: ExecutionStatus, now: number, artifactId: string | null): void {
    db.prepare(`UPDATE executions SET status = ?, finished_at = ?, artifact_id = ?
      WHERE ${scopeSql} AND execution_id = ? AND status = ?`)
      .run(status, now, artifactId, ...scopeKeys(run), run.executionId, run.status)
    db.prepare(`UPDATE execution_leases SET revoked_at = ? WHERE ${scopeSql} AND execution_id = ? AND revoked_at IS NULL`)
      .run(now, ...scopeKeys(run), run.executionId)
  }

  function acceptReceipt(input: ExecutionReceiptInput, persistEvidence?: () => void): 'accepted' | 'duplicate' {
    return runSqliteTransaction(db, () => {
      const run = getExecution(input)
      if (!run || run.deviceId !== input.deviceId || run.leaseGeneration !== input.leaseGeneration) {
        throw new Error('execution receipt binding mismatch')
      }
      if (input.status !== 'succeeded' && input.status !== 'failed' && input.status !== 'unknown') {
        throw new Error('invalid execution outcome')
      }
      const receipt = listReceipts(input).find(entry => entry.source === 'device')
      if (receipt) {
        if (receipt.status === input.status && receipt.evidenceSha256 === input.evidenceSha256 &&
            receipt.artifactId === (input.artifactId ?? null)) return 'duplicate'
        throw new Error('conflicting execution receipt')
      }
      requireLiveLease(input)
      if (run.status !== 'running' || run.startedAt === null) throw new Error('execution is not running')
      integer(input.now, run.startedAt)
      if (persistEvidence && persistEvidence() !== undefined) throw new Error('synchronous evidence writer required')
      appendReceipt(input, 'device', null)
      settle(run, input.status, input.now, input.artifactId ?? null)
      return 'accepted'
    })
  }

  function reconcile(input: ReconcileExecutionInput): ExecutionRecord {
    return runSqliteTransaction(db, () => {
      const run = getExecution(input)
      if (!run || run.status !== 'unknown' || run.finishedAt === null) throw new Error('unknown execution required for reconciliation')
      if ((input.source !== 'manual' && input.source !== 'read_only') ||
          (input.status !== 'failed' && input.status !== 'succeeded')) throw new Error('invalid execution reconciliation')
      integer(input.now, run.finishedAt)
      appendReceipt({ ...input, deviceId: run.deviceId, leaseGeneration: run.leaseGeneration },
        input.source, identity(input.verifiedBy))
      settle(run, input.status, input.now, input.artifactId ?? null)
      return getExecution(input)!
    })
  }

  function listTasks(input: ExecutionScope): ExecutionTask[] {
    return db.prepare(`${selectTask} WHERE ${taskScopeSql} ORDER BY t.created_at, t.task_id`)
      .all(...scopeKeys(input)) as unknown as ExecutionTask[]
  }

  function listExecutions(input: ExecutionScope & { readonly deviceId?: string }): ExecutionRecord[] {
    const filter = input.deviceId === undefined ? [] : [identity(input.deviceId)]
    return db.prepare(`${selectExecution} WHERE ${taskScopeSql} ${filter.length ? 'AND t.device_id = ?' : ''}
      ORDER BY e.queued_at, e.execution_id`).all(...scopeKeys(input), ...filter) as unknown as ExecutionRecord[]
  }

  function cancelTask(input: TaskLookup & ClockInput, beforeCancel?: () => void): number {
    return runSqliteTransaction(db, () => {
      const root = getTask(input)
      if (!root) return 0
      const now = integer(input.now, root.createdAt)
      beforeCancel?.()
      const scope = { tenantId: root.tenantId, ownerUserId: root.ownerUserId }
      const tasks = listTasks(scope)
      const descendants = new Set([root.taskId])
      const queue = [root.taskId]
      for (const id of queue) {
        for (const task of tasks) {
          if (task.parentTaskId === id) {
            descendants.add(task.taskId)
            queue.push(task.taskId)
          }
        }
      }
      let cancelled = 0
      for (const taskId of descendants) {
        const updated = db.prepare(`UPDATE execution_tasks SET cancelled_at = ? WHERE ${scopeSql} AND task_id = ? AND cancelled_at IS NULL`)
          .run(now, ...scopeKeys(scope), taskId)
        cancelled += Number(updated.changes)
        db.prepare(`UPDATE execution_approvals SET status = 'cancelled', decided_at = ?
          WHERE ${scopeSql} AND task_id = ? AND status = 'pending'`).run(now, ...scopeKeys(scope), taskId)
      }
      for (const run of listExecutions(scope)) {
        if (descendants.has(run.taskId) && (run.status === 'queued' || run.status === 'running')) {
          settle(run, run.status === 'running' ? 'unknown' : 'cancelled', now, null)
        }
      }
      return cancelled
    })
  }

  function expireLeases(input: ClockInput): number {
    return runSqliteTransaction(db, () => {
      const now = integer(input.now)
      const expired = new Set(db.prepare(`SELECT execution_id AS executionId FROM execution_leases
        WHERE ${scopeSql} AND revoked_at IS NULL AND expires_at <= ?`).all(...scopeKeys(input), now).map(row => row.executionId))
      for (const executionId of expired) {
        const run = getExecution({ tenantId: input.tenantId, ownerUserId: input.ownerUserId, executionId: String(executionId) })
        if (run && (run.status === 'queued' || run.status === 'running')) {
          settle(run, run.status === 'running' ? 'unknown' : 'cancelled', now, null)
        }
      }
      return expired.size
    })
  }

  /** On restart, a peer may have observed the durable dispatch before the process died. */
  function recover(input: ClockInput): number {
    return runSqliteTransaction(db, () => {
      const now = integer(input.now)
      db.prepare(`UPDATE execution_approvals SET status = 'cancelled', decided_at = ?
        WHERE ${scopeSql} AND status = 'pending'`).run(now, ...scopeKeys(input))
      let frozen = 0
      for (const run of listExecutions({ tenantId: input.tenantId, ownerUserId: input.ownerUserId })) {
        if (run.status === 'queued' || run.status === 'running') {
          settle(run, 'unknown', now, null)
          frozen++
        }
      }
      return frozen
    })
  }

  function getTaskStatus(input: TaskLookup): ExecutionStatus | 'pending' | null {
    return runSqliteTransaction(db, () => {
      if (!getTask(input)) return null
      const treeStatus = db.prepare(`
        WITH RECURSIVE tree(task_id, cancelled_at) AS (
          SELECT task_id, cancelled_at FROM execution_tasks WHERE ${scopeSql} AND task_id = ?
          UNION ALL
          SELECT t.task_id, t.cancelled_at FROM execution_tasks t JOIN tree p ON t.parent_task_id = p.task_id
          WHERE ${taskScopeSql}
        )
        SELECT CASE WHEN e.status IN ('unknown','succeeded','failed') THEN e.status
          WHEN tree.cancelled_at IS NOT NULL THEN 'cancelled' ELSE COALESCE(e.status, 'pending') END AS status
        FROM tree LEFT JOIN executions e ON tree.task_id = e.task_id AND e.tenant_id = ? AND e.owner_user_id = ?
          AND e.attempt = (SELECT MAX(attempt) FROM executions WHERE tenant_id = e.tenant_id
            AND owner_user_id = e.owner_user_id AND task_id = e.task_id)
      `).all(...scopeKeys(input), input.taskId, ...scopeKeys(input), ...scopeKeys(input))
      for (const status of ['unknown', 'failed', 'cancelled', 'running', 'queued', 'pending', 'succeeded'] as const) {
        if (treeStatus.some(row => row.status === status)) return status
      }
      throw new Error('execution task group missing')
    }, 'deferred')
  }

  return {
    createTask, getTask, listTasks, getTaskStatus, requestApproval, getApproval, approveAndDispatch,
    getExecution, listExecutions, getLease, startExecution, acceptReceipt, listReceipts, reconcile,
    cancelTask, expireLeases, recover,
  }
}

export type ExecutionStore = ReturnType<typeof createExecutionStore>
