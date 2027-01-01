import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import { createDeviceAutoUpdater, verifyRelease } from '../../packages/core/control-plane/devices/infrastructure/deviceAutoUpdater.js'

const checkout = fileURLToPath(new URL('../../../', import.meta.url))
const exec = promisify(execFile)
const childOptions = { encoding: 'utf8', timeout: 10_000, windowsHide: true } as const
const companionPath = 'dist/backend/modules/devices/infrastructure/pcCompanionServer.js'
const runnerPath = 'scripts/run-server-ops-node.mjs'
const pcRunnerPath = 'scripts/run-pc-desktop-node.mjs'

async function scratch(t: TestContext, prefix = 'shiloh-wave-r3-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function fixtureFile(root: string, relative: string, content: string): Promise<string> {
  const file = path.join(root, relative)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
  return file
}

// Use file URLs relative to the checkout because the backend harness compiles the tests into a temporary tree.
const packUrl = new URL('../../../scripts/pack-node.mjs', import.meta.url).href
const deployUrl = new URL('../../../scripts/deploy-production.mjs', import.meta.url).href
const { traceLocalEsmImports, stampedNodeVersion } = await import(packUrl) as {
  traceLocalEsmImports(options: { backendRoot: string; entryFiles: string[] }): Promise<string[]>
  stampedNodeVersion(baseVersion: string, commit?: string, explicitVersion?: string): string
}
const { renderSqliteHotBackupScript, renderRemoteBackupCommand, readInactiveService, readServiceConfig, probeHubReadiness, remoteDeploy } = await import(deployUrl) as {
  renderSqliteHotBackupScript(): string
  renderRemoteBackupCommand(dataDir?: string): string
  readInactiveService(unit: string, execute: (file: string, args: string[]) => string):
    Promise<{ cwd: string; args: string[]; environment: NodeJS.ProcessEnv; uid: number; gid: number }>
  readServiceConfig(service: { cwd: string; args: string[]; environment: NodeJS.ProcessEnv; uid?: number; gid?: number }):
    Promise<{ dataDir: string; configFile: string; standard: boolean }>
  probeHubReadiness(config: { enabled: boolean; standard: boolean; standardReadinessPath?: string; host: string; port: number; tokenEnv?: string },
    env: NodeJS.ProcessEnv, pid: string, releaseId: string, routes: string[]): Promise<string | undefined>
  remoteDeploy: string
}

test('node packing traces the compiled PC runner through the companion presentation and reply sanitizer', async () => {
  const backendRoot = path.join(checkout, 'dist/backend')
  const companion = path.join(checkout, companionPath)
  const presentation = path.join(backendRoot, 'modules/devices/domain/companionPresentation.js')
  const sanitizer = path.join(backendRoot, 'modules/conversation/domain/replySanitizer.js')
  const fromRunner = await traceLocalEsmImports({
    backendRoot, entryFiles: [path.join(checkout, 'scripts/run-pc-desktop-node.mjs')],
  })
  for (const dependency of [companion, presentation, sanitizer]) assert.ok(fromRunner.includes(dependency), dependency)
  const fromCompanion = await traceLocalEsmImports({ backendRoot, entryFiles: [companion] })
  assert.ok(fromCompanion.includes(presentation))
  assert.ok(fromCompanion.includes(sanitizer))
  assert.equal(fromRunner.filter(file => file === sanitizer).length, 1)
})

test('node packing follows relative re-exports and literal dynamic imports and reports a missing transitive module', async t => {
  const backendRoot = await scratch(t)
  const entry = await fixtureFile(backendRoot, 'entry.js', "export { load } from './middle.js'")
  const middle = await fixtureFile(backendRoot, 'middle.js', "export const load = () => import('./leaf.js')")
  const leaf = await fixtureFile(backendRoot, 'leaf.js', "import 'node:path'; export const value = 1")
  const inputs = { backendRoot, entryFiles: [entry] }
  assert.deepEqual(await traceLocalEsmImports(inputs), [leaf, middle].sort())
  await rm(leaf)
  await assert.rejects(traceLocalEsmImports(inputs), /Could not resolve local ESM import \.\/leaf\.js from .*middle\.js/u)
})

test('node version stamping uses the first 12 commit characters and respects a version override', () => {
  const commit = '0123456789abcdef0123456789abcdef01234567'
  assert.equal(stampedNodeVersion('1.2.3', commit), '1.2.3+0123456789ab')
  assert.equal(stampedNodeVersion('1.2.3', commit, '2.0.0-rc.1'), '2.0.0-rc.1')
  assert.equal(stampedNodeVersion('1.2.3'), '1.2.3')
})

async function writeVerifiableRelease(dir: string): Promise<void> {
  await fixtureFile(dir, 'package.json', '{"type":"module","version":"2.0.0"}')
  await fixtureFile(dir, runnerPath, "import './runner-dependency.js'")
  await fixtureFile(dir, 'scripts/runner-dependency.js', 'export const available = true')
  await fixtureFile(dir, companionPath, "import '../domain/companionPresentation.js'")
  await fixtureFile(dir, 'dist/backend/modules/devices/domain/companionPresentation.js',
    "export { sanitize } from '../../conversation/domain/replySanitizer.js'")
  await fixtureFile(dir, 'dist/backend/modules/conversation/domain/replySanitizer.js', 'export const sanitize = String')
}

test('OTA release verification requires the entrypoint and optional companion import graph to resolve', async t => {
  const dir = await scratch(t)
  await writeVerifiableRelease(dir)
  assert.equal(await verifyRelease(dir), true)

  await t.test('rejects an unresolved entrypoint import', async () => {
    const dependency = path.join(dir, 'scripts/runner-dependency.js')
    await rm(dependency)
    assert.equal(await verifyRelease(dir), false)
    await writeFile(dependency, 'export const available = true')
  })
  await t.test('rejects a missing transitive companion dependency even with a working runner', async () => {
    const dependency = path.join(dir, 'dist/backend/modules/conversation/domain/replySanitizer.js')
    await rm(dependency)
    assert.equal(await verifyRelease(dir), false)
    await writeFile(dependency, 'export const sanitize = String')
    assert.equal(await verifyRelease(dir), true)
  })
})

const archive = 'Wave R3 release bytes'
const update = {
  type: 'update_command', updateId: 'wave-r3-update', releaseId: 'wave-r3-release', targetVersion: '2.0.0',
  sizeBytes: Buffer.byteLength(archive), sha256: createHash('sha256').update(archive).digest('hex'),
  downloadPath: '/updates/node.tar.gz', otaToken: 'fixture-ota-token',
} satisfies Extract<DeviceGatewayFrame, { type: 'update_command' }>

test('OTA verifies the configured PC entrypoint in the staged and active releases', async t => {
  const installRoot = await scratch(t)
  const verified: Array<{ dir: string; entrypoint: string | undefined }> = []
  const updater = createDeviceAutoUpdater({
    installRoot, currentVersion: '1.0.0', hubBaseUrl: 'https://hub.example.invalid', entrypoint: pcRunnerPath,
    fetch: async () => new Response(archive),
    async extractTarball(_tarball, dir) {
      await fixtureFile(dir, 'package.json', '{"type":"module"}')
      await fixtureFile(dir, pcRunnerPath, 'export const ready = true')
    },
    verifyRelease(dir, entrypoint) {
      verified.push({ dir, entrypoint })
      return verifyRelease(dir, entrypoint)
    },
  })
  const releaseDir = path.join(installRoot, 'releases', update.releaseId)
  const activePath = process.platform === 'win32' ? releaseDir : path.join(installRoot, 'current')
  assert.deepEqual(await updater.applyUpdate(update), { ok: true, releaseDir })
  assert.deepEqual(verified, [
    { dir: releaseDir, entrypoint: path.join(releaseDir, pcRunnerPath) },
    { dir: activePath, entrypoint: path.join(activePath, pcRunnerPath) },
  ])
})

test('OTA rejects entrypoints outside the release or with unsafe path components', () => {
  for (const entrypoint of ['', '../run.mjs', 'scripts/../run.mjs', 'scripts/.. /run.mjs',
    'scripts\\..\\run.mjs', '/run.mjs', '\\run.mjs', 'C:/run.mjs', 'C:run.mjs']) {
    assert.throws(() => createDeviceAutoUpdater({
      installRoot: checkout, currentVersion: '1.0.0', hubBaseUrl: 'https://hub.example.invalid', entrypoint,
    }), /Invalid OTA entrypoint/u, entrypoint)
  }
})

test('Windows OTA uses and atomically replaces the pointer across consecutive updates', async t => {
  const installRoot = await scratch(t)
  const legacy = await fixtureFile(installRoot, 'current/legacy.txt', 'legacy release')
  const pointer = path.join(installRoot, '.current-release')
  const pending = path.join(installRoot, '.pending-ota.json')
  const previousReleases: string[] = []
  const updater = createDeviceAutoUpdater({
    installRoot, currentVersion: '1.0.0', hubBaseUrl: 'https://hub.example.invalid',
    fetch: async () => new Response(archive),
    async extractTarball() {},
    async verifyRelease() { return true },
    async onRestartRequested() {
      previousReleases.push(JSON.parse(await readFile(pending, 'utf8')).previousReleaseDir)
    },
  })
  const first = path.join(installRoot, 'releases', update.releaseId)
  const nextUpdate = { ...update, updateId: 'next-update', releaseId: 'next-release', targetVersion: '3.0.0' }
  const second = path.join(installRoot, 'releases', nextUpdate.releaseId)
  const firstPointer = path.join(installRoot, 'first-pointer-link')

  // Select the Windows activation branch on every host, using real filesystem operations.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    assert.deepEqual(await updater.applyUpdate(update), { ok: true, releaseDir: first })
    assert.equal(await readFile(pointer, 'utf8'), `${first}\n`)
    await link(pointer, firstPointer)
    assert.deepEqual(await updater.applyUpdate(nextUpdate), { ok: true, releaseDir: second })
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }

  assert.equal(await readFile(pointer, 'utf8'), `${second}\n`)
  assert.equal(await readFile(firstPointer, 'utf8'), `${first}\n`)
  assert.equal(await readFile(legacy, 'utf8'), 'legacy release')
  assert.deepEqual(previousReleases, [await realpath(path.dirname(legacy)), first])
})

for (const restartFails of [false, true]) {
  test(restartFails ? 'OTA rolls back the active release and removes the receipt when restart fails'
    : 'OTA atomically publishes the complete pending receipt before requesting restart', async t => {
    const installRoot = await scratch(t)
    const oldPointer = 'releases/previous\n'
    const previousReleaseDir = path.resolve(installRoot, oldPointer.trim())
    await mkdir(previousReleaseDir, { recursive: true })
    const pointer = await fixtureFile(installRoot, '.current-release', oldPointer)
    const pending = path.join(installRoot, '.pending-ota.json')
    const previousReceipt = path.join(installRoot, 'previous-receipt-link')
    if (!restartFails) {
      await writeFile(pending, '{"updateId":"previous-update"}\n')
      // An in-place write would change the old inode through this hard link.
      await link(pending, previousReceipt)
    }
    const nextDir = path.join(installRoot, 'releases', update.releaseId)
    const activatedAt = 1_800_000_000_000
    const receipt = {
      updateId: update.updateId, releaseId: update.releaseId, targetVersion: update.targetVersion,
      previousReleaseDir, activatedAt,
    }
    const phases: string[] = []
    let restartCount = 0
    const updater = createDeviceAutoUpdater({
      installRoot, currentVersion: '1.0.0', hubBaseUrl: 'https://hub.example.invalid',
      now: () => activatedAt,
      fetch: async () => new Response(archive),
      async extractTarball(tarball, dir) {
        assert.equal(await readFile(tarball, 'utf8'), archive)
        await writeVerifiableRelease(dir)
      },
      onStatus({ phase }) { phases.push(phase) },
      async onRestartRequested(dir) {
        restartCount++
        assert.equal(dir, nextDir)
        assert.equal((await readFile(pointer, 'utf8')).trim(), nextDir)
        assert.deepEqual(JSON.parse(await readFile(pending, 'utf8')), receipt)
        assert.deepEqual((await readdir(installRoot)).filter(name => name.startsWith('.pending-ota')), ['.pending-ota.json'])
        if (restartFails) throw new Error('fixture restart failed')
      },
    })
    const result = await updater.applyUpdate(update)
    assert.equal(restartCount, 1)
    assert.deepEqual(phases, ['downloading', 'verifying', 'applying', 'restarting', ...(restartFails ? ['rolled_back'] : [])])
    assert.ok((await stat(previousReleaseDir)).isDirectory())
    assert.ok((await readdir(installRoot)).every(name => !name.startsWith('.update-')))
    if (restartFails) {
      assert.deepEqual(result, { ok: false, phase: 'rolled_back', detail: 'fixture restart failed' })
      assert.equal(await readFile(pointer, 'utf8'), oldPointer)
      await assert.rejects(access(pending), { code: 'ENOENT' })
      await assert.rejects(access(nextDir), { code: 'ENOENT' })
    } else {
      assert.deepEqual(result, { ok: true, releaseDir: nextDir })
      assert.deepEqual(JSON.parse(await readFile(pending, 'utf8')), receipt)
      assert.equal(await readFile(previousReceipt, 'utf8'), '{"updateId":"previous-update"}\n')
      assert.ok((await stat(nextDir)).isDirectory())
    }
  })
}

test('Windows installer writes a UTF-16LE BOM launcher and the supervisor resolves current and legacy installs', async t => {
  const dir = await scratch(t)
  const state = path.join(dir, '用户 桌面')
  const installRoot = path.join(dir, '更新 目录')
  const fallback = path.join(dir, '初始 版本')
  const active = path.join(installRoot, 'releases', '活动 版本')
  const linked = path.join(installRoot, 'releases', '旧 版本')
  const { stdout, stderr } = await exec(process.execPath, [
    path.join(checkout, 'scripts/install-windows-pc-node.mjs'),
    '--url', 'wss://hub.example.invalid/ws/devices', '--device-id', 'wave-r3-pc',
    '--state-dir', state, '--install-root', installRoot, '--release-dir', fallback, '--companion-port', '0',
  ], childOptions)
  assert.equal(stderr, '')
  const { configPath, supervisorPath, vbsPath } = JSON.parse(stdout)
  const launcher = await readFile(vbsPath)
  assert.deepEqual(launcher.subarray(0, 2), Buffer.from([0xff, 0xfe]))
  assert.ok(launcher.subarray(2).includes(Buffer.from('用户 桌面', 'utf16le')))
  assert.equal(launcher.subarray(2).toString('utf16le'),
    'Set WshShell = CreateObject("WScript.Shell")\r\n' +
    `WshShell.Run """${process.execPath}"" ""${supervisorPath}""", 0, False\r\n`)
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  assert.equal(config.installRoot, installRoot)
  assert.equal((await exec(process.execPath, ['--check', supervisorPath], childOptions)).stderr, '')

  const runnerStub = [
    "import { writeFileSync } from 'node:fs'",
    "writeFileSync('invocation.json', JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }))",
  ].join('\n')
  for (const release of [fallback, active, linked]) await fixtureFile(release, pcRunnerPath, runnerStub)

  async function assertLaunch(release: string, expectedInstallRoot = installRoot) {
    const invocationPath = path.join(release, 'invocation.json')
    const supervisor = spawn(process.execPath, [supervisorPath], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    supervisor.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const exited = new Promise<void>(resolve => supervisor.once('close', () => resolve()))
    try {
      let raw = ''
      for (let attempt = 0; attempt < 80; attempt++) {
        try {
          raw = await readFile(invocationPath, 'utf8')
          if (raw.trim()) break
        } catch { /* Wait for the supervised runner stub to write its receipt. */ }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.ok(raw.trim(), `Timed out waiting for ${invocationPath}`)
      const invocation: { cwd: string; args: string[] } = JSON.parse(raw)
      assert.equal(await realpath(invocation.cwd), await realpath(release))
      const rootIndex = invocation.args.indexOf('--install-root')
      assert.ok(rootIndex >= 0)
      assert.equal(invocation.args[rootIndex + 1], expectedInstallRoot)
    } finally {
      supervisor.kill()
      await exited
      assert.equal(stderr, '')
      await rm(invocationPath, { force: true })
      await rm(path.join(state, 'pc-node.lock'), { force: true })
      await rm(path.join(state, 'pc-node.pid'), { force: true })
    }
  }

  await assertLaunch(fallback)
  await symlink(linked, path.join(installRoot, 'current'), process.platform === 'win32' ? 'junction' : 'dir')
  await assertLaunch(linked)
  const pointer = await fixtureFile(installRoot, '.current-release', 'releases/活动 版本\r\n')
  await assertLaunch(active)
  await writeFile(pointer, 'releases/missing\n')
  await assertLaunch(linked)
  await writeFile(pointer, '\r\n')
  await assertLaunch(linked)

  delete config.installRoot
  await writeFile(configPath, JSON.stringify(config))
  await fixtureFile(state, '.current-release', `${active}\n`)
  await assertLaunch(active, state)
})

test('the Windows supervisor backs off companion restarts and resets after a stable run', async t => {
  const state = await scratch(t)
  const { stdout } = await exec(process.execPath, [
    path.join(checkout, 'scripts/install-windows-pc-node.mjs'),
    '--url', 'wss://hub.example.invalid/ws/devices', '--device-id', 'wave-r3-pc',
    '--state-dir', state, '--companion-exe', process.execPath,
  ], childOptions)
  const { supervisorPath } = JSON.parse(stdout)
  // Drive child exits and elapsed time in the generated supervisor process.
  const preload = await fixtureFile(state, 'companion-fixture.mjs', `
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'

let companionStarts = 0
let elapsed = 0
const delays = []
Object.defineProperty(performance, 'now', { value: () => elapsed })
globalThis.setTimeout = (callback, ms) => {
  delays.push(ms)
  setImmediate(callback)
  return { unref() {} }
}
childProcess.spawn = (_exe, args) => {
  const child = new EventEmitter()
  if (args[0] === '--state-dir') {
    child.pid = process.pid
    child.unref = () => {}
    if (++companionStarts < 4) setImmediate(() => {
      if (companionStarts === 3) elapsed += 60_000
      child.emit('exit', 1)
    })
  } else {
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
  }
  return child
}
syncBuiltinESMExports()
process.once('beforeExit', () => console.log(JSON.stringify({ companionStarts, delays })))
`)
  const result = await exec(process.execPath, ['--import', pathToFileURL(preload).href, supervisorPath], childOptions)
  assert.equal(result.stderr, '')
  assert.deepEqual(JSON.parse(result.stdout), { companionStarts: 4, delays: [1_000, 2_000, 1_000] })
})

test('the Windows supervisor stays alive across an OTA child exit and relaunches the new release', async t => {
  const state = await scratch(t)
  const fallback = path.join(state, 'fallback')
  const upgraded = path.join(state, 'releases', 'v2')
  const logFile = path.join(state, 'launch-order.txt')
  await fixtureFile(fallback, 'scripts/run-pc-desktop-node.mjs', `
import { appendFileSync, writeFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(logFile)}, 'fallback\\n')
writeFileSync(${JSON.stringify(path.join(state, '.current-release'))}, ${JSON.stringify(upgraded + '\n')})
process.exit(0)
`)
  await fixtureFile(upgraded, 'scripts/run-pc-desktop-node.mjs', `
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(logFile)}, 'upgraded\\n')
`)
  const { stdout } = await exec(process.execPath, [
    path.join(checkout, 'scripts/install-windows-pc-node.mjs'),
    '--url', 'wss://hub.example.invalid/ws/devices', '--device-id', 'wave-r3-ota-restart',
    '--state-dir', state, '--install-root', state, '--release-dir', fallback, '--companion-port', '0',
  ], childOptions)
  const { supervisorPath } = JSON.parse(stdout)
  const supervisor = spawn(process.execPath, [supervisorPath], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  supervisor.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const exited = new Promise<void>(resolve => supervisor.once('close', () => resolve()))
  try {
    let lines: string[] = []
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        lines = (await readFile(logFile, 'utf8')).trim().split(/\r?\n/u).filter(Boolean)
        if (lines.length >= 2) break
      } catch { /* Wait for both launches. */ }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.deepEqual(lines, ['fallback', 'upgraded'])
  } finally {
    supervisor.kill()
    await exited
    assert.equal(stderr, '')
  }
})

test('production hot backup snapshots open WAL databases, restricts modes and keeps the ten newest backups', async t => {
  const data = await scratch(t, "shiloh-wave-r3-owner's-data-")
  const backups = path.join(data, 'backups')
  const old = Array.from({ length: 11 }, (_, i) => `202601${String(i + 1).padStart(2, '0')}T000000Z`)
  await Promise.all(old.map(name => mkdir(path.join(backups, name), { recursive: true })))
  await writeFile(path.join(backups, 'keep.txt'), 'unrelated')
  const timestamp = '20260112T000000Z'
  const sourceNames = ['jarvis-unified.sqlite', 'agent-config.sqlite', 'shiloh-platform.sqlite', 'shiloh-log.sqlite']
  const sources = sourceNames.map(name => new DatabaseSync(path.join(data, name)))
  try {
    for (const [i, source] of sources.entries()) {
      source.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
        CREATE TABLE fixture (value INTEGER); INSERT INTO fixture VALUES (${i + 10});`)
      assert.ok((await stat(path.join(data, sourceNames[i]! + '-wal'))).size > 0)
    }
    const script = renderSqliteHotBackupScript()
    assert.equal(renderRemoteBackupCommand(),
      'node --input-type=module - "$root/data" "$(date -u +%Y%m%dT%H%M%SZ)" <<\'NODE\'\n' + script + 'NODE')
    assert.ok(remoteDeploy.includes('node --input-type=module - "$data_dir" "$timestamp" "$pid" "$service" "$release" <<\'NODE\'\n' + script + 'NODE'))
    await exec(process.execPath, ['--disable-warning=ExperimentalWarning', await fixtureFile(data, 'hot-backup.mjs', script), data, timestamp], childOptions)
    for (const [i, name] of sourceNames.entries()) {
      const backupFile = path.join(backups, timestamp, name)
      const copy = new DatabaseSync(backupFile, { readOnly: true })
      try { assert.equal(copy.prepare('SELECT value FROM fixture').get()?.value, i + 10) }
      finally { copy.close() }
      assert.equal(sources[i]!.prepare('SELECT value FROM fixture').get()?.value, i + 10)
      if (process.platform !== 'win32') assert.equal((await stat(backupFile)).mode & 0o777, 0o600)
    }
    // Windows chmod cannot represent Linux owner/group permission bits.
    if (process.platform === 'win32') assert.match(script, /chmod\(destination, 0o600\)/u)
    else assert.equal((await stat(backups)).mode & 0o777, 0o700)
    assert.deepEqual((await readdir(backups)).sort(), [...old.slice(2), timestamp, 'keep.txt'])
  } finally {
    for (const source of sources) source.close()
  }
})

test('production hot backup discovers nested data/production and sibling config databases', async t => {
  const deployRoot = await scratch(t, 'shiloh-wave-r3-nested-backup-')
  const dataDir = path.join(deployRoot, 'data')
  const prodDir = path.join(dataDir, 'production')
  const configDir = path.join(deployRoot, 'config')
  await Promise.all([mkdir(prodDir, { recursive: true }), mkdir(configDir, { recursive: true })])
  const jarvisDb = new DatabaseSync(path.join(prodDir, 'jarvis-unified.sqlite'))
  const configDb = new DatabaseSync(path.join(configDir, 'agent-config.sqlite'))
  try {
    jarvisDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'unified\');')
    configDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'config\');')
    const script = renderSqliteHotBackupScript()
    const timestamp = '20261224T070500Z'
    await exec(process.execPath, ['--disable-warning=ExperimentalWarning', await fixtureFile(deployRoot, 'hot-backup.mjs', script), dataDir, timestamp], childOptions)
    for (const [file, expected] of [['jarvis-unified.sqlite', 'unified'], ['agent-config.sqlite', 'config']] as const) {
      const copy = new DatabaseSync(path.join(dataDir, 'backups', timestamp, file), { readOnly: true })
      try { assert.equal(copy.prepare('SELECT v FROM t').get()?.v, expected) }
      finally { copy.close() }
    }
  } finally {
    jarvisDb.close()
    configDb.close()
  }
})

test('production probes resolve the configuration from the service command and current environment', async t => {
  const cwd = await scratch(t)
  await fixtureFile(cwd, 'package.json', '{"type":"module"}')
  await fixtureFile(cwd, 'dist/backend/bootstrap/standaloneStandardHost.js', `
    import { resolve, dirname } from 'node:path'
    export function readStandardConfig(file, env) {
      return { dataDir: resolve(dirname(file), env.FIXTURE_DATA), console: { enabled: true, host: '127.0.0.1', port: 8787 } }
    }
  `)
  const service = { cwd, args: ['node', 'scripts/start-agent.mjs', '--config=custom/host.sqlite'],
    environment: { ...process.env, SHILOH_STANDARD_SQL: '1', FIXTURE_DATA: '../private-data' },
    ...(process.getuid ? { uid: process.getuid(), gid: process.getgid!() } : {}) }
  const result = await readServiceConfig(service)
  assert.equal(result.standard, true)
  assert.equal(result.configFile, path.join(cwd, 'custom', 'host.sqlite'))
  assert.equal(result.dataDir, path.join(cwd, 'private-data'))
})

test('offline deployment reads the systemd command and EnvironmentFile without executing shell syntax', async t => {
  const cwd = await scratch(t)
  const file = await fixtureFile(cwd, 'shiloh.env', [
    'DATABASE_URL="sqlite:/private/platform.sqlite"',
    'LOG_DATABASE_URL=sqlite:/private/log#archive.sqlite',
    'CONFIG_FILE="../actual host.sqlite"',
    'SQL_DSN=overridden',
  ].join('\n'))
  const properties = {
    ExecStart: { type: 'a(sasbttttuii)', data: [[['/usr/bin/node', ['/usr/bin/node', 'scripts/start-agent.mjs', '--config', '${CONFIG_FILE}']]]] },
    WorkingDirectory: { type: 's', data: cwd },
    DynamicUser: { type: 'b', data: false },
    RootDirectory: { type: 's', data: '' },
    RootImage: { type: 's', data: '' },
    PassEnvironment: { type: 'as', data: [[]] },
    Environment: { type: 'as', data: ['SQL_DSN=ignored'] },
    EnvironmentFiles: { type: 'a(sb)', data: [[[file, false], [path.join(cwd, 'optional.env'), true]]] },
    UnsetEnvironment: { type: 'as', data: ['SQL_DSN=overridden'] },
    User: { type: 's', data: 'fixture' },
    Group: { type: 's', data: 'fixture' },
  }
  const service = await readInactiveService('fixture.service', (command, args) => {
    if (command === 'id') return '1001\n'
    if (command === 'getent') return 'fixture:x:1002:\n'
    assert.equal(command, 'busctl')
    if (args.includes('LoadUnit')) return JSON.stringify({ data: ['/org/freedesktop/systemd1/unit/fixture'] })
    const property = args.at(-1) as keyof typeof properties
    assert.ok(Object.hasOwn(properties, property), property)
    return JSON.stringify(properties[property])
  })
  assert.equal(service.cwd, cwd)
  assert.deepEqual(service.args.slice(-2), ['--config', '../actual host.sqlite'])
  assert.equal(service.environment.DATABASE_URL, 'sqlite:/private/platform.sqlite')
  assert.equal(service.environment.LOG_DATABASE_URL, 'sqlite:/private/log#archive.sqlite')
  assert.equal(service.environment.SQL_DSN, undefined)
  assert.equal(service.uid, 1001)
  assert.equal(service.gid, 1002)
})

test('production readiness uses the local standard endpoint and maintains older host probes', async t => {
  const calls: string[] = []
  let standardStatus = 200, pid = process.pid
  const routes = ['/api/jarvis/devices', '/api/jarvis/devices/releases/latest']
  const server = http.createServer((req, res) => {
    const route = req.url ?? ''
    calls.push(route)
    res.setHeader('content-type', 'application/json')
    if (route === '/api/internal/readiness') {
      assert.equal(req.headers['x-console-token'], undefined)
      res.statusCode = standardStatus
      res.end(JSON.stringify({ ready: standardStatus === 200, pid }))
    } else if (route === '/api/auth/state') {
      res.end(JSON.stringify({ hasUser: false, tokenWorks: false }))
    } else {
      assert.equal(req.headers['x-console-token'], 'fixture-token')
      res.end(JSON.stringify({ available: true, devices: [], release: { releaseId: 'deployed' } }))
    }
  })
  t.after(() => server.close())
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const config = { enabled: true, host: '127.0.0.1', port, standard: true, standardReadinessPath: '/api/internal/readiness' }
  const probe = () => probeHubReadiness(config, {}, String(process.pid), 'deployed', routes)
  assert.equal(await probe(), undefined)
  pid = 0
  assert.match(await probe() ?? '', /expected standard host/u)
  standardStatus = 503
  assert.match(await probe() ?? '', /HTTP 503/u)
  assert.deepEqual(calls, Array(3).fill('/api/internal/readiness'))
  const { standardReadinessPath: _, ...legacyConfig } = config
  assert.equal(await probeHubReadiness(legacyConfig, {}, String(process.pid), '', routes), undefined)
  assert.equal(calls.pop(), '/api/auth/state')
  assert.equal(await probeHubReadiness({ ...legacyConfig, standard: false, tokenEnv: 'FIXTURE_TOKEN' },
    { FIXTURE_TOKEN: 'fixture-token' }, String(process.pid), 'deployed', routes), undefined)
  assert.deepEqual(calls.slice(-2).sort(), [...routes].sort())
})

test('production backup honors configured SQLite URLs and blocks rollback after a schema change', async t => {
  const data = await scratch(t)
  const sql = path.join(data, 'configured-main.sqlite')
  const log = path.join(data, 'configured-events.sqlite')
  const sources = [sql, log].map(file => new DatabaseSync(file))
  const scriptFile = await fixtureFile(data, 'hot-backup.mjs', renderSqliteHotBackupScript())
  const options = { ...childOptions, env: { ...process.env, DATABASE_URL: 'sqlite:' + sql, SQL_DSN: '',
    LOG_DATABASE_URL: 'sqlite:' + log } }
  try {
    for (const source of sources) {
      source.exec("CREATE TABLE shiloh_schema_versions (schema_no INTEGER PRIMARY KEY, digest_hex TEXT); INSERT INTO shiloh_schema_versions VALUES (35, 'fixture');")
    }
    const timestamp = '20260112T000000Z'
    const result = await exec(process.execPath, [scriptFile, data, timestamp], options)
    const backup = result.stdout.trim()
    assert.equal(backup, path.join(data, 'backups', timestamp))
    for (const name of ['shiloh-platform.sqlite', 'shiloh-log.sqlite']) await access(path.join(backup, name))
    await exec(process.execPath, [scriptFile, '--verify', backup], options)
    sources[0]!.exec("INSERT INTO shiloh_schema_versions VALUES (36, 'next')")
    await assert.rejects(exec(process.execPath, [scriptFile, '--verify', backup], options), /SQLite schema or location changed/u)
  } finally { for (const source of sources) source.close() }
})

test('production backup fails closed when SQLite is missing or a snapshot cannot be validated', async t => {
  const data = await scratch(t)
  const scriptFile = await fixtureFile(data, 'hot-backup.mjs', renderSqliteHotBackupScript())
  const timestamp = '20260112T000000Z'
  const runBackup = () => exec(process.execPath, [scriptFile, data, timestamp], { ...childOptions,
    env: { ...process.env, DATABASE_URL: '', SQL_DSN: '', LOG_DATABASE_URL: '' } })
  await assert.rejects(runBackup(), /no database could be backed up/u)
  await fixtureFile(data, 'shiloh-platform.sqlite', 'invalid SQLite')
  await assert.rejects(runBackup(), /not a database/u)
  assert.deepEqual(await readdir(path.join(data, 'backups')), [])
})

function shellFunction(name: string): string {
  const start = remoteDeploy.indexOf(`\n${name}() {\n`)
  const end = remoteDeploy.indexOf('\n}\n', start)
  assert.ok(start >= 0 && end > start, `Missing remote function ${name}`)
  return remoteDeploy.slice(start, end + 3)
}

function findBash(): string | undefined {
  const candidates = ['bash']
  if (process.platform === 'win32') {
    // Git for Windows provides the GNU utilities used by the remote script.
    for (const dir of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (dir) candidates.unshift(path.join(dir, 'Git/bin/bash.exe'))
    }
  }
  return candidates.find(file => spawnSync(file, ['-c', 'command -v find >/dev/null'], childOptions).status === 0)
}

test('production rollback restores the previous release before restart and re-verifies its health', () => {
  const finish = shellFunction('finish')
  const bash = findBash()
  if (!bash) {
    assert.match(finish, /set_current "\$old_current"[\s\S]*systemctl restart "\$service"[\s\S]*health_check "\$\{old_current:-\$hub\}" ''/u)
    return
  }
  const result = spawnSync(bash, ['-s'], {
    ...childOptions,
    input: finish + String.raw`
old_current=/fixture/releases/previous
hub=/fixture/releases/new
service=fixture.service
current_changed=1
restart_attempted=1
was_active=1
set_current() { restored=$1; printf 'restore %s\n' "$1"; }
systemctl() { printf 'systemctl %s\n' "$*"; }
verify_backup_schema() { :; }
health_check() {
  printf 'verify <%s> <%s>\n' "$1" "$2"
  [[ "$1" == "$restored" && -z "$2" ]]
}
rm() { :; }
trap finish EXIT
exit 9
`,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 9, result.stderr)
  assert.deepEqual(result.stdout.trim().split(/\r?\n/u), [
    'systemctl stop fixture.service', 'restore /fixture/releases/previous', 'systemctl restart fixture.service', 'verify </fixture/releases/previous> <>',
  ])
  assert.match(result.stderr, /Deployment rollback recovery succeeded/u)
})

test('production rollback stops the service and retains staging when the database schema changed', () => {
  const finish = shellFunction('finish')
  const bash = findBash()
  if (!bash) {
    assert.match(finish, /systemctl stop "\$service"[\s\S]*verify_backup_schema[\s\S]*Automatic rollback will leave/u)
    return
  }
  const result = spawnSync(bash, ['-s'], {
    ...childOptions,
    input: finish + String.raw`
old_current=/fixture/releases/previous
hub=/fixture/releases/new
backup_dir=/fixture/data/backups/previous
stage=/fixture/staging
service=fixture.service
current_changed=1
restart_attempted=1
was_active=1
set_current() { printf 'restore %s\n' "$1"; }
systemctl() { printf 'systemctl %s\n' "$*"; }
verify_backup_schema() { return 1; }
rm() { :; }
trap finish EXIT
exit 9
`,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 9, result.stderr)
  assert.deepEqual(result.stdout.trim().split(/\r?\n/u), [
    'systemctl stop fixture.service', 'restore /fixture/releases/previous',
  ])
  assert.match(result.stderr, /leave fixture.service stopped/u)
  assert.match(result.stderr, /\/fixture\/data\/backups\/previous\/manifest.json/u)
  assert.match(result.stderr, /Staging retained under \/fixture\/staging/u)
})

test('production release pruning retains both active and previous releases beyond the five newest', async t => {
  const prune = shellFunction('prune_release_roots')
  const bash = findBash()
  if (!bash) {
    assert.ok(prune.includes('for item in "${entries[@]}"'))
    assert.ok(prune.includes('candidate=${item#* }'))
    assert.ok(prune.includes('[[ "$candidate" == "$active" || "$candidate" == "$previous" ]]'))
    assert.ok(remoteDeploy.includes('prune_release_roots "$root/releases" "$hub" "${old_current:-$hub}"'))
    return
  }
  const dir = await scratch(t)
  const names = ['active', 'previous', 'expired-a', 'expired-b', ...Array.from({ length: 5 }, (_, i) => `new-${i}`)]
  for (const [i, name] of names.entries()) {
    const release = path.join(dir, 'releases', name)
    await mkdir(release, { recursive: true })
    const modified = new Date(Date.UTC(2026, 0, i + 1))
    await utimes(release, modified, modified)
  }
  const result = spawnSync(bash, ['-s'], {
    ...childOptions, cwd: dir,
    input: 'set -euo pipefail\n' + prune + '\nprune_release_roots releases releases/active releases/previous\n',
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual((await readdir(path.join(dir, 'releases'))).sort(), names.filter(name => !name.startsWith('expired')).sort())
  assert.ok(remoteDeploy.includes('prune_release_roots "$root/releases" "$hub" "${old_current:-$hub}"'))
})
