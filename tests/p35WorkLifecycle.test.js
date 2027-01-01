import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { PlatformUsers } = await load('bootstrap/platformUsers.js')
const { workOwners } = await load('bootstrap/platformWorkOwners.js')
const { createPlatformPet } = await load('bootstrap/platformPet.js')
const { createPlatformConversation } = await load('bootstrap/platformConversation.js')
const { openDatabase } = await load('modules/sql/infrastructure/database.js')
const { migratePlatform } = await load('modules/sql/infrastructure/migrations.js')
const { PlatformAuthority } = await load('modules/sql/infrastructure/identity.js')
const { createSqlMemoryStorage } = await load('modules/memory/infrastructure/memory.js')

async function fixture(t) {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, { tenantId: 'tenant', ownerUserId: 'owner', agentId: 'agent' })
  await auth.bootstrap()
  const stop = new AbortController()
  const actor = await auth.authenticatedOwner('console', 'owner-session', stop.signal)
  return { db, auth, actor, stop }
}

test('Pet chat follows the default binding before focus, after switching personas and after clearing focus', async t => {
  const { db, auth, actor, stop } = await fixture(t)
  const modelCalls = []
  const allowsText = () => true
  const models = { allowsText, async chat(text, _signal, messages) {
    modelCalls.push(JSON.stringify(messages))
    return 'Answer: ' + text
  } }
  const conversation = createPlatformConversation({ db, auth, models, host: {},
    memory: createSqlMemoryStorage(db, auth.scope), personas: { personas: [{ id: 'coach', name: 'Practice Coach' }] } })
  let onAction
  const devices = { transferAllowed: () => true, petDevices: () => ['desktop'], sendPet: () => true,
    onPet(handler) { onAction = handler } }
  const pet = createPlatformPet({ db, auth, signal: stop.signal, allowsText, devices, conversation,
    inbox: async () => ({ pending: [], active: false }) })
  t.after(() => { stop.abort(); return pet.close() })
  await pet.change({ deviceId: 'desktop', enabled: true })
  const chat = async (message, persona) => {
    const response = await onAction('desktop', { action: 'chat', requestId: randomUUID(), message })
    assert.equal(response.ok, true, JSON.stringify(response))
    assert.equal(response.message, 'Answer: ' + message)
    if (persona) assert.match(modelCalls.at(-1), /Practice Coach/u)
    else assert.doesNotMatch(modelCalls.at(-1), /Practice Coach/u)
  }
  await chat('before binding', false)
  let binding = await conversation.bind('default', 'coach', 0, actor)
  await chat('after switching', true)
  binding = await conversation.bind('default', 'default', binding.revision, actor)
  await chat('after switching back', false)
  const other = await conversation.bind('ws-coaching', 'coach', 0, actor, 'Coaching')
  await conversation.focus('ws-coaching', 'coach', other.revision, 'desktop', actor)
  await chat('focused elsewhere', true)
  await conversation.focus('ws-coaching', 'coach', other.revision + 1, null, actor)
  await chat('after clearing focus', false)
  assert.equal((await conversation.history('default', { limit: 20 })).messages.length, 8)
})

test('member deletion checks pending work in its transaction and owner discovery separates lease settlement', async t => {
  const { db, auth, actor } = await fixture(t)
  const users = new PlatformUsers(db, auth, () => [])
  const guard = () => {}
  const execution = (owner, state) => db.execute('INSERT INTO sql_exec_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ['tenant', owner, owner, 'execution', 'task', 'approval', 1, 1, '', state, 0, 0, -1, 1])
  const discover = () => workOwners(db, auth, 1, () => false, true)
  await execution('owner', 'queued')
  assert.deepEqual(await discover(), { owners: new Set(['owner']), settlement: new Set() })
  await db.execute("UPDATE sql_exec_runs SET execution_state='succeeded' WHERE owner_user_id='owner'")
  await users.register({ username: 'owner', createdAt: new Date().toISOString(), salt: 'fixture', hash: 'fixture' }, guard)
  const { userId } = await users.manage(actor, { action: 'create', username: 'member', password: 'fixture-password' }, guard)
  const remove = (expectedRevision = 1) => users.manage(actor, { action: 'delete', userId, expectedRevision }, guard)
  const keys = ['tenant', userId, userId]
  const workflow = (owner, status, state) => db.execute('INSERT INTO workflow_runs VALUES (?,?,?,?,?,?,?,?,?)',
    ['tenant', owner, owner, 'run', 'workflow', 'request', status,
      JSON.stringify({ status, deadlineMs: 0, steps: [{ state }] }), 0])
  const blockers = [
    ['workflow_runs', () => workflow(userId, 'PAUSED', 'WAITING_APPROVAL')],
    ['workflow_runs', () => workflow(userId, 'STOPPED', 'UNKNOWN')],
    ['sql_exec_runs', () => execution(userId, 'unknown')],
    ['sql_exec_write_locks', () => db.execute('INSERT INTO sql_exec_write_locks VALUES (?,?,?,?,?,?)', [...keys, 'refs', 'repo', 'execution'])],
    ['p3_memory_commitments', () => db.execute('INSERT INTO p3_memory_commitments VALUES (?,?,?,?,?,?,?,?,?)',
      [...keys, 'reminder', 'agent', 'scene', 0, 'awaiting_approval', '{}'])],
  ]
  for (const [table, insert] of blockers) {
    await insert()
    await assert.rejects(remove(), { code: 'user_has_unresolved_work' })
    assert.ok(await users.credential('member'))
    await db.execute('DELETE FROM ' + table + ' WHERE tenant_id=? AND owner_user_id=?', keys.slice(0, 2))
  }
  await execution(userId, 'running')
  await execution('deleted-owner', 'running')
  await workflow('missing-owner', 'RUNNING', 'READY')
  await db.execute('INSERT INTO usage_projection_outbox VALUES (?,?,?,?,?,?,?,?,?)',
    ['tenant', 'usage-owner', 'usage-owner', 'event', 'account', 'model', 0, 1, 0])
  assert.deepEqual(await discover(), { owners: new Set([userId]), settlement: new Set(['deleted-owner', 'usage-owner']) })
  await users.manage(actor, { action: 'update', userId, expectedRevision: 1, role: 'member', disabled: true, capabilities: [], deviceAcl: {} }, guard)
  assert.deepEqual(await discover(), { owners: new Set(), settlement: new Set([userId, 'deleted-owner', 'usage-owner']) })
  await assert.rejects(remove(2), { code: 'user_has_unresolved_work' })
  await db.execute("UPDATE sql_exec_runs SET execution_state='succeeded' WHERE tenant_id=? AND owner_user_id=?", keys.slice(0, 2))
  assert.deepEqual(await remove(2), { ok: true })
  assert.equal(await users.credential('member'), undefined)
})
