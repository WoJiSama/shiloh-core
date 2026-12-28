import assert from 'node:assert/strict'
import test from 'node:test'
import { agentHostModuleUrl } from './helpers/bilibiliQualitySource.mjs'

const {
  authorizePlatformDelegation, createPlatformDelegationParent, resolvePlatformIdentity,
} = await import(agentHostModuleUrl('modules/runtime/domain/platformIdentity.js').href)

const sources = ['owner', 'initiatingAgent', 'receivingAgent', 'task', 'device', 'trustDomain']
const dimensions = ['execute', 'read', 'leave_device', 'send_to_model', 'write_memory', 'cross_plugin']

function fixture({ budgetUnits = 5, deviceId = 'hub', signal } = {}) {
  const context = {
    identity: resolvePlatformIdentity(undefined, 'home'),
    trustDomain: 'owner',
    sessionId: 'session',
    taskId: 'main',
    executionId: 'main-1',
    profileId: 'main-profile',
    correlationId: 'trace-1',
    workspaceId: 'workspace',
  }
  const deadlineMs = Date.now() + 60_000
  const policy = {
    operations: ['lookup', 'index'],
    risks: ['L0_READ', 'L1_SAFE_WRITE'],
    data: Object.fromEntries(dimensions.map(dimension => [dimension, ['ordinary', 'personal', 'no_export']])),
  }
  const parent = createPlatformDelegationParent(context, { budgetUnits, deadlineMs, signal }, policy)
  const child = {
    ...context,
    identity: { ...context.identity, agentId: 'research', deviceId },
    taskId: 'research-1',
    parentTaskId: context.taskId,
    executionId: 'run-1',
    parentExecutionId: context.executionId,
    profileId: 'research-profile',
  }
  const policies = Object.fromEntries(sources.map(source => [source, structuredClone(policy)]))
  const request = {
    parent, context: child, policies, deadlineMs: deadlineMs + 1000,
    operation: 'lookup', risk: 'L0_READ', budgetUnits: 2,
    dataAccess: [{ dimension: 'read', sensitivity: 'personal' }],
  }
  return { context, deadlineMs, parent, policy, request }
}

test('platform identity defaults to instance, owner and hub and accepts explicit overrides', () => {
  const defaultIdentity = resolvePlatformIdentity(undefined, 'my_home-1')
  assert.deepEqual(defaultIdentity, {
    tenantId: 'my_home-1', ownerUserId: 'owner', agentId: 'my_home-1', deviceId: 'hub', principalId: 'owner',
  })
  assert.ok(Object.isFrozen(defaultIdentity))
  assert.equal(resolvePlatformIdentity({ ownerUserId: '12345' }, 'home').principalId, '12345')
  const explicit = { tenantId: 'org', ownerUserId: '12345', agentId: 'research', deviceId: 'pc', principalId: '22222' }
  assert.deepEqual(resolvePlatformIdentity(explicit, 'home'), explicit)
})

test('platform identity rejects malformed values and fields without invoking accessors', () => {
  let accessorInvoked = false
  const accessor = { get agentId() { accessorInvoked = true; return 'owner' } }
  for (const invalid of [
    null, [], new Map(), 'home', 42, Object.create({ ownerUserId: 'owner' }),
    { agentId: '' }, { agentId: undefined }, { agentId: 12 }, { ownerUserId: ' owner' },
    { ownerUserId: 'owner\n' }, { deviceId: '../remote' }, { tenantId: 'x'.repeat(129) },
    { principalId: 'a/b' }, { unknown: 'foo' }, { [Symbol('extra')]: 'foo' }, accessor,
    JSON.parse('{"__proto__":{"ownerUserId":"owner"}}'),
  ]) assert.throws(() => resolvePlatformIdentity(invalid, 'home'), TypeError)
  assert.equal(accessorInvoked, false)
  assert.throws(() => resolvePlatformIdentity(undefined, ''), TypeError)
})

test('delegation intersects every policy source and denies omitted or inherited policy', () => {
  for (const source of sources) {
    const { request } = fixture()
    const policy = request.policies[source]
    assert.deepEqual(authorizePlatformDelegation({
      ...request, policies: { ...request.policies, [source]: undefined },
    }), { allowed: false, reason: 'missing_policy' })
    const inherited = Object.assign(Object.create({ [source]: policy }), request.policies)
    delete inherited[source]
    assert.deepEqual(authorizePlatformDelegation({ ...request, policies: inherited }), {
      allowed: false, reason: 'missing_policy',
    })
    assert.deepEqual(authorizePlatformDelegation({
      ...request, policies: { ...request.policies, [source]: { ...policy, operations: ['*'] } },
    }), { allowed: false, reason: 'operation_denied' })
  }

  const { request, deadlineMs } = fixture()
  const decision = authorizePlatformDelegation(request)
  assert.equal(decision.allowed, true)
  assert.equal(decision.deadlineMs, deadlineMs)
  assert.equal(decision.context.identity.agentId, 'research')
  assert.equal(decision.context.profileId, 'research-profile')
  assert.deepEqual(decision.dataAccess, request.dataAccess)
  assert.ok(Object.isFrozen(decision) && Object.isFrozen(decision.context.identity))
})

test('operation risk and all six data dimensions are independent and explicit', () => {
  const { request } = fixture()
  assert.deepEqual(authorizePlatformDelegation({ ...request, risk: 'L2_CONFIRM_REQUIRED' }), {
    allowed: false, reason: 'risk_denied',
  })
  for (const dimension of dimensions) {
    const data = { ...request.policies.device.data }
    delete data[dimension]
    const policies = { ...request.policies, device: { ...request.policies.device, data } }
    const dataAccess = [{ dimension, sensitivity: 'ordinary' }]
    assert.deepEqual(authorizePlatformDelegation({ ...request, policies, dataAccess }), {
      allowed: false, reason: 'data_denied',
    })
  }

  for (const [dimension, sensitivity] of [
    ['leave_device', 'no_export'], ['send_to_model', 'no_export'], ['cross_plugin', 'no_export'],
    ['read', 'highly_sensitive'], ['read', 'unknown'], ['unclassified', 'ordinary'],
  ]) {
    assert.deepEqual(authorizePlatformDelegation({ ...request, dataAccess: [{ dimension, sensitivity }] }), {
      allowed: false, reason: 'data_denied',
    })
  }
  const invalidData = { ...request.policies.device, data: { read: 'ordinary personal' } }
  assert.deepEqual(authorizePlatformDelegation({
    ...request, policies: { ...request.policies, device: invalidData },
  }), { allowed: false, reason: 'data_denied' })
  assert.equal(authorizePlatformDelegation({
    ...request, dataAccess: dimensions.map(dimension => ({ dimension, sensitivity: 'personal' })),
  }).allowed, true)
})

test('host-bound identity and execution lineage cannot be replaced by request input', () => {
  const { request } = fixture()
  for (const patch of [
    { identity: { ...request.context.identity, tenantId: 'other' } },
    { identity: { ...request.context.identity, ownerUserId: 'other' } },
    { identity: { ...request.context.identity, principalId: 'other' } },
    { trustDomain: 'public' }, { parentExecutionId: 'another-run' }, { parentTaskId: 'another-task' },
    { workspaceId: 'other' }, { sessionId: 'other' }, { correlationId: 'other' },
  ]) {
    assert.deepEqual(authorizePlatformDelegation({ ...request, context: { ...request.context, ...patch } }), {
      allowed: false, reason: 'invalid_context',
    })
  }
  assert.deepEqual(authorizePlatformDelegation({ ...request, parent: {} }), {
    allowed: false, reason: 'invalid_context',
  })
})

test('parent and requested deadlines and cancellation remain effective', () => {
  const controller = new AbortController()
  const childController = new AbortController()
  const { request, deadlineMs } = fixture({ signal: controller.signal })
  assert.deepEqual(authorizePlatformDelegation({ ...request, deadlineMs: 1 }), {
    allowed: false, reason: 'deadline_expired',
  })
  const decision = authorizePlatformDelegation({
    ...request, deadlineMs: deadlineMs - 1000, signal: childController.signal,
  })
  assert.equal(decision.allowed, true)
  assert.equal(decision.deadlineMs, deadlineMs - 1000)
  childController.abort('cancel selected child')
  assert.equal(decision.signal.reason, 'cancel selected child')
  assert.equal(controller.signal.aborted, false)

  const siblingContext = { ...request.context, executionId: 'run-2' }
  const sibling = authorizePlatformDelegation({ ...request, context: siblingContext })
  assert.equal(sibling.allowed, true)
  controller.abort('cancel parent')
  assert.equal(sibling.signal.reason, 'cancel parent')
  assert.deepEqual(authorizePlatformDelegation({
    ...request, context: { ...request.context, executionId: 'run-3' },
  }), { allowed: false, reason: 'cancelled' })
})

test('siblings reserve a shared budget once and nested agents stay within their grant', async () => {
  const { request } = fixture({ budgetUnits: 4 })
  const results = await Promise.all(['run-1', 'run-2', 'run-3'].map(async executionId => {
    await Promise.resolve()
    return authorizePlatformDelegation({ ...request, context: { ...request.context, executionId } })
  }))
  const [first, second, third] = results
  assert.equal(first.allowed, true)
  assert.equal(second.allowed, true)
  assert.deepEqual(third, { allowed: false, reason: 'budget_exceeded' })
  assert.deepEqual(authorizePlatformDelegation(request), { allowed: false, reason: 'duplicate_execution' })
  const nested = {
    ...request,
    parent: first.parent,
    context: {
      ...request.context, taskId: 'review', parentTaskId: first.context.taskId,
      executionId: 'run-4', parentExecutionId: first.context.executionId,
    },
  }
  assert.deepEqual(authorizePlatformDelegation({ ...nested, operation: 'index' }), {
    allowed: false, reason: 'operation_denied',
  })
  assert.deepEqual(authorizePlatformDelegation({ ...nested, budgetUnits: 3 }), {
    allowed: false, reason: 'budget_exceeded',
  })
  assert.deepEqual(authorizePlatformDelegation({
    ...nested, dataAccess: [{ dimension: 'write_memory', sensitivity: 'personal' }],
  }), { allowed: false, reason: 'data_denied' })
  assert.equal(authorizePlatformDelegation(nested).allowed, true)
})

test('a cross-device execution cannot delegate again', () => {
  const { request } = fixture({ deviceId: 'worker-pc' })
  const first = authorizePlatformDelegation(request)
  assert.equal(first.allowed, true)
  assert.deepEqual(authorizePlatformDelegation({
    ...request,
    parent: first.parent,
    context: {
      ...request.context, taskId: 'nested', parentTaskId: first.context.taskId,
      executionId: 'run-2', parentExecutionId: first.context.executionId,
    },
  }), { allowed: false, reason: 'invalid_context' })
})
