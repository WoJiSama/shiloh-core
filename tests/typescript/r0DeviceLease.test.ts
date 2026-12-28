import assert from 'node:assert/strict'
import test from 'node:test'
import type { ActionRiskEvaluationInput } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { DeviceTaskLease } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { selectTaskLease } from '../../packages/core/contracts/modules/devices/domain/taskLeasePolicy.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const scope = { trustDomain: 'owner', agentId: 'agent', scopeKind: 'owner', scopeId: 'web:owner' } as const
const ownerUserId = 'owner'
const query = { scope, ownerUserId, now: 50 }
const lease = {
  id: 'legacy', scope, ownerUserId, taskId: 'task', deviceId: 'pc-a', workingDir: '/work/repo',
  allowedToolKinds: ['pc_write_file'], constraints: [], approvalId: 'approval', createdAt: 10, expiresAt: 100,
} satisfies DeviceTaskLease
const child = {
  parentTaskId: 'parent', taskId: 'child-a', executionSubject: 'worker-a', workspaceId: 'worktree-a', leaseGeneration: 1,
}

test('lease renewal and targeted revocation respect device, workspace, and execution subject', async t => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: query.now })
  t.after(() => storage.close())
  const store = storage.remoteOps!
  for (const grant of [
    lease,
    { ...lease, id: 'other-device', deviceId: 'pc-b' },
    { ...lease, id: 'other-workspace', workspaceId: 'worktree-b' },
    { ...lease, id: 'other-subject', executionSubject: 'worker-b' },
    { ...lease, id: 'renewed', createdAt: 20 },
  ]) store.createTaskLease(grant)

  const task = { ...query, taskId: lease.taskId }
  const ids = (filter: Partial<Parameters<typeof store.listActiveTaskLeases>[0]> = {}) =>
    store.listActiveTaskLeases({ ...task, ...filter }).map(grant => grant.id)
  assert.deepEqual(ids(), ['renewed', 'other-device'])
  assert.deepEqual(ids({ deviceId: 'pc-b' }), ['other-device'])
  assert.deepEqual(ids({ workspaceId: 'worktree-b' }), ['other-workspace'])
  assert.deepEqual(ids({ executionSubject: 'worker-b' }), ['other-subject'])
  assert.equal(store.revokeTaskLeases({ ...task, deviceId: 'pc-a' }), 1)
  assert.deepEqual(ids(), ['other-device'])
  assert.deepEqual(ids({ workspaceId: 'worktree-b' }), ['other-workspace'])
  assert.deepEqual(ids({ executionSubject: 'worker-b' }), ['other-subject'])
})

test('parent leases fence stale generations and require dedicated child task IDs', async t => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: query.now })
  t.after(() => storage.close())
  const store = storage.remoteOps!
  const first = { ...lease, ...child, id: 'first' }
  const second = { ...first, id: 'second', taskId: 'child-b', deviceId: 'pc-b', workspaceId: 'worktree-b' }
  const newer = { ...first, id: 'newer', leaseGeneration: 2, createdAt: 20 }
  store.createTaskLease(first)
  store.createTaskLease(second)
  assert.throws(() => store.createTaskLease({ ...first, id: 'same-parent', taskId: child.parentTaskId }), /distinct child task/)
  assert.throws(() => store.createTaskLease({ ...first, id: 'same-child', deviceId: 'pc-b' }), /separate child task IDs/)
  store.createTaskLease(newer)
  assert.throws(() => store.createTaskLease({ ...first, id: 'stale' }), /Stale task lease generation/)
  assert.throws(() => store.createTaskLease({ ...newer, id: 'repeat' }), /Stale task lease generation/)
  assert.deepEqual(store.listActiveTaskLeases({ ...query, ...child }), [])
  assert.deepEqual(store.listActiveTaskLeases({ ...query, ...child, leaseGeneration: 2 }), [newer])
  assert.equal(store.revokeTaskLeases({ ...query, ...child }), 0)
  assert.equal(store.revokeTaskLeases({ ...query, parentTaskId: child.parentTaskId }), 2)
  assert.throws(() => store.createTaskLease({ ...newer, id: 'late' }), /Stale task lease generation/)
  assert.deepEqual(store.listActiveTaskLeases({ ...query, ...child, leaseGeneration: 2 }), [])
})

test('risk policy requires an unambiguous exact lease for the device and child execution', () => {
  const grant = { ...lease, ...child, leaseGeneration: 2 }
  const risk = {
    ...query, ...child, leaseGeneration: 2, trustDomain: 'owner', deviceId: lease.deviceId, deviceTool: true,
    toolName: 'pc_write_file', input: { path: '/work/repo/file.txt' }, taskLeases: [grant],
  } satisfies ActionRiskEvaluationInput
  const select = (overrides: Partial<ActionRiskEvaluationInput> = {}) =>
    selectTaskLease({ ...risk, ...overrides }, 'pc_write_file')
  assert.equal(select(), grant)
  assert.equal(select({ deviceId: 'pc-b' }), undefined)
  assert.equal(select({ taskId: 'child-b' }), undefined)
  assert.equal(select({ parentTaskId: 'other-parent' }), undefined)
  assert.equal(select({ workspaceId: 'other-workspace' }), undefined)
  assert.equal(select({ executionSubject: 'other-worker' }), undefined)
  assert.equal(select({ leaseGeneration: 1 }), undefined)
  assert.equal(select({ taskLeases: [grant, { ...grant, id: 'ambiguous' }] }), undefined)
})
