import { pipeline } from 'node:stream/promises'
import { run } from 'node:test'
import { tap } from 'node:test/reporters'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'

const fixtureSlot = file => createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 20)

export const DEFAULT_BACKEND_TEST_TIMEOUT_MS = 600_000

export function parseBackendTestTimeout(value = process.env.BACKEND_TEST_TIMEOUT_MS) {
  const timeout = value === undefined || value === '' ? DEFAULT_BACKEND_TEST_TIMEOUT_MS : Number(value)
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
    throw new Error('BACKEND_TEST_TIMEOUT_MS must be an integer between 1 and 2147483647')
  }
  return timeout
}

export async function runBackendTestFiles(files, {
  concurrency = 4,
  timeout = parseBackendTestTimeout(),
  signal,
} = {}) {
  // Allocate all siblings before spawning any child. Windows verifies the change
  // times of the entire credential directory chain, including the parent.
  const configured = process.env.SHILOH_TEST_PRIVATE_ROOT
  const base = await fs.realpath(configured || process.cwd())
  const group = await fs.mkdtemp(path.join(base, '.build-test-roots-'))
  try {
    const preload = new URL('./backend-test-root.mjs', import.meta.url)
    preload.searchParams.set('root', group)
    for (const file of files) await fs.mkdir(path.join(group, fixtureSlot(file)), { mode: 0o700 })
    const stream = run({ files, concurrency, isolation: 'process', timeout, signal, execArgv: ['--import', preload.href] })
    let success = true
    stream.on('test:fail', ({ todo, skip }) => {
      if (!todo && !skip) success = false
    })
    stream.on('test:summary', summary => {
      if (!summary.success) success = false
    })
    await pipeline(stream, tap, process.stdout, { end: false })
    if (!success) process.exitCode ||= 1
  } finally {
    await fs.rm(group, { recursive: true, force: true, maxRetries: 5 })
  }
}
