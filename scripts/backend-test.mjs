import fs from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { root, run, verifyBackend } from './lib/build-support.mjs'
import { conditionalBackendCapabilities, missingBackendCapabilities } from './lib/backend-test-environment.mjs'
import { parseBackendTestTimeout, runBackendTestFiles } from './lib/backend-test-process.mjs'
import { backendTestPath, discoverBackendTests, selectBackendTests, verifyCompiledBackendTests } from './lib/backend-test-suites.mjs'

const help = `Usage: node scripts/backend-test.mjs [--suite all|portable|integration|platform]
       [--requires CAPABILITY] [--file SOURCE ...] [--phase] [--list]

Run the complete backend suite by default. Use --list to show the selected source
files and their environment requirements without compiling or running them.`

async function main() {
  const { values } = parseArgs({ options: {
    suite: { type: 'string', default: 'all' },
    requires: { type: 'string' },
    file: { type: 'string', multiple: true, default: [] },
    list: { type: 'boolean' },
    phase: { type: 'boolean' },
    help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log(help)
    return
  }

  const { suite, requires, file: files } = values
  const tests = await discoverBackendTests(root)
  let selected = selectBackendTests(tests, { suite, requires, files })
  if (values.list) {
    for (const { source, suite, requirements } of selected) {
      console.log([suite, source, requirements.join(',')].filter(Boolean).join('\t'))
    }
    return
  }

  const concurrency = Number(process.env.BACKEND_TEST_CONCURRENCY || 4)
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error('BACKEND_TEST_CONCURRENCY must be an integer between 1 and 32')
  }
  const timeout = parseBackendTestTimeout()

  process.chdir(root)
  const missing = await missingBackendCapabilities(selected)
  const targeted = suite !== 'all' || requires !== undefined
  const blocking = missing.filter(({ capability }) => files.length || requires === capability ||
    (targeted && !conditionalBackendCapabilities.has(capability)))
  const detail = ({ capability, reason, files }) =>
    `${capability} (${files.length} file${files.length === 1 ? '' : 's'}): ${reason}\n    ${files.join('\n    ')}`
  if (blocking.length) {
    const redisHint = requires === 'redis' && blocking.some(({ capability }) => capability === 'posix')
      ? '\nRun npm run test:redis -- --suite integration to select Redis files that do not require platform capabilities.'
      : ''
    throw new Error(`Missing backend test requirements:\n  ${blocking.map(detail).join('\n  ')}${redisHint}\nUse npm run test:list to inspect suite and capability combinations.`)
  }
  for (const item of missing) console.warn(`Backend test requirement unavailable: ${detail(item)}`)

  // The legacy platform fixtures require POSIX ownership or external binaries.
  // Keep explicit selections and the full CI inventory strict.
  const windowsPhase = values.phase && !targeted && !files.length && process.platform === 'win32' && !process.env.CI
  if (windowsPhase) {
    const unavailable = new Set(missing.flatMap(item => item.files))
    const portable = selected.filter(test => !test.requirements.length)
    if (!portable.length) throw new Error('Portable inventory incomplete')
    selected = selected.filter(test => test.requirements.length && !unavailable.has(test.source))
    console.warn('Windows phase: ' + unavailable.size + ' declared environment-dependent files unavailable, ' +
      portable.length + ' portable files required. Full inventory remains mandatory in CI.')
    run('npm', ['run', 'test:portable'])
    if (!selected.length) return
    await verifyBackend(undefined, { source: true })
  }
  const typed = selected.filter(test => test.source.endsWith('.test.ts')).length
  console.log(`Selected ${selected.length} backend test files (${selected.length - typed} JS + ${typed} TypeScript) from ${suite}`)
  if (!windowsPhase) run(process.execPath, ['scripts/backend-build.mjs'])
  const output = typed ? await fs.mkdtemp(path.join(root, '.build-tests-')) : undefined
  try {
    if (output) {
      run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.backend-tests.json', '--outDir', output])
      await verifyCompiledBackendTests(output, tests)
    }

    const testFiles = selected.map(test => backendTestPath(root, output, test))
    const controller = new AbortController()
    const interrupt = () => { process.exitCode = 130; controller.abort() }
    const terminate = () => { process.exitCode = 143; controller.abort() }
    process.once('SIGINT', interrupt)
    process.once('SIGTERM', terminate)
    try {
      // Limit simultaneous Chromium instances on Windows. The portable and CI
      // inventories keep the configured concurrency and the same assertions.
      const workers = windowsPhase ? Math.min(2, concurrency) : concurrency
      await runBackendTestFiles(testFiles, { concurrency: workers, timeout, signal: controller.signal })
    } finally {
      process.removeListener('SIGINT', interrupt)
      process.removeListener('SIGTERM', terminate)
    }
  } finally {
    if (output) await fs.rm(output, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (error) {
  console.error(`Backend tests: ${error.message}`)
  process.exitCode ||= 1
}
