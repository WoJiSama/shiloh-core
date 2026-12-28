import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ExecutionOutcome, ExecutionRecord } from '../../../packages/core/contracts/execution.js'
import type { ExecutionStore } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import type { PluginData, PluginInvocation } from '../../../packages/plugin-sdk/contracts/pluginSdk.js'

export interface DagNode {
  readonly id: string
  readonly capabilityId: string
  readonly input: PluginData
  readonly dependsOn: readonly string[]
  readonly maxAttempts: number
}

export interface DagObservation {
  readonly modality: 'text' | 'image' | 'audio' | 'video' | 'structured'
  readonly claim: string
  readonly value: string
}

export interface DagOutcome {
  readonly status: ExecutionOutcome
  readonly output?: PluginData
  readonly observations?: readonly DagObservation[]
}

type DagNodeStatus = ExecutionRecord['status'] | 'pending' | 'blocked' | 'evidence_pending'
interface NodeState {
  readonly id: string
  readonly status: DagNodeStatus
  readonly attempt: number
  readonly executionId: string | null
  readonly output: PluginData
}
export interface DagResult {
  readonly status: 'pending' | ExecutionOutcome | 'evidence_pending'
  readonly nodes: readonly NodeState[]
}
interface DagDefinition {
  readonly capabilityId: string
  readonly input: PluginData
  readonly nodes: readonly DagNode[]
}

interface DagRequest {
  readonly parent: PluginInvocation
  readonly nodes: readonly DagNode[]
  dispatch(child: PluginInvocation, dependencies: ReadonlyMap<string, PluginData>): Promise<DagOutcome>
}

const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u
const maxBytes = 64 * 1024

function normalizeNodes(input: readonly DagNode[]): DagNode[] {
  if (!input.length || input.length > 16) throw new Error('DAG node limit exceeded')
  const nodes = input.map(({ id, capabilityId, input, dependsOn, maxAttempts }) => ({
    id, capabilityId, input, dependsOn: [...dependsOn].sort(), maxAttempts,
  })).sort((a, b) => a.id.localeCompare(b.id))
  const ids = new Set(nodes.map(node => node.id))
  if (ids.size !== nodes.length || nodes.some(node =>
    !identifier.test(node.id) || !identifier.test(node.capabilityId) ||
    !Number.isSafeInteger(node.maxAttempts) || node.maxAttempts < 1 || node.maxAttempts > 8 ||
    node.input === undefined || new Set(node.dependsOn).size !== node.dependsOn.length || node.dependsOn.some(id => !ids.has(id)))) {
    throw new Error('Invalid DAG definition')
  }
  const ordered = new Set<string>()
  while (ordered.size < nodes.length) {
    const previous = ordered.size
    for (const node of nodes) {
      if (node.dependsOn.every(id => ordered.has(id))) ordered.add(node.id)
    }
    if (previous === ordered.size) throw new Error('Dependency cycle')
  }
  return nodes
}

function conflicting(observations: readonly DagObservation[]): boolean {
  const claims = new Map<string, Map<DagObservation['modality'], string>>()
  let conflict = false
  for (const { modality, claim, value } of observations) {
    if (!['text', 'image', 'audio', 'video', 'structured'].includes(modality) ||
        typeof claim !== 'string' || !claim.trim() || typeof value !== 'string' || !value.trim()) {
      throw new Error('Invalid DAG evidence observation')
    }
    const known = claims.get(claim) ?? new Map<DagObservation['modality'], string>()
    conflict ||= [...known].some(([source, previous]) => source !== modality && previous !== value)
    known.set(modality, value)
    claims.set(claim, known)
  }
  return conflict
}

function bounded<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    void Promise.resolve().then(() => {
      signal.throwIfAborted()
      return operation()
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function createStandaloneDag({ db, executions, now }: {
  readonly db: DatabaseSync
  readonly executions: ExecutionStore
  readonly now: () => number
}) {
  const readDefinition = db.prepare('SELECT definition_json AS json FROM execution_dags WHERE tenant_id=? AND owner_user_id=? AND execution_id=?')
  const writeDefinition = db.prepare('INSERT INTO execution_dags VALUES (?, ?, ?, ?)')
  const readPayload = db.prepare('SELECT data_json AS json FROM execution_dag_receipt_data WHERE tenant_id=? AND owner_user_id=? AND execution_id=?')
  const writePayload = db.prepare('INSERT INTO execution_dag_receipt_data VALUES (?, ?, ?, ?)')
  const latestChild = db.prepare(`
    SELECT execution_id AS id FROM executions
      WHERE tenant_id=? AND owner_user_id=? AND task_id=?
      ORDER BY attempt DESC LIMIT 1
  `)

  function parentRecord(parent: PluginInvocation): ExecutionRecord {
    const run = executions.getExecution(parent)
    if (!run || run.taskId !== parent.taskId || run.agentId !== parent.agentId ||
        run.principalId !== parent.principalId || run.policyVersion !== parent.policyVersion ||
        run.correlationId !== parent.correlationId) {
      throw new Error('DAG parent authority mismatch')
    }
    return run
  }

  function liveDeadline(parent: ExecutionRecord): number {
    const lease = executions.getLease(parent)
    const task = executions.getTask(parent)
    if (task?.cancelledAt !== null || parent.status !== 'running' || !lease ||
        lease.revokedAt !== null || lease.expiresAt <= now() || parent.deadlineMs <= now()) {
      throw new Error('DAG requires a live parent execution')
    }
    return Math.min(lease.expiresAt, parent.deadlineMs)
  }

  function taskId(parent: ExecutionRecord, node: DagNode): string {
    return 'dag:' + digest(JSON.stringify([parent.executionId, node.id]))
  }

  function snapshot(parent: ExecutionRecord, nodes: readonly DagNode[]): DagResult {
    const current = nodes.map<Omit<NodeState, 'status'> & { status: DagNodeStatus }>(node => {
      const id = latestChild.get(parent.tenantId, parent.ownerUserId, taskId(parent, node))?.id
      const run = typeof id === 'string' ? executions.getExecution({ ...parent, executionId: id }) : null
      const raw = run && readPayload.get(run.tenantId, run.ownerUserId, run.executionId)?.json
      const receipts = typeof raw === 'string' && run ? executions.listReceipts(run) : []
      const receipt = receipts.at(-1)
      const payload = typeof raw === 'string' && receipt?.evidenceSha256 === digest(raw)
        ? JSON.parse(raw) as { output: PluginData; conflict: boolean } : null
      const status: DagNodeStatus = run?.status === 'unknown' && payload?.conflict ? 'evidence_pending' : run?.status ?? 'pending'
      return { id: node.id, status, attempt: run?.attempt ?? 0, executionId: run?.executionId ?? null,
        output: status === 'succeeded' ? payload?.output ?? null : null }
    })
    const byId = new Map(current.map(node => [node.id, node]))
    for (const node of nodes) {
      const state = byId.get(node.id)!
      if (state.status === 'pending' && node.dependsOn.some(id => byId.get(id)?.status !== 'succeeded')) state.status = 'blocked'
    }
    let status: DagResult['status'] = 'pending'
    if (current.some(node => node.status === 'evidence_pending')) status = 'evidence_pending'
    else if (current.some(node => node.status === 'unknown')) status = 'unknown'
    else if (current.every(node => node.status === 'succeeded')) status = 'succeeded'
    else if (current.some(node => node.status === 'failed' || node.status === 'cancelled')) status = 'failed'
    return { status, nodes: current }
  }

  function inspect(parent: PluginInvocation): DagResult | null {
    const run = parentRecord(parent)
    const definition = readDefinition.get(run.tenantId, run.ownerUserId, run.executionId)?.json
    if (typeof definition !== 'string') return null
    executions.expireLeases({ ...run, now: now() })
    return snapshot(run, (JSON.parse(definition) as DagDefinition).nodes)
  }

  async function run(request: DagRequest): Promise<DagResult> {
    const parent = { ...request.parent }
    parent.signal.throwIfAborted()
    const parentRun = parentRecord(parent)
    const deadline = liveDeadline(parentRun)
    const definition: DagDefinition = { capabilityId: parent.capabilityId, input: parent.input, nodes: normalizeNodes(request.nodes) }
    const json = JSON.stringify(definition)
    if (Buffer.byteLength(json) > maxBytes) throw new Error('DAG definition exceeds byte budget')
    const { nodes } = JSON.parse(json) as DagDefinition
    const existing = readDefinition.get(parentRun.tenantId, parentRun.ownerUserId, parentRun.executionId)
    if (existing && existing.json !== json) throw new Error('DAG subject is immutable')
    if (!existing) {
      const budget = nodes.reduce((total, node) => total + node.maxAttempts, 0)
      if (executions.getTask(parentRun)!.remainingBudget < budget) throw new Error('DAG exceeds parent execution budget')
      writeDefinition.run(parentRun.tenantId, parentRun.ownerUserId, parentRun.executionId, json)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('DAG lease expired')), deadline - now())
    const signal = AbortSignal.any([parent.signal, controller.signal])
    const visited = new Set<string>()
    const dispatch = request.dispatch

    async function execute(node: DagNode, state: NodeState, dependencies: ReadonlyMap<string, PluginData>) {
      signal.throwIfAborted()
      liveDeadline(parentRecord(parent))
      const { commitmentId, ...authority } = parentRun
      const lookup = { ...authority, taskId: taskId(parentRun, node) }
      const subject = digest(JSON.stringify(node))
      const task = executions.getTask(lookup) ?? executions.createTask({
        ...lookup, parentTaskId: parentRun.taskId, parentExecutionId: parentRun.executionId,
        ...(commitmentId === null ? {} : { commitmentId }),
        subject, budgetUnits: node.maxAttempts, maxAttempts: node.maxAttempts, deadlineMs: deadline, now: now(),
      })
      if (task.subject !== subject || task.parentTaskId !== parentRun.taskId || task.parentExecutionId !== parentRun.executionId) {
        throw new Error('DAG child authority mismatch')
      }
      const expectedAttempt = state.attempt + 1
      const approvalId = 'dag:' + digest(JSON.stringify([task.taskId, expectedAttempt]))
      if (!executions.getApproval({ ...task, approvalId })) {
        executions.requestApproval({ ...task, approvalId, expectedAttempt, now: now() })
      }
      const child = executions.approveAndDispatch({ ...task, approvalId, executionId: randomUUID(),
        leaseExpiresAt: deadline, now: now() })
      executions.startExecution({ ...child, now: now() })
      let outcome: DagOutcome
      let payload: string
      let status: ExecutionOutcome
      try {
        outcome = await bounded(signal, () => dispatch({ ...parent, taskId: child.taskId, executionId: child.executionId,
          capabilityId: node.capabilityId, input: node.input, signal }, dependencies))
        signal.throwIfAborted()
        if (!['succeeded', 'failed', 'unknown'].includes(outcome.status)) throw new Error('Invalid DAG outcome')
        const observations = outcome.observations ?? []
        const conflict = conflicting(observations)
        status = conflict ? 'unknown' : outcome.status
        payload = JSON.stringify({ output: outcome.output ?? null, conflict, observations })
        if (Buffer.byteLength(payload) > maxBytes) throw new Error('DAG evidence exceeds byte budget')
        liveDeadline(parentRecord(parent))
      } catch {
        status = 'unknown'
        payload = JSON.stringify({ output: null, conflict: false, observations: [] })
      }
      if (now() >= deadline) {
        executions.expireLeases({ ...child, now: now() })
      } else if (executions.getExecution(child)?.status === 'running') {
        const { tenantId, ownerUserId, executionId, deviceId, leaseGeneration } = child
        executions.acceptReceipt({ tenantId, ownerUserId, executionId, deviceId, leaseGeneration,
          now: now(), status, evidenceSha256: digest(payload) }, () => {
          writePayload.run(child.tenantId, child.ownerUserId, child.executionId, payload)
        })
      }
    }

    try {
      for (;;) {
        signal.throwIfAborted()
        const result = snapshot(parentRun, nodes)
        const states = new Map(result.nodes.map(state => [state.id, state]))
        const ready = nodes.filter(node => {
          const state = states.get(node.id)!
          return !visited.has(node.id) && state.attempt < node.maxAttempts &&
            ['pending', 'failed'].includes(state.status) &&
            node.dependsOn.every(id => states.get(id)?.status === 'succeeded')
        })
        if (!ready.length) return result
        const settled = await Promise.allSettled(ready.map(node => {
          visited.add(node.id)
          return execute(node, states.get(node.id)!, new Map(node.dependsOn.map(id => [id, states.get(id)!.output])))
        }))
        const rejected = settled.find(result => result.status === 'rejected')
        if (rejected) throw rejected.reason
      }
    } finally {
      clearTimeout(timer)
    }
  }

  return { run, inspect }
}

export type StandaloneDag = ReturnType<typeof createStandaloneDag>

const metrics = { device: 'device', execution: 'execution' } as const
const summaryCapability = 'hub-health-summary'

export async function executeBatchInspection(
  request: PluginInvocation,
  dag: StandaloneDag,
  dispatchChild: (child: PluginInvocation) => Promise<PluginData>,
): Promise<PluginData> {
  const input = request.input as { scope?: unknown } | null
  if (!input || input.scope !== 'hub' || Object.keys(input).length !== 1) throw new Error('Unsupported inspection scope')
  const run = () => dag.run({
    parent: request,
    nodes: [
      ...Object.entries(metrics).map(([id, view]) => ({
        id, capabilityId: 'hub.health', input: { view }, dependsOn: [], maxAttempts: 2,
      })),
      { id: 'summary', capabilityId: summaryCapability, input: null, dependsOn: ['device', 'execution'], maxAttempts: 1 },
    ],
    async dispatch(child, dependencies) {
      if (child.capabilityId === summaryCapability) {
        const unknownExecutions = dependencies.get('execution')
        const onlineDevices = dependencies.get('device')
        if (typeof unknownExecutions !== 'number' || typeof onlineDevices !== 'number') return { status: 'failed' }
        return { status: 'succeeded', output: { unknownExecutions, onlineDevices } }
      }
      let raw: PluginData
      try {
        raw = await dispatchChild(child)
      } catch {
        child.signal.throwIfAborted()
        // The locked leaf only reads counters. A completed call error confirms no count was obtained.
        return { status: 'failed' }
      }
      const expected = (child.input as { view: string }).view
      const data = raw as { metric?: unknown; count?: unknown } | null
      if (data?.metric !== expected || typeof data.count !== 'number' || !Number.isSafeInteger(data.count) || data.count < 0) {
        return { status: 'failed' }
      }
      return { status: 'succeeded', output: data.count }
    },
  })
  let result = await run()
  if (result.nodes.some(node => node.status === 'failed' && node.attempt === 1 && node.id !== 'summary')) result = await run()
  const summary = result.nodes.find(node => node.id === 'summary')?.output
  return {
    status: result.status,
    ...(summary as { unknownExecutions: number; onlineDevices: number } | null),
    nodes: result.nodes.map(({ id, status, attempt }) => ({ id, status, attempt })),
  }
}
