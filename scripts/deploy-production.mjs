import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { verifyRelease } from './release.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const commitPattern = /^[a-f0-9]{40}$/u
const sourceEntries = ['package.json', 'package-lock.json', 'tsconfig.backend.json', 'packages/core', 'packages/plugin-sdk', 'apps/server', 'plugins']
const chromiumLauncher = 'scripts/start-sandboxed-chromium.mjs'
const nodeManifestFile = 'node-release-manifest.json'
const verifyPaths = ['/api/jarvis/devices', '/api/jarvis/devices/releases/latest']
const standardReadinessPath = '/api/internal/readiness'
const usage = `Usage
  node scripts/deploy-production.mjs --host <user@host> [options]

  --remote-root <path>  Production root (default /opt/shiloh-agent)
  --service <name>      systemd unit (default shiloh-agent.service)
  --skip-pack           Reuse existing Hub and node OTA artifacts for HEAD
  --dry-run             Print the JSON plan using checkout metadata without running commands
  --help                Show usage

SSH uses keys by default. SHILOH_DEPLOY_SSH_PASS optionally supplies an SSH password.
The Linux host needs Python 3 for atomic replacement of existing release directories.
The SSH account needs deployment, systemd, and service-environment access.
Standard host health checks use direct loopback. Legacy device hosts use console.tokenEnv.
`

function readOptions(args) {
  const { values } = parseArgs({ args, options: {
    host: { type: 'string' }, 'remote-root': { type: 'string' }, service: { type: 'string' },
    'skip-pack': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return { help: true }
  const host = values.host
  const match = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)@(.+)$/u.exec(host ?? '')
  const hostname = match?.[2] ?? ''
  const ipv6 = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : ''
  if (!match || !(ipv6 ? isIP(ipv6) === 6 : /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9.])?$/u.test(hostname))) {
    throw new Error('Provide a valid --host <user@host>.')
  }
  const remoteRoot = values['remote-root'] ?? '/opt/shiloh-agent'
  if (!/^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u.test(remoteRoot) || path.posix.normalize(remoteRoot) !== remoteRoot) {
    throw new Error('Invalid --remote-root. Use an absolute Linux path without traversal or shell characters.')
  }
  const service = values.service ?? 'shiloh-agent.service'
  if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]*\.service$/u.test(service)) throw new Error('Invalid --service. Use a systemd service unit name.')
  return { host, sshHost: ipv6 ? `${match[1]}@${ipv6}` : host, remoteRoot, service,
    skipPack: values['skip-pack'] === true, dryRun: values['dry-run'] === true }
}

async function readTextIfPresent(file) {
  try { return (await readFile(file, 'utf8')).trim() }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

// A dry run reads HEAD and refs directly so it works without Git on PATH.
async function readCheckoutCommit() {
  const dotGit = path.join(root, '.git')
  let gitDir = dotGit
  if ((await stat(dotGit)).isFile()) {
    const pointer = /^gitdir: (.+)$/u.exec(await readTextIfPresent(dotGit) ?? '')
    if (!pointer) throw new Error('Invalid checkout .git pointer.')
    gitDir = path.resolve(root, pointer[1])
  }
  const commonDir = path.resolve(gitDir, await readTextIfPresent(path.join(gitDir, 'commondir')) ?? '.')
  let ref = await readTextIfPresent(path.join(gitDir, 'HEAD'))
  for (let depth = 0; depth < 8; depth++) {
    if (commitPattern.test(ref ?? '')) return ref
    const name = /^ref: (refs\/[^\\:\s]+)$/u.exec(ref ?? '')?.[1]
    if (!name || name.split('/').some(segment => !segment || segment === '.' || segment === '..')) break
    ref = await readTextIfPresent(path.join(gitDir, name)) ?? await readTextIfPresent(path.join(commonDir, name))
    if (ref === undefined) {
      const packed = await readTextIfPresent(path.join(commonDir, 'packed-refs')) ?? ''
      ref = packed.split(/\r?\n/u).find(line => line.slice(41) === name)?.slice(0, 40)
    }
  }
  throw new Error('Could not resolve the full checkout HEAD commit.')
}

function buildPlan({ host, remoteRoot, service, skipPack, dryRun }, commit) {
  const id = `deploy-${randomUUID()}`
  const temporary = path.join(tmpdir(), `shiloh-${id}`)
  const local = {
    hub: path.join(root, '.release', commit),
    node: path.join(root, '.release', 'shiloh-node'),
    temporary,
    archives: {
      hub: path.join(temporary, 'hub.tar.gz'),
      codingSources: path.join(temporary, 'coding-sources.tar.gz'),
      node: path.join(temporary, 'shiloh-node.tar.gz'),
    },
  }
  const remote = {
    staging: `${remoteRoot}/staging/${id}`,
    release: `${remoteRoot}/releases/${commit}`,
    codingSources: `${remoteRoot}/coding-sources/${commit}`,
    nodeRelease: `${remoteRoot}/node-release`,
    nodeReleaseLink: `${remoteRoot}/releases/${commit}/node-release`,
    current: `${remoteRoot}/current`,
  }
  return {
    dryRun, host, remoteRoot, service, skipPack, commit, local, remote,
    pack: skipPack ? [] : ['npm run release:pack', 'node scripts/pack-node.mjs --out-dir .release/shiloh-node'],
    codingSourceEntries: sourceEntries,
    verify: ['node release.mjs verify', `systemctl restart ${service}`, `systemctl is-active ${service}`,
      'Zero coding_snapshot_unavailable in the new service invocation', `GET ${standardReadinessPath}`,
      'Legacy device host checks', ...verifyPaths.map(route => `GET ${route}`),
      'Legacy device host reports the deployed node OTA release'],
  }
}

async function run(file, args, { capture = false, input, env = localEnv } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: root, env, windowsHide: true,
      stdio: [input === undefined ? 'ignore' : 'pipe', capture ? 'pipe' : 'inherit', 'inherit'] })
    let output = ''
    child.stdout?.setEncoding('utf8').on('data', chunk => { output += chunk })
    if (child.stdin) {
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
      child.stdin.end(input)
    }
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolve(output)
      else reject(new Error(`${file} failed (${signal ?? `exit ${code}`}).`))
    })
  })
}

async function makeArchives(plan) {
  if (!plan.skipPack) {
    if (process.platform === 'win32') {
      await run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd run release:pack'])
    } else {
      await run('npm', ['run', 'release:pack'])
    }
    await run(process.execPath, ['scripts/pack-node.mjs', '--out-dir', plan.local.node])
  }
  const hub = await verifyRelease(plan.local.hub)
  const backend = JSON.parse(await readFile(path.join(plan.local.hub, 'dist/backend/manifest.json'), 'utf8'))
  if (hub.commit !== plan.commit || backend.commit !== plan.commit) throw new Error('Hub artifact does not match HEAD.')
  const node = JSON.parse(await readFile(path.join(plan.local.node, nodeManifestFile), 'utf8'))
  if (node.schema !== 1 || node.commit !== plan.commit || !/^[a-f0-9]{12}-[0-9]+$/u.test(node.releaseId ?? '') ||
      node.tarballFile !== `shiloh-node-${node.releaseId}.tar.gz`) throw new Error('Node OTA artifact does not match HEAD.')
  const archive = path.join(plan.local.node, node.tarballFile)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(archive)) hash.update(chunk)
  if ((await stat(archive)).size !== node.sizeBytes || hash.digest('hex') !== node.sha256) {
    throw new Error('Node OTA artifact does not match its manifest.')
  }
  const hubSource = await hubArchiveSource(plan, hub)
  await run('tar', ['--exclude=./node_modules', '-czf', plan.local.archives.hub, '-C', hubSource, '.'])
  await run('git', ['archive', '--format=tar.gz', `--output=${plan.local.archives.codingSources}`, plan.commit, ...sourceEntries])
  await run('tar', ['-czf', plan.local.archives.node, '-C', plan.local.node, nodeManifestFile, node.tarballFile])
  return node.releaseId
}

async function hubArchiveSource({ local }, manifest) {
  if (!Object.hasOwn(manifest.files, chromiumLauncher)) return local.hub
  const script = await readFile(path.join(local.hub, chromiumLauncher), 'utf8')
  const normalized = script.replaceAll('\r\n', '\n')
  if (script === normalized) return local.hub

  // Linux executes the launcher's shebang, even for a Hub packed on Windows.
  const staging = path.join(local.temporary, 'hub')
  const dependencies = path.join(local.hub, 'node_modules')
  await cp(local.hub, staging, { recursive: true, filter: file => file !== dependencies })
  await writeFile(path.join(staging, chromiumLauncher), normalized)
  manifest.files[chromiumLauncher] = createHash('sha256').update(normalized).digest('hex')
  await writeFile(path.join(staging, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  return staging
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"

async function sshOptions(temporary) {
  const options = ['-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10']
  if (!process.env.SHILOH_DEPLOY_SSH_PASS) return { options: [...options, '-o', 'BatchMode=yes'], env: localEnv }

  // OpenSSH invokes an executable, including on Windows. Node preloads the helper
  // before handling OpenSSH's prompt argument.
  const helper = path.join(temporary, 'ssh-askpass.cjs')
  await writeFile(helper, "require('node:fs').writeSync(1, process.env.SHILOH_DEPLOY_SSH_PASS + '\\n')\nprocess.exit(0)\n", { mode: 0o600 })
  const modulePath = process.platform === 'win32' ? helper.replaceAll('\\', '/') : helper
  return {
    options: [...options, '-o', 'BatchMode=no', '-o', 'PreferredAuthentications=password,keyboard-interactive',
      '-o', 'NumberOfPasswordPrompts=1'],
    env: { ...localEnv, SHILOH_DEPLOY_SSH_PASS: process.env.SHILOH_DEPLOY_SSH_PASS, SSH_ASKPASS: process.execPath,
      SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || ':0', NODE_OPTIONS: '--require ' + JSON.stringify(modulePath) },
  }
}

async function readServiceProcess(pid) {
  const fs = await import('node:fs')
  if (!/^[1-9][0-9]*$/u.test(pid)) throw new Error('Invalid service process')
  const serviceProc = `/proc/${pid}`
  const cwd = fs.readlinkSync(`${serviceProc}/cwd`)
  const args = fs.readFileSync(`${serviceProc}/cmdline`, 'utf8').split('\0').filter(Boolean)
  const environment = Object.fromEntries(fs.readFileSync(`${serviceProc}/environ`, 'utf8').split('\0').filter(Boolean).map(pair => {
    const end = pair.indexOf('=')
    return [pair.slice(0, end), pair.slice(end + 1)]
  }))
  const { uid, gid } = fs.statSync(serviceProc)
  return { cwd, args, environment, uid, gid }
}

export async function readInactiveService(unit, execute) {
  const { execFileSync } = await import('node:child_process')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const run = execute ?? ((file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }))
  const bus = (...args) => JSON.parse(run('busctl', ['--system', '--json=short', ...args]))
  const destination = 'org.freedesktop.systemd1'
  const { data: units } = bus('call', destination, '/org/freedesktop/systemd1', destination + '.Manager', 'LoadUnit', 's', unit)
  const servicePath = Array.isArray(units) ? units[0] : units
  const read = name => {
    const { type, data } = bus('get-property', destination, servicePath, destination + '.Service', name)
    if (!type.startsWith('a')) return Array.isArray(data) ? data[0] : data
    if (type === 'as') return Array.isArray(data[0]) ? data[0] : data
    return data.length === 1 && Array.isArray(data[0]?.[0]) ? data[0] : data
  }
  const starts = read('ExecStart')
  const cwd = read('WorkingDirectory') || '/'
  if (starts.length !== 1 || !path.isAbsolute(cwd) || read('DynamicUser') || !['', '/'].includes(read('RootDirectory')) || read('RootImage')) {
    throw new Error('Start the existing service before deploying to resolve its runtime configuration')
  }
  const command = starts[0][1]
  if (!command.some(arg => ['start-agent.mjs', 'start-standard.mjs', 'standaloneAgent.js'].includes(path.basename(arg)))) {
    throw new Error('Start the existing service to resolve its custom ExecStart command')
  }
  const environment = Object.create(null)
  const assign = pair => {
    const end = pair.indexOf('=')
    if (end > 0) environment[pair.slice(0, end)] = pair.slice(end + 1)
  }
  const passed = read('PassEnvironment')
  if (passed.length) {
    const manager = run('systemctl', ['show-environment'])
    for (const name of passed) {
      const value = manager.split('\n').find(line => line.startsWith(name + '='))
      if (value && /^[A-Za-z_][A-Za-z0-9_]*=[^\\'"]*$/u.test(value)) assign(value)
      else if (value) throw new Error('Start the existing service to resolve its quoted manager environment')
    }
  }
  for (const pair of read('Environment')) assign(pair)
  for (const [filename, optional] of read('EnvironmentFiles')) {
    if (!path.isAbsolute(filename) || /[?*\[]/u.test(filename)) throw new Error('Start the existing service to resolve its EnvironmentFile pattern')
    let content
    try { content = fs.readFileSync(filename, 'utf8') }
    catch (error) { if (error.code === 'ENOENT' && optional) continue; throw error }
    for (const line of content.split(/\r?\n/u).map(line => line.trim())) {
      if (!line || /^[#;]/u.test(line)) continue
      const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"\\]*)"|'([^']*)'|([^"'\\]*))$/u.exec(line)
      if (!assignment) throw new Error('Start the existing service to resolve its escaped EnvironmentFile values')
      const [, name, doubleQuoted, singleQuoted, unquoted] = assignment
      environment[name] = doubleQuoted ?? singleQuoted ?? unquoted
    }
  }
  for (const value of read('UnsetEnvironment')) {
    const [name] = value.split('=')
    if (value === name || value === name + '=' + environment[name]) delete environment[name]
  }
  const user = read('User') || 'root'
  const group = read('Group')
  const args = command.map(arg => arg.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (_, name) => environment[name] ?? ''))
  for (const [index, arg] of args.entries()) {
    const variable = /^\$([A-Za-z_][A-Za-z0-9_]*)$/u.exec(arg)?.[1]
    if (!variable) continue
    const value = environment[variable]
    if (!value || /\s/u.test(value)) throw new Error('Start the existing service to resolve its ExecStart arguments')
    args[index] = value
  }
  const id = flag => Number(run('id', [flag, '--', user]))
  const uid = id('-u')
  const gid = group ? Number(run('getent', ['group', group]).split(':')[2]) : id('-g')
  return { cwd, args, environment, uid, gid }
}

export async function readServiceConfig(service, release = service.cwd) {
  const { spawnSync } = await import('node:child_process')
  const { existsSync } = await import('node:fs')
  const path = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { cwd, args, environment, uid, gid } = service
  let configFile = 'config/agent-config.sqlite'
  for (const [index, arg] of args.entries()) {
    if (arg === '--config') configFile = args[index + 1]
    else if (arg.startsWith('--config=')) configFile = arg.slice('--config='.length)
  }
  if (!configFile) throw new Error('The service has no config filename')
  configFile = path.resolve(cwd, configFile)
  const bootstrap = pathToFileURL(path.join(release, 'dist/backend/bootstrap') + path.sep).href
  const standardEntry = args.some(arg => path.basename(arg) === 'start-standard.mjs')
  const agentEntry = args.some(arg => path.basename(arg) === 'start-agent.mjs')
  const { NODE_OPTIONS: _options, NODE_USE_ENV_PROXY: _proxy, ...env } = environment
  const config = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { existsSync } from 'node:fs'
    const [bootstrap, file, standardEntry, agentEntry] = process.argv.slice(1)
    const module = new URL('standaloneStandardHost.js', bootstrap)
    const { readStandardConfig, isStandardStartup, standardReadinessPath } =
      existsSync(module) ? await import(module) : {}
    const env = process.env
    const portable = !!readStandardConfig && (standardEntry === '1' || agentEntry === '1' &&
      (env.DATABASE_URL || env.SQL_DSN || env.SHILOH_STANDARD_SQL === '1' || isStandardStartup?.(file)))
    const { readStandaloneAgentConfig } = portable ? {} : await import(new URL('standaloneAgentConfig.js', bootstrap))
    const { dataDir, usesChannelRuntime, hostMode, console: { enabled, host, port, tokenEnv } } =
      (portable ? readStandardConfig : readStandaloneAgentConfig)(file, env)
    const standard = portable || !!readStandardConfig && !usesChannelRuntime &&
      (hostMode === 'standard' || env.DATABASE_URL?.trim() || env.SQL_DSN?.trim() || env.SHILOH_WORKFLOW_DEVICES_CONFIG)
    process.stdout.write(JSON.stringify({ dataDir, enabled, host, port, tokenEnv, standard: Boolean(standard), standardReadinessPath }))
  `, bootstrap, configFile, standardEntry ? '1' : '0', agentEntry ? '1' : '0'], {
    cwd: existsSync(cwd) ? cwd : undefined, env, encoding: 'utf8', timeout: 5000,
    ...(process.getuid?.() === 0 ? { uid, gid } : {}),
  })
  if (config.status !== 0) throw new Error('Could not read the service configuration as its user')
  return { ...JSON.parse(config.stdout), configFile }
}

export async function probeHubReadiness(config, environment, pid, releaseId, routes) {
  const { enabled, host, port, tokenEnv, standard, standardReadinessPath } = config
  if (!enabled) return 'Hub health probes require an enabled console.'
  const address = host === '::1' || host === '::' ? '[::1]' : '127.0.0.1'
  const get = (route, headers) => fetch(`http://${address}:${port}${route}`, {
    headers, redirect: 'error', signal: AbortSignal.timeout(3000),
  })
  if (standardReadinessPath && standard) {
    const response = await get(standardReadinessPath)
    if (!response.ok) return `GET ${standardReadinessPath} returned HTTP ${response.status}.`
    const result = await response.json()
    if (result.ready !== true || result.pid !== Number(pid) || result.hostMode !== undefined && result.hostMode !== 'standard') return 'The expected standard host is not ready.'
    return
  }
  if (standard) {
    // Older standard hosts already guarded this public response with host authority.
    const response = await get('/api/auth/state')
    if (!response.ok) return `GET /api/auth/state returned HTTP ${response.status}.`
    const state = await response.json()
    if (typeof state.hasUser !== 'boolean' || typeof state.tokenWorks !== 'boolean') return 'The legacy standard console did not report its auth state.'
    return
  }
  const token = environment[tokenEnv]
  if (!token) return 'Legacy device host health probes require a configured console.tokenEnv.'
  const responses = await Promise.all(routes.map(route => get(route, { 'X-Console-Token': token })))
  for (let i = 0; i < responses.length; i++) {
    if (!responses[i].ok) return `GET ${routes[i]} returned HTTP ${responses[i].status}.`
  }
  const [devices, ota] = await Promise.all(responses.map(response => response.json()))
  if (devices.available !== true || !Array.isArray(devices.devices)) return 'The live device gateway is unavailable.'
  if (ota.available !== true || releaseId && ota.release?.releaseId !== releaseId) return 'The deployed node OTA release is unavailable.'
}

// The SSH health check emits fixed diagnostics and reads credentials only from the service process.
async function verifyRunningHub() {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const [, , pid, release, codingDir, releaseId, ...routes] = process.argv
  const service = await readServiceProcess(pid)
  const { cwd, environment } = service
  if (fs.realpathSync(cwd) !== fs.realpathSync(release)) return 'The service working directory is outside the deployed release.'
  const codingRoot = environment.SHILOH_AGENT_CODING_SOURCES
  if (releaseId && (!codingRoot || fs.realpathSync(path.resolve(cwd, codingRoot)) !== fs.realpathSync(codingDir))) {
    return 'The service did not load the deployed coding-sources path.'
  }
  return probeHubReadiness(await readServiceConfig(service), environment, pid, releaseId, routes)
}

export function renderSqliteHotBackupScript() {
  return String.raw`import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

${readServiceProcess.toString()}
${readServiceConfig.toString()}
${readInactiveService.toString()}

const dated = /^[0-9]{8}T[0-9]{6}Z$/u

async function existingFile(file) {
  try {
    if (!(await stat(file)).isFile()) throw new Error('Expected a regular SQLite file: ' + file)
    return await realpath(file)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function withDatabase(file, operation) {
  const database = new DatabaseSync(file, { readOnly: true })
  try {
    database.exec('PRAGMA busy_timeout = 10000')
    return operation(database)
  } finally { database.close() }
}

function schema(file, verify = false) {
  return withDatabase(file, database => {
    if (verify && database.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
      throw new Error('Invalid SQLite backup: ' + file)
    }
    const objects = database.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all()
      .filter(object => object.name !== 'sqlite_sequence' && !object.name.startsWith('sqlite_stat'))
    const ledger = objects.some(object => object.name === 'shiloh_schema_versions')
      ? database.prepare('SELECT schema_no,digest_hex FROM shiloh_schema_versions ORDER BY schema_no').all() : []
    const legacy = objects.some(object => object.name === 'schema_migrations')
      ? database.prepare('SELECT version,name FROM schema_migrations ORDER BY version').all() : []
    const version = database.prepare('PRAGMA user_version').get().user_version
    return createHash('sha256').update(JSON.stringify({ objects, ledger, legacy, version })).digest('hex')
  })
}

function sqliteLocation(url, cwd) {
  if (!url.startsWith('sqlite:')) return
  const file = url.slice(7).replace(/^\/\/\/(?=[A-Za-z]:)/u, '').replace(/^\/\//u, '')
  if (!file || file === ':memory:') throw new Error('Deployment requires a file-backed SQLite database')
  return path.resolve(cwd, file)
}

async function backup(backupBase, timestamp, pid, unit, release) {
  if (!backupBase || !dated.test(timestamp ?? '')) throw new Error('Invalid backup arguments')
  backupBase = path.resolve(backupBase)
  const service = pid ? await readServiceProcess(pid) : unit ? await readInactiveService(unit) : undefined
  const settings = service ? await readServiceConfig(service, pid ? service.cwd : release) : undefined
  const cwd = service?.cwd ?? process.cwd()
  const env = service?.environment ?? process.env
  const dataDir = settings?.dataDir ?? backupBase
  const primary = env.DATABASE_URL?.trim(), alias = env.SQL_DSN?.trim()
  if (primary && alias && primary !== alias) throw new Error('Conflicting DATABASE_URL and SQL_DSN')
  const mainUrl = primary || alias
  const logUrl = env.LOG_DATABASE_URL === mainUrl ? undefined : env.LOG_DATABASE_URL
  const platformFile = mainUrl ? sqliteLocation(mainUrl, cwd) : path.join(dataDir, 'shiloh-platform.sqlite')
  const logFile = logUrl ? sqliteLocation(logUrl, cwd) : path.join(dataDir, 'shiloh-log.sqlite')
  const externalSql = Boolean(mainUrl && !platformFile || logUrl && !logFile)
  const defaultDirs = [backupBase, path.join(backupBase, 'production'), path.join(path.dirname(backupBase), 'config')]
  const candidates = new Map([
    ['shiloh-platform.sqlite', { files: settings || mainUrl ? [platformFile] : defaultDirs.map(dir => path.join(dir, 'shiloh-platform.sqlite')), required: settings?.standard || !!mainUrl }],
    ['shiloh-log.sqlite', { files: settings || logUrl ? [logFile] : defaultDirs.map(dir => path.join(dir, 'shiloh-log.sqlite')), required: Boolean(logUrl) }],
    ['jarvis-unified.sqlite', { files: settings ? [path.join(dataDir, 'jarvis-unified.sqlite')] : defaultDirs.map(dir => path.join(dir, 'jarvis-unified.sqlite')) }],
    ['agent-config.sqlite', { files: settings ? (settings.configFile.toLowerCase().endsWith('.sqlite') ? [settings.configFile] : []) :
      defaultDirs.map(dir => path.join(dir, 'agent-config.sqlite')), required: Boolean(settings) }],
  ])
  const sources = new Set(), entries = [], absent = []
  for (const [name, candidate] of candidates) {
    const { files, required } = candidate
    let source, configuredPath
    for (const file of files.filter(Boolean)) {
      source = await existingFile(file)
      if (source) {
        configuredPath = file
        break
      }
      absent.push(file)
    }
    // An inactive new service can create its databases at initial startup.
    // Its missing path is still recorded so a failed schema creation holds rollback.
    if (!source && required && pid && files.some(Boolean)) throw new Error('Missing live SQLite database: ' + name)
    if (!source || sources.has(source)) continue
    sources.add(source)
    const { uid, gid, mode } = await stat(source)
    entries.push({ name, source, configuredPath, uid, gid, mode: (mode & 0o777).toString(8).padStart(4, '0') })
  }
  if (!entries.length && (platformFile || logUrl && logFile || settings?.configFile.toLowerCase().endsWith('.sqlite'))) {
    throw new Error('SQLite is configured but no database could be backed up')
  }
  const backupRoot = path.join(backupBase, 'backups')
  const backupDir = path.join(backupRoot, timestamp)
  await mkdir(backupRoot, { recursive: true, mode: 0o700 })
  await chmod(backupRoot, 0o700)
  const temporary = await mkdtemp(path.join(backupRoot, '.deploy-'))
  try {
    for (const entry of entries) {
      const destination = path.join(temporary, entry.name)
      withDatabase(entry.source, database => database.prepare('VACUUM INTO ?').run(destination))
      await chmod(destination, 0o600)
      entry.schema = schema(destination, true)
    }
    await writeFile(path.join(temporary, 'manifest.json'), JSON.stringify({ entries, absent, externalSql }, null, 2) + '\n', { mode: 0o600 })
    await rename(temporary, backupDir)
  } finally { await rm(temporary, { recursive: true, force: true }) }
  const backups = (await readdir(backupRoot, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && dated.test(entry.name) && entry.name !== timestamp)
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a))
  for (const name of backups.slice(9)) await rm(path.join(backupRoot, name), { recursive: true, force: true })
  console.log(backupDir)
}

async function compare(backupDir) {
  const { entries, absent, externalSql } = JSON.parse(await readFile(path.join(backupDir, 'manifest.json'), 'utf8'))
  if (externalSql) throw new Error('Verify the external SQL migration ledger and database backup before restarting the previous release')
  for (const { name, source, configuredPath, schema: prior } of entries) {
    if (await existingFile(configuredPath) !== source || schema(source) !== prior) {
      throw new Error('SQLite schema or location changed after backup: ' + name)
    }
  }
  for (const file of absent) {
    if (await existingFile(file)) throw new Error('A new SQLite database appeared after backup: ' + path.basename(file))
  }
}

const args = process.argv.slice(2)
if (args[0] === '--verify') await compare(args[1])
else await backup(...args)
`
}

export function renderRemoteBackupCommand(dataDir) {
  const directory = dataDir === undefined ? '"$root/data"' : quote(dataDir)
  return `node --input-type=module - ${directory} "$(date -u +%Y%m%dT%H%M%SZ)" <<'NODE'\n${renderSqliteHotBackupScript()}NODE`
}

export const remoteDeploy = String.raw`
set -euo pipefail
umask 022
root=$1
stage=$2
commit=$3
service=$4
release_id=$5
shift 5
routes=("$@")
current="$root/current"
hub="$root/releases/$commit"
coding="$root/coding-sources/$commit"
node="$root/node-release"
dropin_dir="/etc/systemd/system/$service.d"
dropin="$dropin_dir/90-shiloh-coding-sources.conf"
current_link="$root/.$(basename "$stage")-current"
data_dir="$root/data"
hub_stage='' coding_stage='' node_stage='' dropin_stage='' old_current='' backup_dir=''
hub_published=0 coding_published=0 node_published=0 current_changed=0 dropin_changed=0 restart_attempted=0 was_active=0

exchange() {
  # Linux renameat2 swaps existing directories in one operation.
  python3 - "$1" "$2" <<'PYTHON'
import ctypes
import os
import sys

libc = ctypes.CDLL(None, use_errno=True)
rename = libc.renameat2
rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
if rename(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2) != 0:
    error = ctypes.get_errno()
    raise OSError(error, os.strerror(error))
PYTHON
}

publish() {
  if [[ -e "$2" || -L "$2" ]]; then exchange "$1" "$2"
  else mv -T -- "$1" "$2"
  fi
}

restore() {
  if [[ -e "$1" || -L "$1" ]]; then exchange "$1" "$2"
  else mv -T -- "$2" "$1"
  fi
}

set_current() {
  ln -sfn -- "$1" "$current_link" && mv -Tf -- "$current_link" "$current"
}

backup_databases() {
  local timestamp pid=$1 release=$2
  timestamp=$(date -u +%Y%m%dT%H%M%SZ)
  env -u NODE_OPTIONS node --input-type=module - "$data_dir" "$timestamp" "$pid" "$service" "$release" <<'NODE'
${renderSqliteHotBackupScript()}NODE
}

verify_backup_schema() {
  env -u NODE_OPTIONS node --input-type=module - --verify "$backup_dir" <<'NODE'
${renderSqliteHotBackupScript()}NODE
}

prune_release_roots() {
  local directory=$1 active=$2 previous=$3
  [[ -d "$directory" ]] || return 0
  mapfile -t entries < <(find "$directory" -mindepth 1 -maxdepth 1 -type d ! -name '.deploy.*' -printf '%T@ %p\n' | sort -nr)
  local kept=0 item candidate
  for item in "${'${entries[@]}'}"; do
    candidate=${'${item#* }'}
    if [[ "$candidate" == "$active" || "$candidate" == "$previous" ]]; then continue; fi
    if (( kept < 5 )); then kept=$((kept + 1)); continue; fi
    rm -rf -- "$candidate"
  done
}

reuse_dependencies() {
  local from=$1 to=$2 mode=$3 workspace relative
  [[ -f "$from/node_modules/.shiloh-$mode" ]] &&
    cmp -s "$from/package-lock.json" "$to/package-lock.json" || return 1
  cp -al -- "$from/node_modules" "$to/node_modules" || return 1
  for workspace in "$from"/{packages/*,apps/server,plugins/*,clients/*}; do
    [[ -d "$workspace/node_modules" ]] || continue
    relative=${'${workspace#"$from"/}'}
    cp -al -- "$workspace/node_modules" "$to/$relative/node_modules" || return 1
  done
}

install_dependencies() {
  local from=$1 to=$2 mode=$3 flag=$4
  if ! reuse_dependencies "$from" "$to" "$mode"; then
    (cd "$to" && PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true npm ci "$flag" --no-audit --no-fund </dev/null)
    touch "$to/node_modules/.shiloh-$mode"
  fi
}

health_check() {
  local release=$1 expected_release_id=$2
  local deadline=$((SECONDS + 60))
  health='The service did not become active.'
  while (( SECONDS < deadline )); do
    if systemctl is-active --quiet "$service"; then
      pid=$(systemctl show "$service" -p MainPID --value)
      invocation=$(systemctl show "$service" -p InvocationID --value)
      if [[ "$pid" =~ ^[1-9][0-9]*$ && "$invocation" =~ ^[a-f0-9]{32}$ ]]; then
        if health=$(env -u NODE_OPTIONS -u NODE_USE_ENV_PROXY node --input-type=module - "$pid" "$release" "$root/coding-sources" "$expected_release_id" "${'${routes[@]}'}" <<'NODE'
${readServiceProcess.toString()}
${readServiceConfig.toString()}
${probeHubReadiness.toString()}
(${verifyRunningHub.toString()})().then(issue => {
  if (issue) { console.log(issue); process.exitCode = 1 }
}).catch(() => {
  console.log('The loopback readiness probe failed.')
  process.exitCode = 1
})
NODE
        ); then return 0; fi
      fi
    fi
    sleep 1
  done
  return 1
}

finish() {
  status=$?
  trap - EXIT
  set +e
  rollback_failed=0 rollback_held=0
  if (( status != 0 )); then
    if (( restart_attempted )); then
      if ! systemctl stop "$service"; then rollback_failed=1
      elif ! verify_backup_schema; then rollback_held=1
      fi
    fi
    if (( ! rollback_failed )); then
      if (( current_changed )); then
        if [[ -n "$old_current" ]]; then set_current "$old_current" || rollback_failed=1
        else rm -f -- "$current" || rollback_failed=1
        fi
      fi
      if (( node_published )); then restore "$node_stage" "$node" || rollback_failed=1; fi
      if (( coding_published )); then restore "$coding_stage" "$coding" || rollback_failed=1; fi
      if (( hub_published )); then restore "$hub_stage" "$hub" || rollback_failed=1; fi
      if (( dropin_changed )); then
        if [[ -f "$stage/previous-dropin" ]]; then
          cp -p -- "$stage/previous-dropin" "$dropin_stage" && mv -Tf -- "$dropin_stage" "$dropin" || rollback_failed=1
        else rm -f -- "$dropin" || rollback_failed=1
        fi
        systemctl daemon-reload || rollback_failed=1
      fi
    fi
    if (( restart_attempted )); then
      if (( rollback_held )); then
        echo "Automatic rollback will leave $service stopped. The database schema changed or could not be verified." >&2
        echo "Preserve the current databases and their SQLite sidecars. Use $backup_dir/manifest.json to identify the pre-deployment snapshots and original paths." >&2
        echo 'To run the previous release, verify SQL schema compatibility or restore the matching backup offline with the original ownership and permissions. Start the service after verifying the restored databases.' >&2
        echo "To keep the upgraded databases, repair and redeploy the new release before starting $service." >&2
      elif (( rollback_failed == 0 && was_active )); then
        if systemctl restart "$service" && health_check "${'${old_current:-$hub}'}" ''; then
          echo 'Deployment rollback recovery succeeded.' >&2
        else
          echo 'Deployment rollback recovery failed health checks.' >&2
          rollback_failed=1
        fi
      elif (( rollback_failed == 0 )); then
        echo 'Deployment rollback recovery stopped the previously inactive service.' >&2
      fi
    fi
  fi
  if (( rollback_failed )); then
    echo "Deployment rollback failed. Staging retained under $stage and the release roots." >&2
  elif (( rollback_held )); then
    echo "Deployment rollback is paused. Staging retained under $stage and the release roots." >&2
  else
    for directory in "$hub_stage" "$coding_stage" "$node_stage" "$stage"; do
      if [[ -n "$directory" ]]; then rm -rf -- "$directory" || status=1; fi
    done
  fi
  if [[ -n "$dropin_stage" ]]; then rm -f -- "$dropin_stage"; fi
  rm -f -- "$current_link"
  exit "$status"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

exec 9>"$root/staging/.deploy.lock"
flock -n 9 || { echo 'Another deployment holds the release lock.' >&2; exit 1; }
if [[ -e "$current" && ! -L "$current" ]]; then echo 'current must be a symlink.' >&2; exit 1; fi
if [[ -L "$current" ]]; then old_current=$(readlink -- "$current"); fi
mkdir -p -- "$root/releases" "$root/coding-sources"
hub_stage=$(mktemp -d "$root/releases/.deploy.XXXXXXXX")
coding_stage=$(mktemp -d "$root/coding-sources/.deploy.XXXXXXXX")
node_stage=$(mktemp -d "$root/.node-release.XXXXXXXX")
tar -xzf "$stage/hub.tar.gz" -C "$hub_stage" --no-same-owner
tar -xzf "$stage/coding-sources.tar.gz" -C "$coding_stage" --no-same-owner
tar -xzf "$stage/shiloh-node.tar.gz" -C "$node_stage" --no-same-owner
chmod 755 "$hub_stage" "$coding_stage" "$node_stage"
node "$hub_stage/scripts/release.mjs" verify "$hub_stage"
printf '%s\n' "$commit" > "$coding_stage/source-commit"

# The coding snapshot keeps its locked compiler and types independently of the running Hub.
for manifest in "$hub_stage"/{packages/*,apps/server,plugins/*,clients/*}/package.json; do
  [[ -f "$manifest" ]] || continue
  relative=${'${manifest#"$hub_stage"/}'}
  if [[ ! -f "$coding_stage/$relative" ]]; then
    mkdir -p -- "$(dirname "$coding_stage/$relative")"
    cp -- "$manifest" "$coding_stage/$relative"
  fi
done
old_commit=$(basename -- "${'${old_current:-$hub}'}")
install_dependencies "$current" "$hub_stage" production --omit=dev
install_dependencies "$root/coding-sources/$old_commit" "$coding_stage" coding --include=dev
if [[ -f "$hub_stage/scripts/start-sandboxed-chromium.mjs" ]]; then chmod 755 "$hub_stage/scripts/start-sandboxed-chromium.mjs"; fi
ln -s -- "$node" "$hub_stage/node-release"

backup_pid='' backup_release="$hub_stage"
if [[ -d "$current" ]]; then backup_release="$current"; fi
if systemctl is-active --quiet "$service"; then
  was_active=1
  backup_pid=$(systemctl show "$service" -p MainPID --value)
  [[ "$backup_pid" =~ ^[1-9][0-9]*$ ]] || { echo 'The active service has no readable MainPID.' >&2; exit 1; }
fi
backup_dir=$(backup_databases "$backup_pid" "$backup_release")
if (( was_active )) && [[ "$(systemctl show "$service" -p MainPID --value)" != "$backup_pid" ]]; then
  echo 'The service restarted during the hot backup. Retry deployment against the new invocation.' >&2
  exit 1
fi
echo "Pre-deployment database recovery manifest saved under $backup_dir."

mkdir -p -- "$dropin_dir"
dropin_stage=$(mktemp "$dropin_dir/.deploy.XXXXXXXX")
printf '[Service]\nEnvironment=SHILOH_AGENT_CODING_SOURCES=%s/coding-sources\n' "$root" > "$dropin_stage"
if ! cmp -s "$dropin" "$dropin_stage"; then
  if [[ -f "$dropin" ]]; then cp -p -- "$dropin" "$stage/previous-dropin"; fi
  chmod 644 "$dropin_stage"
  mv -Tf -- "$dropin_stage" "$dropin"
  dropin_changed=1
  systemctl daemon-reload
fi

publish "$hub_stage" "$hub"
hub_published=1
publish "$coding_stage" "$coding"
coding_published=1
publish "$node_stage" "$node"
node_published=1
set_current "$hub"
current_changed=1
restart_attempted=1
systemctl restart "$service"

if ! health_check "$hub" "$release_id"; then
  echo "$health" >&2
  exit 1
fi
logs=$(journalctl --quiet --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$invocation")
if [[ "$logs" == *coding_snapshot_unavailable* ]]; then
  echo 'The new service reported coding_snapshot_unavailable.' >&2
  exit 1
fi
if ! systemctl is-active --quiet "$service" || [[ "$(systemctl show "$service" -p InvocationID --value)" != "$invocation" ]]; then
  echo 'The service restarted during verification.' >&2
  exit 1
fi
prune_release_roots "$root/releases" "$hub" "${'${old_current:-$hub}'}"
prune_release_roots "$root/coding-sources" "$root/coding-sources/$commit" "$root/coding-sources/$old_commit"
echo "Verified $service and live Hub APIs for $commit."
exit 0
`

async function deploy(options, plan, releaseId) {
  const { options: ssh, env } = await sshOptions(plan.local.temporary)
  const command = (...args) => args.map(quote).join(' ')
  const remote = (...args) => run('ssh', [...ssh, options.sshHost, command(...args)], { env })
  await remote('mkdir', '-p', '--', path.posix.dirname(plan.remote.staging))
  await remote('mkdir', '-m', '700', '--', plan.remote.staging)
  try {
    await run('scp', [...ssh, ...Object.values(plan.local.archives), `${plan.host}:${plan.remote.staging}/`], { env })
  } catch (error) {
    await remote('rm', '-rf', '--', plan.remote.staging).catch(() => {})
    throw error
  }
  await run('ssh', [...ssh, options.sshHost,
    command('bash', '-s', '--', plan.remoteRoot, plan.remote.staging, plan.commit, plan.service, releaseId, ...verifyPaths)],
  { env, input: remoteDeploy })
}

const localEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'SHILOH_DEPLOY_SSH_PASS'))

async function main(args) {
  const options = readOptions(args)
  if (options.help) { process.stdout.write(usage); return }
  if (!options.dryRun && !options.skipPack &&
      (await run('git', ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'], { capture: true })).trim()) {
    throw new Error('Deployment requires a clean checkout. Commit the changes or use --skip-pack with matching artifacts.')
  }
  const commit = options.dryRun ? await readCheckoutCommit() :
    (await run('git', ['rev-parse', '--verify', 'HEAD'], { capture: true })).trim()
  if (!commitPattern.test(commit)) throw new Error('Could not resolve the full checkout HEAD commit.')
  const plan = buildPlan(options, commit)
  if (options.dryRun) { console.log(JSON.stringify(plan, null, 2)); return }

  await mkdir(plan.local.temporary, { mode: 0o700 })
  try {
    const releaseId = await makeArchives(plan)
    await deploy(options, plan, releaseId)
  } finally {
    await rm(plan.local.temporary, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(root, 'scripts/deploy-production.mjs')) {
  try { await main(process.argv.slice(2)) }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Production deployment failed.')
    process.exitCode = 1
  }
}
