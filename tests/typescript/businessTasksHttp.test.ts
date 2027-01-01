import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { initializeStandardHost, openStandardHost, readStandardConfig } from '../../apps/server/bootstrap/standaloneStandardHost.js'
import type { BusinessTask, BusinessTaskSummary, TaskPermission } from '../../packages/core/contracts/businessTasks.js'
import type { WorkflowGraph } from '../../packages/core/contracts/workflows.js'

type Credentials = { cookie?: string; secret?: string }
type TaskResponse = { task: BusinessTask }
type TaskList = { tasks: BusinessTaskSummary[]; nextCursor: string | null; permissions: readonly TaskPermission[] }
type ApiError = { error: string }
type Identity = { userId: string; policyRevision: number }
type ExternalClient = {
  clientId: string; revision: number; name: string; defaultSubmitterUserId: string
  permissions: TaskPermission[]; baselineIds: string[]
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(process.env.SHILOH_TEST_PRIVATE_ROOT ?? process.cwd(), '.build-business-http-'))
  const file = path.join(dir, 'config', 'agent-config.sqlite')
  initializeStandardHost(file)
  const config = readStandardConfig(file, {})
  const host = await openStandardHost({ ...config, console: { ...config.console, port: 0 } },
    { signal: new AbortController().signal, onLost: () => assert.fail('standard host lost its lease') })
  t.after(async () => {
    try { await host.close() }
    finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }) }
  })
  const origin = 'http://127.0.0.1:' + host.address!.port
  const request = (route: string, credentials: Credentials = {}, body?: object, idempotencyKey?: string) =>
    fetch(origin + '/api/' + route, {
      headers: {
        ...(credentials.cookie ? { origin, cookie: credentials.cookie } : {}),
        ...(credentials.secret ? { authorization: 'Bearer ' + credentials.secret } : {}),
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(route.startsWith('auth/') ? { origin } : {}),
      },
      signal: AbortSignal.timeout(12000),
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
  async function json<T = unknown>(status: number, route: string, credentials?: Credentials, body?: object, key?: string): Promise<T> {
    const response = await request(route, credentials, body, key)
    const payload: unknown = await response.json()
    assert.equal(response.status, status, JSON.stringify({ route, payload }))
    return payload as T
  }
  async function login(username: string, password: string, action = 'login') {
    const res = await request('auth/' + action, {}, { username, password })
    assert.equal(res.status, 200, action + ' ' + username)
    await res.json()
    const cookie = res.headers.get('set-cookie')?.split(';')[0]
    assert(cookie)
    return { cookie }
  }
  const owner = await login('Owner', randomUUID(), 'setup')
  async function member(username: string) {
    const password = randomUUID()
    await json(200, 'platform/users', owner, { action: 'create', username, password })
    const session = await login(username, password)
    const { identity } = await json<{ identity: Identity }>(200, 'auth/state', session)
    return { session, identity, login: () => login(username, password) }
  }
  return { json, owner, member, request }
}

const submission = { title: 'Prepare invoice', subject_ref: { kind: 'invoice', id: 'INV-1' } }
const taskRoute = (id: string) => 'tasks/' + encodeURIComponent(id)

test('console sessions and external bearer clients enforce distinct task scopes and idempotency', { timeout: 30000 }, async t => {
  const { json, owner, member } = await fixture(t)
  const center = await json<{nativeSessions: boolean}>(200, 'task-center', owner)
  assert.equal(center.nativeSessions, false)
  const alice = await member('Alice')
  const bob = await member('Bob')
  await json<ApiError>(401, 'tasks')
  await json<ApiError>(401, 'external/tasks', alice.session)
  await json<ApiError>(401, 'external/tasks', { secret: 'invalid-bearer' })
  await json<ApiError>(422, 'tasks', alice.session, submission)
  await json<ApiError>(422, 'tasks', alice.session, { title: 'No subject' }, 'invalid')

  const { task } = await json<TaskResponse>(201, 'tasks', alice.session, submission, 'console-1')
  assert.equal(task.submitterUserId, alice.identity.userId)
  assert.equal(task.sourceKind, 'console')
  assert.equal(task.status, 'PENDING')
  assert.equal(task.run.status, 'QUEUED')
  const replay = await json<TaskResponse>(200, 'tasks', alice.session, {
    title: submission.title, subject_ref: { id: 'INV-1', kind: 'invoice' },
  }, 'console-1')
  assert.equal(replay.task.taskId, task.taskId)
  await json<ApiError>(409, 'tasks', alice.session, { ...submission, title: 'Changed title' }, 'console-1')
  await json<TaskResponse>(200, taskRoute(task.taskId), owner)
  await json<TaskResponse>(200, taskRoute(task.taskId), alice.session)
  await json<ApiError>(404, taskRoute(task.taskId), bob.session)
  await json<ApiError>(404, taskRoute(task.taskId) + '/revisions', bob.session)
  const bobTask = await json<TaskResponse>(201, 'tasks', bob.session, submission, 'console-1')
  await json<TaskResponse>(201, 'tasks', alice.session, { ...submission, title: 'Follow-up' }, 'console-2')

  const first = await json<TaskList>(200, 'tasks?limit=1', alice.session)
  assert.equal(first.tasks.length, 1)
  assert.equal(first.tasks[0]?.submitterUserId, alice.identity.userId)
  assert(first.permissions.includes('tasks.read.own'))
  assert(first.nextCursor)
  const nextRoute = 'tasks?limit=1&cursor=' + encodeURIComponent(first.nextCursor)
  const next = await json<TaskList>(200, nextRoute, alice.session)
  assert.equal(next.tasks.length, 1)
  assert.notEqual(next.tasks[0]?.taskId, first.tasks[0]?.taskId)
  assert(next.tasks.every(item => item.submitterUserId === alice.identity.userId))
  const foreignCursor = await json<TaskList>(200, nextRoute, bob.session)
  assert(foreignCursor.tasks.every(item => item.submitterUserId === bob.identity.userId))

  const { client, secret } = await json<{ client: ExternalClient; secret: string }>(200, 'platform/external-clients', owner, {
    action: 'create', name: 'Invoice webhook', defaultSubmitterUserId: alice.identity.userId,
    permissions: ['tasks.submit', 'tasks.read.own'], baselineIds: [],
  })
  const bearer = { secret }
  const mixed = { ...alice.session, ...bearer }
  await json<ApiError>(401, 'tasks', bearer)
  await json<ApiError>(401, 'external/tasks', mixed)
  await json<ApiError>(403, 'external/tasks', bearer, { ...submission, submitterUserId: bob.identity.userId }, 'external-other')
  const external = await json<TaskResponse>(201, 'external/tasks', bearer, submission, 'external-1')
  assert.equal(external.task.submitterUserId, alice.identity.userId)
  assert.equal(external.task.sourceKind, 'external')
  assert.equal((await json<TaskResponse>(200, 'external/tasks', bearer, submission, 'external-1')).task.taskId, external.task.taskId)
  const externalRoute = 'external/' + taskRoute(external.task.taskId)
  assert.equal((await json<TaskResponse>(200, externalRoute, bearer)).task.taskId, external.task.taskId)
  await json<ApiError>(404, 'external/' + taskRoute(bobTask.task.taskId), bearer)
  assert((await json<TaskList>(200, 'external/tasks', bearer)).tasks.every(item => item.submitterUserId === alice.identity.userId))
  await json<TaskResponse>(200, taskRoute(external.task.taskId), alice.session)
  const clientList = await json(200, 'platform/external-clients', owner)
  assert(!JSON.stringify(clientList).includes(secret))
  const rotated = await json<{ client: ExternalClient; secret: string }>(200, 'platform/external-clients', owner, {
    action: 'rotate', clientId: client.clientId, expectedRevision: client.revision,
  })
  assert.notEqual(rotated.secret, secret)
  await json<ApiError>(401, externalRoute, bearer)
  const currentBearer = { secret: rotated.secret }
  await json<TaskResponse>(200, externalRoute, currentBearer)
  const reserved = await json<ApiError>(409, 'platform/users', owner, {
    action: 'delete', userId: alice.identity.userId, expectedRevision: alice.identity.policyRevision,
  })
  assert.equal(reserved.error, 'user_has_tasks')

  await json(200, 'platform/external-clients', owner, {
    action: 'update', clientId: client.clientId, expectedRevision: rotated.client.revision, disabled: true, name: client.name,
    defaultSubmitterUserId: client.defaultSubmitterUserId, permissions: client.permissions, baselineIds: client.baselineIds,
  })
  await json<ApiError>(401, externalRoute, currentBearer)
  await json<ApiError>(401, 'external/tasks', currentBearer, submission, 'external-2')
  await json<TaskResponse>(200, taskRoute(external.task.taskId), alice.session)
})

const graph: WorkflowGraph = {
  id: 'invoice-review', title: 'Invoice review', limits: { maxSteps: 12, maxBudget: 10, maxTimeMs: 2000 },
  nodes: [
    { id: 'start', kind: 'trigger', label: 'Start' },
    { id: 'approval', kind: 'approval', label: 'Approve' },
    { id: 'finish', kind: 'finish', label: 'Finish' },
  ],
  edges: [
    { id: 'request', from: 'start', to: 'approval' },
    { id: 'approved', from: 'approval', to: 'finish' },
  ],
}

test('workflow revisions, approval role changes and concurrent member deletion use the real task routes',
  { timeout: 30000 }, async t => {
  const { json, owner, member, request } = await fixture(t)
  const alice = await member('Alice')
  const { task } = await json<TaskResponse>(201, 'tasks', alice.session, submission, 'approval-task')
  const route = taskRoute(task.taskId)
  const edit = { expectedWorkflowRevision: task.workflowRevision, workflowGraph: graph }
  const mounted = await json<TaskResponse>(200, route + '/workflow', alice.session, edit)
  assert.equal(mounted.task.workflowRevision, task.workflowRevision + 1)
  assert.equal(mounted.task.workflowGraph?.id, graph.id)
  await json<ApiError>(409, route + '/workflow', alice.session, edit)
  const history = await json<{ revisions: unknown[] }>(200, route + '/revisions', alice.session)
  assert.equal(history.revisions.length, 1)

  const transition = route + '/transition'
  const started = await json<TaskResponse>(200, transition, owner,
    { action: 'transition', status: 'RUNNING', expectedVersion: mounted.task.version })
  const waiting = await json<TaskResponse>(200, transition, owner,
    { action: 'transition', status: 'WAITING', expectedVersion: started.task.version })
  assert.equal(waiting.task.run.status, 'WAITING_APPROVAL')
  const approve = { action: 'approve', expectedVersion: waiting.task.version }
  await json<ApiError>(403, transition, alice.session, approve)
  const { role } = await json<{ role: { roleId: string; revision: number } }>(200, 'platform/roles', owner,
    { action: 'create', name: 'Invoice approver', permissions: ['tasks.approve'] })
  const directory = await json<{ users: { userId: string; roleIds: string[]; revision: number }[] }>(200, 'platform/roles', owner)
  const aliceRoles = directory.users.find(user => user.userId === alice.identity.userId)
  assert(aliceRoles)
  await json(200, 'platform/roles', owner, {
    action: 'assign', userId: alice.identity.userId, expectedRevision: aliceRoles.revision,
    roleIds: [...aliceRoles.roleIds, role.roleId],
  })
  const authorized = await alice.login()
  const approved = await json<TaskResponse>(200, transition, authorized, approve)
  assert.equal(approved.task.status, 'RUNNING')
  assert.equal(approved.task.run.status, 'RUNNING')
  await json<ApiError>(409, transition, authorized, approve)

  const waitingAgain = await json<TaskResponse>(200, transition, owner,
    { action: 'transition', status: 'WAITING', expectedVersion: approved.task.version })
  await json(200, 'platform/roles', owner, {
    action: 'update', roleId: role.roleId, expectedRevision: role.revision, name: 'Invoice approver', permissions: [],
  })
  await json<ApiError>(403, transition, await alice.login(), { action: 'reject', expectedVersion: waitingAgain.task.version })

  const bob = await member('Bob')
  const [deletion, submitted] = await Promise.all([
    request('platform/users', owner, { action: 'delete', userId: bob.identity.userId, expectedRevision: bob.identity.policyRevision }),
    request('tasks', owner, { ...submission, submitterUserId: bob.identity.userId }, 'delete-race'),
  ])
  const deletionBody = await deletion.json()
  const submittedBody = await submitted.json()
  if (submitted.status === 201) {
    assert.equal(deletion.status, 409)
    assert.equal(deletionBody.error, 'user_has_tasks')
    assert.equal((await json<TaskResponse>(200, taskRoute(submittedBody.task.taskId), owner)).task.submitterUserId, bob.identity.userId)
  } else {
    assert.equal(deletion.status, 200, JSON.stringify(deletionBody))
    assert.equal(submitted.status, 403, JSON.stringify(submittedBody))
    await json<ApiError>(401, 'tasks', bob.session)
  }
})

test('concurrent task submissions produce one task and one run per submitter and key', { timeout: 30000 }, async t => {
  const { json, member, request } = await fixture(t)
  const alice = await member('Alice')
  const bob = await member('Bob')
  const burst = await Promise.all(Array.from({ length: 16 }, async () => {
    const response = await request('tasks', alice.session, submission, 'burst')
    const payload = await response.json() as TaskResponse
    assert.ok(response.status === 200 || response.status === 201, JSON.stringify(payload))
    return { status: response.status, task: payload.task }
  }))
  const created = burst.filter(result => result.status === 201)
  assert.equal(created.length, 1)
  const original = created[0]!.task
  for (const result of burst) {
    assert.equal(result.task.taskId, original.taskId)
    assert.equal(result.task.run.runId, original.run.runId)
    assert.equal(result.task.run.attempt, 1)
  }

  const variants = [
    { ...submission, title: 'Schedule invoice review' },
    { ...submission, title: 'Prepare payment' },
  ]
  const [race, other] = await Promise.all([
    Promise.all(Array.from({ length: 16 }, async (_, index) => {
      const variant = variants[index % variants.length]!
      const response = await request('tasks', alice.session, variant, 'mixed')
      const payload = await response.json() as TaskResponse | ApiError
      return { variant, status: response.status, payload }
    })),
    json<TaskResponse>(201, 'tasks', bob.session, submission, 'mixed'),
  ])
  const winners = race.filter(result => result.status === 201)
  assert.equal(winners.length, 1)
  const winner = winners[0]!
  assert.ok('task' in winner.payload)
  const winningTask = winner.payload.task
  assert.notEqual(winningTask.taskId, original.taskId)
  assert.notEqual(winningTask.taskId, other.task.taskId)
  assert.equal(other.task.submitterUserId, bob.identity.userId)
  for (const result of race) {
    if (result.variant !== winner.variant) {
      assert.equal(result.status, 409)
      assert.deepEqual(result.payload, { error: 'idempotency_key_conflict' })
    } else {
      assert.equal(result.status, result === winner ? 201 : 200)
      assert.ok('task' in result.payload)
      assert.equal(result.payload.task.taskId, winningTask.taskId)
      assert.equal(result.payload.task.run.runId, winningTask.run.runId)
    }
  }
  const aliceList = await json<TaskList>(200, 'tasks', alice.session)
  assert.deepEqual(new Set(aliceList.tasks.map(task => task.taskId)), new Set([original.taskId, winningTask.taskId]))
  assert.equal(aliceList.tasks.length, 2)
  const bobList = await json<TaskList>(200, 'tasks', bob.session)
  assert.deepEqual(bobList.tasks.map(task => task.taskId), [other.task.taskId])
})

test('task routes reject protected fields, ambiguous queries and mixed credentials with public error codes',
  { timeout: 30000 }, async t => {
  const { json, owner, member } = await fixture(t)
  const alice = await member('Alice')
  const bob = await member('Bob')
  const { secret } = await json<{ secret: string }>(200, 'platform/external-clients', owner, {
    action: 'create', name: 'Automation test', defaultSubmitterUserId: alice.identity.userId,
    permissions: ['tasks.submit', 'tasks.read.own'], baselineIds: [],
  })
  async function expectError(status: number, error: string, route: string, credentials: Credentials, body?: object, key?: string) {
    assert.deepEqual(await json<ApiError>(status, route, credentials, body, key), { error })
  }

  for (const body of [
    [],
    { ...submission, title: '' },
    { ...submission, subject_ref: [] },
    { ...submission, lanePointers: { lanes: [] } },
    { ...submission, workflowGraph: { ...graph, nodes: graph.nodes.map(node => ({ ...node, lanePointers: [] })) } },
    { ...submission, workflowGraph: graph, baselineWorkflowId: 'both-sources' },
  ]) {
    await expectError(422, 'validation_error', 'tasks', alice.session, body, 'reject')
  }
  await expectError(422, 'validation_error', 'tasks', alice.session, submission)
  await expectError(422, 'validation_error', 'tasks?limit=1&limit=2', alice.session)
  await expectError(422, 'validation_error', 'tasks?cursor=123:' + '-'.repeat(36), alice.session)
  await expectError(401, 'unauthorized', 'tasks', { ...alice.session, secret })
  await expectError(422, 'validation_error', 'external/tasks', { secret }, submission, secret)
  await expectError(422, 'validation_error', 'external/tasks?limit=1&limit=2', { secret })
  await expectError(401, 'unauthorized', 'external/tasks', { ...alice.session, secret })
  await expectError(401, 'unauthorized', 'external/tasks?token=console-token', { secret })

  const { task } = await json<TaskResponse>(201, 'tasks', alice.session, { ...submission, workflowGraph: graph }, 'reject')
  const route = taskRoute(task.taskId)
  const edit = { expectedWorkflowRevision: task.workflowRevision, workflowGraph: graph }
  await expectError(422, 'validation_error', route + '/workflow', alice.session, { ...edit, lanePointers: [] })
  await expectError(422, 'validation_error', route + '/workflow', alice.session, {
    ...edit, workflowGraph: { ...graph, lanePointers: [] },
  })
  await expectError(409, 'idempotency_key_conflict', 'tasks', alice.session, submission, 'reject')
  await expectError(409, 'conflict', route + '/workflow', alice.session, { ...edit, expectedWorkflowRevision: 0 })
  await expectError(409, 'invalid_state_transition', route + '/transition', owner, {
    action: 'transition', status: 'CLOSED', expectedVersion: task.version,
  })
  for (const credentials of [bob.session, alice.session]) {
    const hidden = credentials === bob.session ? route : taskRoute(randomUUID())
    await expectError(404, 'task_not_found', hidden, credentials)
    await expectError(404, 'task_not_found', hidden + '/workflow', credentials, edit)
    await expectError(404, 'task_not_found', hidden + '/revisions', credentials)
  }
  await expectError(422, 'validation_error', route + '/revisions?before=1&before=2', alice.session)
  const history = await json<{ revisions: unknown[] }>(200, route + '/revisions', alice.session)
  assert.equal(history.revisions.length, 1)
})
