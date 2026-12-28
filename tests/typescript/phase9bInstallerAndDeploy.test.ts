import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const installer = join(root, 'scripts/install-windows-pc-node.mjs')
const deploy = join(root, 'scripts/deploy-production.mjs')
const installArgs = ['--url', 'wss://example.invalid/device', '--device-id', 'win-test-pc']

function run(script: string, args: string[], env = process.env) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000, env,
  })
  assert.ifError(result.error)
  return result
}

test('Windows installer renders default and custom companion settings without writing state', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'shiloh-installer-'))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const stateDir = join(scratch, 'PC state')
  const render = ['--render-only', ...installArgs, '--state-dir', stateDir]

  const defaults = run(installer, render)
  assert.equal(defaults.status, 0, defaults.stderr)
  const defaultConfig = JSON.parse(defaults.stdout)
  assert.equal(defaultConfig.schema, 1)
  assert.equal(defaultConfig.deviceId, 'win-test-pc')
  assert.equal(defaultConfig.companionPort, 17890)
  assert.equal(defaultConfig.companionSessionFile, join(stateDir, 'companion-session.json'))
  assert.equal(defaultConfig.companionExe, undefined)
  await assert.rejects(access(stateDir), { code: 'ENOENT' })

  const customExe = resolve(root, 'custom companion', 'ShilohCompanion.exe')
  const custom = run(installer, [...render, '--companion-port', '65535', '--companion-exe', customExe])
  assert.equal(custom.status, 0, custom.stderr)
  const customConfig = JSON.parse(custom.stdout)
  assert.equal(customConfig.companionPort, 65535)
  assert.equal(customConfig.companionExe, customExe)
  assert.equal(customConfig.companionSessionFile, defaultConfig.companionSessionFile)
  await assert.rejects(access(stateDir), { code: 'ENOENT' })

  const defaultExe = join(stateDir, 'companion', 'ShilohCompanion.exe')
  await mkdir(join(stateDir, 'companion'), { recursive: true })
  await writeFile(defaultExe, '')
  const disabled = run(installer, [...render, '--companion-port', '0'])
  assert.equal(disabled.status, 0, disabled.stderr)
  assert.equal(JSON.parse(disabled.stdout).companionPort, 0)
  assert.equal(JSON.parse(disabled.stdout).companionExe, defaultExe)
  assert.deepEqual(await readdir(stateDir), ['companion'])
})

test('Windows installer rejects non-integer or out-of-range companion ports', () => {
  for (const port of ['', '-1', '65536', '5.5', '1e4', '0x50', '65535\n', ' 80', 'abc']) {
    const result = run(installer, [...installArgs, '--render-only', `--companion-port=${port}`])
    assert.equal(result.status, 1, `accepted ${JSON.stringify(port)}`)
    assert.match(result.stderr, /--companion-port/u)
  }
})

test('Windows installer wires the generated supervisor and stop command', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'shiloh-supervisor-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const installed = run(installer, [...installArgs, '--state-dir', stateDir])
  assert.equal(installed.status, 0, installed.stderr)
  const paths = JSON.parse(installed.stdout)
  const supervisor = await readFile(paths.supervisorPath, 'utf8')
  assert.match(supervisor, /config\.companionPort > 0[\s\S]*?'--companion-session-file', config\.companionSessionFile/u)
  assert.match(supervisor, /spawn\(exe, \['--state-dir', stateDir, '--session-file', config\.companionSessionFile\]/u)
  assert.match(supervisor, /detached: true, windowsHide: false/u)
  assert.match(supervisor, /'companion\.pid'/u)
  assert.match(await readFile(paths.stopPath, 'utf8'), /start-pc-node\.mjs" --stop/u)
  const stopped = run(paths.supervisorPath, ['--stop'])
  assert.equal(stopped.status, 0, stopped.stderr)
})

test('production deploy help and offline dry run expose the three-artifact plan', async () => {
  const help = run(deploy, ['--help'])
  assert.equal(help.status, 0, help.stderr)
  for (const flag of ['--host', '--remote-root', '--service', '--skip-pack', '--dry-run']) assert.ok(help.stdout.includes(flag))

  // The child can run via its absolute Node path, but it cannot invoke Git, tar, SSH, or npm.
  const offlineEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'path'))
  offlineEnv.PATH = join(root, '.nonexistent-path-for-deploy-test')
  const args = ['--dry-run', '--host', 'root@example.invalid']
  const result = run(deploy, args, offlineEnv)
  assert.equal(result.status, 0, result.stderr)
  const plan = JSON.parse(result.stdout)
  assert.equal(plan.dryRun, true)
  assert.equal(plan.host, 'root@example.invalid')
  assert.equal(plan.remoteRoot, '/opt/shiloh-agent')
  assert.equal(plan.service, 'shiloh-agent.service')
  assert.equal(plan.skipPack, false)
  assert.match(plan.commit, /^[a-f0-9]{40}$/u)
  assert.equal(plan.local.hub, join(root, '.release', plan.commit))
  assert.deepEqual(Object.values(plan.local.archives).map(file => basename(String(file))), [
    'hub.tar.gz', 'coding-sources.tar.gz', 'shiloh-node.tar.gz',
  ])
  assert.match(plan.remote.staging, /^\/opt\/shiloh-agent\/staging\/deploy-/u)
  assert.equal(plan.remote.release, `/opt/shiloh-agent/releases/${plan.commit}`)
  assert.equal(plan.remote.codingSources, `/opt/shiloh-agent/coding-sources/${plan.commit}`)
  assert.equal(plan.remote.nodeRelease, '/opt/shiloh-agent/node-release')
  assert.equal(plan.remote.nodeReleaseLink, `${plan.remote.release}/node-release`)
  assert.equal(plan.remote.current, '/opt/shiloh-agent/current')
  assert.ok(plan.verify.includes('GET /api/jarvis/devices'))
  assert.ok(plan.verify.includes('GET /api/jarvis/devices/releases/latest'))
  await assert.rejects(access(plan.local.temporary), { code: 'ENOENT' })

  const custom = run(deploy, [...args, '--skip-pack', '--remote-root', '/srv/shiloh', '--service', 'shiloh@home.service'], offlineEnv)
  assert.equal(custom.status, 0, custom.stderr)
  const customPlan = JSON.parse(custom.stdout)
  assert.equal(customPlan.remote.current, '/srv/shiloh/current')
  assert.equal(customPlan.service, 'shiloh@home.service')
  assert.equal(customPlan.commit, plan.commit)
  assert.deepEqual(customPlan.pack, [])
})

test('production deploy rejects unsafe SSH destinations, paths and systemd units', () => {
  for (const [flag, values] of [
    ['--remote-root', ['/', '//srv/shiloh', 'opt/shiloh-agent', '/srv/../shiloh', '/srv/./shiloh', '/srv/shiloh;id', '/srv/a b', '/srv/shiloh\nx']],
    ['--service', ['../../bad.service', '--all.service', 'demo.timer', 'demo.service;id', 'a b.service', 'a.service\nx']],
    ['--host', ['example.invalid', 'user@-option', 'user@example.invalid:22', 'user@example.invalid;id']],
  ] as const) {
    for (const value of values) {
      const base = flag === '--host' ? ['--dry-run'] : ['--dry-run', '--host', 'root@example.invalid']
      const result = run(deploy, [...base, `${flag}=${value}`])
      assert.equal(result.status, 1, `accepted ${flag} ${JSON.stringify(value)}`)
      assert.ok(result.stderr.includes(flag))
      assert.equal(result.stdout, '')
    }
  }
})

test('Phase 9B native and installation sources contain no legacy product names or credential literals', async () => {
  const companionDir = join(root, 'clients/windows-companion')
  const nativeSources = (await readdir(companionDir)).filter(file => file.endsWith('.cs'))
  assert.ok(nativeSources.includes('Program.cs') && nativeSources.includes('CompanionChatForm.cs'))
  const prohibited = [
    /\bbl-(?:chat|agent)\b/iu,
    /\b(?:password|passwd|secret|api_?key|access_?token|auth_?token|token|ssh_pass)\s*[:=]\s*(['"`])[^'"`\r\n]+\1/iu,
    /[a-z][a-z0-9+.-]*:\/\/[^/\s'"`:@]+:[^/\s'"`@]+@/iu,
    /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|(?:ghp_|sk-proj-|AKIA)[A-Za-z0-9_-]{16,}/u,
    /\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/u,
  ]
  for (const file of [installer, deploy, ...nativeSources.map(name => join(companionDir, name))]) {
    const source = await readFile(file, 'utf8')
    for (const pattern of prohibited) assert.doesNotMatch(source, pattern, basename(file))
  }
  const deploySource = await readFile(deploy, 'utf8')
  assert.match(deploySource, /process\.env\.SHILOH_DEPLOY_SSH_PASS/u)
  assert.match(deploySource, /finally\s*\{\s*await rm\(plan\.local\.temporary/u)
})
