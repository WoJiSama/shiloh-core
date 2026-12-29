import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Run from the source checkout, targeting a separately installed Agent.
// Never fall through to the developer checkout's modules or host configuration.
const candidate = process.env.SHILOH_AGENT_RELEASE_DIR
if (!candidate) throw new Error('Specify SHILOH_AGENT_RELEASE_DIR for the installed Agent')
const root = await realpath(candidate)
assert.notEqual(root, await realpath('.'))
const load = async file => JSON.parse(await readFile(join(root, file), 'utf8'))
const pkg = await load('package.json')
assert.equal(pkg.name, 'shiloh-agent')
assert.equal(pkg.bin.shiloh, 'scripts/shiloh-workflow.mjs')
const manifest = await load('release-manifest.json')
const files = [
  'scripts/shiloh-workflow.mjs', 'scripts/migrate-platform.mjs', 'scripts/recover-platform.mjs',
  'scripts/start-standard.mjs', 'scripts/migrate-legacy-to-standard.mjs', 'scripts/lib/platform-recovery.mjs',
  'scripts/qq-gateway.mjs', 'scripts/probe-host-cli.mjs', 'dist/backend/bootstrap/standaloneStandardHost.js',
  'dist/backend/plugins/channel-qq/adapter/gatewayAdapter.js',
  ...['backend','config','memory','offline'].map(name => 'scripts/lib/legacy-' + name + '.mjs'),
]
for (const file of files) {
  const digest = createHash('sha256').update(await readFile(join(root, file))).digest('hex')
  assert.equal(digest, manifest.files[file], file)
}
const env = Object.fromEntries(['PATH','SystemRoot','TEMP','TMP','TMPDIR','HOME','USERPROFILE']
  .filter(key => process.env[key]).map(key => [key, process.env[key]]))
const run = (...args) => execFileSync(process.execPath, args, {
  cwd: root, windowsHide: true, timeout: 30000, env, encoding: 'utf8', stdio: ['ignore','pipe','inherit'],
})
const resolved = JSON.parse(run('--input-type=module', '-e',
  "const pkg=JSON.parse((await import('node:fs')).readFileSync('package.json','utf8'));" +
  "console.log(JSON.stringify(Object.fromEntries(Object.keys(pkg.dependencies).map(name=>[name,import.meta.resolve(name)]))))"))
const modules = pathToFileURL(join(root, 'node_modules')).href + '/'
for (const name of ['pg','mysql2','@redis/client','@modelcontextprotocol/sdk','yaml','ws']) assert(pkg.dependencies[name])
for (const name of Object.keys(pkg.dependencies)) {
  assert.ok(resolved[name]?.startsWith(modules), 'Uninstalled dependency ' + name)
}
const scratch = await mkdtemp(resolve('.build-installed-platform-'))
try {
  const config = join(scratch, 'config', 'agent-config.sqlite')
  run('scripts/start-standard.mjs', '--init-standard', '--config', config)
  assert.match(run('scripts/start-standard.mjs', '--check', '--config', config), /Standard configuration checked/u)
  const { legacyBackend } = await import(pathToFileURL(join(root,'scripts/lib/legacy-backend.mjs')).href)
  const backend = await legacyBackend()
  const settings = backend.hostConfig.readStandardConfig(config, {})
  settings.console = { ...settings.console, port: 0 }
  const controller = new AbortController()
  const host = await backend.hostConfig.openStandardHost(settings, {
    signal:controller.signal, onLost:()=>controller.abort(),
  })
  try {
    const response = await fetch('http://127.0.0.1:' + host.address.port + '/api/workflows', {
      signal:AbortSignal.timeout(4000), redirect:'error',
    })
    assert.equal(response.status, 401)
    await response.body?.cancel()
    assert(!controller.signal.aborted)
    console.log(JSON.stringify({ installedAgent: true, manifestFiles: files.length,
      directDependencies: Object.keys(pkg.dependencies).length, unauthorized: response.status }))
  } finally { await host.close() }
} finally { await rm(scratch, { recursive:true, force:true, maxRetries:5 }) }
