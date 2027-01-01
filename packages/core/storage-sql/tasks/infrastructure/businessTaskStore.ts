import { createHash, randomUUID } from 'node:crypto'
import type { DataScope, SqlExecutor, SqlValue } from '../../../contracts/persistence.js'
import type { WorkflowGraph } from '../../../contracts/workflows.js'
import {
  assertRunTransition, assertTaskTransition, BusinessTaskError, canonicalJson, hasTaskPermission,
  type BusinessRunState, type BusinessTask, type BusinessTaskAction, type BusinessTaskRun, type BusinessTaskState,
  type BusinessTaskSubmission, type BusinessTaskSummary, type TaskPermission, type TaskWorkflowPolicy,
  type TaskWorkflowProgress, type TaskWorkflowProgressCommand,
} from '../../../contracts/businessTasks.js'

const partition = 'tenant_id=? AND owner_user_id=?'
const byTask = partition + ' AND task_id=?'
const byRun = partition + ' AND run_id=?'
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const denied = (): never => { throw new BusinessTaskError('forbidden') }
const missing = (): never => { throw new BusinessTaskError('task_not_found') }
const conflict = (): never => { throw new BusinessTaskError('conflict') }
const invalid = (): never => { throw new BusinessTaskError('invalid_state_transition') }

type SummaryRow = {
  task_id: string; submitter_user_id: string; title: string; status_code: BusinessTaskState; version_no: number
  created_ms: number; updated_ms: number; workflow_revision: number
}
type TaskRow = SummaryRow & {
  source_client_id: string; request_hash: string; pack_id: string; description_text: string; subject_ref_json: string; source_kind: 'console' | 'external'
  baseline_owner_user_id: string; baseline_workflow_id: string; baseline_workflow_rev: number
  workflow_graph_json: string; lane_pointers_json: string
}
type RunRow = {
  run_id: string; attempt: number; status_code: BusinessRunState; version_no: number; last_event_seq: number
  cancel_requested: number; created_ms: number; updated_ms: number
}
export type TaskCaller = {
  userId: string
  permissions: readonly TaskPermission[]
  client?: { clientId: string; baselineIds: readonly string[] }
}
function summary(row: SummaryRow): BusinessTaskSummary {
  return { taskId: row.task_id, title: row.title, submitterUserId: row.submitter_user_id, status: row.status_code,
    version: Number(row.version_no), createdMs: Number(row.created_ms), updatedMs: Number(row.updated_ms),
    workflowRevision: Number(row.workflow_revision) }
}
function runView(row: RunRow): BusinessTaskRun {
  return { runId: row.run_id, attempt: Number(row.attempt), status: row.status_code,
    version: Number(row.version_no), lastEventSeq: Number(row.last_event_seq), cancelRequested: !!Number(row.cancel_requested),
    createdMs: Number(row.created_ms), updatedMs: Number(row.updated_ms) }
}
function canSee(caller: TaskCaller, row: TaskRow) {
  return hasTaskPermission(caller.permissions, 'tasks.read.all') ||
    (caller.userId === row.submitter_user_id && hasTaskPermission(caller.permissions, 'tasks.read.own'))
}
function requirePermission(caller: TaskCaller, permission: TaskPermission) {
  if (!hasTaskPermission(caller.permissions, permission)) denied()
}
const placeholders = (values: readonly SqlValue[]) => values.map(() => '?').join(',')
const active = (progress: TaskWorkflowProgress | null) => progress?.lanes.flatMap(lane => lane.active) ?? []

/** Transaction-local repository. The host authenticates the caller again on this same executor. */
export class BusinessTaskStore {
  private readonly keys: readonly [string, string]
  constructor(private readonly tx: SqlExecutor, root: Pick<DataScope, 'tenantId' | 'ownerUserId'>,
    private readonly policy: TaskWorkflowPolicy) {
    this.keys = [root.tenantId, root.ownerUserId]
  }
  private async row(taskId: string, caller?: TaskCaller) {
    const row = await this.tx.one<TaskRow>('SELECT * FROM platform_tasks WHERE ' + byTask + this.tx.forUpdate, [...this.keys, taskId])
    if (!row || (caller && !canSee(caller, row))) return missing()
    return row
  }
  private async run(taskId: string) {
    const row = await this.tx.one<RunRow>('SELECT * FROM platform_task_runs WHERE ' + byTask +
      ' ORDER BY attempt DESC LIMIT 1' + this.tx.forUpdate, [...this.keys, taskId])
    if (!row) throw new Error('Business task run missing')
    return runView(row)
  }
  private async detail(row: TaskRow): Promise<BusinessTask> {
    const run = await this.run(row.task_id)
    const attachments = await this.tx.query<{metadata_json: string}>('SELECT metadata_json FROM platform_task_attachments WHERE ' +
      byTask + ' ORDER BY position_no' + this.tx.forUpdate, [...this.keys, row.task_id])
    return { ...summary(row), description: row.description_text, subject_ref: JSON.parse(row.subject_ref_json),
      packId: row.pack_id || null, sourceKind: row.source_kind, baselineOwnerUserId: row.baseline_owner_user_id || null,
      baselineWorkflowId: row.baseline_workflow_id || null, baselineWorkflowRev: Number(row.baseline_workflow_rev),
      workflowGraph: JSON.parse(row.workflow_graph_json), lanePointers: JSON.parse(row.lane_pointers_json),
      attachments: attachments.map(item => JSON.parse(item.metadata_json)), run }
  }
  async get(caller: TaskCaller, taskId: string) { return this.detail(await this.row(taskId, caller)) }

  async list(caller: TaskCaller, limit: number, cursor?: { createdMs: number; taskId: string }) {
    const values: SqlValue[] = [...this.keys]
    let where = partition
    if (!hasTaskPermission(caller.permissions, 'tasks.read.all')) {
      requirePermission(caller, 'tasks.read.own')
      where += ' AND submitter_user_id=?'
      values.push(caller.userId)
    }
    if (cursor) {
      where += ' AND (created_ms<? OR (created_ms=? AND task_id<?))'
      values.push(cursor.createdMs, cursor.createdMs, cursor.taskId)
    }
    const rows = await this.tx.query<SummaryRow>('SELECT task_id,submitter_user_id,title,status_code,version_no,created_ms,updated_ms,' +
      'workflow_revision FROM platform_tasks WHERE ' + where + ' ORDER BY created_ms DESC,task_id DESC LIMIT ' + (limit + 1), values)
    const tasks = rows.slice(0, limit).map(summary), last = tasks.at(-1)
    return { tasks, nextCursor: last && rows.length > limit ? last.createdMs + ':' + last.taskId : null, permissions: caller.permissions }
  }
  async revisions(caller: TaskCaller, taskId: string, before?: number) {
    const row = await this.row(taskId, caller)
    const values = [...this.keys, taskId, before ?? Number(row.workflow_revision) + 1]
    const rows = await this.tx.query<{revision_no: number; actor_user_id: string; graph_json: string; created_ms: number}>(
      'SELECT revision_no,actor_user_id,graph_json,created_ms FROM platform_task_workflow_revisions WHERE ' +
      byTask + ' AND revision_no<? ORDER BY revision_no DESC LIMIT 6' + this.tx.forUpdate, values)
    const revisions = rows.slice(0, 5).map(item => ({ revision: Number(item.revision_no), actorUserId: item.actor_user_id,
      createdMs: Number(item.created_ms), graph: JSON.parse(item.graph_json) as WorkflowGraph }))
    return { revisions, nextBefore: rows.length > 5 ? revisions.at(-1)!.revision : null }
  }
  private async audit(caller: TaskCaller, taskId: string, kind: string, payload: object, now: number) {
    await this.tx.execute('INSERT INTO platform_task_audit_logs (tenant_id,owner_user_id,actor_user_id,audit_id,task_id,' +
      'action_kind,payload_json,created_ms) VALUES (?,?,?,?,?,?,?,?)',
    [...this.keys, caller.userId, randomUUID(), taskId, kind, canonicalJson({ ...payload, clientId: caller.client?.clientId ?? null }), now])
  }
  private async revision(taskId: string, userId: string, no: number, graph: string, now: number) {
    await this.tx.execute('INSERT INTO platform_task_workflow_revisions (tenant_id,owner_user_id,actor_user_id,task_id,' +
      'revision_no,graph_json,graph_hash,created_ms) VALUES (?,?,?,?,?,?,?,?)',
    [...this.keys, userId, taskId, no, graph, digest(graph), now])
  }
  private async event(runId: string, userId: string, seq: number, kind: string, payload: object, now: number) {
    await this.tx.execute('INSERT INTO platform_task_run_events (tenant_id,owner_user_id,actor_user_id,run_id,seq,' +
      'event_kind,payload_json,created_ms) VALUES (?,?,?,?,?,?,?,?)', [...this.keys, userId, runId, seq, kind, canonicalJson(payload), now])
  }
  private async enqueue(taskId: string, userId: string, attempt: number, revision: number, now: number) {
    const runId = randomUUID()
    await this.tx.execute('INSERT INTO platform_task_runs (tenant_id,owner_user_id,actor_user_id,run_id,task_id,attempt,status_code,' +
      'version_no,last_event_seq,claimed_by,timeout_ms,cancel_requested,created_ms,updated_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [...this.keys, userId, runId, taskId, attempt, 'QUEUED', 1, 1, '', 0, 0, now, now])
    await this.event(runId, userId, 1, 'queued', { attempt, workflowRevision: revision }, now)
    return runId
  }
  private async replay(caller: TaskCaller, submitter: string, key: string, hash: string) {
    const original = await this.tx.one<TaskRow>('SELECT * FROM platform_tasks WHERE ' + partition +
      ' AND submitter_user_id=? AND idempotency_key=?' + this.tx.forUpdate, [...this.keys, submitter, key])
    if (!original) return missing()
    if (!canSee(caller, original)) {
      // A submit-only receipt belongs to the original actor and channel. The task's
      // current actor changes on edits, so verify the immutable submission audit.
      if (original.source_kind !== (caller.client ? 'external' : 'console') ||
          original.source_client_id !== (caller.client?.clientId ?? '') ||
          !await this.tx.one("SELECT 1 FROM platform_task_audit_logs WHERE " + byTask +
            " AND action_kind='submitted' AND actor_user_id=?" + this.tx.forUpdate,
          [...this.keys, original.task_id, caller.userId])) return missing()
    }
    if (original.request_hash !== hash) throw new BusinessTaskError('idempotency_key_conflict')
    return this.receipt(caller, original, false)
  }

  private async receipt(caller: TaskCaller, row: TaskRow, created: boolean) {
    const task = canSee(caller, row) ? await this.detail(row) : { taskId: row.task_id, status: row.status_code }
    return { created, task }
  }

  async submit(caller: TaskCaller, input: BusinessTaskSubmission, key: string) {
    requirePermission(caller, 'tasks.submit')
    const submitter = input.submitterUserId ?? caller.userId
    if (submitter !== caller.userId) requirePermission(caller, 'tasks.submit.as_any')
    const tx = this.tx, hash = digest(canonicalJson(input)), subject = canonicalJson(input.subject_ref)
    const taskId = randomUUID(), now = Date.now()
    // The directory row is the deletion fence and the FK parent, never the user's private anchor.
    if (!await tx.one('SELECT user_id FROM platform_users WHERE ' + partition + ' AND user_id=?' + tx.forUpdate,
      [...this.keys, submitter])) return denied()
    if (!await tx.one('SELECT 1 FROM identity_bindings WHERE ' + partition +
      " AND user_id=? AND binding_kind='console' AND disabled_ms=0" + tx.forUpdate, [...this.keys, submitter])) return denied()
    let graph = input.workflowGraph ? this.policy.validateGraph(input.workflowGraph) : null
    let baselineRev = 0
    if (input.baselineWorkflowId) {
      if (caller.client && !caller.client.baselineIds.includes(input.baselineWorkflowId)) return denied()
      const baseline = await tx.one<{graph_json: string; revision_no: number}>(
        'SELECT graph_json,revision_no FROM workflow_definitions WHERE ' + partition + ' AND workflow_id=?' + tx.forUpdate,
        [this.keys[0], caller.userId, input.baselineWorkflowId])
      // If the personal definition was removed, its original authorized submission is still replayable.
      if (!baseline) {
        if (await tx.one('SELECT 1 FROM platform_tasks WHERE ' + partition + ' AND submitter_user_id=? AND idempotency_key=?' +
          tx.forUpdate, [...this.keys, submitter, key])) return this.replay(caller, submitter, key, hash)
        throw new BusinessTaskError('validation_error')
      }
      baselineRev = Number(baseline.revision_no)
      graph = this.policy.validateGraph(JSON.parse(baseline.graph_json))
    }
    const revision = graph ? 1 : 0, graphJson = canonicalJson(graph)
    const columns = 'tenant_id,owner_user_id,actor_user_id,task_id,submitter_user_id,source_kind,source_client_id,idempotency_key,' +
      'request_hash,pack_id,title,description_text,subject_ref_json,subject_ref_hash,baseline_owner_user_id,baseline_workflow_id,' +
      'baseline_workflow_rev,status_code,version_no,workflow_graph_json,workflow_revision,lane_pointers_json,created_ms,updated_ms'
    const values = [...this.keys, caller.userId, taskId, submitter, caller.client ? 'external' : 'console', caller.client?.clientId ?? '',
      key, hash, input.packId ?? '', input.title, input.description ?? '', subject, digest(subject), baselineRev ? caller.userId : '',
      input.baselineWorkflowId ?? '', baselineRev, 'PENDING', 1, graphJson, revision, 'null', now, now]
    const mysql = tx.dialect === 'mysql'
    const created = await tx.execute((mysql ? 'INSERT IGNORE' : 'INSERT') + ' INTO platform_tasks (' + columns +
      ') VALUES (' + placeholders(values) + ')' + (mysql ? '' :
        ' ON CONFLICT (tenant_id,owner_user_id,submitter_user_id,idempotency_key) DO NOTHING'), values)
    if (mysql) {
      const warnings = await tx.query<{Code: number; Message: string}>('SHOW WARNINGS')
      if (created ? warnings.length : warnings.length !== 1 || Number(warnings[0]?.Code) !== 1062 ||
          !/\buq_platform_tasks_0['`"]?$/u.test(warnings[0]?.Message ?? '')) throw new Error('Unexpected task insert warning')
    }
    if (!created) return this.replay(caller, submitter, key, hash)
    if (graph) await this.revision(taskId, caller.userId, revision, graphJson, now)
    for (const [i, metadata] of (input.attachments ?? []).entries()) {
      await tx.execute('INSERT INTO platform_task_attachments (tenant_id,owner_user_id,actor_user_id,task_id,position_no,' +
        'metadata_json,created_ms) VALUES (?,?,?,?,?,?,?)', [...this.keys, caller.userId, taskId, i, canonicalJson(metadata), now])
    }
    const runId = await this.enqueue(taskId, caller.userId, 1, revision, now)
    await this.audit(caller, taskId, 'submitted', { submitter, runId, revision }, now)
    return this.receipt(caller, await this.row(taskId), true)
  }

  async edit(caller: TaskCaller, taskId: string, expectedWorkflowRevision: number, replacement: unknown) {
    // Progress may have changed since the editor opened even when the revision is unchanged.
    const row = await this.row(taskId, caller)
    requirePermission(caller, 'tasks.edit_workflow')
    if (Number(row.workflow_revision) !== expectedWorkflowRevision) return conflict()
    const run = await this.run(taskId)
    if (run.cancelRequested) return invalid()
    const progress: TaskWorkflowProgress | null = JSON.parse(row.lane_pointers_json)
    if (progress && (progress.runId !== run.runId || progress.attempt !== run.attempt ||
        progress.workflowRevision !== expectedWorkflowRevision)) return conflict()
    const next = this.policy.validateEdit({ state: row.status_code, graph: JSON.parse(row.workflow_graph_json), progress, replacement })
    const revision = expectedWorkflowRevision + 1, graph = canonicalJson(next), now = Date.now()
    if (progress) progress.workflowRevision = revision
    const count = await this.tx.execute('UPDATE platform_tasks SET workflow_graph_json=?,workflow_revision=?,lane_pointers_json=?,' +
      'actor_user_id=?,updated_ms=?,version_no=version_no+1 WHERE ' + byTask + ' AND status_code=? AND version_no=? AND workflow_revision=?',
    [graph, revision, canonicalJson(progress), caller.userId, now, ...this.keys, taskId, row.status_code, Number(row.version_no), expectedWorkflowRevision])
    if (count !== 1) return conflict()
    await this.revision(taskId, caller.userId, revision, graph, now)
    await this.audit(caller, taskId, 'workflow_updated', { revision, runId: run.runId }, now)
    return this.detail(await this.row(taskId))
  }

  /** Also serializes non-transition progress events. Only actual state changes may traverse an edge. */
  private async recordRun(run: BusinessTaskRun, target: BusinessRunState, actor: string, kind: string, payload: object, now: number) {
    if (run.cancelRequested && target !== 'FAILED' && target !== 'CANCELLED') return invalid()
    if (run.status !== target) assertRunTransition(run.status, target)
    else if (kind !== 'progress' || target !== 'RUNNING') return invalid()
    const terminal = ['FAILED','CANCELLED','SUCCEEDED'].includes(target)
    const change = target !== run.status
    const count = await this.tx.execute('UPDATE platform_task_runs SET ' + (change ? 'status_code=?,' : '') + 'actor_user_id=?,updated_ms=?,' +
      'version_no=version_no+1,last_event_seq=last_event_seq+1' + (terminal ? ",claimed_by='',timeout_ms=0" : '') +
      (target === 'CANCELLED' ? ',cancel_requested=1' : '') + ' WHERE ' + byRun +
      ' AND status_code=? AND version_no=? AND last_event_seq=?',
    [...(change ? [target] : []), actor, now, ...this.keys, run.runId, run.status, run.version, run.lastEventSeq])
    if (count !== 1) return conflict()
    await this.event(run.runId, actor, run.lastEventSeq + 1, kind, { ...payload, status: target }, now)
  }
  private async updateTask(row: TaskRow, state: BusinessTaskState, progress: TaskWorkflowProgress | null, actor: string, now: number) {
    const change = row.status_code !== state
    if (await this.tx.execute('UPDATE platform_tasks SET ' + (change ? 'status_code=?,' : '') + 'lane_pointers_json=?,actor_user_id=?,updated_ms=?,' +
        'version_no=version_no+1 WHERE ' + byTask + ' AND status_code=? AND version_no=?',
    [...(change ? [state] : []), canonicalJson(progress), actor, now, ...this.keys, row.task_id, row.status_code, Number(row.version_no)]) !== 1) return conflict()
  }
  async transition(caller: TaskCaller, taskId: string, action: BusinessTaskAction) {
    const row = await this.row(taskId, caller)
    const decision = action.action === 'approve' || action.action === 'reject'
    requirePermission(caller, decision ? 'tasks.approve' : 'tasks.transition')
    if (Number(row.version_no) !== action.expectedVersion) return conflict()
    const task = await this.detail(row), { run, workflowGraph: graph, workflowRevision } = task
    if (decision && (task.status !== 'WAITING' || run.status !== 'WAITING_APPROVAL')) return invalid()
    const status = action.action === 'transition' ? action.status :
      action.action === 'retry' ? 'PENDING' : action.action === 'approve' ? 'RUNNING' : 'CANCELLED'
    const frozen = run.cancelRequested && ['QUEUED', 'RUNNING', 'WAITING_APPROVAL'].includes(run.status)
    if (frozen && status !== 'FAILED' && status !== 'CANCELLED') return invalid()
    if (!frozen && !decision && run.status === 'WAITING_APPROVAL') return denied()
    assertTaskTransition(task.status, status, action.action === 'retry')
    const now = Date.now(), actor = caller.userId
    let progress = task.lanePointers, runId = run.runId
    if (action.action === 'retry') {
      if (run.status !== 'FAILED') return invalid()
      progress = null
      runId = await this.enqueue(taskId, actor, run.attempt + 1, workflowRevision, now)
    } else {
      if (status === 'PENDING') return invalid()
      const runState: BusinessRunState = status === 'CLOSED' ? 'SUCCEEDED' : status === 'WAITING' ? 'WAITING_APPROVAL' : status
      if (graph && status === 'RUNNING' && task.status === 'PENDING') {
        progress = this.policy.start({ graph, workflowRevision, runId, attempt: run.attempt })
      } else if (graph && progress && status === 'WAITING') {
        for (const node of active(progress)) {
          progress = this.policy.advance({ graph, workflowRevision, progress,
            command: { action: 'wait', nodeId: node.nodeId, wait: 'approval' } })
        }
      } else if (graph && progress && status === 'RUNNING' && task.status === 'WAITING') {
        for (const node of active(progress)) {
          if (node.state !== 'running') progress = this.policy.advance({ graph, workflowRevision, progress,
            command: { action: 'resume', nodeId: node.nodeId } })
        }
      }
      const payload = { from: task.status, to: status, workflowRevision, progress }
      // A verification pause leaves the scheduler RUNNING. Resuming it is a progress event.
      const event = run.status === 'RUNNING' && task.status === 'WAITING' && status === 'RUNNING' ? 'progress' : action.action
      await this.recordRun(run, runState, actor, event, payload, now)
    }
    await this.updateTask(row, status, progress, actor, now)
    await this.audit(caller, taskId, action.action, { runId, from: task.status, to: status, workflowRevision }, now)
    return this.detail(await this.row(taskId))
  }

  /** Internal only. Workers identify the exact attempt and step version, never provide a pointer or a graph. */
  async advance(actor: string, taskId: string, runId: string, expectedRunVersion: number, command: TaskWorkflowProgressCommand) {
    const row = await this.row(taskId), task = await this.detail(row)
    const { run, lanePointers: previous, workflowGraph: graph, workflowRevision } = task
    if (run.runId !== runId || run.version !== expectedRunVersion) return conflict()
    if (run.cancelRequested || run.status !== 'RUNNING' || task.status !== 'RUNNING' || !previous || !graph ||
        command.action === 'resume' || previous.runId !== runId || previous.attempt !== run.attempt ||
        previous.workflowRevision !== workflowRevision) return invalid()
    const progress = this.policy.advance({ graph, workflowRevision, progress: previous, command })
    const nodes = active(progress)
    const approval = nodes.some(node => node.state === 'approval')
    const state = approval || nodes.some(node => node.state === 'verification') ? 'WAITING' : nodes.length ? 'RUNNING' : 'CLOSED'
    const target = approval ? 'WAITING_APPROVAL' : state === 'CLOSED' ? 'SUCCEEDED' : 'RUNNING'
    if (state !== task.status) assertTaskTransition(task.status, state)
    const now = Date.now()
    await this.recordRun(run, target, actor, 'progress', { command, progress }, now)
    await this.updateTask(row, state, progress, actor, now)
    if (state !== task.status) await this.audit({ userId: actor, permissions: [] }, taskId, 'progress',
      { runId, from: task.status, to: state, workflowRevision }, now)
    return this.detail(await this.row(taskId))
  }
}
