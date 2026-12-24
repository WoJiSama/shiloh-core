import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'

const usage = `Usage
  node scripts/run-server-ops-node.mjs --url <wss://...> --device-id <id> [options]

Options
  --name <name>                  Device name (defaults to the device ID)
  --platform <linux_server|nas>  Device platform (defaults to linux_server)
  --token-env <ENV_VAR>          Variable holding the initial pairing credential
  --state-file <path>            Load and save the rotated session credential
  --install-root <dir>           Enable OTA updates under this installation root
  --version <ver>                Advertised version (defaults to the package version)
  --no-reconnect                 Disable automatic reconnection
  --allowed-units <u1,u2>        systemd units allowed for journal reads and restarts
  --allowed-containers <c1,c2>   Docker containers allowed for restarts
  --backup-dirs <d1,d2>          Canonical backup directories allowed for inspection
  --help                         Show usage
`

const splitList = value => value?.split(',').map(item => item.trim()).filter(Boolean) ?? []

function fail(message) {
  console.error(message)
  process.exitCode = 1
}

async function reportPendingOta(node, installRoot, version) {
  if (!installRoot) return
  const pendingPath = path.join(installRoot, '.pending-ota.json')
  let pending
  try { pending = JSON.parse(await readFile(pendingPath, 'utf8')) }
  catch (error) {
    if (error?.code === 'ENOENT') return
    return
  }
  if (!pending || typeof pending !== 'object' || typeof pending.updateId !== 'string' || !pending.updateId) return
  const reported = await node.reportUpdateStatus({
    updateId: pending.updateId,
    phase: 'succeeded',
    version: typeof pending.targetVersion === 'string' ? pending.targetVersion : version,
    ts: Date.now(),
  })
  if (reported) await rm(pendingPath, { force: true })
}

async function main(args) {
  let parsed
  try {
    const options = Object.fromEntries(
      ['url', 'device-id', 'name', 'platform', 'token-env', 'state-file', 'install-root', 'version',
        'allowed-units', 'allowed-containers', 'backup-dirs']
        .map(flag => [flag, { type: 'string' }]),
    )
    options['no-reconnect'] = { type: 'boolean' }
    parsed = parseArgs({ args, options })
  } catch {
    return fail('Invalid Server Ops options. Use --help for usage.')
  }

  const { values } = parsed
  const {
    url, 'device-id': deviceId, name = deviceId, platform = 'linux_server', 'token-env': tokenEnv,
    'state-file': stateFile = process.env.SHILOH_SERVER_OPS_STATE_FILE,
    'install-root': installRoot, version, 'no-reconnect': noReconnect,
  } = values
  if (!url || !deviceId || !name?.trim()) return fail('Provide --url and --device-id.')
  if (tokenEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokenEnv)) {
    return fail('Provide an environment variable name for --token-env.')
  }
  if (platform !== 'linux_server' && platform !== 'nas') return fail('Use linux_server or nas for --platform.')
  if (stateFile === '' || installRoot === '' || version === '') return fail('Provide a value for --state-file, --install-root, or --version.')

  const {
    createServerOpsNode, createServerOpsWsConnector, createDeviceAutoUpdater, deriveHubHttpBaseUrl,
    loadDeviceCredential, saveDeviceCredential,
  } = await import('../dist/backend/modules/devices/infrastructure/serverOpsNode.js')
  const hubBaseUrl = deriveHubHttpBaseUrl(url)
  const credential = stateFile ? await loadDeviceCredential(stateFile, deviceId) : null
  const token = credential?.sessionToken ?? (tokenEnv && process.env[tokenEnv])
  if (!token?.trim()) return fail('Provide a pairing credential through --token-env or a saved credential through --state-file.')
  const currentVersion = version ?? JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version

  let credentialWrite = Promise.resolve()
  const updater = installRoot ? createDeviceAutoUpdater({
    installRoot,
    hubBaseUrl,
    currentVersion,
    async onStatus(status) { await node.reportUpdateStatus(status) },
    async onRestartRequested() {
      await credentialWrite
      node.disconnect('node_update')
    },
  }) : undefined
  const node = createServerOpsNode({
    deviceId,
    name,
    platform,
    agentId: 'shiloh',
    version: currentVersion,
    token,
    autoReconnect: { enabled: !noReconnect, initialDelayMs: 2_000, maxDelayMs: 30_000 },
    onSessionTokenRotated: stateFile ? sessionToken => {
      credentialWrite = saveDeviceCredential(stateFile, { deviceId, sessionToken })
      return credentialWrite.catch(() => console.error('Could not save the Server Ops device credential.'))
    } : undefined,
    onUpdateCommand: updater ? async frame => { await updater.applyUpdate(frame) } : undefined,
    allowlist: {
      allowedUnits: splitList(values['allowed-units']),
      allowedContainers: splitList(values['allowed-containers']),
      allowedBackupDirs: splitList(values['backup-dirs']),
    },
    connectTransport: createServerOpsWsConnector(url),
  })
  const shutdown = () => node.disconnect('node_shutdown')
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  if (await node.connect()) {
    await reportPendingOta(node, installRoot, currentVersion)
    console.log('Server Ops node connected.')
  }
  else if (noReconnect) fail('Server Ops node could not connect or authenticate.')
  else console.warn('The initial Server Ops connection failed. Reconnection is enabled.')
}

const args = process.argv.slice(2)
if (args.includes('--help')) console.log(usage)
else {
  try { await main(args) }
  catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') fail('Server Ops build output is missing. Run npm run backend:build.')
    else fail('Server Ops node could not start.')
  }
}
