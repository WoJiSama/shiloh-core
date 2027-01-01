import { AgentConsoleError, type AgentConsoleErrorCode } from './agentConsole.js'
import type { TableSpec } from './persistence.js'
import type { WorkflowGraph, WorkflowVerdict } from './workflows.js'

export class BusinessTaskError extends AgentConsoleError {
  constructor(code: AgentConsoleErrorCode) { super(code) }
}
export const taskPermissions = ['*', 'tasks.submit', 'tasks.submit.as_any', 'tasks.read.own', 'tasks.read.all',
  'tasks.edit_workflow', 'tasks.transition', 'tasks.approve', 'roles.manage', 'clients.manage'] as const
export type TaskPermission = typeof taskPermissions[number]
export function hasTaskPermission(permissions: readonly TaskPermission[], permission: TaskPermission) {
  return permissions.includes('*') || permissions.includes(permission)
}

export type BusinessTaskState = 'PENDING' | 'RUNNING' | 'WAITING' | 'CLOSED' | 'FAILED' | 'CANCELLED'
export type BusinessRunState = 'QUEUED' | 'RUNNING' | 'WAITING_APPROVAL' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED'
const taskEdges: Record<BusinessTaskState, readonly BusinessTaskState[]> = {
  PENDING: ['RUNNING','FAILED','CANCELLED'], RUNNING: ['WAITING','CLOSED','FAILED','CANCELLED'],
  WAITING: ['RUNNING','FAILED','CANCELLED'], FAILED: ['PENDING'], CLOSED: [], CANCELLED: [],
}
const runEdges: Record<BusinessRunState, readonly BusinessRunState[]> = {
  QUEUED: ['RUNNING','FAILED','CANCELLED'], RUNNING: ['WAITING_APPROVAL','SUCCEEDED','FAILED','CANCELLED'],
  WAITING_APPROVAL: ['RUNNING','FAILED','CANCELLED'], SUCCEEDED: [], FAILED: [], CANCELLED: [],
}
export function assertTaskTransition(from: BusinessTaskState, to: BusinessTaskState, retry = false) {
  if (!taskEdges[from]?.includes(to) || (from === 'FAILED') !== retry) throw new BusinessTaskError('invalid_state_transition')
}
export function assertRunTransition(from: BusinessRunState, to: BusinessRunState) {
  if (!runEdges[from]?.includes(to)) throw new BusinessTaskError('invalid_state_transition')
}

/** Sort before serializing, including integer-like property names. Never trim user strings. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) throw new BusinessTaskError('validation_error')
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value)
  // PostgreSQL text cannot contain NUL. Reject malformed UTF-16 before driver conversion or hashing.
  if (typeof value === 'string' && !/[\u0000\uD800-\uDFFF]/u.test(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item, depth + 1)).join(',') + ']'
  if (value && typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const obj = value as Record<string, unknown>
    return '{' + Object.keys(obj).sort().map(key => canonicalJson(key, depth + 1) + ':' + canonicalJson(obj[key], depth + 1)).join(',') + '}'
  }
  throw new BusinessTaskError('validation_error')
}

export interface TaskWorkflowLaneProgress {
  laneId: string | null
  completedNodeIds: string[]
  active: { nodeId: string; state: 'running' | 'approval' | 'verification' }[]
}
export interface TaskWorkflowProgress {
  runId: string
  attempt: number
  workflowRevision: number
  steps: number
  lanes: TaskWorkflowLaneProgress[]
  traversedEdgeIds: string[]
  loopCounts: Record<string, number>
}
export type TaskWorkflowProgressCommand =
  | { nodeId: string; action: 'complete'; verdict?: WorkflowVerdict }
  | { nodeId: string; action: 'wait'; wait: 'approval' | 'verification' }
  | { nodeId: string; action: 'resume' }
export interface TaskWorkflowPolicy {
  validateGraph(value: unknown): WorkflowGraph
  validateEdit(input: { state: BusinessTaskState; graph: WorkflowGraph | null; progress: TaskWorkflowProgress | null; replacement: unknown }): WorkflowGraph
  start(input: { graph: WorkflowGraph; workflowRevision: number; runId: string; attempt: number }): TaskWorkflowProgress
  advance(input: { graph: WorkflowGraph; workflowRevision: number; progress: TaskWorkflowProgress; command: TaskWorkflowProgressCommand }): TaskWorkflowProgress
}

export interface BusinessTaskSubmission {
  title: string
  description?: string
  subject_ref: Record<string, unknown>
  packId?: string
  submitterUserId?: string
  baselineWorkflowId?: string
  workflowGraph?: WorkflowGraph
  attachments?: Record<string, unknown>[]
}
export interface BusinessTaskRun {
  runId: string
  attempt: number
  status: BusinessRunState
  version: number
  lastEventSeq: number
  createdMs: number
  updatedMs: number
  cancelRequested: boolean
}
export interface BusinessTaskSummary {
  taskId: string
  submitterUserId: string
  title: string
  status: BusinessTaskState
  version: number
  createdMs: number
  updatedMs: number
  workflowRevision: number
}
export type BusinessTaskReceipt = Pick<BusinessTaskSummary, 'taskId' | 'status'>
export interface BusinessTask extends BusinessTaskSummary {
  description: string
  subject_ref: Record<string, unknown>
  packId: string | null
  sourceKind: 'console' | 'external'
  baselineOwnerUserId: string | null
  baselineWorkflowId: string | null
  baselineWorkflowRev: number
  workflowGraph: WorkflowGraph | null
  lanePointers: TaskWorkflowProgress | null
  attachments: Record<string, unknown>[]
  run: BusinessTaskRun
}
export type BusinessTaskAction =
  | { action: 'transition'; status: BusinessTaskState; expectedVersion: number }
  | { action: 'retry' | 'approve' | 'reject'; expectedVersion: number }

const taskFK = { columns: ['task_id'], table: 'platform_tasks', references: ['task_id'] }
const userFK = (column: string) => ({ columns: [column], table: 'platform_users', references: ['user_id'] })
const times = { created_ms: 'int', updated_ms: 'int' } as const
/** Frozen migration v35. All keys and references include the root directory partition. */
export const businessTaskTables: readonly TableSpec[] = [
  { name: 'platform_roles', key: ['role_id'], fields: {
    role_id: 'id', role_name: 'id', permissions_json: 'text', revision_no: 'int', ...times,
  }, uniqueIndexes: [{ columns: ['role_name'] }] },
  { name: 'platform_user_roles', key: ['user_id','role_id'], fields: { user_id: 'id', role_id: 'id' },
    indexes: [['role_id']], foreignKeys: [userFK('user_id'), { columns: ['role_id'], table: 'platform_roles', references: ['role_id'] }] },
  { name: 'platform_external_clients', key: ['client_id'], fields: {
    client_id: 'id', client_name: 'id', secret_hash: 'id', default_submitter_user_id: 'id', permissions_json: 'text',
    baseline_ids_json: 'text', revision_no: 'int', disabled_ms: 'int', ...times,
  }, indexes: [['default_submitter_user_id']] },
  { name: 'platform_tasks', key: ['task_id'], fields: {
    task_id: 'id', submitter_user_id: 'id', source_kind: 'id', source_client_id: 'id', idempotency_key: 'id',
    request_hash: 'id', pack_id: 'id', title: 'text', description_text: 'text', subject_ref_json: 'text', subject_ref_hash: 'id',
    baseline_owner_user_id: 'id', baseline_workflow_id: 'id', baseline_workflow_rev: 'int',
    status_code: 'id', version_no: 'int', workflow_graph_json: 'text', workflow_revision: 'int', lane_pointers_json: 'text', ...times,
  }, indexes: [['created_ms','task_id'],['submitter_user_id','created_ms','task_id']],
    uniqueIndexes: [{ columns: ['submitter_user_id','idempotency_key'] }], foreignKeys: [userFK('submitter_user_id')],
    immutableColumns: ['tenant_id','owner_user_id','task_id','created_ms','submitter_user_id','source_kind','source_client_id',
      'idempotency_key','request_hash','pack_id','title','description_text','subject_ref_json','subject_ref_hash',
      'baseline_owner_user_id','baseline_workflow_id','baseline_workflow_rev'] },
  { name: 'platform_task_workflow_revisions', key: ['task_id','revision_no'], fields: {
    task_id: 'id', revision_no: 'int', graph_json: 'text', graph_hash: 'id', created_ms: 'int',
  }, foreignKeys: [taskFK], appendOnly: true },
  { name: 'platform_task_runs', key: ['run_id'], fields: {
    run_id: 'id', task_id: 'id', attempt: 'int', status_code: 'id', version_no: 'int', last_event_seq: 'int',
    claimed_by: 'id', timeout_ms: 'int', cancel_requested: 'int', ...times,
  }, foreignKeys: [taskFK], uniqueIndexes: [{ columns: ['task_id','attempt'] },
    { columns: ['task_id'], whereIn: { column: 'status_code', values: ['QUEUED','RUNNING','WAITING_APPROVAL'] } }] },
  { name: 'platform_task_run_events', key: ['run_id','seq'], fields: {
    run_id: 'id', seq: 'int', event_kind: 'id', payload_json: 'text', created_ms: 'int',
  }, foreignKeys: [{ columns: ['run_id'], table: 'platform_task_runs', references: ['run_id'] }], appendOnly: true },
  { name: 'platform_task_attachments', key: ['task_id','position_no'], fields: {
    task_id: 'id', position_no: 'int', metadata_json: 'text', created_ms: 'int',
  }, foreignKeys: [taskFK] },
  { name: 'platform_task_audit_logs', key: ['audit_id'], fields: {
    audit_id: 'id', task_id: 'id', action_kind: 'id', payload_json: 'text', created_ms: 'int',
  }, indexes: [['task_id','created_ms']], foreignKeys: [taskFK], appendOnly: true },
]
