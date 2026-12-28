import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createPcJobManager } from '../../packages/core/control-plane/devices/infrastructure/pcJobManager.js'

const windows = process.platform === 'win32'
const platform = windows ? 'windows_pc' : 'macos_pc'
const env = process.env
const node = (script: string) => ({ executable: process.execPath, args: ['-e', script] })

async function jobStatus(jobs: ReturnType<typeof createPcJobManager>, input: { jobId: string; cursor?: number; limitBytes?: number }) {
  const status = await jobs.status(input)
  assert.ok('jobId' in status)
  return status
}

async function waitFor<T>(read: () => Promise<T>, condition: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000
  while (true) {
    const value = await read()
    if (condition(value)) return value
    assert.ok(Date.now() < deadline, 'Job did not reach the expected state')
    await sleep(30)
  }
}

test('PC jobs return receipts and retain paginated output across successive status calls', async () => {
  const jobs = createPcJobManager({ platform, env })
  const started = await jobs.start(node("process.stdout.write('abcdef'); process.stderr.write('uvwxyz')"))
  assert.ok(started.pid > 0)
  assert.ok(Number.isFinite(Date.parse(started.startedAt)))
  const jobId = started.jobId
  const listed = await jobs.status({})
  assert.deepEqual(listed.jobs?.map((job) => job.jobId), [jobId])
  const firstPage = await waitFor(() => jobStatus(jobs, { jobId, cursor: 0, limitBytes: 6 }),
    (job) => job.state === 'exited')
  assert.equal(firstPage.exitCode, 0)
  assert.equal(firstPage.nextCursor, 6)
  assert.equal(firstPage.hasMoreOutput, true)
  const secondPage = await jobStatus(jobs, { jobId, cursor: firstPage.nextCursor, limitBytes: 6 })
  assert.deepEqual([firstPage.output, secondPage.output].sort(), ['abcdef', 'uvwxyz'])
  assert.equal(secondPage.nextCursor, 12)
  assert.equal(secondPage.hasMoreOutput, false)
  assert.equal((await jobs.stop({ jobId })).state, 'exited')
})

test('PC jobs retain only the newest 128 KiB and report stale cursors', async () => {
  const jobs = createPcJobManager({ platform, env })
  const bytes = 128 * 1024
  const { jobId } = await jobs.start(node("process.stdout.write('x'.repeat(140000) + 'END')"))
  const status = await waitFor(() => jobStatus(jobs, { jobId, cursor: 0, limitBytes: bytes }),
    (receipt) => receipt.state === 'exited')
  assert.equal(status.outputTruncated, true)
  assert.equal(status.oldestCursor, 140003 - bytes)
  assert.equal(status.nextCursor, 140003)
  assert.equal(status.output, 'x'.repeat(bytes - 3) + 'END')
})

test('PC jobs attempt termination at their deadline and report the verified result', async () => {
  const jobs = createPcJobManager({ platform, env })
  const { jobId } = await jobs.start({ ...node('setTimeout(() => {}, 4500)'), timeoutMs: 200 })
  const status = await waitFor(() => jobStatus(jobs, { jobId }), (receipt) => receipt.state === 'timed_out')
  assert.equal(status.stopUnverified, false)
  assert.ok(status.finishedAt)
  assert.ok(status.pid)
  assert.throws(() => process.kill(status.pid!, 0), { code: 'ESRCH' })
})

test('PC job stop reports success only when the process tree can be terminated', async () => {
  const jobs = createPcJobManager({ platform, env })
  const { jobId, pid } = await jobs.start({
    ...node(`
      const { spawn } = require('node:child_process')
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4500)'], {
        stdio: 'ignore', detached: process.platform === 'win32', windowsHide: true,
      })
      child.once('spawn', () => process.stdout.write(String(child.pid)))
      if (process.platform === 'win32') child.unref()
      process.on('SIGTERM', () => {
        child.once('exit', () => process.exit(0))
        child.kill()
      })
    `),
    timeoutMs: 15_000,
  })
  try {
    const running = await waitFor(() => jobStatus(jobs, { jobId }), (receipt) => /^[0-9]+$/.test(receipt.output ?? ''))
    const childPid = Number(running.output)
    if (windows) {
      await waitFor(async () => {
        try {
          process.kill(pid, 0)
          return false
        } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH')
          return true
        }
      }, Boolean)
      assert.equal((await jobStatus(jobs, { jobId })).state, 'running')
      assert.equal(process.kill(childPid, 0), true)
    }
    const stopped = await jobs.stop({ jobId })
    assert.equal(stopped.state, 'stopped')
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' })
  } finally {
    await jobs.stop({ jobId })
  }
})

test('PC job metadata survives restart and old process IDs cannot be stopped', async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'shiloh-pc-jobs-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const jobs = createPcJobManager({ stateDir, platform, env })
  const sensitive = 'job-private-marker'
  const { jobId, pid } = await jobs.start(node(`process.stdout.write('${sensitive}')`))
  await waitFor(() => jobStatus(jobs, { jobId }), (receipt) => receipt.state === 'exited')
  const stateFile = path.join(stateDir, '.pc-jobs.json')
  const saved = await waitFor(() => readFile(stateFile, 'utf8'),
    (contents) => JSON.parse(contents)[0]?.state === 'exited')
  assert.ok(!saved.includes(sensitive))
  const interruptedId = 'e865347b-4806-4e18-8595-f6527fd683fc'
  await writeFile(stateFile, JSON.stringify([...JSON.parse(saved), {
    jobId: interruptedId, pid: process.pid, startedAt: new Date().toISOString(), state: 'running',
  }]))
  const reconnected = createPcJobManager({ stateDir, platform, env })
  const receipt = await jobStatus(reconnected, { jobId })
  assert.equal(receipt.state, 'exited')
  assert.equal(receipt.pid, pid)
  assert.equal(receipt.output, '')
  assert.equal((await reconnected.stop({ jobId: interruptedId })).state, 'interrupted')
  await writeFile(stateFile, saved + ' '.repeat(64 * 1024))
  const oversized = createPcJobManager({ stateDir, platform, env })
  assert.deepEqual(await oversized.status({}), { jobs: [] })
})

test('PC jobs enforce the concurrency cap with simultaneous starts', async () => {
  const jobs = createPcJobManager({ platform, env })
  const attempts = await Promise.allSettled(Array.from({ length: 9 }, () => jobs.start({
    ...node('setTimeout(() => {}, 6000)'), timeoutMs: 8_000,
  })))
  const accepted = attempts.filter((result) => result.status === 'fulfilled')
  try {
    assert.equal(accepted.length, 8)
    const declined = attempts.find((result) => result.status === 'rejected')
    assert.match(String(declined?.reason), /concurrency limit/)
  } finally {
    await Promise.all(accepted.map(({ value }) => jobs.stop({ jobId: value.jobId })))
  }
})

test('PC job command uses the desktop shell and a supplied working directory', async () => {
  const jobs = createPcJobManager({ platform, env })
  const cwd = await mkdtemp(path.join(tmpdir(), 'shiloh-pc-job-cwd-'))
  try {
    const command = windows ? '[Console]::Write((Get-Location).Path)' : 'pwd'
    const { jobId } = await jobs.start({ command, cwd })
    const result = await waitFor(() => jobStatus(jobs, { jobId }), (receipt) => receipt.state === 'exited')
    assert.equal(result.exitCode, 0)
    assert.equal(result.output?.trim(), cwd)
    await assert.rejects(jobs.start({ ...node(''), command }), /provide either/i)
    await assert.rejects(jobs.start({ executable: path.join(cwd, 'missing-program') }), /could not/i)
    assert.deepEqual((await jobs.status({})).jobs?.map((job) => job.jobId), [jobId])
    const literal = '路径 "a" & | $value'
    const executable = node('process.stdout.write(process.argv[1])')
    const launched = await jobs.start({ ...executable, args: [...executable.args, literal] })
    const status = await waitFor(() => jobStatus(jobs, { jobId: launched.jobId }),
      (receipt) => receipt.state === 'exited')
    assert.equal(status.output, literal)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
