import { posix } from 'node:path'
import { parseArgs } from 'node:util'

const serviceName = 'shiloh-server-ops'
const unitName = `${serviceName}.service`
const environmentFile = `/etc/${serviceName}.env`
const defaultNodeBin = '/usr/bin/node'
const defaultReleaseDir = '/opt/shiloh-agent/current'
const stateDirectory = `/var/lib/${serviceName}`
const defaultStateFile = `${stateDirectory}/credentials.json`

const usage = `Usage
  node scripts/install-local-ops-node.mjs --url <wss://...> --device-id <id> --token-env <ENV_VAR> [options]

Prints the pairing and deployment steps and the ${unitName} unit.

Options
  --render-systemd              Print only the systemd unit
  --url <ws://...|wss://...>     Device WebSocket URL without credentials, query or fragment
  --device-id <id>               Device ID used when pairing in Owner Web Hespera
  --token-env <ENV_VAR>           Variable in ${environmentFile} holding the pairing credential
  --platform <linux_server|nas>  Device platform (default linux_server)
  --allowed-units <u1,u2>        systemd units allowed for journal reads and restarts
  --allowed-containers <c1,c2>   Docker containers allowed for restarts
  --backup-dirs <d1,d2>          Absolute canonical backup directories allowed for inspection
  --node-bin <path>              Absolute Node.js executable path (default ${defaultNodeBin})
  --release-dir <path>           Absolute path to a built release (default ${defaultReleaseDir})
  --state-file <path>            Absolute credential file path (default ${defaultStateFile})
  --install-root <path>          Writable OTA root with a current release link
  --help                         Show usage
`

const endpointPattern = /^wss?:\/\/(?:[A-Za-z0-9._-]+|\[[A-Fa-f0-9:.]+\])(?::[0-9]+)?(?:\/[A-Za-z0-9._~:/-]*)?$/u
const deviceIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/u
const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/u
const unitPattern = /^[A-Za-z0-9][A-Za-z0-9@_.-]{0,63}$/u
const containerPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u

function isAbsoluteLinuxPath(value) {
  return /^\/[A-Za-z0-9._/-]*$/u.test(value) && posix.resolve(value) === value
}

const allowlists = {
  'allowed-units': value => unitPattern.test(value) && !value.includes('..'),
  'allowed-containers': value => containerPattern.test(value) && !value.includes('..'),
  'backup-dirs': isAbsoluteLinuxPath,
}

function readOptions(args) {
  const names = ['url', 'device-id', 'token-env', 'platform', 'node-bin', 'release-dir', 'state-file', 'install-root', ...Object.keys(allowlists)]
  const options = Object.fromEntries(names.map(name => [name, { type: 'string' }]))
  options['render-systemd'] = { type: 'boolean' }
  options.help = { type: 'boolean' }

  let parsed
  try { parsed = parseArgs({ args, options, tokens: true }) }
  catch { throw new Error('Invalid installer options. Use --help for usage.') }

  const seen = new Set()
  for (const { name } of parsed.tokens) {
    if (seen.has(name)) throw new Error(`Duplicate --${name}.`)
    seen.add(name)
  }
  return parsed.values
}

function renderSystemd(nodeBin, releaseDir, runnerArgs, { stateFile, passStateFile, writableDirs }) {
  const runner = posix.join(releaseDir, 'scripts/run-server-ops-node.mjs')
  const stateEnvironment = passStateFile ? '' : `Environment=SHILOH_SERVER_OPS_STATE_FILE=${stateFile}\n`
  const readWritePaths = writableDirs.size ? `ReadWritePaths=${[...writableDirs].join(' ')}\n` : ''
  return `[Unit]
Description=Hespera Server Ops Node
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=${serviceName}
Group=${serviceName}
WorkingDirectory=${releaseDir}
EnvironmentFile=${environmentFile}
StateDirectory=${serviceName}
StateDirectoryMode=0700
${stateEnvironment}${readWritePaths}ExecStart=${[nodeBin, runner, ...runnerArgs].join(' ')}
Restart=always
RestartSec=5
TimeoutStopSec=30
UMask=0077
NoNewPrivileges=true
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=read-only
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true

[Install]
WantedBy=multi-user.target
`
}

function main(args) {
  const options = readOptions(args)
  if (options.help) {
    process.stdout.write(usage)
    return
  }

  const {
    url, 'device-id': deviceId, 'token-env': tokenEnv, platform = 'linux_server',
    'node-bin': nodeBin = defaultNodeBin, 'install-root': installRoot,
    'state-file': stateFile = defaultStateFile,
  } = options
  if (!url || !endpointPattern.test(url) || !URL.canParse(url)) throw new Error('Invalid or missing --url.')
  if (!deviceId || !deviceIdPattern.test(deviceId)) throw new Error('Invalid or missing --device-id.')
  if (!tokenEnv || !envNamePattern.test(tokenEnv)) throw new Error('Invalid or missing --token-env.')
  if (platform !== 'linux_server' && platform !== 'nas') throw new Error('Use linux_server or nas for --platform.')
  if (!isAbsoluteLinuxPath(nodeBin)) throw new Error('Use an absolute Linux path for --node-bin.')
  if (installRoot !== undefined && (!isAbsoluteLinuxPath(installRoot) || installRoot === '/')) {
    throw new Error('Use an absolute deployment directory for --install-root.')
  }
  const releaseDir = options['release-dir'] ?? (installRoot ? posix.join(installRoot, 'current') : defaultReleaseDir)
  if (!isAbsoluteLinuxPath(releaseDir)) throw new Error('Use an absolute Linux path for --release-dir.')
  if (!isAbsoluteLinuxPath(stateFile) || posix.dirname(stateFile) === '/') {
    throw new Error('Use an absolute file path in a state directory for --state-file.')
  }

  const writableDirs = new Set()
  if (!stateFile.startsWith(`${stateDirectory}/`)) writableDirs.add(posix.dirname(stateFile))
  if (installRoot) writableDirs.add(installRoot)

  const runnerArgs = ['--url', url, '--device-id', deviceId, '--token-env', tokenEnv, '--platform', platform]
  for (const [flag, isValid] of Object.entries(allowlists)) {
    const value = options[flag]
    if (value === undefined) continue
    if (!value.split(',').every(isValid)) throw new Error(`Invalid --${flag}.`)
    runnerArgs.push(`--${flag}`, value)
  }
  const passStateFile = options['state-file'] !== undefined || installRoot !== undefined
  if (passStateFile) runnerArgs.push('--state-file', stateFile)
  if (installRoot) runnerArgs.push('--install-root', installRoot)

  if (!options['render-systemd']) {
    const writableNote = writableDirs.size ? ` Give the account write access to ${[...writableDirs].join(' and ')}.` : ''
    console.error(`1. Create the Linux system user and group ${serviceName}. Give the account access to the release and the configured operations.${writableNote}
2. Save the rendered unit to /etc/systemd/system/${unitName}.
3. In Owner Web Hespera, pair device ${deviceId} with platform ${platform}.
4. Set ${tokenEnv}=<pairing code> in ${environmentFile} (root-owned, mode 0600).
5. Run the following commands.
   sudo systemctl daemon-reload
   sudo systemctl enable --now ${unitName}

The runner saves the rotated session credential to ${stateFile} for subsequent starts.`)
  }
  process.stdout.write(renderSystemd(nodeBin, releaseDir, runnerArgs, { stateFile, passStateFile, writableDirs }))
}

try { main(process.argv.slice(2)) }
catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
