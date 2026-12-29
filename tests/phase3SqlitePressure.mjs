import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setImmediate as yieldNow, setTimeout as wait } from 'node:timers/promises'
import { SerializedSqliteTransactionRunner } from '../dist/backend/modules/sql/infrastructure/database.js'
import { createLocalWorktreeIdleCheck } from '../dist/backend/bootstrap/controlledGit.js'

// Reproducible workload, not a machine-independent timing assertion. Always
// use a new local file, even on a host configured for an external database.
async function measure(directory) {
  const db = new SerializedSqliteTransactionRunner(join(directory, 'queue.sqlite'))
  try {
    const { journal_mode } = await db.one('PRAGMA journal_mode')
    const { synchronous } = await db.one('PRAGMA synchronous')
    const { timeout } = await db.one('PRAGMA busy_timeout')
    assert.equal(journal_mode, 'wal')
    assert.equal(synchronous, 2)
    assert.equal(timeout, 250)
    await db.execute('CREATE TABLE queue_test (k INTEGER PRIMARY KEY, v INTEGER) STRICT')
    await db.execute('INSERT INTO queue_test (k,v) VALUES (1,0)')
    const samples = [], batches = 64, width = 16
    let maxWaiting = 0, concurrent = 0
    await wait(50)
    const started = performance.now()
    for (let batch = 0; batch < batches; batch++) {
      const jobs = Array.from({ length: width }, (_, index) => {
        const start = performance.now()
        return db.transaction(async tx => {
          assert.equal(++concurrent, 1)
          const { v } = await tx.one('SELECT v FROM queue_test WHERE k=1')
          assert.equal(v, batch * width + index)
          await tx.execute('UPDATE queue_test SET v=? WHERE k=1', [v + 1])
          concurrent--
        }).then(() => samples.push(performance.now() - start))
      })
      maxWaiting = Math.max(maxWaiting, db.heartbeat().waiting)
      await Promise.all(jobs)
      await yieldNow()
    }
    const elapsed = performance.now() - started
    assert.equal((await db.one('SELECT v FROM queue_test')).v, batches * width)
    await wait(50)
    const after = db.heartbeat()
    assert.equal(after.waiting, 0)
    samples.sort((a, b) => a - b)
    const q = fraction => Number(samples[Math.ceil(samples.length * fraction) - 1].toFixed(3))
    return { journal: journal_mode, synchronous, busyTimeoutMs: timeout, batches, width, writes: samples.length,
      elapsedMs: Math.round(elapsed), maxWaiting, after, endToEndMs: { median: q(0.5), p99: q(0.99), max: q(1) } }
  } finally { await db.close() }
}

function checkHeldFile(directory) {
  const file = join(directory, 'held.txt')
  const fd = openSync(file, 'wx')
  try {
    const idle = createLocalWorktreeIdleCheck()({}, directory)
    assert.notEqual(idle, true)
    assert.ok(existsSync(file))
    return { idle: idle === false ? 'busy' : 'unverified', eligible: false, handleRemainedOpen: true }
  } finally { closeSync(fd) }
}

const directory = mkdtempSync(join(tmpdir(), 'shiloh-p3-fifo-'))
try {
  const report = { platform: process.platform, node: process.versions.node, serialized: await measure(directory) }
  if (process.platform === 'win32') report.fileHeld = checkHeldFile(directory)
  console.log(JSON.stringify(report))
} finally {
  rmSync(directory, { recursive: true, force: true, maxRetries: 4 })
}
