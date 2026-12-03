import { parseArgs } from 'node:util'

const usage = `Usage
  node scripts/run-smarthome-bridge.mjs --url <wss://...> --device-id <id> --token-env <ENV_VAR> --ha-url <https://...> --ha-token-env <ENV_VAR> [options]

Pair the device with platform smart_home before connecting.

Options
  --name <name>                   Device name (defaults to the device ID)
  --allowed-entities <e1,e2>      Entity IDs allowed for service calls
  --security-switches <s1,s2>     Switch entity IDs that require Owner approval
  --help                          Show usage
`

const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/u
const splitList = value => value?.split(',').map(item => item.trim()).filter(Boolean) ?? []

function fail(message) {
  console.error(message)
  process.exitCode = 1
}

async function main(args) {
  let parsed
  try {
    const options = Object.fromEntries(
      ['url', 'device-id', 'token-env', 'ha-url', 'ha-token-env', 'name', 'allowed-entities', 'security-switches']
        .map(flag => [flag, { type: 'string' }]),
    )
    parsed = parseArgs({ args, options })
  } catch {
    return fail('Invalid smart home bridge options. Use --help for usage.')
  }

  const { values } = parsed
  const { url, 'device-id': deviceId, 'token-env': tokenEnv, 'ha-url': haUrl, 'ha-token-env': haTokenEnv, name = deviceId } = values
  if (!url || !deviceId || !name?.trim() || !haUrl) {
    return fail('Provide --url, --device-id, and --ha-url.')
  }
  if (!tokenEnv || !envNamePattern.test(tokenEnv) || !haTokenEnv || !envNamePattern.test(haTokenEnv)) {
    return fail('Provide environment variable names for --token-env and --ha-token-env.')
  }

  const token = process.env[tokenEnv]
  const haToken = process.env[haTokenEnv]
  if (!token?.trim()) return fail('The pairing or session token environment variable is empty.')
  if (!haToken?.trim()) return fail('The Home Assistant token environment variable is empty.')

  const [{ createSmartHomeBridgeNode }, { createHomeAssistantAdapter }, { createWsDeviceClientTransport }] = await Promise.all([
    import('../dist/backend/modules/smarthome/infrastructure/smartHomeBridgeNode.js'),
    import('../dist/backend/modules/smarthome/infrastructure/homeAssistantAdapter.js'),
    import('../dist/backend/modules/devices/infrastructure/wsDeviceTransport.js'),
  ])
  const node = createSmartHomeBridgeNode({
    deviceId,
    name,
    agentId: 'shiloh',
    token,
    adapter: createHomeAssistantAdapter({ baseUrl: haUrl, token: haToken }),
    allowedEntityIds: splitList(values['allowed-entities']),
    securitySwitchEntityIds: splitList(values['security-switches']),
    connectTransport: handlers => createWsDeviceClientTransport({ url, ...handlers }),
  })
  const shutdown = () => node.disconnect('node_shutdown')
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  if (await node.connect()) console.log('Smart home bridge connected.')
  else fail('Smart home bridge could not connect or authenticate.')
}

const args = process.argv.slice(2)
if (args.includes('--help')) console.log(usage)
else {
  try { await main(args) }
  catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') fail('Smart home bridge build output is missing. Run npm run backend:build.')
    else fail('Smart home bridge could not start.')
  }
}
