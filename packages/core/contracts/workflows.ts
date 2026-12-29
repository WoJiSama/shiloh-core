import type { TableSpec } from './persistence.js'

export type WorkflowVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE'
export type WorkflowNodeKind = 'trigger' | 'cli' | 'agent' | 'if' | 'approval' | 'finish'
export type WorkflowTool = 'agy' | 'codex' | 'deepseekHarness'
export type WorkflowTriggerMode = 'manual' | 'schedule' | 'idle-quota' | 'github'
export type WorkflowPort = { side: 'top' | 'right' | 'bottom' | 'left'; offset: number }

export type WorkflowTarget = {
  deviceId: string
  workspaceId: string
  tool: WorkflowTool
  permission: 'read-only' | 'worktree' | 'approve-write'
  allowNativeSubagents?: boolean
  continueSession?: boolean
  includeExperience?: boolean
}

export type WorkflowCondition =
  | { kind: 'exit-code'; expected: number }
  | { kind: 'ci-green' }
  | { kind: 'verdict'; goal?: string }

export type WorkflowNode = {
  id: string
  kind: WorkflowNodeKind
  label: string
  x?: number
  y?: number
  goal?: string
  target?: WorkflowTarget
  agentId?: string
  triggerMode?: WorkflowTriggerMode
  schedule?: string
  condition?: WorkflowCondition
  loopLimit?: number
  cost?: number
}

export type WorkflowEdge = {
  id: string
  from: string
  to: string
  when?: WorkflowVerdict
  fromPort?: WorkflowPort
  toPort?: WorkflowPort
}

export type WorkflowGraph = {
  id: string
  title: string
  nodes: readonly WorkflowNode[]
  edges: readonly WorkflowEdge[]
  limits: { maxSteps: number; maxBudget: number; maxTimeMs: number }
}

export type WorkflowDefinition = {
  graph: WorkflowGraph
  hash: string
  revision: number
  grantGeneration: number
  grantExpiresMs: number
}

export type WorkflowTaskBook = { content: string; sha256: string } | { path: string; sha256: string }

export type WorkflowHandoff = {
  summary?: string
  taskBook?: WorkflowTaskBook
  changedFiles?: readonly string[]
  errors?: readonly string[]
  artifacts?: readonly string[]
  exitCode?: number
  ciGreen?: boolean
  verdict?: WorkflowVerdict
  sessionRef?: string
}

export type WorkflowBlackboard = {
  trigger: { taskBook?: WorkflowTaskBook }
  shared: readonly { stepId: string; nodeId: string; output: WorkflowHandoff }[]
  input: readonly { stepId: string; nodeId: string; output: WorkflowHandoff }[]
}

export type WorkflowStepState = 'READY' | 'WAITING_APPROVAL' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' | 'STOPPED'
export type WorkflowRunState = 'RUNNING' | 'PAUSED' | 'SUCCEEDED' | 'STOPPED'

export type WorkflowStep = {
  id: string
  nodeId: string
  state: WorkflowStepState
  inputIds: string[]
  output?: WorkflowHandoff
  approved?: boolean
  waitReason?: 'approval' | 'loop_limit' | 'inconclusive'
  verdict?: WorkflowVerdict
  leaseId?: string
  leaseUntilMs?: number
  resolution?: 'replaced'
  phase?: 'plan' | 'execute'
  completionHash?: string
}

export type WorkflowRun = {
  id: string
  workflowId: string
  graph: WorkflowGraph
  hash: string
  grantGeneration: number
  status: WorkflowRunState
  taskBook?: WorkflowTaskBook
  createdMs: number
  deadlineMs: number
  steps: WorkflowStep[]
  loopCounts: Record<string, number>
  budgetUsed: number
  dispatchedSteps: number
  pauseReason?: 'steps_limit' | 'budget_limit' | 'deadline'
}

export type WorkflowClaim = {
  runId: string
  stepId: string
  leaseId: string
  leaseUntilMs: number
  node: WorkflowNode
  phase?: 'plan' | 'execute'
  blackboard: WorkflowBlackboard
  sessionRef?: string
}

export type WorkflowCompletion = {
  /** Set only by the trusted dispatch bridge before native launch or release of a briefing. */
  notStarted?: true
  leaseId: string
  status: 'success' | 'failure' | 'unknown'
  output?: WorkflowHandoff
}

export type WorkflowDecision = { action: 'approve' | 'retry' | 'add_round' | 'stop' | 'mark_not_executed'; stepId?: string }
export type WorkflowGrant = { hash: string; expectedGeneration: number; expiresMs: number }
export type WorkflowTrigger = { requestId: string; taskBook?: WorkflowTaskBook }

export const workflowTables: readonly TableSpec[] = [
  { name: 'workflow_revisions', fields: { workflow_id:'id', revision_no:'int', graph_hash:'id', graph_json:'text' }, key:['workflow_id','revision_no'] },
  { name: 'workflow_definitions', fields: {
    workflow_id: 'id', graph_json: 'text', graph_hash: 'id', revision_no: 'int',
    grant_generation: 'int', grant_until_ms: 'int',
  }, key: ['workflow_id'] },
  { name: 'workflow_runs', fields: {
    run_id: 'id', workflow_id: 'id', request_hash: 'id', state_code: 'id', run_json: 'text', created_ms: 'int',
  }, key: ['run_id'], indexes: [['workflow_id', 'created_ms'], ['state_code', 'created_ms']] },
  { name: 'workflow_scope_lock', fields: { lock_id: 'id' }, key: ['lock_id'] },
]
