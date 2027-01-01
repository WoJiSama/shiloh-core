import assert from 'node:assert/strict'
import test from 'node:test'
import { createBusinessTasks } from '../../apps/server/bootstrap/platformBusinessTasks.js'
import { PlatformUsers } from '../../apps/server/bootstrap/platformUsers.js'
import { newConsoleCredential } from '../../apps/server/bootstrap/standaloneAgentConsoleAuth.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const guard = () => {}
async function fixture(t: { after(hook: () => Promise<void>): void }) {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, { tenantId: 'tenant', ownerUserId: 'root', agentId: 'agent' })
  await auth.bootstrap()
  const users = new PlatformUsers(db, auth, () => [])
  const access = users.taskAccess
  await access.initialize()
  await users.initialize([await newConsoleCredential('root', 'root-password')])
  const actor = (id = 'root') => auth.forUser(id).authenticatedOwner('console', 'directory', new AbortController().signal)
  const owner = await actor()
  async function member(name: string) {
    const result = await users.manage(owner, { action: 'create', username: name, password: 'member-password' }, guard)
    if (!('userId' in result) || !result.userId) throw new Error('Expected member')
    return result.userId
  }
  return { db, auth, users, access, actor, owner, member }
}

test('business roles support delegated assignment and revoke every affected session revision', async t => {
  const { db, users, access, actor, owner, member } = await fixture(t)
  const managerId = await member('manager')
  const submitterId = await member('submitter')
  const affected: string[] = []
  users.subscribe(id => affected.push(id))
  assert.deepEqual(await access.taskPermissions(managerId), ['tasks.submit', 'tasks.read.own', 'tasks.edit_workflow'])
  const managerRole = (await access.manageRoles(owner, {
    action: 'create', name: 'Role manager', permissions: ['roles.manage'],
  }, guard)).role!
  await access.manageRoles(owner, { action: 'assign', userId: managerId, expectedRevision: 1,
    roleIds: ['builtin:member', managerRole.roleId] }, guard)
  const manager = await actor(managerId)
  await assert.rejects(users.list(manager), /forbidden/u)
  await assert.rejects(access.manageRoles(manager, { action: 'assign', userId: submitterId,
    expectedRevision: 1, roleIds: ['builtin:admin'] }, guard), /forbidden/u)
  const role = (await access.manageRoles(manager, { action: 'create', name: 'Submitter', permissions: ['tasks.submit'] }, guard)).role!
  await access.manageRoles(manager, { action: 'assign', userId: submitterId, expectedRevision: 1, roleIds: [role.roleId] }, guard)
  await access.initialize()
  assert.deepEqual(await access.roleIds(submitterId), [role.roleId])
  const stale = await actor(submitterId)
  await access.manageRoles(manager, { action: 'update', roleId: role.roleId, expectedRevision: 1, name: 'Read own',
    permissions: ['tasks.read.own'] }, guard)
  await assert.rejects(db.transaction(tx => access.assertUser(tx, stale)), /forbidden/u)
  assert.deepEqual(await access.taskPermissions(submitterId), ['tasks.read.own'])
  assert.deepEqual(affected, [managerId, submitterId, submitterId])
  const revisions = await db.query<{policy_revision: number}>('SELECT policy_revision FROM platform_users WHERE tenant_id=? AND user_id=?',
    ['tenant', submitterId])
  assert.deepEqual(revisions.map(row => Number(row.policy_revision)), [3, 3])
  await access.manageRoles(owner, { action: 'assign', userId: submitterId, expectedRevision: 3, roleIds: [] }, guard)
  await access.initialize()
  assert.deepEqual(await access.taskPermissions(submitterId), [])
})

test('external task list authorizes in a single read transaction with no directory row lock', async t => {
  const { db, users, access, owner, member } = await fixture(t)
  const issued = await access.manageClients(owner, { action: 'create', name: 'Reader', defaultSubmitterUserId: await member('reader'),
    permissions: ['tasks.submit', 'tasks.read.own'], baselineIds: [] }, guard)
  const secret = issued.secret!
  const modes: (string | undefined)[] = []
  const service = createBusinessTasks({ ...db, close: () => db.close(), transaction(work, options) {
    modes.push(options?.mode)
    // SQLite rejects this syntax, so any SELECT that requests a row lock fails the test.
    return db.transaction(tx => work({ ...tx, forUpdate: ' FOR UPDATE' }), options)
  } }, users)
  const get = () => service.external(secret, { method: 'GET', pathname: '/api/external/tasks', params: {}, query: {}, body: {} },
    { signal: new AbortController().signal, isCurrent: () => true, ensureCurrent: guard })
  assert.equal((await get()).kind, 'json')
  assert.deepEqual(modes, ['read'])
  await access.manageClients(owner, { action: 'rotate', clientId: issued.client.clientId, expectedRevision: 1 }, guard)
  await assert.rejects(get(), /unauthorized/u)
})

test('external client keys are issued once and rotation invalidates authenticated identities', async t => {
  const { db, access, owner, member } = await fixture(t)
  const userId = await member('external')
  const issued = await access.manageClients(owner, { action: 'create', name: 'Partner', defaultSubmitterUserId: userId,
    permissions: ['tasks.submit'], baselineIds: [] }, guard)
  assert.ok(issued.secret)
  const authenticated = await access.authenticateClient(issued.secret)
  assert.deepEqual(await db.transaction(tx => access.assertClient(tx, authenticated)), authenticated)
  await assert.rejects(db.transaction(tx => access.assertClient(tx, { ...authenticated })), /unauthorized/u)
  const stored = await db.one<{secret_hash: string}>('SELECT secret_hash FROM platform_external_clients WHERE client_id=?', [authenticated.clientId])
  assert.match(stored!.secret_hash, /^[a-f\d]{64}$/u)
  assert.ok(!JSON.stringify(await access.listClients(owner)).includes(stored!.secret_hash))
  const rotated = await access.manageClients(owner, { action: 'rotate', clientId: authenticated.clientId, expectedRevision: 1 }, guard)
  assert.ok(rotated.secret)
  await assert.rejects(access.authenticateClient(issued.secret), /unauthorized/u)
  await assert.rejects(db.transaction(tx => access.assertClient(tx, authenticated)), /unauthorized/u)
  assert.equal((await access.authenticateClient(rotated.secret)).revision, 2)
})

test('directory deletion protects task authors and bound clients before removing legacy identity rows', async t => {
  const { db, users, access, actor, owner, member } = await fixture(t)
  const userId = await member('bound')
  const taskUserId = await member('author')
  const issued = await access.manageClients(owner, { action: 'create', name: 'Partner', defaultSubmitterUserId: userId,
    permissions: ['tasks.submit'], baselineIds: [] }, guard)
  const remove = (target: string) => users.manage(owner, { action: 'delete', userId: target, expectedRevision: 1 }, guard)
  await assert.rejects(remove(userId), /user_is_submitter/u)
  await access.manageClients(owner, { action: 'update', clientId: issued.client.clientId, expectedRevision: 1, disabled: true, name: 'Partner',
    defaultSubmitterUserId: '', permissions: ['tasks.submit'], baselineIds: [] }, guard)
  await db.execute('INSERT INTO platform_tasks (tenant_id,owner_user_id,actor_user_id,task_id,submitter_user_id,source_kind,source_client_id,idempotency_key,' +
    'request_hash,pack_id,title,description_text,subject_ref_json,subject_ref_hash,baseline_owner_user_id,baseline_workflow_id,baseline_workflow_rev,' +
    'status_code,version_no,workflow_graph_json,workflow_revision,lane_pointers_json,created_ms,updated_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ['tenant', 'root', taskUserId, 'task', taskUserId, 'console', '', 'once', 'digest', '', 'Title', '', '{}', 'digest', '', '', 0, 'PENDING', 1, 'null', 0, 'null', 1, 1])
  await assert.rejects(remove(taskUserId), /user_has_tasks/u)
  await assert.rejects(remove('root'), /conflict/u)
  await remove(userId)
  await assert.rejects(actor(userId), /Inactive platform identity/u)
  assert.equal(await users.credential('bound'), undefined)
  assert.deepEqual(await access.roleIds(userId), [])
  assert.equal((await db.query('SELECT 1 FROM platform_users WHERE tenant_id=? AND user_id=?', ['tenant', userId])).length, 0)
})

test('delegated client managers cannot expose another member’s existing tasks or private baseline', async t => {
  const { db, access, owner, actor, member } = await fixture(t)
  const managerId = await member('integration-manager')
  const targetId = await member('integration-target')
  const role = (await access.manageRoles(owner, {
    action: 'create', name: 'Automation integration', permissions: ['clients.manage', 'tasks.submit.as_any'],
  }, guard)).role!
  await access.manageRoles(owner, { action: 'assign', userId: managerId, expectedRevision: 1,
    roleIds: ['builtin:member', role.roleId] }, guard)
  const manager = await actor(managerId)
  await db.execute('INSERT INTO workflow_definitions (tenant_id,owner_user_id,actor_user_id,workflow_id,graph_json,graph_hash,revision_no,grant_generation,grant_until_ms) VALUES (?,?,?,?,?,?,1,1,0)',
    ['tenant', targetId, targetId, 'private-workflow', '{}', 'digest'])
  const create = { action: 'create', name: 'Integration', defaultSubmitterUserId: targetId, permissions: ['tasks.submit'], baselineIds: [] }
  await assert.rejects(access.manageClients(manager, { ...create, baselineIds: ['private-workflow'] }, guard), /forbidden/u)
  await assert.rejects(access.manageClients(manager, { ...create, permissions: ['tasks.submit', 'tasks.read.own'] }, guard), /forbidden/u)
  await assert.rejects(access.manageClients(manager, { ...create, permissions: ['tasks.submit', 'roles.manage'] }, guard), /validation_error/u)
  const scoped = await access.manageClients(manager, create, guard)
  assert.ok(scoped.secret)
  assert.deepEqual((await access.authenticateClient(scoped.secret)).permissions, ['tasks.submit'])
})
