import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  assertRunTransition, assertTaskTransition, canonicalJson, type BusinessRunState, type BusinessTaskState,
} from '../../packages/core/contracts/businessTasks.js'
import type { SqlExecutor, SqlValue } from '../../packages/core/contracts/persistence.js'
import type { WorkflowGraph } from '../../packages/core/contracts/workflows.js'
import { taskWorkflowPolicy } from '../../packages/core/control-plane/workflows/infrastructure/taskWorkflowHotEdit.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { BusinessTaskStore, type TaskCaller } from '../../packages/core/storage-sql/tasks/infrastructure/businessTaskStore.js'

const root = { tenantId: 'tenant', ownerUserId: 'root' }
const admin: TaskCaller = { userId: 'root', permissions: ['*'] }
const member: TaskCaller = { userId: 'member', permissions: ['tasks.submit', 'tasks.read.own', 'tasks.edit_workflow'] }
const approver: TaskCaller = { userId: 'review', permissions: ['tasks.read.all', 'tasks.approve'] }
const job = { title: '中文🍀', subject_ref: { z: ' 中文 ', a: [{ 2: false, 10: null }] }, attachments: [{ name: 'one' }, { name: 'two' }] }
const graph: WorkflowGraph = {
  id: 'invoice', title: 'Private invoice review', limits: { maxSteps: 20, maxBudget: 10, maxTimeMs: 2000 },
  nodes: [
    { id: 'start', kind: 'trigger', label: 'Start' },
    { id: 'approve', kind: 'approval', label: 'Approve' },
    { id: 'finish', kind: 'finish', label: 'Finish' },
  ],
  edges: [{ id: 'start-review', from: 'start', to: 'approve' }, { id: 'approved', from: 'approve', to: 'finish' }],
}
async function fixture(t: TestContext) {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  for (const id of ['root', 'member', 'review']) {
    await db.execute('INSERT INTO platform_users VALUES (?,?,?,?,?,?,?)', ['tenant', 'root', 'root', id, 'member', 1, 1])
    await db.execute('INSERT INTO identity_bindings VALUES (?,?,?,?,?,?,?)', ['tenant', 'root', 'root', id, id, 'console', 0])
  }
  function use<T>(work: (store: BusinessTaskStore) => Promise<T>) {
    return db.transaction(tx => work(new BusinessTaskStore(tx, root, taskWorkflowPolicy)))
  }
  const move = (taskId: string, expectedVersion: number, status: BusinessTaskState) =>
    use(store => store.transition(admin, taskId, { action: 'transition', status, expectedVersion }))
  return { db, use, move }
}

test('both six-state transition matrices reject all other edges and require an explicit retry', () => {
  const tasks: Record<BusinessTaskState, BusinessTaskState[]> = {
    PENDING: ['RUNNING', 'FAILED', 'CANCELLED'], RUNNING: ['WAITING', 'CLOSED', 'FAILED', 'CANCELLED'],
    WAITING: ['RUNNING', 'FAILED', 'CANCELLED'], FAILED: [], CLOSED: [], CANCELLED: [],
  }
  const runs: Record<BusinessRunState, BusinessRunState[]> = {
    QUEUED: ['RUNNING', 'FAILED', 'CANCELLED'], RUNNING: ['WAITING_APPROVAL', 'SUCCEEDED', 'FAILED', 'CANCELLED'],
    WAITING_APPROVAL: ['RUNNING', 'FAILED', 'CANCELLED'], SUCCEEDED: [], FAILED: [], CANCELLED: [],
  }
  const check = (allowed: boolean, fn: () => void) => allowed ? assert.doesNotThrow(fn) : assert.throws(fn, { code: 'invalid_state_transition' })
  const states = Object.keys(tasks) as BusinessTaskState[]
  for (const from of states) for (const to of states) {
    check(tasks[from].includes(to), () => assertTaskTransition(from, to))
    check(from === 'FAILED' && to === 'PENDING', () => assertTaskTransition(from, to, true))
  }
  const scheduler = Object.keys(runs) as BusinessRunState[]
  for (const from of scheduler) for (const to of scheduler) check(runs[from].includes(to), () => assertRunTransition(from, to))
})

test('canonical submission, metadata and all related rows commit exactly once under concurrent replay', async t => {
  const { db, use, move } = await fixture(t)
  assert.equal(canonicalJson(job.subject_ref), '{"a":[{"10":null,"2":false}],"z":" 中文 "}')
  const input = { ...job, workflowGraph: graph, packId: 'pack' }
  const results = await Promise.all(Array.from({ length: 40 }, () => use(store => store.submit(member, input, 'shared'))))
  assert.equal(results.filter(result => result.created).length, 1)
  const taskId = results[0]!.task.taskId
  assert(results.every(result => result.task.taskId === taskId))
  const task = await use(store => store.get(member, taskId))
  assert.deepEqual(task.attachments, job.attachments)
  assert.equal(task.packId, 'pack')
  assert.equal(task.run.lastEventSeq, 1)
  for (const table of ['platform_tasks', 'platform_task_runs', 'platform_task_audit_logs', 'platform_task_workflow_revisions', 'platform_task_run_events']) {
    assert.equal((await db.query('SELECT 1 FROM ' + table)).length, 1)
  }
  const row = await db.one('SELECT subject_ref_hash,request_hash FROM platform_tasks')
  const sha = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
  assert.equal(row?.subject_ref_hash, sha(job.subject_ref))
  assert.equal(row?.request_hash, sha(input))
  const current = await move(taskId, task.version, 'RUNNING')
  const replay = await use(store => store.submit(member, { ...input, subject_ref: { a: job.subject_ref.a, z: ' 中文 ' } }, 'shared'))
  assert.deepEqual(replay.task, current)
  await assert.rejects(use(store => store.submit(member, { ...input, attachments: [] }, 'shared')), { code: 'idempotency_key_conflict' })
})

test('offline SQL freeze prevents false task progress and success', async t => {
  const { db, use, move } = await fixture(t)
  const { freezePlatformSql } = await import(pathToFileURL(resolve('scripts/lib/platform-recovery.mjs')).href)
  const submit = async (key: string) => {
    const { task } = await use(store => store.submit(member, job, key))
    return use(store => store.get(admin, task.taskId))
  }
  const queued = await submit('offline-queued')
  const initial = await submit('offline-running')
  const running = await move(initial.taskId, initial.version, 'RUNNING')
  const waitingInitial = await submit('offline-waiting')
  const waitingStarted = await move(waitingInitial.taskId, waitingInitial.version, 'RUNNING')
  const waiting = await move(waitingStarted.taskId, waitingStarted.version, 'WAITING')
  const counts = await db.transaction<Record<string, number>>(tx => freezePlatformSql(tx, ['platform_task_runs']))
  assert.equal(counts.platform_task_runs, 3)
  for (const [task, state] of [[queued, 'RUNNING'], [running, 'CLOSED'], [waiting, 'RUNNING']] as const) {
    const frozen = await use(store => store.get(admin, task.taskId))
    assert.equal(frozen.run.cancelRequested, true)
    await assert.rejects(move(task.taskId, task.version, state), { code: 'invalid_state_transition' })
    assert.deepEqual(await use(store => store.get(admin, task.taskId)), frozen)
  }
  await assert.rejects(use(store => store.transition(approver, waiting.taskId, {
    action: 'approve', expectedVersion: waiting.version,
  })), { code: 'invalid_state_transition' })
  assert.equal((await move(waiting.taskId, waiting.version, 'FAILED')).run.status, 'FAILED')
  assert.equal((await move(running.taskId, running.version, 'CANCELLED')).run.status, 'CANCELLED')
  assert.equal((await db.one("SELECT COUNT(*) AS total FROM platform_task_runs WHERE status_code='SUCCEEDED'"))?.total, 0)
})

test('MySQL warning handling accepts only the exact idempotency index and rolls back every other warning', async t => {
  const { db, use } = await fixture(t)
  // Simulate the mysql2 diagnostics while executing the data mutations against real SQLite.
  const submit = (warnings: { Code: number; Message: string }[]) => db.transaction(tx => {
    const mysql: SqlExecutor = {
      ...tx, dialect: 'mysql',
      execute(sql, values) {
        assert.match(sql, /^INSERT IGNORE INTO platform_tasks /u)
        return tx.execute(sql.replace('INSERT IGNORE', 'INSERT OR IGNORE'), values)
      },
      query<Row extends object>(sql: string, values: readonly SqlValue[] = []) {
        return sql === 'SHOW WARNINGS' ? Promise.resolve(warnings as unknown as Row[]) : tx.query<Row>(sql, values)
      },
    }
    return new BusinessTaskStore(mysql, root, taskWorkflowPolicy).submit(member, job, 'mysql')
  })
  const truncation = { Code: 1265, Message: 'Data truncated' }
  const duplicate = { Code: 1062, Message: "Duplicate entry for key 'platform_tasks.uq_platform_tasks_0'" }
  await assert.rejects(submit([truncation]), /Unexpected task insert warning/u)
  assert.equal((await db.query('SELECT 1 FROM platform_tasks')).length, 0)
  const original = await use(store => store.submit(member, job, 'mysql'))
  assert.deepEqual(await submit([duplicate]), { ...original, created: false })
  for (const warnings of [[], [truncation], [duplicate, truncation], [{ ...duplicate, Message: "Duplicate entry for key 'PRIMARY'" }]]) {
    await assert.rejects(submit(warnings), /Unexpected task insert warning/u)
  }
})

test('only the original submit-only actor and source get a minimal receipt, never read or edit privileges', async t => {
  const { use, move } = await fixture(t)
  const caller: TaskCaller = { userId: member.userId, permissions: ['tasks.submit'], client: { clientId: 'one', baselineIds: [] } }
  const { task } = await use(store => store.submit(caller, job, 'receipt'))
  assert.deepEqual(task, { taskId: task.taskId, status: 'PENDING' })
  await move(task.taskId, 1, 'RUNNING')
  assert.deepEqual(await use(store => store.submit(caller, job, 'receipt')), { created: false, task: { taskId: task.taskId, status: 'RUNNING' } })
  await assert.rejects(use(store => store.get(caller, task.taskId)), { code: 'task_not_found' })
  await assert.rejects(use(store => store.edit(caller, task.taskId, 0, graph)), { code: 'task_not_found' })
  const other = { ...caller, client: { clientId: 'two', baselineIds: [] } }
  await assert.rejects(use(store => store.submit(other, job, 'receipt')), { code: 'task_not_found' })
  await assert.rejects(use(store => store.submit({ ...caller, permissions: [] }, job, 'receipt')), { code: 'forbidden' })
})

test('personal baseline partitions, client allowlists and immutable copied revisions survive source deletion', async t => {
  const { db, use } = await fixture(t)
  for (const caller of [admin, member]) {
    const local = { ...graph, title: caller.userId }
    await db.execute('INSERT INTO workflow_definitions VALUES (?,?,?,?,?,?,?,?,?)',
      ['tenant', caller.userId, caller.userId, 'invoice', canonicalJson(local), 'hash', 7, 1, 0])
  }
  const request = { ...job, baselineWorkflowId: 'invoice' }
  const { task } = await use(store => store.submit(member, request, 'copy'))
  const instance = await use(store => store.get(member, task.taskId))
  assert.equal(instance.baselineOwnerUserId, member.userId)
  assert.equal(instance.baselineWorkflowRev, 7)
  assert.equal(instance.workflowGraph?.title, member.userId)
  const external = { ...member, client: { clientId: 'sender', baselineIds: ['invoice'] } }
  await assert.rejects(use(store => store.submit({ ...external, client: { ...external.client, baselineIds: [] } }, request, 'ext')),
    { code: 'forbidden' })
  const sibling = await use(store => store.submit(external, request, 'ext'))
  await use(store => store.edit(member, task.taskId, 1, graph))
  assert.equal((await use(store => store.get(member, sibling.task.taskId))).workflowGraph?.title, member.userId)
  assert.equal((await db.one('SELECT graph_json FROM workflow_definitions WHERE owner_user_id=?', [member.userId]))?.graph_json,
    canonicalJson({ ...graph, title: member.userId }))
  await db.execute('DELETE FROM workflow_definitions WHERE owner_user_id=?', [member.userId])
  await assert.rejects(use(store => store.submit(member, request, 'missing')), { code: 'validation_error' })
  const replay = await use(store => store.submit(member, request, 'copy'))
  assert.equal(replay.task.taskId, task.taskId)
  assert.equal(replay.created, false)
  const history = await use(store => store.revisions(member, task.taskId))
  assert.deepEqual(history.revisions.map(item => item.graph.title), [graph.title, member.userId])
})

test('revision zero mount, approval fencing and trusted completion use the edited exit and ordered run events', async t => {
  const { db, use, move } = await fixture(t)
  const { task: { taskId } } = await use(store => store.submit(member, job, 'mount'))
  const pending = await use(store => store.get(member, taskId))
  assert.equal(pending.workflowRevision, 0)
  assert.equal(pending.workflowGraph, null)
  const mounted = await use(store => store.edit(member, taskId, 0, graph))
  const start = await move(taskId, mounted.version, 'RUNNING')
  const runId = start.run.runId
  const complete = (version: number, nodeId: string) => use(store => store.advance('worker', taskId, runId, version, { action: 'complete', nodeId }))
  const waiting = await complete(start.run.version, 'start')
  assert.equal(waiting.status, 'WAITING')
  assert.equal(waiting.run.status, 'WAITING_APPROVAL')
  await assert.rejects(move(taskId, waiting.version, 'RUNNING'), { code: 'forbidden' })
  await assert.rejects(use(store => store.edit(member, taskId, 1, {
    ...graph, nodes: graph.nodes.map(n => n.id === 'approve' ? { ...n, label: 'different' } : n),
  })), { code: 'workflow_frozen_conflict' })
  const latest = { ...graph, nodes: graph.nodes.map(n => n.id === 'finish' ? { ...n, id: 'new-end' } : n),
    edges: graph.edges.map(e => e.id === 'approved' ? { id: 'latest', from: 'approve', to: 'new-end' } : e) }
  const edited = await use(store => store.edit(member, taskId, 1, latest))
  assert.equal(edited.lanePointers?.workflowRevision, 2)
  const approved = await use(store => store.transition(approver, taskId, { action: 'approve', expectedVersion: edited.version }))
  const advanced = await complete(approved.run.version, 'approve')
  assert.deepEqual(advanced.lanePointers?.traversedEdgeIds, ['start-review', 'latest'])
  await assert.rejects(complete(approved.run.version, 'approve'), { code: 'conflict' })
  const closed = await complete(advanced.run.version, 'new-end')
  assert.equal(closed.status, 'CLOSED')
  assert.equal(closed.run.status, 'SUCCEEDED')
  assert.deepEqual((await db.query('SELECT seq FROM platform_task_run_events ORDER BY seq')).map(row => row.seq), [1, 2, 3, 4, 5, 6])
  assert.equal(closed.run.lastEventSeq, 6)
  await assert.rejects(use(store => store.edit(member, taskId, 2, graph)), { code: 'invalid_state_transition' })
})

test('verification waits retain scheduler state and competing approval decisions cannot both commit', async t => {
  const { use, move } = await fixture(t)
  const { task: { taskId } } = await use(store => store.submit(member, { ...job, workflowGraph: graph }, 'pause'))
  const started = await move(taskId, 1, 'RUNNING')
  const verify = await use(store => store.advance('worker', taskId, started.run.runId, started.run.version,
    { action: 'wait', nodeId: 'start', wait: 'verification' }))
  assert.equal(verify.status, 'WAITING')
  assert.equal(verify.run.status, 'RUNNING')
  await assert.rejects(use(store => store.transition(approver, taskId, { action: 'approve', expectedVersion: verify.version })),
    { code: 'invalid_state_transition' })
  const resumed = await move(taskId, verify.version, 'RUNNING')
  const approval = await use(store => store.advance('worker', taskId, resumed.run.runId, resumed.run.version,
    { action: 'complete', nodeId: 'start' }))
  const race = await Promise.allSettled((['approve', 'reject'] as const).map(action =>
    use(store => store.transition(approver, taskId, { action, expectedVersion: approval.version }))))
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1)
  const current = await use(store => store.get(member, taskId))
  assert.equal(current.run.lastEventSeq, approval.run.lastEventSeq + 1)
  assert.equal(current.version, approval.version + 1)
  assert.ok(['CANCELLED', 'RUNNING'].includes(current.status))
})

test('retry races leave a single new attempt and retain failed history, rejection is final', async t => {
  const { db, use, move } = await fixture(t)
  const { task: { taskId } } = await use(store => store.submit(member, { ...job, workflowGraph: graph }, 'retry'))
  const started = await move(taskId, 1, 'RUNNING')
  const failed = await move(taskId, started.version, 'FAILED')
  await assert.rejects(use(store => store.edit(member, taskId, 1, graph)), { code: 'invalid_state_transition' })
  await assert.rejects(move(taskId, failed.version, 'PENDING'), { code: 'invalid_state_transition' })
  const retry = (actor: TaskCaller) => use(store => store.transition(actor, taskId, { action: 'retry', expectedVersion: failed.version }))
  await assert.rejects(retry(member), { code: 'forbidden' })
  const race = await Promise.allSettled([retry(admin), retry(admin)])
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1)
  const next = await use(store => store.get(admin, taskId))
  assert.equal(next.status, 'PENDING')
  assert.equal(next.run.status, 'QUEUED')
  assert.equal(next.run.attempt, 2)
  assert.notEqual(next.run.runId, failed.run.runId)
  assert.equal(next.lanePointers, null)
  const edited = await use(store => store.edit(member, taskId, 1, graph))
  const resumed = await move(taskId, edited.version, 'RUNNING')
  assert.equal(resumed.lanePointers?.attempt, 2)
  assert.equal(resumed.lanePointers?.workflowRevision, 2)
  const wait = await move(taskId, resumed.version, 'WAITING')
  assert.equal(wait.lanePointers?.lanes[0]?.active[0]?.state, 'approval')
  const cancelled = await use(store => store.transition(approver, taskId, { action: 'reject', expectedVersion: wait.version }))
  assert.equal(cancelled.status, 'CANCELLED')
  assert.equal(cancelled.run.cancelRequested, true)
  await assert.rejects(move(taskId, cancelled.version, 'RUNNING'), { code: 'invalid_state_transition' })
  const old = await db.query('SELECT event_kind FROM platform_task_run_events WHERE run_id=? ORDER BY seq', [failed.run.runId])
  assert.deepEqual(old.map(e => e.event_kind), ['queued', 'transition', 'transition'])
  assert.equal((await use(store => store.revisions(member, taskId))).revisions.length, 2)
})
