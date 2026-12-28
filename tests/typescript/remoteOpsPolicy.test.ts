import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { ActionRiskEvaluationInput } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { DeviceEnvSnapshot, DeviceTaskLease, UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createDefaultActionRiskPolicy } from '../../packages/core/contracts/modules/devices/domain/actionRiskPolicy.js'
import { isValidLeaseWorkingDir } from '../../packages/core/contracts/modules/devices/domain/taskLeasePolicy.js'
import { applyUnifiedSqliteMigrations, UNIFIED_SQLITE_MIGRATIONS } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { createSqliteRemoteOpsStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteRemoteOpsStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const scope: UnifiedScopeKey = { trustDomain: 'owner', agentId: 'agent-a', scopeKind: 'owner', scopeId: 'session-a' }
const lease: DeviceTaskLease = {
  id: 'lease-a', scope, ownerUserId: 'owner-a', taskId: 'task-a', deviceId: 'pc-a',
  workingDir: 'D:/code/repo', allowedToolKinds: ['pc_write_file', 'pc_run_shell', 'pc_job_start', 'pc_launch_app'],
  constraints: [], approvalId: 'approval-a', createdAt: 10, expiresAt: 100,
}
const leaseScope = { ownerUserId: lease.ownerUserId, scope, taskId: 'task-a', now: 20 }
const policy = createDefaultActionRiskPolicy()
const writeInput: ActionRiskEvaluationInput = {
  ...leaseScope, trustDomain: 'owner', deviceTool: true, deviceId: lease.deviceId, toolName: 'device_write',
  deviceToolName: 'pc_write_file', input: { path: 'd:\\code\\repo\\src\\file.ts' },
  taskLeases: [lease], declaredRiskTier: 'L2_CONFIRM_REQUIRED',
}

test('v12 migrates a v7 database and the unified adapter exposes remote operations', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at INTEGER)')
    for (const migration of UNIFIED_SQLITE_MIGRATIONS.filter(migration => migration.version <= 7)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(migration.version, migration.name, 1)
    }
    db.prepare('INSERT INTO owner_turn_requests (request_key, input_digest, state, updated_at) VALUES (?, ?, ?, ?)')
      .run('old-request', 'old-digest', 'completed', 1)
    assert.equal(applyUnifiedSqliteMigrations(db, 2), 12)
    assert.equal(applyUnifiedSqliteMigrations(db, 3), 12)
    assert.ok(db.prepare('SELECT * FROM owner_turn_requests WHERE request_key = ?').get('old-request'))
    assert.deepEqual(createSqliteRemoteOpsStore(db).listActiveTaskLeases(leaseScope), [])
  } finally {
    db.close()
  }
  const storage = createSqliteUnifiedStorage()
  try {
    assert.equal((await storage.health()).schemaVersion, 12)
    assert.deepEqual(storage.remoteOps.listActiveTaskLeases(leaseScope), [])
  } finally {
    await storage.close()
  }
})

test('remote operations isolate tasks, owners and sessions and clear revoked device data', async () => {
  const storage = createSqliteUnifiedStorage()
  const store = storage.remoteOps
  try {
    store.createTaskLease(lease)
    const replacementLease = { ...lease, id: 'lease-new', constraints: ['先别提交'], createdAt: 15 }
    store.createTaskLease(replacementLease)
    assert.deepEqual(store.listActiveTaskLeases(leaseScope), [replacementLease])
    const otherTask = { ...leaseScope, taskId: 'task-b' }
    store.createTaskLease({ ...lease, id: 'lease-b', taskId: 'task-b', deviceId: 'pc-b' })
    assert.deepEqual(store.listActiveTaskLeases({ ...leaseScope, ownerUserId: 'owner-b' }), [])
    assert.deepEqual(store.listActiveTaskLeases({ ownerUserId: lease.ownerUserId, scope, now: 20 }), [])
    assert.deepEqual(store.listActiveTaskLeases({ ...leaseScope, scope: { ...scope, scopeId: 'session-b' } }), [])
    assert.deepEqual(store.listActiveTaskLeases({ ...leaseScope, scope: { ...scope, agentId: 'agent-b' } }), [])
    assert.deepEqual(store.listActiveTaskLeases({ ...leaseScope, now: lease.expiresAt }), [])
    assert.deepEqual(store.listActiveTaskLeases({ ...leaseScope, now: lease.createdAt - 1 }), [])
    assert.equal(store.revokeTaskLeases({ ...leaseScope, id: 'lease-b' }), 0)
    assert.equal(store.revokeTaskLeases({ ...otherTask, id: 'lease-b' }), 1)
    assert.equal(store.revokeTaskLeases({ ...otherTask, id: 'lease-b' }), 0)
    assert.deepEqual(store.listActiveTaskLeases(leaseScope), [replacementLease])

    const snapshot: DeviceEnvSnapshot = {
      agentId: scope.agentId, ownerUserId: lease.ownerUserId, deviceId: lease.deviceId, query: 'codex', checkedAt: 22,
      candidates: [{ name: 'Codex', path: 'D:/code/repo/codex.exe', source: 'path', version: '1' }],
    }
    store.saveEnvSnapshot(snapshot)
    store.saveEnvSnapshot({ ...snapshot, checkedAt: 21, candidates: [] })
    store.saveEnvSnapshot({ ...snapshot, deviceId: 'pc-b' })
    assert.deepEqual(store.listEnvSnapshots(snapshot), [snapshot])
    assert.deepEqual(store.listEnvSnapshots({ ...snapshot, agentId: 'agent-b' }), [])
    assert.deepEqual(store.listEnvSnapshots({ ...snapshot, ownerUserId: 'owner-b' }), [])
    for (let index = 0; index < 33; index += 1) {
      store.saveEnvSnapshot({ ...snapshot, query: `software-${index}`, checkedAt: 30 + index })
    }
    const retained = store.listEnvSnapshots(snapshot)
    assert.equal(retained.length, 32)
    assert.equal(retained[0]?.query, 'software-32')
    assert.equal(retained.at(-1)?.query, 'software-1')
    store.revokeDeviceLeases(lease.deviceId, 23)
    assert.deepEqual(store.listActiveTaskLeases(leaseScope), [])
    assert.deepEqual(store.listEnvSnapshots(snapshot), [])
    assert.equal(store.listEnvSnapshots({ ...snapshot, deviceId: 'pc-b' }).length, 1)
  } finally {
    await storage.close()
  }
})

test('lease exemptions retain L2 and require the same device, identity, scope, task and lifetime', () => {
  assert.deepEqual(policy.evaluate(writeInput), {
    allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: false,
    reason: 'active_device_task_lease', approvedByLeaseId: lease.id,
  })
  const mismatches: readonly Partial<ActionRiskEvaluationInput>[] = [
    { ownerUserId: 'other' }, { deviceId: 'other' }, { taskId: 'other' }, { now: lease.expiresAt },
    { now: lease.createdAt - 1 }, { scope: { ...scope, scopeId: 'other' } }, { scope: { ...scope, agentId: 'other' } },
    { taskLeases: [{ ...lease, revokedAt: 15 }] }, { taskLeases: [{ ...lease, allowedToolKinds: ['pc_launch_app'] }] },
    { input: { path: 'D:/code/repo-other/file.txt' } }, { input: { path: 'D:/code/repo/.env' } },
    { input: { path: 'D:/code/repo/link/../file.txt' } }, { input: { path: 'C:/code/repo/file.txt' } },
  ]
  for (const mismatch of mismatches) {
    const result = policy.evaluate({ ...writeInput, ...mismatch })
    assert.equal(result.requiresApproval, true, JSON.stringify(mismatch))
    assert.equal(result.approvedByLeaseId, undefined)
  }
  const alwaysConfirm = createDefaultActionRiskPolicy({ alwaysRequireApprovalTools: ['pc_write_file'] })
  assert.equal(alwaysConfirm.evaluate(writeInput).requiresApproval, true)
  assert.equal(policy.evaluate({ ...writeInput, trustDomain: 'public' }).allowed, false)
  assert.equal(isValidLeaseWorkingDir('relative'), false)
  assert.equal(isValidLeaseWorkingDir('D:/work/.ssh'), false)
  assert.equal(isValidLeaseWorkingDir('D:/work/junction/../repo'), false)
  assert.equal(isValidLeaseWorkingDir('D:/code/repo'), true)
})

test('parameter-sensitive reads, executable operands and unknown command syntax fall under single-action approval', () => {
  for (const [deviceToolName, input] of [
    ['pc_read_file', { path: 'D:/code/repo/.env' }],
    ['pc_list_dir', { path: 'D:/code/repo/.ssh' }],
    ['pc_stat_path', { path: 'D:/code/repo/.ssh/id_rsa' }],
    ['pc_search_files', { query: 'credentials.json' }],
    ['pc_open_target', { kind: 'path', target: 'D:/code/repo/.ssh/id_rsa' }],
    ['pc_inspect_tool_help', { executable: 'D:/code/repo/.ssh/helper.exe' }],
    ['pc_kill_process', { pid: 505 }],
    ['pc_lock_screen', {}],
  ] as const) {
    const result = policy.evaluate({ ...writeInput, deviceToolName, input, declaredRiskTier: 'L0_READ', readOnly: true })
    assert.equal(result.riskTier, 'L2_CONFIRM_REQUIRED', deviceToolName)
    assert.equal(result.requiresApproval, true, deviceToolName)
  }
  const cwd = lease.workingDir
  const evaluate = (deviceToolName: string, input: Readonly<Record<string, unknown>>, candidate = lease) =>
    policy.evaluate({ ...writeInput, deviceToolName, input: { cwd, ...input }, taskLeases: [candidate] })
  assert.equal(evaluate('pc_run_shell', { command: 'git status --short' }).approvedByLeaseId, lease.id)
  assert.equal(evaluate('pc_run_shell', { command: 'git push origin main' }).requiresApproval, true)
  assert.equal(evaluate('pc_run_shell', { command: 'npm publish' }).requiresApproval, true)
  assert.equal(evaluate('pc_run_shell', { command: 'echo ready' }).approvedByLeaseId, lease.id)
  assert.equal(evaluate('pc_run_shell', { command: 'npm run build' }).approvedByLeaseId, lease.id)
  assert.equal(evaluate('pc_run_shell', { command: 'node --version' }).approvedByLeaseId, lease.id)
  assert.equal(evaluate('pc_run_shell', { command: 'ffmpeg -i input.mp4 output.mp4' }).approvedByLeaseId, lease.id)
  assert.equal(evaluate('pc_run_shell', { command: 'cat D:\\code\\repo\\file.txt' }).approvedByLeaseId, lease.id)
  assert.equal(evaluate('pc_job_start', { executable: 'git', args: ['status'] }).approvedByLeaseId, lease.id)
  assert.equal(evaluate('pc_launch_app', { appName: `${cwd}/app.exe` }).approvedByLeaseId, lease.id)
  for (const command of ['cat D:/secret.txt', 'cat D:\\secret.txt', 'cat .env', 'git status && cat .env', 'git push --force', 'Remove-Item -Recurse src']) {
    assert.equal(evaluate('pc_run_shell', { command }).requiresApproval, true, command)
  }
  assert.equal(evaluate('pc_job_start', { executable: 'cat', args: ['D:/secret.txt'] }).requiresApproval, true)
  assert.equal(evaluate('pc_job_start', { executable: 'powershell', args: ['-Command', 'cat .env'] }).requiresApproval, true)
  assert.equal(evaluate('pc_launch_app', { appName: `${cwd}/app.exe`, cwd: 'D:/outside' }).requiresApproval, true)
  assert.equal(evaluate('pc_launch_app', { appName: 'ToDesk' }).approvedByLeaseId, lease.id)
  assert.equal(policy.evaluate({ ...writeInput, deviceToolName: 'pc_launch_app', input: { appName: 'Alias' } }).requiresApproval, true)
  const noCommit = { ...lease, constraints: ['先别提交'] }
  assert.equal(evaluate('pc_run_shell', { command: 'git status' }, noCommit).approvedByLeaseId, lease.id)
  assert.equal(evaluate('pc_run_shell', { command: 'git commit -m change' }, noCommit).requiresApproval, true)
  assert.equal(evaluate('pc_write_file', { path: `${cwd}/.git/config` }, noCommit).requiresApproval, true)
  assert.equal(evaluate('pc_run_shell', { command: 'git status' }, { ...lease, constraints: ['Unknown constraint'] }).requiresApproval, true)
})
