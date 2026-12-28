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
Health checks use the running service's configured console.tokenEnv on loopback.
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
      'Zero coding_snapshot_unavailable in the new service invocation', ...verifyPaths.map(route => `GET ${route}`),
      'Latest node OTA release is available and matches the deployed artifact'],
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

// This function runs on the deploy host via SSH and only emits fixed diagnostics.
async function verifyRunningHub() {
  const [{ spawnSync }, fs, path, { pathToFileURL }] = await Promise.all([
    import('node:child_process'), import('node:fs'), import('node:path'), import('node:url'),
  ])
  const [, , pid, release, codingDir, releaseId, ...routes] = process.argv
  const serviceProc = `/proc/${pid}`
  const cwd = fs.readlinkSync(`${serviceProc}/cwd`)
  const args = fs.readFileSync(`${serviceProc}/cmdline`, 'utf8').split('\0').filter(Boolean)
  if (fs.realpathSync(cwd) !== fs.realpathSync(release)) return 'The service working directory is outside the deployed release.'
  const environment = Object.fromEntries(fs.readFileSync(`${serviceProc}/environ`, 'utf8').split('\0').filter(Boolean).map(pair => {
    const end = pair.indexOf('=')
    return [pair.slice(0, end), pair.slice(end + 1)]
  }))
  const codingRoot = environment.SHILOH_AGENT_CODING_SOURCES
  if (!codingRoot || fs.realpathSync(path.resolve(cwd, codingRoot)) !== fs.realpathSync(codingDir)) {
    return 'The service did not load the deployed coding-sources path.'
  }
  const configIndex = args.indexOf('--config')
  const configFile = configIndex < 0
    ? args.find(arg => arg.startsWith('--config='))?.slice('--config='.length) ?? 'config/agent-config.sqlite'
    : args[configIndex + 1]
  const { uid, gid } = fs.statSync(serviceProc)
  const configModule = pathToFileURL(path.join(release, 'dist/backend/bootstrap/standaloneAgentConfig.js')).href
  const config = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { readStandaloneAgentConfig } = await import(process.argv[1])
    const { console: { enabled, host, port, tokenEnv } } = readStandaloneAgentConfig(process.argv[2], process.env)
    process.stdout.write(JSON.stringify({ enabled, host, port, tokenEnv }))
  `, configModule, configFile], {
    cwd, env: environment, encoding: 'utf8', timeout: 5000,
    ...(process.getuid() === 0 ? { uid, gid } : {}),
  })
  if (config.status !== 0) return 'Could not read the running Hub console configuration.'
  const { enabled, host, port, tokenEnv } = JSON.parse(config.stdout)
  const token = environment[tokenEnv]
  if (!enabled || !token) return 'Hub health probes require an enabled console with a configured tokenEnv.'
  const address = host === '::1' || host === '::' ? '[::1]' : '127.0.0.1'
  const responses = await Promise.all(routes.map(route => fetch(`http://${address}:${port}${route}`, {
    headers: { 'X-Console-Token': token }, redirect: 'error', signal: AbortSignal.timeout(3000),
  })))
  for (let i = 0; i < responses.length; i++) {
    if (!responses[i].ok) return `GET ${routes[i]} returned HTTP ${responses[i].status}.`
  }
  const [devices, ota] = await Promise.all(responses.map(response => response.json()))
  if (devices.available !== true || !Array.isArray(devices.devices)) return 'The live device gateway is unavailable.'
  if (ota.available !== true || releaseId && ota.release?.releaseId !== releaseId) return 'The deployed node OTA release is unavailable.'
}

export function renderSqliteHotBackupScript() {
  return String.raw`import { chmod, mkdir, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const [dataDir, timestamp] = process.argv.slice(2)
if (!dataDir || !timestamp || !/^[0-9TZ]+$/u.test(timestamp)) throw new Error('Invalid backup arguments')
const backupRoot = path.join(dataDir, 'backups')
const backupDir = path.join(backupRoot, timestamp)
await mkdir(backupDir, { recursive: true, mode: 0o700 })
await chmod(backupRoot, 0o700)
const searchDirs = [dataDir, path.join(dataDir, 'production'), path.join(path.dirname(dataDir), 'config')]
let backedUp = 0
for (const name of ['jarvis-unified.sqlite', 'agent-config.sqlite']) {
  let source = ''
  for (const dir of searchDirs) {
    const candidate = path.join(dir, name)
    try { if ((await stat(candidate)).isFile()) { source = candidate; break } }
    catch (error) { if (error?.code !== 'ENOENT') throw error }
  }
  if (!source) continue
  const destination = path.join(backupDir, name)
  const database = new DatabaseSync(source)
  try {
    database.exec("VACUUM INTO '" + destination.replaceAll("'", "''") + "'")
  } finally { database.close() }
  await chmod(destination, 0o600)
  backedUp += 1
}
if (backedUp === 0) await rm(backupDir, { recursive: true, force: true })
const entries = (await readdir(backupRoot, { withFileTypes: true }))
  .filter(entry => entry.isDirectory())
  .map(entry => entry.name)
  .sort((a, b) => b.localeCompare(a))
for (const name of entries.slice(10)) await rm(path.join(backupRoot, name), { recursive: true, force: true })
`
}

export function renderRemoteBackupCommand(dataDir = '$root/data') {
  return `node --input-type=module - "${dataDir}" "$(date -u +%Y%m%dT%H%M%SZ)" <<'NODE'\n${renderSqliteHotBackupScript()}NODE`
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
hub_stage='' coding_stage='' node_stage='' dropin_stage='' old_current=''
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
  local timestamp
  timestamp=$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p -- "$data_dir/backups"
  chmod 700 -- "$data_dir/backups"
  node --input-type=module - "$data_dir" "$timestamp" <<'NODE'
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
(${verifyRunningHub.toString()})().then(issue => {
  if (issue) { console.log(issue); process.exitCode = 1 }
}).catch(() => {
  console.log('The authenticated loopback health probe failed.')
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
  rollback_failed=0
  if (( status != 0 )); then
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
    if (( restart_attempted )); then
      if (( was_active )); then systemctl restart "$service" || rollback_failed=1
      else systemctl stop "$service" || rollback_failed=1
      fi
      if (( rollback_failed == 0 && was_active )); then
        if health_check "${'${old_current:-$hub}'}" ''; then
          echo 'Deployment rollback recovery succeeded.' >&2
        else
          echo 'Deployment rollback recovery failed health checks.' >&2
          rollback_failed=1
        fi
      elif (( was_active == 0 )); then
        echo 'Deployment rollback recovery stopped the previously inactive service.' >&2
      else
        echo 'Deployment rollback recovery could not restart the service.' >&2
      fi
    fi
  fi
  if (( rollback_failed )); then
    echo "Deployment rollback failed. Staging retained under $stage and the release roots." >&2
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

reused_dependencies=0
if [[ -f "$current/node_modules/typescript/bin/tsc" && -f "$current/node_modules/@types/node/package.json" &&
      -f "$current/node_modules/@types/ws/package.json" ]] &&
   cmp -s "$current/package-lock.json" "$hub_stage/package-lock.json" &&
   node -e 'const lock = require(process.argv[1]); process.exit(Object.keys(lock.packages || {}).some(name => !name.startsWith("node_modules/") && name.includes("/node_modules/")) ? 1 : 0)' "$hub_stage/package-lock.json"; then
  if cp -al -- "$(realpath "$current/node_modules")" "$hub_stage/node_modules"; then reused_dependencies=1
  else rm -rf -- "$hub_stage/node_modules"
  fi
fi
if (( ! reused_dependencies )); then
  (cd "$hub_stage" && PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true npm ci --include=dev --no-audit --no-fund </dev/null)
fi
if [[ -f "$hub_stage/scripts/start-sandboxed-chromium.mjs" ]]; then chmod 755 "$hub_stage/scripts/start-sandboxed-chromium.mjs"; fi
ln -s -- "$hub/node_modules" "$coding_stage/node_modules"
ln -s -- "$node" "$hub_stage/node-release"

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
if systemctl is-active --quiet "$service"; then was_active=1; fi
restart_attempted=1
backup_databases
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
old_commit=$(basename -- "${'${old_current:-$hub}'}")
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
