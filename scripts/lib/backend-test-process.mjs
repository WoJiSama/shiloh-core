import { pipeline } from 'node:stream/promises'
import { run } from 'node:test'
import { tap } from 'node:test/reporters'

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
  const stream = run({ files, concurrency, isolation: 'process', timeout, signal })
  let success = true
  stream.on('test:fail', ({ todo, skip }) => {
    if (!todo && !skip) success = false
  })
  stream.on('test:summary', summary => {
    if (!summary.success) success = false
  })
  await pipeline(stream, tap, process.stdout, { end: false })
  if (!success) process.exitCode ||= 1
}
