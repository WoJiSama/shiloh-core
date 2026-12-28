import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAutomationCron } from '../../apps/server/bootstrap/automationCron.js'
import type { CronSpec } from '../../apps/server/bootstrap/automationCron.js'
import { CRON_SCHEMA_SQL } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteCronSchema.js'
import { runSqliteTransaction } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'

const scope = { tenantId: 'tenant', ownerUserId: 'owner' }
const defaultSpec: CronSpec = {
  expression: '* * * * *', timezone: 'UTC', missed: 'latest', retrigger: 'skip', concurrency: 1,
}

function setup(t: Pick<import('node:test').TestContext, 'after'>, initial: string) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(CRON_SCHEMA_SQL)
  let at = Date.parse(initial)
  const active = new Set<string>()
  const submitted: number[] = []
  const now = () => at
  const create = (ownerScope = scope) => createAutomationCron({ db, scope: ownerScope, now })
  return {
    db, create, submitted, active,
    setNow: (next: string) => { at = Date.parse(next) },
    isActive: (id: string) => active.has(id),
    submit: (scheduledAt: number) => {
      submitted.push(scheduledAt)
      return String(scheduledAt)
    },
  }
}

test('validates Cron fields, IANA timezone and policies', t => {
  const { create } = setup(t, '2026-01-01T00:00:00Z')
  const cron = create()
  cron.validate({ ...defaultSpec, expression: '5,25,55 9-17/2 1 JAN,MAR MON-FRI', timezone: 'Asia/Shanghai' })
  for (const expression of ['* * * * * *', '60 * * * *', '*/0 * * * *', '* 18-6 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', '* * * * MON/FRI', '*, * * * *']) {
    assert.throws(() => cron.validate({ ...defaultSpec, expression }), /Cron/)
  }
  assert.throws(() => cron.validate({ ...defaultSpec, timezone: 'Mars/Olympus' }))
  assert.throws(() => cron.validate({ ...defaultSpec, timezone: '+01:00' }))
  assert.throws(() => cron.validate({ ...defaultSpec, concurrency: 2 } as unknown as CronSpec))
})

test('latest coalesces downtime and skip only processes the current minute', t => {
  const { create, setNow, submit, isActive, submitted } = setup(t, '2026-01-01T00:00:40Z')
  const spec = { ...defaultSpec, expression: '*/5 * * * *' }
  const skip = { ...spec, missed: 'skip' } as const
  create().tick('latest', spec, submit, isActive)
  create().tick('skip', skip, submit, isActive)
  setNow('2026-01-01T00:17:00Z')
  create().tick('latest', spec, submit, isActive)
  create().tick('skip', skip, submit, isActive)
  setNow('2026-01-01T00:15:00Z')
  create().tick('latest', spec, submit, isActive)
  create().tick('skip', skip, submit, isActive)
  setNow('2026-01-01T00:20:12Z')
  create().tick('skip', skip, submit, isActive)
  create().tick('skip', skip, submit, isActive)
  assert.deepEqual(submitted.map(at => new Date(at).toISOString()), [
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:15:00.000Z', '2026-01-01T00:20:00.000Z',
  ])
})

test('local calendar matching uses standard day-of-month and weekday semantics', t => {
  const { create, setNow, submit, isActive, submitted } = setup(t, '2026-01-01T00:30:00Z')
  const spec = { ...defaultSpec, expression: '30 8 13 JAN MON', timezone: 'Asia/Shanghai' }
  create().tick('rule', spec, submit, isActive)
  setNow('2026-01-06T00:00:00Z')
  create().tick('rule', spec, submit, isActive)
  setNow('2026-01-14T00:00:00Z')
  create().tick('rule', spec, submit, isActive)
  assert.deepEqual(submitted.map(at => new Date(at).toISOString()), [
    '2026-01-05T00:30:00.000Z', '2026-01-13T00:30:00.000Z',
  ])
})

test('DST skips missing wall times and treats repeated wall times as distinct occurrences', t => {
  const { create, setNow, submit, isActive, submitted } = setup(t, '2026-03-08T06:59:00Z')
  const spec = { ...defaultSpec, expression: '30 2 * * *', timezone: 'America/New_York' }
  create().tick('spring', spec, submit, isActive)
  setNow('2026-03-08T08:00:00Z')
  create().tick('spring', spec, submit, isActive)
  assert.deepEqual(submitted, [])
  const fold = { ...spec, expression: '30 1 * * *' }
  setNow('2026-11-01T05:30:10Z')
  create().tick('autumn', fold, submit, isActive)
  setNow('2026-11-01T06:30:10Z')
  create().tick('autumn', fold, submit, isActive)
  assert.deepEqual(submitted.map(at => new Date(at).toISOString()), [
    '2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z',
  ])
})

test('active tasks enforce single concurrency across scheduler instances and preserve at most one queued occurrence', t => {
  const { create, active, setNow, submit, isActive, submitted } = setup(t, '2026-01-01T00:00:00Z')
  const queue = { ...defaultSpec, expression: '*/2 * * * *', retrigger: 'queue_one' } as const
  const skip = { ...queue, retrigger: 'skip' } as const
  create().tick('queue', queue, submit, isActive)
  create().tick('skip', skip, submit, isActive)
  active.add(String(submitted[0]))
  setNow('2026-01-01T00:02:00Z')
  create().tick('queue', queue, submit, isActive)
  create().tick('skip', skip, submit, isActive)
  setNow('2026-01-01T00:04:00Z')
  create().tick('queue', queue, submit, isActive)
  create().tick('skip', skip, submit, isActive)
  assert.equal(submitted.length, 2)
  active.clear()
  setNow('2026-01-01T00:05:00Z')
  create().tick('queue', queue, submit, isActive)
  create().tick('skip', skip, submit, isActive)
  create().tick('queue', queue, submit, isActive)
  assert.deepEqual(submitted.map(at => new Date(at).toISOString()), [
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:02:00.000Z',
  ])
})

test('failed submission survives scheduler recreation, callbacks can transact and owners are isolated', t => {
  const { db, create, setNow, submit, submitted } = setup(t, '2026-01-01T00:00:00Z')
  const spec = { ...defaultSpec, missed: 'skip' } as const
  const isActive = () => runSqliteTransaction(db, () => true)
  const transactionalSubmit = (at: number) => runSqliteTransaction(db, () => submit(at))
  assert.throws(() => create().tick('rule', spec, at => {
    transactionalSubmit(at)
    throw new Error('failure after submission')
  }, isActive), /failure after submission/)
  setNow('2026-01-01T00:05:12Z')
  create().tick('rule', spec, transactionalSubmit, isActive)
  create().tick('rule', spec, transactionalSubmit, isActive)
  create({ ...scope, ownerUserId: 'other' }).tick('rule', spec, transactionalSubmit, isActive)
  assert.deepEqual(submitted.map(at => new Date(at).toISOString()), [
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:05:00.000Z',
  ])
})

test('a callback cannot reenter a rule through another scheduler on the same connection', t => {
  const { create, isActive } = setup(t, '2026-01-01T00:00:00Z')
  const second = create()
  create().tick('rule', defaultSpec, () => {
    second.tick('rule', defaultSpec, () => assert.fail('unexpected nested submission'), isActive)
    return 'task'
  }, isActive)
})
