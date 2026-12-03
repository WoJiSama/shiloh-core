import { parseArgs } from 'node:util'

const usage = `Usage
  node scripts/run-server-ops-node.mjs --url <wss://...> --device-id <id> --token-env <ENV_VAR> [options]

Options
  --name <name>                  Device name (defaults to the device ID)
  --platform <linux_server|nas>  Device platform (defaults to linux_server)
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

async function main(args) {
  let parsed
  try {
    const options = Object.fromEntries(
      ['url', 'device-id', 'name', 'platform', 'token-env', 'allowed-units', 'allowed-containers', 'backup-dirs']
        .map(flag => [flag, { type: 'string' }]),
    )
    parsed = parseArgs({ args, options })
  } catch {
    return fail('Invalid Server Ops options. Use --help for usage.')
  }

  const { values } = parsed
  const { url, 'device-id': deviceId, name = deviceId, platform = 'linux_server', 'token-env': tokenEnv } = values
  if (!url || !deviceId || !name?.trim() || !tokenEnv || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokenEnv)) {
    return fail('Provide --url, --device-id, and an environment variable name for --token-env.')
  }
  if (platform !== 'linux_server' && platform !== 'nas') return fail('Use linux_server or nas for --platform.')

  const token = process.env[tokenEnv]
  if (!token?.trim()) return fail('The pairing or session token environment variable is empty.')

  const [{ createServerOpsNode }, { createWsDeviceClientTransport }] = await Promise.all([
    import('../dist/backend/modules/devices/infrastructure/serverOpsNode.js'),
    import('../dist/backend/modules/devices/infrastructure/wsDeviceTransport.js'),
  ])
  const node = createServerOpsNode({
    deviceId,
    name,
    platform,
    agentId: 'shiloh',
    token,
    allowlist: {
      allowedUnits: splitList(values['allowed-units']),
      allowedContainers: splitList(values['allowed-containers']),
      allowedBackupDirs: splitList(values['backup-dirs']),
    },
    connectTransport: handlers => createWsDeviceClientTransport({ url, ...handlers }),
  })
  const shutdown = () => node.disconnect('node_shutdown')
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  if (await node.connect()) console.log('Server Ops node connected.')
  else fail('Server Ops node could not connect or authenticate.')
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
