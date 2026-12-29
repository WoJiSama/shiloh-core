import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const usage = `Usage
  node scripts/run-pc-desktop-node.mjs --url <wss://...> --device-id <id> [options]

Options
  --name <name>                   Device name (defaults to the device ID)
  --platform <windows_pc|macos_pc> Device platform (defaults to the host platform)
  --token-env <ENV_VAR>           Variable holding the initial pairing credential
  --state-file <path>             Load and save the rotated session credential
  --state-dir <dir>               Save background job receipts (defaults beside --state-file)
  --install-root <dir>            Enable OTA updates under this installation root
  --version <ver>                 Advertised version (defaults to the package version)
  --reconnect                     Enable automatic reconnection with exponential backoff
  --allowed-roots <r1,r2>         Default directories for searches without a path
  --allowed-apps <a1,a2>          Accepted for compatibility
  --allow-screen-capture          Enable desktop screen capture
  --allow-shell-commands          Accepted for compatibility
  --show-ui-notifications         Show Hub ui_notify frames as desktop notifications
  --companion-port <port>         Enable the loopback companion (0 picks a free port)
  --companion-session-file <path> Save the companion session (defaults beside --state-file)
  --help                          Show usage
`

const splitList = value => value?.split(',').map(item => item.trim()).filter(Boolean) ?? []
const hostPlatforms = { win32: 'windows_pc', darwin: 'macos_pc' }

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

async function showDesktopNotification(platform, title, message) {
  try {
    if (platform === 'windows_pc') {
      const executable = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const script = [
        "$ErrorActionPreference = 'Stop'",
        '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
        'Add-Type -AssemblyName System.Windows.Forms, System.Drawing',
        '$payload = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())',
        '$icon = New-Object System.Windows.Forms.NotifyIcon',
        '$icon.Icon = [System.Drawing.SystemIcons]::Information',
        '$icon.BalloonTipTitle = [string]$payload.title',
        '$icon.BalloonTipText = [string]$payload.message',
        '$icon.Visible = $true',
        '$icon.ShowBalloonTip(5000)',
        'Start-Sleep -Milliseconds 1500',
        '$icon.Dispose()',
      ].join('\n')
      const encoded = Buffer.from(script, 'utf16le').toString('base64')
      const execution = execFileAsync(executable, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded,
      ], { shell: false, encoding: 'utf8', timeout: 10_000, windowsHide: true })
      execution.child.stdin?.on('error', () => {})
      execution.child.stdin?.end(JSON.stringify({ title, message }))
      await execution
    } else if (platform === 'macos_pc') {
      await execFileAsync('/usr/bin/osascript', [
        '-e', 'on run argv',
        '-e', 'display notification (item 2 of argv) with title (item 1 of argv)',
        '-e', 'end run', '--', title, message,
      ], { shell: false, timeout: 10_000 })
    }
  } catch {
    // Desktop toast delivery is best effort and must not affect the gateway connection.
  }
}

async function main(args) {
  let parsed
  try {
    const options = Object.fromEntries(
      ['url', 'device-id', 'name', 'platform', 'token-env', 'state-file', 'state-dir', 'install-root', 'version',
        'allowed-roots', 'allowed-apps', 'companion-port', 'companion-session-file']
        .map(flag => [flag, { type: 'string' }]),
    )
    options['allow-screen-capture'] = { type: 'boolean' }
    options['allow-shell-commands'] = { type: 'boolean' }
    options.reconnect = { type: 'boolean' }
    options['show-ui-notifications'] = { type: 'boolean' }
    parsed = parseArgs({ args, options })
  } catch {
    return fail('Invalid PC desktop options. Use --help for usage.')
  }

  const { values } = parsed
  const {
    url, 'device-id': deviceId, name = deviceId, platform = hostPlatforms[process.platform], 'token-env': tokenEnv,
    'state-file': stateFile = process.env.SHILOH_PC_NODE_STATE_FILE, 'state-dir': stateDirOption,
    'install-root': installRoot, version, reconnect = false,
    'show-ui-notifications': showUiNotifications = false,
    'companion-port': companionPortArg, 'companion-session-file': sessionFileArg,
  } = values
  if (!url || !deviceId || !name?.trim()) return fail('Provide --url and --device-id.')
  if (tokenEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokenEnv)) {
    return fail('Provide an environment variable name for --token-env.')
  }
  if (platform !== 'windows_pc' && platform !== 'macos_pc') return fail('Use windows_pc or macos_pc for --platform.')
  if (stateFile === '' || stateDirOption === '' || installRoot === '' || version === '') {
    return fail('Provide a value for --state-file, --state-dir, --install-root, or --version.')
  }
  const companionPort = companionPortArg === undefined ? undefined : Number(companionPortArg)
  if (companionPort !== undefined && (!/^\d+$/u.test(companionPortArg) || companionPort > 65535)) {
    return fail('Provide an integer from 0 to 65535 for --companion-port.')
  }
  if (companionPort !== undefined && sessionFileArg === '') return fail('Provide a path for --companion-session-file.')
  const companionSessionFile = companionPort === undefined ? undefined : sessionFileArg ?? (stateFile
    ? path.join(path.dirname(stateFile), 'companion-session.json')
    : path.join(tmpdir(), `shiloh-companion-${randomUUID()}.json`))
  if (companionSessionFile && stateFile && path.relative(stateFile, companionSessionFile) === '') {
    return fail('Use separate paths for --state-file and --companion-session-file.')
  }

  const [
    { createPcDesktopNode, createPcDesktopAdapters },
    { createWsDeviceClientTransport },
    credentialFile,
    autoUpdaterModule,
    companionModule,
  ] = await Promise.all([
    import('../dist/backend/modules/devices/infrastructure/pcDesktopNode.js'),
    import('../dist/backend/modules/devices/infrastructure/wsDeviceTransport.js'),
    stateFile ? import('../dist/backend/modules/devices/infrastructure/deviceCredentialFile.js') : Promise.resolve(null),
    installRoot || companionPort !== undefined
      ? import('../dist/backend/modules/devices/infrastructure/deviceAutoUpdater.js') : Promise.resolve(null),
    companionPort !== undefined
      ? import('../dist/backend/modules/devices/infrastructure/pcCompanionServer.js') : Promise.resolve(null),
  ])

  const credential = credentialFile ? await credentialFile.loadDeviceCredential(stateFile, deviceId) : null
  const token = credential?.sessionToken ?? (tokenEnv && process.env[tokenEnv])
  if (!token?.trim()) return fail('Provide a pairing credential through --token-env or a saved credential through --state-file.')

  const currentVersion = version ?? JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
  const hubBaseUrl = autoUpdaterModule?.deriveHubHttpBaseUrl(url)
  const allowScreenCapture = values['allow-screen-capture'] === true
  let credentialWrite = Promise.resolve()
  let pendingOtaPromise = Promise.resolve()
  let companionStartup
  let companionServer
  let lastExternalWindow
  let stopping

  function shutdown(reason) {
    if (!stopping) {
      node.disconnect(reason)
      stopping = companionStartup?.then(server => server.close(), () => {}) ?? Promise.resolve()
    }
    return stopping
  }

  const updater = installRoot && autoUpdaterModule ? autoUpdaterModule.createDeviceAutoUpdater({
    installRoot,
    hubBaseUrl,
    currentVersion,
    entrypoint: 'scripts/run-pc-desktop-node.mjs',
    async onStatus(status) { await node.reportUpdateStatus(status) },
    async onRestartRequested() {
      await credentialWrite
      await shutdown('node_update')
    },
  }) : undefined

  const node = createPcDesktopNode({
    deviceId,
    name,
    platform,
    stateDir: stateDirOption ?? (stateFile ? path.dirname(path.resolve(stateFile)) : undefined),
    protectedPaths: [stateFile, companionSessionFile].filter(Boolean),
    version: currentVersion,
    token,
    autoReconnect: { enabled: reconnect, initialDelayMs: 2_000, maxDelayMs: 30_000 },
    getLastExternalWindow: () => lastExternalWindow,
    onSessionTokenRotated: credentialFile ? sessionToken => {
      credentialWrite = credentialFile.saveDeviceCredential(stateFile, { deviceId, sessionToken })
      return credentialWrite.catch(() => console.error('Could not save the PC desktop device credential.'))
    } : undefined,
    onConnectionStateChanged(connected) {
      companionServer?.setConnected(connected)
      if (!connected) return
      // A reconnect can queue another attempt while receipt delivery or cleanup is still in progress.
      pendingOtaPromise = pendingOtaPromise
        .then(() => reportPendingOta(node, installRoot, currentVersion))
        .catch(() => console.warn('Could not report the pending PC desktop update.'))
      if (companionModule) {
        void node.requestCompanionSync(randomUUID())
        void node.requestCompanionHistory({ requestId: randomUUID(), limit: 40 })
      }
    },
    async onUpdateCommand(frame) {
      if (updater) {
        await updater.applyUpdate(frame)
        return
      }
      await node.reportUpdateStatus({
        updateId: frame.updateId,
        phase: 'failed',
        version: currentVersion,
        detail: 'ota_disabled_missing_install_root',
        ts: Date.now(),
      })
    },
    onClientReply: companionModule ? frame => companionServer.handleClientReply(frame) : undefined,
    onClientStreamDelta: companionModule ? frame => companionServer.handleClientStreamDelta(frame) : undefined,
    onClientToolEvent: companionModule ? frame => companionServer.handleClientToolEvent(frame) : undefined,
    onCompanionState: companionModule ? frame => companionServer.handleCompanionState(frame) : undefined,
    onCompanionMood: companionModule ? frame => companionServer.handleCompanionMood(frame) : undefined,
    onCompanionBubble: companionModule ? frame => companionServer.handleCompanionBubble(frame) : undefined,
    onCompanionHistory: companionModule ? frame => companionServer.handleCompanionHistory(frame) : undefined,
    onPresenceHint: companionModule ? frame => companionServer.handlePresenceHint(frame) : undefined,
    onUiNotify: frame => {
      companionServer?.handleUiNotify(frame)
      console.log(`[ui_notify] [${frame.severity}] ${frame.title}: ${frame.message}`)
      if (showUiNotifications && !companionServer) {
        void showDesktopNotification(platform, frame.title, frame.message)
      }
    },
    onTaskProgress: frame => {
      companionServer?.handleTaskProgress(frame)
      console.log(`[task_progress] ${frame.taskId} (${frame.status}): ${frame.summary}`)
    },
    allowlist: {
      allowedRoots: splitList(values['allowed-roots']),
      allowedApps: splitList(values['allowed-apps']),
      allowScreenCapture,
      allowShellCommands: values['allow-shell-commands'] === true,
    },
    connectTransport: handlers => createWsDeviceClientTransport({
      url,
      ...handlers,
    }),
  })
  const onSignal = async () => {
    try { await shutdown('node_shutdown') }
    catch { fail('Could not close the PC companion session.') }
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  if (companionModule) {
    const desktop = createPcDesktopAdapters(platform)
    const contextTimeoutMs = 30_000
    companionStartup = companionModule.createPcCompanionServer({
      deviceId, deviceName: name, hubConsoleUrl: new URL('/#/workspace/chat', hubBaseUrl).href,
      node, port: companionPort, sessionFile: companionSessionFile, allowScreenCapture,
      avatarsDir: path.join(path.dirname(companionSessionFile), 'avatars'),
      readSystemInfo: desktop.readSystemInfo,
      listProcesses: desktop.listProcesses,
      listDisks: desktop.listDisks,
      onExternalWindowUpdated: window => { lastExternalWindow = window },
      captureScreen: async () => desktop.captureScreen(contextTimeoutMs),
      readClipboard: async () => desktop.readClipboard(contextTimeoutMs),
      readActiveWindow: async () => desktop.readActiveWindow(contextTimeoutMs),
    })
    companionServer = await companionStartup
    if (stopping) return
    console.log(`PC companion session file ${companionSessionFile}`)
  }

  const connected = await node.connect()
  if (companionModule && stopping) return
  if (connected) {
    await pendingOtaPromise
    console.log('PC desktop node connected.')
  }
  else if (!reconnect) {
    await companionServer?.close()
    fail('PC desktop node could not connect or authenticate.')
  }
  else console.warn('The initial PC desktop connection failed. Reconnection is enabled.')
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
