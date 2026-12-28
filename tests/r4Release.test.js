import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { digestFiles, filesUnder, root } from '../scripts/lib/build-support.mjs'
import { installRelease, rollbackRelease, selectRuntimeFiles, verifyRelease } from '../scripts/release.mjs'

const workspacePaths = ['packages/core', 'packages/plugin-sdk', 'packages/console', 'apps/server', 'plugins/example', 'clients/example']
const workspaceFiles = workspacePaths.map(directory => directory + '/package.json')
const commit = '1'.repeat(40)

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'shiloh-r4-release-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

async function write(base, name, value) {
  const file = path.join(base, name)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value))
}

async function writeRuntime(base) {
  const rootPackage = { name: 'release-fixture', type: 'module', workspaces: ['packages/*', 'apps/server', 'plugins/*', 'clients/*'] }
  const linkedPackages = Object.fromEntries(workspacePaths.map(directory => ['node_modules/' + directory.replace('/', '-'), { resolved: directory, link: true }]))
  await write(base, 'package.json', rootPackage)
  await write(base, 'package-lock.json', { lockfileVersion: 3, packages: linkedPackages })
  for (const name of workspaceFiles) await write(base, name, { name: name.replace(/\/package\.json$/u, '').replace('/', '-') })
  await write(base, 'console/server.js', 'export const server = true\n')
  await write(base, 'scripts/start-agent.mjs', 'export const start = true\n')
  await write(base, 'utils/backendArtifactGuard.js', 'export const guard = true\n')
}

async function writeBuilds(base, { head = commit, backendSources = {}, consoleSources = {} } = {}) {
  const backend = path.join(base, 'dist/backend')
  const frontend = path.join(base, 'console/frontend/dist')
  await write(backend, 'core/index.js', 'export const artifact = true\n')
  await write(frontend, 'index.html', '<!doctype html>')
  await write(backend, 'manifest.json', { schema: 1, commit: head, compiler: 'fixture', sources: backendSources, files: await digestFiles(backend, await filesUnder(backend)) })
  await write(frontend, 'build-manifest.json', { schema: 1, sources: consoleSources, files: await digestFiles(frontend, await filesUnder(frontend)) })
}

async function writeManifest(base, extra = {}) {
  const files = (await filesUnder(base)).filter(file => file !== path.join(base, 'release-manifest.json'))
  await write(base, 'release-manifest.json', { schema: 1, commit, files: await digestFiles(base, files), ...extra })
}

test('runtime selection keeps workspace package metadata and excludes workspace source and local state', () => {
  const included = [...workspaceFiles, 'package.json', 'package-lock.json', 'console/server.js', 'docs/dice-rules/examples/demo.js']
  const excluded = [
    'apps/server/bootstrap/standaloneAgent.ts', 'clients/example/src/main.rs', 'packages/core/index.ts',
    'packages/core/src/package.json', 'packages/console/src/App.vue', 'plugins/example/index.ts',
    'console/frontend/src/App.vue', 'docs/commands.md', 'tests/example.test.js',
    '.env', 'config/local.yml', 'data/agent.sqlite', 'scripts/local-credential.js', 'resources/html/.env',
  ]
  assert.deepEqual(selectRuntimeFiles([...included, ...excluded]), included)
})

test('workspace release installs manifests and rollback restores workspace files and preserves state', async t => {
  const base = await temporary(t)
  const artifact = path.join(base, 'artifact')
  const target = path.join(base, 'target')
  const backup = path.join(base, 'backup')
  await writeRuntime(artifact)
  await writeBuilds(artifact)
  await writeManifest(artifact)
  await write(target, 'packages/core/package.json', '{"name":"previous-core"}')
  await write(target, 'config/local.yaml', 'local state')
  await write(target, 'dist/backend/stale.js', 'previous runtime')
  await installRelease(artifact, target, backup)
  for (const name of workspaceFiles) assert.equal(await fs.readFile(path.join(target, name), 'utf8'), await fs.readFile(path.join(artifact, name), 'utf8'))
  await assert.rejects(fs.stat(path.join(target, 'dist/backend/stale.js')), { code: 'ENOENT' })
  await rollbackRelease(target, backup)
  assert.equal(await fs.readFile(path.join(target, 'packages/core/package.json'), 'utf8'), '{"name":"previous-core"}')
  assert.equal(await fs.readFile(path.join(target, 'dist/backend/stale.js'), 'utf8'), 'previous runtime')
  assert.equal(await fs.readFile(path.join(target, 'config/local.yaml'), 'utf8'), 'local state')
  await assert.rejects(fs.stat(path.join(target, 'packages/console/package.json')), { code: 'ENOENT' })
})

test('rollback checks backup files before replacing any installed files', async t => {
  const base = await temporary(t)
  const artifact = path.join(base, 'artifact')
  const target = path.join(base, 'target')
  const backup = path.join(base, 'backup')
  await writeRuntime(artifact)
  await writeBuilds(artifact)
  await writeManifest(artifact)
  await write(target, 'package.json', '{"name":"previous"}')
  await write(target, 'console/server.js', 'previous server')
  await installRelease(artifact, target, backup)
  await fs.rm(path.join(backup, 'console/server.js'))
  await assert.rejects(rollbackRelease(target, backup), /Missing rollback backup/)
  await verifyRelease(target)
})

test('workspace release rejects missing metadata, included source and altered console output', async t => {
  const artifact = await temporary(t)
  await writeRuntime(artifact)
  await writeBuilds(artifact)
  await fs.rm(path.join(artifact, workspaceFiles[0]))
  await writeManifest(artifact)
  await assert.rejects(verifyRelease(artifact), /Missing workspace manifest/)
  await writeRuntime(artifact)
  await write(artifact, 'apps/server/bootstrap/internal.ts', 'export {}')
  await writeManifest(artifact)
  await assert.rejects(verifyRelease(artifact), /contains workspace sources/)
  await fs.rm(path.join(artifact, 'apps/server/bootstrap/internal.ts'))
  await write(artifact, 'console/frontend/dist/index.html', 'altered output')
  await writeManifest(artifact)
  await assert.rejects(verifyRelease(artifact), /Console output differs/i)
})

test('working tree fixtures are rejected for explicit verification and install', async t => {
  const base = await temporary(t)
  const artifact = path.join(base, 'artifact')
  await writeRuntime(artifact)
  await writeBuilds(artifact)
  await writeManifest(artifact, { workingTree: '1'.repeat(64) })
  await verifyRelease(artifact, { allowLocal: true })
  await assert.rejects(verifyRelease(artifact), /cannot be published or installed/)
  await assert.rejects(installRelease(artifact, path.join(base, 'target'), path.join(base, 'backup')), /cannot be published or installed/)
  await assert.rejects(fs.stat(path.join(base, 'backup')), { code: 'ENOENT' })
})

test('default dirty verification uses existing builds, binds untracked inputs and cleans temporary fixtures', async t => {
  const base = await temporary(t)
  const checkout = path.join(base, 'checkout')
  const scratch = path.join(base, 'scratch')
  await fs.mkdir(scratch)
  await writeRuntime(checkout)
  for (const name of [
    'scripts/release.mjs', 'scripts/lib/build-support.mjs', 'scripts/lib/workspace-layout.mjs', 'scripts/lib/emit-backend.mjs',
    'scripts/backend-build.mjs', 'scripts/console-build.mjs', 'tsconfig.backend.json',
    'packages/console/index.html', 'packages/console/vite.config.ts', 'packages/console/tsconfig.json', 'packages/console/package-lock.json',
  ]) {
    await write(checkout, name, await fs.readFile(path.join(root, name), 'utf8'))
  }
  for (const workspace of ['packages/core', 'packages/plugin-sdk', 'apps/server', 'plugins/example']) {
    await write(checkout, workspace + '/index.ts', 'export const fixture = true\n')
  }
  await write(checkout, 'packages/console/src/main.ts', 'export const consoleFixture = true\n')
  await write(checkout, 'packages/console/public/icon.txt', 'fixture')
  await write(checkout, '.gitignore', '/dist/\n/console/frontend/dist/\n/.release/\n/local-only.txt\n')
  const gitRead = args => execFileSync('git', ['--no-optional-locks', ...args], { cwd: root, encoding: 'utf8' }).trim()
  const env = { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch,
    GIT_DIR: gitRead(['rev-parse', '--absolute-git-dir']), GIT_WORK_TREE: checkout, GIT_INDEX_FILE: path.join(base, 'absent-git-index') }
  const support = await import(pathToFileURL(path.join(checkout, 'scripts/lib/build-support.mjs')))
  await writeBuilds(checkout, { head: gitRead(['rev-parse', 'HEAD']),
    backendSources: await support.sourceHashes(), consoleSources: await support.consoleSourceHashes() })
  const local = () => spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { verifyLocalRelease } = await import('./scripts/release.mjs')
    process.stdout.write(JSON.stringify(await verifyLocalRelease()))
  `], { cwd: checkout, env, encoding: 'utf8' })
  const first = local()
  assert.equal(first.status, 0, first.stderr)
  assert.match(JSON.parse(first.stdout).workingTree, /^[a-f0-9]{64}$/u)
  await write(checkout, 'local-only.txt', 'ignored data')
  const ignored = local()
  assert.equal(ignored.status, 0, ignored.stderr)
  assert.equal(JSON.parse(ignored.stdout).workingTree, JSON.parse(first.stdout).workingTree)
  await write(checkout, 'untracked.txt', 'part of the current tree')
  const untracked = local()
  assert.equal(untracked.status, 0, untracked.stderr)
  assert.notEqual(JSON.parse(untracked.stdout).workingTree, JSON.parse(first.stdout).workingTree)
  assert.equal(JSON.parse(untracked.stdout).files['untracked.txt'], undefined)
  const cli = spawnSync(process.execPath, ['scripts/release.mjs', 'verify'], { cwd: checkout, env, encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /Local working-tree release fixture verified/)
  await write(checkout, 'packages/console/src/main.ts', 'export const consoleFixture = false\n')
  const staleConsole = local()
  assert.equal(staleConsole.status, 1)
  assert.match(staleConsole.stderr, /Console source differs/i)
  await write(checkout, 'packages/console/src/main.ts', 'export const consoleFixture = true\n')
  await write(checkout, 'packages/core/index.ts', 'export const changed = true\n')
  const stale = local()
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /Backend source differs/i)
  assert.deepEqual(await fs.readdir(scratch), [])
  await assert.rejects(fs.stat(path.join(checkout, '.release')), { code: 'ENOENT' })
  await assert.rejects(fs.stat(env.GIT_INDEX_FILE), { code: 'ENOENT' })
})

test('deployment dry run selects relocated backend source trees', () => {
  const plan = JSON.parse(execFileSync(process.execPath, ['scripts/deploy-production.mjs', '--dry-run', '--host', 'local@fixture.invalid'], { cwd: root, encoding: 'utf8' }))
  assert.equal(plan.dryRun, true)
  assert.deepEqual(plan.codingSourceEntries, [
    'package.json', 'package-lock.json', 'tsconfig.backend.json',
    'packages/core', 'packages/plugin-sdk', 'apps/server', 'plugins',
  ])
  assert.equal(path.basename(plan.local.hub), plan.commit)
})
