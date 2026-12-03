import { parseArgs } from 'node:util'

const usage = `Usage
  node scripts/run-pc-desktop-node.mjs --url <wss://...> --device-id <id> [options]

Options
  --name <name>                   Device name (defaults to the device ID)
  --platform <windows_pc|macos_pc> Device platform (defaults to the host platform)
  --token-env <ENV_VAR>           Variable holding the initial pairing credential
  --state-file <path>             Load and save the rotated session credential
  --allowed-roots <r1,r2>         Directories allowed for file tools
  --allowed-apps <a1,a2>           Applications allowed for launch
  --allow-screen-capture          Enable desktop screen capture
  --help                          Show usage
`

const splitList = value => value?.split(',').map(item => item.trim()).filter(Boolean) ?? []
const hostPlatforms = { win32: 'windows_pc', darwin: 'macos_pc' }

function fail(message) {
  console.error(message)
  process.exitCode = 1
}

async function main(args) {
  let parsed
  try {
    const options = Object.fromEntries(
      ['url', 'device-id', 'name', 'platform', 'token-env', 'state-file', 'allowed-roots', 'allowed-apps']
        .map(flag => [flag, { type: 'string' }]),
    )
    options['allow-screen-capture'] = { type: 'boolean' }
    parsed = parseArgs({ args, options })
  } catch {
    return fail('Invalid PC desktop options. Use --help for usage.')
  }

  const { values } = parsed
  const {
    url, 'device-id': deviceId, name = deviceId, platform = hostPlatforms[process.platform], 'token-env': tokenEnv,
    'state-file': stateFile,
  } = values
  if (!url || !deviceId || !name?.trim()) return fail('Provide --url and --device-id.')
  if (tokenEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokenEnv)) {
    return fail('Provide an environment variable name for --token-env.')
  }
  if (platform !== 'windows_pc' && platform !== 'macos_pc') return fail('Use windows_pc or macos_pc for --platform.')
  if (stateFile === '') return fail('Provide a path for --state-file.')

  const credentialFile = stateFile && await import('../dist/backend/modules/devices/infrastructure/deviceCredentialFile.js')
  const credential = credentialFile ? await credentialFile.loadDeviceCredential(stateFile, deviceId) : null
  const token = credential?.sessionToken ?? (tokenEnv && process.env[tokenEnv])
  if (!token?.trim()) return fail('Provide a pairing credential through --token-env or a saved credential through --state-file.')

  const [{ createPcDesktopNode }, { createWsDeviceClientTransport }] = await Promise.all([
    import('../dist/backend/modules/devices/infrastructure/pcDesktopNode.js'),
    import('../dist/backend/modules/devices/infrastructure/wsDeviceTransport.js'),
  ])
  const node = createPcDesktopNode({
    deviceId,
    name,
    platform,
    token,
    allowlist: {
      allowedRoots: splitList(values['allowed-roots']),
      allowedApps: splitList(values['allowed-apps']),
      allowScreenCapture: values['allow-screen-capture'] === true,
    },
    connectTransport: handlers => createWsDeviceClientTransport({
      url,
      ...handlers,
      onFrame(frame) {
        handlers.onFrame(frame)
        if (credentialFile && frame.type === 'auth_ok' && frame.sessionToken !== token && node.getStatus().connected) {
          void credentialFile.saveDeviceCredential(stateFile, { deviceId, sessionToken: frame.sessionToken })
            .catch(() => console.error('Could not save the PC desktop device credential.'))
        }
      },
    }),
  })
  const shutdown = () => node.disconnect('node_shutdown')
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  if (await node.connect()) console.log('PC desktop node connected.')
  else fail('PC desktop node could not connect or authenticate.')
}

const args = process.argv.slice(2)
if (args.includes('--help')) console.log(usage)
else {
  try { await main(args) }
  catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') fail('PC desktop build output is missing. Run npm run backend:build.')
    else fail('PC desktop node could not start.')
  }
}
