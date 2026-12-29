import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AsyncAccountControlPlane } from '../../packages/core/storage-sql/accounts/infrastructure/accountControlPlane.js'
import { AccountPoolRepository, AccountRepository, accountLogTables, accountTables } from '../../packages/core/storage-sql/accounts/infrastructure/accounts.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migrate } from '../../packages/core/storage-sql/sql/infrastructure/schema.js'

const scope = { tenantId: 't', ownerUserId: 'owner', actorUserId: 'actor' }
const other = { ...scope, ownerUserId: 'another' }
const now = 3_600_005
const request = { reservationId: 'call', budgetId: 'quota', accountId: 'api', model: 'reasoning', amount: 7, nowMs: now }

async function database(tables = accountTables) {
  const db = await openDatabase(':memory:')
  await migrate(db, 'apply', [{ version: 27, tables }])
  return db
}

test('budget enforces concurrent holds, rolls back with approval tx, and reconciles UNKNOWN explicitly', async t => {
  const db = await database()
  t.after(() => db.close())
  const repo = new AccountRepository(db)
  await repo.configureBudget(scope, 'quota', 10)
  await assert.rejects(db.transaction(async tx => {
    assert.equal(await repo.reserveTx(tx, scope, request), 'RESERVED')
    assert.equal(await repo.dispatchTx(tx, scope, request.reservationId), true)
    throw new Error('rollback approval')
  }), /rollback approval/)
  assert.deepEqual(await repo.budget(scope, 'quota'), { limit: 10, held: 0, used: 0 })

  const settled = await Promise.allSettled([
    repo.reserve(scope, request),
    repo.reserve(scope, { ...request, reservationId: 'parallel' }),
  ])
  assert.equal(settled[0]?.status, 'fulfilled')
  assert.equal(settled[1]?.status, 'rejected')
  assert.equal(await repo.reserve(scope, request), 'RESERVED')
  await assert.rejects(repo.reserve(scope, { ...request, amount: 1 }), /reservation_conflict/)
  assert.equal(await repo.dispatch(scope, 'call'), true)
  assert.equal(await repo.dispatch(scope, 'call'), false)
  await repo.settle(scope, 'call', { kind: 'unknown', nowMs: now })
  assert.equal(await repo.settle(scope, 'call', { kind: 'unknown', nowMs: now + 100 }), 'UNKNOWN')
  assert.deepEqual(await repo.budget(scope, 'quota'), { limit: 10, held: 7, used: 0 })
  await assert.rejects(repo.reserve(other, request), /budget_missing/)
  await repo.settle(scope, 'call', { kind: 'settled', amount: 8, accountId: 'fallback', nowMs: now })
  assert.equal(await repo.settle(scope, 'call', { kind: 'settled', amount: 8, accountId: 'fallback', nowMs: now }), 'SETTLED')
  await assert.rejects(repo.settle(scope, 'call', { kind: 'settled', amount: 8, accountId: 'bad', nowMs: now }), /reservation_conflict/)
  assert.deepEqual(await repo.budget(scope, 'quota'), { limit: 10, held: 0, used: 8 })
  assert.deepEqual(await repo.hourly(scope, 0, now + 1), [
    { accountId: 'fallback', model: 'reasoning', hourMs: 3_600_000, units: 8, calls: 1 },
  ])
  await db.execute('DELETE FROM usage_hourly_rollup')
  await repo.rebuildHourly(scope)
  assert.deepEqual(await repo.hourly(scope, 0, now + 1), [
    { accountId: 'fallback', model: 'reasoning', hourMs: 3_600_000, units: 8, calls: 1 },
  ])
})

test('independent log outbox survives an interrupted acknowledgement and concurrent drains', async t => {
  const db = await database()
  const log = await database(accountLogTables)
  t.after(async () => { await db.close(); await log.close() })
  let interrupt = true
  const repo = new AccountRepository({
    dialect: db.dialect, forUpdate: db.forUpdate, query: db.query, one: db.one,
    close: () => db.close(), transaction: (work, opts) => db.transaction(work, opts),
    execute: (sql, args) => {
      if (interrupt && sql.startsWith('UPDATE usage_projection_outbox')) {
        interrupt = false
        return Promise.reject(new Error('failed acknowledgement'))
      }
      return db.execute(sql, args)
    },
  })
  await repo.configureBudget(scope, 'quota', 30)
  for (const id of ['a', 'b']) {
    await repo.reserve(scope, { ...request, reservationId: id })
    await repo.dispatch(scope, id)
    await repo.settle(scope, id, { kind: 'settled', amount: 3, nowMs: now })
  }
  await assert.rejects(repo.flushUsage(scope, log), /failed acknowledgement/)
  await Promise.all([repo.flushUsage(scope, log), repo.flushUsage(scope, log)])
  assert.equal(await repo.flushUsage(scope, log), 0)
  assert.deepEqual(await repo.hourly(scope, 0, now + 1, log), await repo.hourly(scope, 0, now + 1))
  assert.deepEqual(await repo.hourly(other, 0, now + 1, log), [])
  assert.equal((await repo.hourly(scope, 0, now + 1, log))[0]?.calls, 2)
})

test('API priority, aliases, isolated failures and durable alert/probe behavior', async t => {
  const db = await database()
  t.after(() => db.close())
  const repo = new AccountRepository(db)
  const pool = new AccountPoolRepository(db)
  let clock = now
  const cache = new Map<string, string>()
  const controller = new AsyncAccountControlPlane(pool, repo, {
    now: () => clock, random: () => 0, cooldownMs: 30, probeIntervalMs: 50,
    cache: { get: async key => cache.get(key), set: async (key, value) => { cache.set(key, value) } },
  })
  for (const [id, priority] of [['prime', 0], ['backup', 1]] as const) {
    await pool.saveChannel(scope, { channelId: id, provider: 'api', track: 'api', endpointRef: 'API_URL',
      priority, weight: 10, enabled: true, aliases: { reasoning: id + '-model' } })
    await pool.saveKey(scope, id, 'first', id + '_API_KEY', now)
  }
  await pool.saveKey(scope, 'prime', 'second', 'PRIME_API_KEY_2', now)
  await pool.saveChannel(scope, { channelId: 'cli', provider: 'codex', track: 'cli', deviceId: 'device',
    profileId: 'profile', priority: 0, weight: 1, enabled: true })
  assert.equal((await controller.selectCli(scope, candidate => candidate.deviceId === 'device'))?.channelId, 'cli')
  assert.equal(await controller.selectCli(scope, () => false), undefined)
  await repo.configureBudget(scope, 'quota', 25)
  const visited: string[] = []
  const turn = { budgetId: 'quota', model: 'reasoning', amount: 8, affinityId: 'task' }
  const value = await controller.runApi(scope, { ...turn, reservationId: 'call' }, async input => {
    visited.push(input.route.channel.channelId + '/' + input.route.key.keyId)
    if (input.route.key.keyId === 'first') return { kind: 'not_billed', failure: 'unauthorized' }
    assert.equal(input.route.model, 'prime-model')
    assert.equal(input.reservationId, 'call')
    input.commitOutput()
    return { kind: 'success', amount: 3, value: 'result' }
  })
  assert.equal(value, 'result')
  assert.deepEqual(visited, ['prime/first', 'prime/second'])
  await assert.rejects(controller.runApi(scope, { ...turn, reservationId: 'call' }, async () => {
    assert.fail('duplicate dispatcher')
  }), /reservation_conflict/)
  await assert.rejects(controller.flushAlerts(scope, async () => { throw new Error('notification offline') }), /offline/)
  const alerts: string[] = []
  assert.equal(await controller.flushAlerts(scope, async alert => { alerts.push(alert.failure) }), 1)
  assert.deepEqual(alerts, ['unauthorized'])

  let attempted = 0
  await assert.rejects(controller.runApi(scope, { ...turn, reservationId: 'stream' }, async input => {
    attempted++
    input.commitOutput()
    return { kind: 'not_billed', failure: 'rate_limited' }
  }), /provider_usage_unknown/)
  assert.equal((await repo.reservations(scope,'UNKNOWN')).length,1)
  assert.equal(attempted, 1)
  assert.equal((await pool.snapshot(scope)).keys.find(item => item.keyId === 'second')?.state, 'cooling')
  assert.equal(await controller.runApi(scope, { ...turn, reservationId: 'fallback' }, async input => ({
    kind: 'success', amount: 1, value: input.route.channel.channelId,
  })), 'backup')
  clock += 50
  await pool.setKeyEnabled(scope, 'prime', 'second', false, clock)
  await controller.probeDue(scope, async route => {
    assert.equal(route.key.keyId, 'first')
    clock += 7
    return undefined
  })
  const keys = (await pool.snapshot(scope)).keys.filter(item => item.channelId === 'prime')
  assert.deepEqual(keys.map(item => [item.keyId, item.state, item.latencyMs]), [['first', 'active', 7], ['second', 'manual', 0]])
  assert.equal(await controller.probe(scope, 'prime', 'second', async () => assert.fail('manual probe')), false)
  await assert.rejects(controller.runApi(scope, { ...turn, reservationId: 'unknown' }, async () => {
    throw new Error('connection lost')
  }), /provider_usage_unknown/)
  assert.deepEqual(await repo.budget(scope, 'quota'), { limit: 25, held: 16, used: 4 })
})
