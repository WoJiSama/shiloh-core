import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { openUnifiedSqliteDatabase, runSqliteTransaction } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { createQuotaLedger, QUOTA_SQL } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteQuotaLedger.js'
import type { QuotaKey } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteQuotaLedger.js'

const scope = { tenantId: 'tenant', ownerUserId: 'owner' }
const short: QuotaKey = {
  provider: 'provider', quotaSubjectId: 'subscription', modelGroup: 'model-group',
  windowKind: '5h', windowIdentity: 'short-1',
}
const week = { ...short, windowKind: 'weekly', windowIdentity: 'week-1' }

test('Hub atomically reserves all windows across connections and isolates the quota subject and owner', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiloh-quota-'))
  const filename = path.join(dir, 'quota.db')
  const first = openUnifiedSqliteDatabase({ filename })
  const second = openUnifiedSqliteDatabase({ filename })
  t.after(() => { second.close(); first.close(); fs.rmSync(dir, { recursive: true }) })
  first.exec(QUOTA_SQL)
  const deviceA = createQuotaLedger(first, scope)
  const deviceB = createQuotaLedger(second, scope)
  deviceA.report(short, { limit: 10 })
  assert.equal(deviceA.reserve('attempt-1', [short, week], 5), false)
  assert.equal(deviceA.get(short)?.remaining, 10)
  deviceA.report(week, { limit: 6, officialUsed: 0 })
  assert.throws(() => runSqliteTransaction(first, () => {
    assert.equal(deviceA.reserve('rolled-back', [short, week], 6), true)
    throw new Error('dispatch write failed')
  }), /dispatch write failed/)
  assert.equal(deviceA.get(week)?.inFlight, 0)
  assert.equal(deviceA.reserve('attempt-1', [short, week], 5), true)
  assert.equal(deviceB.reserve('attempt-1', [week, short], 5), true)
  assert.equal(deviceB.reserve('attempt-2', [week, short], 2), false)
  assert.equal(deviceA.get(short)?.inFlight, 5)
  assert.equal(deviceA.available([{ ...short, quotaSubjectId: 'other' }], 1), false)
  assert.throws(() => deviceB.reserve('attempt-1', [week], 5), /conflicting quota reservation/)
  const otherOwner = createQuotaLedger(second, { ...scope, ownerUserId: 'other' })
  assert.deepEqual(otherOwner.list(), [])
  otherOwner.report(week, { limit: 6 })
  assert.equal(otherOwner.reserve('attempt-1', [week], 6), true)
  assert.equal(deviceA.get(week)?.inFlight, 5)
})

test('Official observations cover identified execution usage while settlement stays idempotent', t => {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  t.after(() => db.close())
  db.exec(QUOTA_SQL)
  const quota = createQuotaLedger(db, scope)
  quota.report(short, { limit: 20, officialUsed: 3 })
  assert.equal(quota.reserve('estimated', [short], 4), true)
  assert.equal(quota.reserve('observed', [short], 5), true)
  assert.equal(quota.reserve('pending', [short], 1), true)
  assert.equal(quota.settle('estimated', 4, 'estimated'), true)
  assert.equal(quota.settle('observed', 5, 'observed'), true)
  assert.equal(quota.settle('observed', 5, 'observed'), true)
  assert.throws(() => quota.settle('observed', 4, 'observed'), /conflicting quota settlement/)
  assert.throws(() => quota.settle('observed', 5, 'estimated'), /conflicting quota settlement/)
  assert.equal(quota.settle('missing', 1, 'estimated'), false)
  assert.deepEqual(quota.get(short), {
    limit: 20, officialUsed: 3, observedUsed: 5, estimatedUsed: 4, inFlight: 1,
    remaining: 7, resetAt: null, cooldownUntil: null,
  })
  assert.throws(() => quota.report(short, { officialUsed: 8, coveredExecutionIds: ['pending'] }), /settled execution/)
  assert.equal(quota.get(short)?.officialUsed, 3)
  quota.report(short, { officialUsed: 8, coveredExecutionIds: ['observed'] })
  quota.report(short, { officialUsed: 7, semantics: 'cumulative' })
  assert.equal(quota.get(short)?.officialUsed, 8)
  assert.equal(quota.get(short)?.observedUsed, 0)
  assert.equal(quota.get(short)?.estimatedUsed, 4)
  quota.report(short, { officialUsed: 10, corrected: true })
  assert.equal(quota.get(short)?.estimatedUsed, 0)
  assert.equal(quota.get(short)?.remaining, 9)
  quota.report(short, { officialUsed: 6, upstreamNow: 30, semantics: 'rolling' })
  assert.equal(quota.get(short)?.officialUsed, 6)
  quota.report(short, { officialUsed: 4, upstreamNow: 29, semantics: 'rolling' })
  quota.report(short, { officialUsed: 4, upstreamNow: 31, semantics: 'unknown' })
  assert.equal(quota.get(short)?.officialUsed, 6)
  quota.report(short, { officialUsed: 2, upstreamNow: 32, corrected: true })
  assert.equal(quota.get(short)?.officialUsed, 2)
})

test('Hub time, candidate matching and cooldown keep rollovers and unknown outcomes conservative', t => {
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  t.after(() => db.close())
  db.exec(QUOTA_SQL)
  let hubNow = 1_000_000
  const quota = createQuotaLedger(db, scope, () => hubNow)
  const rotated = { ...short, windowIdentity: 'short-2' }
  quota.report(short, {
    limit: 10, officialUsed: 4, upstreamNow: 2_000_000, resetAt: 2_010_000,
  })
  assert.equal(quota.get(short)?.resetAt, hubNow + 10_000)
  assert.equal(quota.reserve('interrupted', [short], 3), true)
  assert.equal(quota.markUnknown('interrupted'), true)
  assert.equal(quota.release('interrupted'), false)
  assert.equal(quota.release('missing'), false)

  quota.report(short, { upstreamNow: 2_001_000, cooldownUntil: 2_021_000 })
  assert.equal(quota.available([short], 1), false)
  assert.deepEqual(quota.resetCandidates(short, 2_070_000), ['short-1'])
  assert.deepEqual(quota.resetCandidates(short, 2_070_001), [])
  quota.report(rotated, { limit: 10, officialUsed: 1, upstreamNow: 2_010_000, resetAt: 2_020_000 })
  assert.equal(quota.get(short)?.officialUsed, 4)
  quota.report(short, { officialUsed: 4, upstreamNow: 2_002_000 })
  assert.equal(quota.available([short], 1), false)
  assert.equal(quota.get(rotated)?.officialUsed, 1)
  assert.equal(quota.available([rotated], 1), false)

  hubNow += 20_000
  const recovered = createQuotaLedger(db, scope, () => hubNow)
  assert.equal(recovered.available([short], 1), false)
  assert.equal(recovered.get(rotated)?.inFlight, 3)
  assert.equal(recovered.available([rotated], 1), false)
  recovered.report(rotated, { limit: 10, upstreamNow: 2_020_000, resetAt: 2_040_000 })
  recovered.report(rotated, { limit: 100, officialUsed: 9, upstreamNow: 2_019_000 })
  assert.equal(recovered.get(rotated)?.remaining, 6)
  assert.equal(recovered.settle('interrupted', 3, 'observed'), true)
  assert.equal(recovered.get(rotated)?.inFlight, 0)
  assert.equal(recovered.reserve('never-dispatched', [rotated], 7), true)
  assert.equal(recovered.release('never-dispatched'), true)
  assert.equal(recovered.release('never-dispatched'), true)
  assert.equal(recovered.get(rotated)?.remaining, 9)
})



test('Concurrent Hub writers cannot both reserve the last unit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiloh-quota-race-'))
  const filename = path.join(dir, 'quota.db')
  const db = openUnifiedSqliteDatabase({ filename })
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true }) })
  db.exec(QUOTA_SQL)
  const quota = createQuotaLedger(db, scope)
  quota.report(short, { limit: 1 })
  quota.report(week, { limit: 1 })

  const moduleBase = new URL('../../packages/core/storage-sqlite/storage/infrastructure/', import.meta.url)
  const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2)
  const state = new Int32Array(gate)
  const workerSource = `
    const { parentPort, workerData } = require('node:worker_threads')
    async function reserve() {
      const { openUnifiedSqliteDatabase } = await import(workerData.database)
      const { createQuotaLedger } = await import(workerData.ledger)
      const db = openUnifiedSqliteDatabase({ filename: workerData.filename })
      const quota = createQuotaLedger(db, workerData.scope)
      const state = new Int32Array(workerData.gate)
      Atomics.add(state, 0, 1)
      Atomics.notify(state, 0)
      Atomics.wait(state, 1, 0, 5000)
      try {
        parentPort.postMessage(quota.reserve(workerData.id, workerData.windows, 1))
      } finally {
        db.close()
      }
    }
    reserve().catch(error => { throw error })
  `
  const workers = ['first-device', 'second-device'].map(id => new Worker(workerSource, {
    eval: true,
    workerData: {
      id, filename, scope, gate, windows: [short, week],
      database: new URL('sqliteDatabase.js', moduleBase).href,
      ledger: new URL('sqliteQuotaLedger.js', moduleBase).href,
    },
  }))
  const outcomes = workers.map(worker => new Promise<boolean>((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', code => { if (code !== 0) reject(new Error(`quota worker exited with ${code}`)) })
  }))
  const workersDone = Promise.all(outcomes)
  t.after(async () => { await Promise.all(workers.map(worker => worker.terminate())) })
  const readinessDeadline = Date.now() + 5000
  let ready = Atomics.load(state, 0)
  while (ready < workers.length && Date.now() < readinessDeadline) {
    Atomics.wait(state, 0, ready, readinessDeadline - Date.now())
    ready = Atomics.load(state, 0)
  }
  Atomics.store(state, 1, 1)
  Atomics.notify(state, 1)
  assert.equal(ready, 2)
  assert.deepEqual((await workersDone).sort(), [false, true])
  assert.equal(quota.get(short)?.inFlight, 1)
  assert.equal(quota.get(week)?.inFlight, 1)
})
