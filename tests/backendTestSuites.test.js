import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { root } from '../scripts/lib/build-support.mjs'
import { parseBackendTestTimeout } from '../scripts/lib/backend-test-process.mjs'
import {
  backendTestPath, discoverBackendTests, selectBackendTests, verifyCompiledBackendTests,
} from '../scripts/lib/backend-test-suites.mjs'

async function put(directory, name, text = '') {
  const file = path.join(directory, name)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}

const legacy = 'tests/deep/shared.test.js'
const integration = 'tests/redis.test.js'
const symlink = 'tests/symlink.test.js'
const portable = 'tests/typescript/deep/shared.test.ts'
const platform = 'tests/typescript/redis.test.ts'
const environment = 'tests/suites/environment.json'

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'backend-test-suites-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  for (const file of [legacy, integration, symlink, portable, platform, 'tests/types/contracts.test.ts', 'tests/helpers.js']) {
    await put(directory, file)
  }
  await put(directory, environment, JSON.stringify({
    [integration]: ['redis'], [platform]: ['redis', 'posix'], [symlink]: ['redis', 'symlink'],
  }))
  return directory
}

test('backend suites partition sources and use the full JS and TS paths', async t => {
  const directory = await fixture(t)
  const tests = await discoverBackendTests(directory)
  const selected = options => selectBackendTests(tests, options).map(file => file.source)

  assert.deepEqual(selected(), [legacy, integration, symlink, portable, platform])
  assert.deepEqual(selected({ suite: 'portable' }), [legacy, portable])
  assert.deepEqual(selected({ suite: 'integration' }), [integration])
  assert.deepEqual(selected({ suite: 'platform' }), [symlink, platform])
  assert.deepEqual(selected({ requires: 'redis' }), [integration, symlink, platform])
  assert.deepEqual(selected({ suite: 'platform', requires: 'symlink' }), [symlink])
  assert.deepEqual(selected({ suite: 'platform', files: ['.\\tests\\typescript\\redis.test.ts'] }), [platform])
  assert.deepEqual(selected({ files: [portable] }), [portable])
  assert.throws(() => selected({ files: [portable, `./${portable}`] }), /selected more than once/u)
  assert.throws(() => selected({ files: ['redis.test.js'] }), /Unknown backend test source/u)
  assert.throws(() => selected({ suite: 'portable', files: [integration] }), /belongs to the integration suite/u)
  assert.throws(() => selected({ suite: 'portable', requires: 'redis' }), /No backend test files selected/u)
})

test('backend suite discovery rejects stale, repeated, malformed and empty environment entries', async t => {
  const directory = await fixture(t)
  for (const [manifest, message] of [
    ['{}', /must map test source paths/u],
    ['{"tests/removed.test.js":["redis"]}', /unknown test source/u],
    ['{"tests/redis.test.js":["redis"],"tests/redis.test\\u002ejs":["browser"]}', /repeats test source/u],
    ['{"tests/redis.test.js":["cache"]}', /unknown capability cache/u],
    ['{"tests/redis.test.js":["redis","redis"]}', /duplicate capabilities/u],
    ['{"tests/redis.test.js":[]}', /nonempty capability array/u],
    ['{"tests/redis.test.js":"redis"}', /nonempty capability array/u],
  ]) {
    await put(directory, environment, manifest)
    await assert.rejects(discoverBackendTests(directory), message)
  }
})

test('backend suite discovery requires both JS and TS test sources', async t => {
  const directory = await fixture(t)
  await fs.unlink(path.join(directory, portable))
  await fs.unlink(path.join(directory, platform))
  await assert.rejects(discoverBackendTests(directory), /Both JS and TypeScript test sources/u)
})

test('backend suite discovery reports TypeScript tests outside the compiler test directory', async t => {
  const directory = await fixture(t)
  await put(directory, 'tests/misplaced.test.ts')
  await put(directory, 'tests/deep/misplaced.test.ts')
  await assert.rejects(discoverBackendTests(directory), error => {
    assert.match(error.message, /TypeScript tests must be under tests\/typescript\//u)
    assert.match(error.message, /tests\/misplaced\.test\.ts/u)
    assert.match(error.message, /tests\/deep\/misplaced\.test\.ts/u)
    assert.doesNotMatch(error.message, /tests\/types\/contracts\.test\.ts/u)
    return true
  })
})

test('backend suites resolve only exact paths and reject missing or unexpected compiler output', async t => {
  const directory = await fixture(t)
  const tests = await discoverBackendTests(directory)
  const output = path.join(directory, 'build')
  const portableOutput = 'tests/typescript/deep/shared.test.js'
  const platformOutput = 'tests/typescript/redis.test.js'
  await assert.rejects(verifyCompiledBackendTests(output, tests), /TypeScript tests were not compiled/u)
  await put(output, portableOutput)
  await assert.rejects(verifyCompiledBackendTests(output, tests), /tests\/typescript\/redis\.test\.ts/u)
  await put(output, platformOutput)
  await verifyCompiledBackendTests(output, tests)

  const selected = selectBackendTests(tests, { suite: 'portable' })
  assert.deepEqual(selected.map(entry => backendTestPath(directory, output, entry)), [
    path.join(directory, legacy), path.join(output, portableOutput),
  ])
  await put(output, 'tests/typescript/retired.test.js')
  await assert.rejects(verifyCompiledBackendTests(output, tests), /unexpected tests: tests\/typescript\/retired\.test\.js/u)
})

test('backend suites cover every backend JS and TS test source in the working tree once', async () => {
  const testRoot = path.join(root, 'tests')
  const files = await fs.readdir(testRoot, { withFileTypes: true, recursive: true })
  const expected = files.filter(file => file.isFile())
    .map(file => path.relative(root, path.join(file.parentPath, file.name)).split(path.sep).join('/'))
    .filter(file => file.endsWith('.test.js') || (file.startsWith('tests/typescript/') && file.endsWith('.test.ts')))
    .sort()
  const tests = await discoverBackendTests(root)
  const partition = ['portable', 'integration', 'platform'].flatMap(suite => selectBackendTests(tests, { suite }))
  assert.deepEqual(partition.map(file => file.source).sort(), expected)
  assert.deepEqual(selectBackendTests(tests).map(file => file.source), expected)
})

test('backend test timeout uses a ten minute default and the Node timer range', () => {
  assert.equal(parseBackendTestTimeout(''), 600_000)
  assert.equal(parseBackendTestTimeout('1'), 1)
  assert.equal(parseBackendTestTimeout('2147483647'), 2_147_483_647)
  for (const value of ['0', '-1', '1.5', 'no', 'Infinity', '2147483648']) {
    assert.throws(() => parseBackendTestTimeout(value), /BACKEND_TEST_TIMEOUT_MS must be an integer/u)
  }
})

test('backend runner exits successfully for passing tests and fails for assertions and timeouts', async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'backend-test-process-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const runnerUrl = new URL('../scripts/lib/backend-test-process.mjs', import.meta.url)
  await put(directory, 'run.mjs', `
    import { runBackendTestFiles } from ${JSON.stringify(runnerUrl.href)}
    await runBackendTestFiles([process.argv[2]])
  `)
  const fixtures = [
    ['passes.mjs', "test('success fixture', () => assert.equal(1, 1))", '2000'],
    ['fails.mjs', "test('failure fixture', () => assert.equal(1, 2))", '2000'],
    ['timesOut.mjs', `test('timeout fixture', async t => {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 2500)
        t.after(() => clearTimeout(timer))
      })
    })`, '500'],
  ]
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  delete env.NODE_OPTIONS
  const execute = promisify(execFile)
  const [passed, failed, timedOut] = await Promise.all(fixtures.map(async ([file, body, timeout]) => {
    await put(directory, file, `import test from 'node:test'\nimport assert from 'node:assert/strict'\n${body}\n`)
    return execute(process.execPath, ['run.mjs', path.join(directory, file)], {
      cwd: directory,
      env: { ...env, BACKEND_TEST_TIMEOUT_MS: timeout },
      timeout: 6000,
      killSignal: 'SIGKILL',
      windowsHide: true,
    }).then(({ stdout }) => ({ code: 0, stdout }), error => ({ code: error.code, stdout: error.stdout }))
  }))
  assert.equal(passed.code, 0, passed.stdout)
  assert.match(passed.stdout, /^\s*ok \d+ - success fixture$/mu)
  assert.equal(failed.code, 1, failed.stdout)
  assert.match(failed.stdout, /^\s*not ok \d+ - failure fixture$/mu)
  assert.equal(timedOut.code, 1, timedOut.stdout)
  assert.match(timedOut.stdout, /timed out|timeout exceeded/iu)
  assert.match(timedOut.stdout, /# cancelled [1-9]/u)
})
