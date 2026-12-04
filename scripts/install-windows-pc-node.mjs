import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const defaultStateDir = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'ShilohNode')
const defaultTaskName = 'ShilohPcDesktopNode'
const defaultTokenEnv = 'SHILOH_PC_PAIRING_TOKEN'

const usage = `Usage
  node scripts/install-windows-pc-node.mjs --url <ws://...|wss://...> --device-id <id> [options]

Configures a persistent background Shiloh PC Desktop Node on Windows.

Options
  --url <ws://...|wss://...>     Device Gateway WebSocket URL
  --device-id <id>               Paired device ID (e.g. win-pc-main)
  --name <name>                  Friendly display name (defaults to --device-id)
  --state-dir <path>             State/log/launcher directory (default %LOCALAPPDATA%\\ShilohNode)
  --release-dir <path>           Built Shiloh repository/release directory (default current repo)
  --node-bin <path>              Node.js executable path (default current process.execPath)
  --token-env <ENV_VAR>          Env var for initial pairing code (default ${defaultTokenEnv})
  --allowed-roots <r1,r2>        Comma-separated directories allowed for file tools
  --allowed-apps <a1,a2>         Comma-separated applications allowed for launch
  --allow-screen-capture         Enable desktop screen capture capability
  --show-ui-notifications        Show incoming Hub ui_notify frames as Windows balloon tips
  --task-name <name>             Scheduled task / startup script name (default ${defaultTaskName})
  --register-startup             Register Windows logon auto-start (Task Scheduler or Startup folder)
  --render-only                  Print the generated config without modifying the system
  --help                         Show usage
`

const endpointPattern = /^wss?:\/\/(?:[A-Za-z0-9._-]+|\[[A-Fa-f0-9:.]+\])(?::[0-9]+)?(?:\/[A-Za-z0-9._~:/-]*)?$/u
const deviceIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/u
const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/u
const taskNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/u

function readOptions(args) {
  const stringFlags = [
    'url', 'device-id', 'name', 'state-dir', 'release-dir', 'node-bin', 'token-env',
    'allowed-roots', 'allowed-apps', 'task-name',
  ]
  const options = Object.fromEntries(stringFlags.map(name => [name, { type: 'string' }]))
  options['allow-screen-capture'] = { type: 'boolean' }
  options['show-ui-notifications'] = { type: 'boolean' }
  options['register-startup'] = { type: 'boolean' }
  options['render-only'] = { type: 'boolean' }
  options.help = { type: 'boolean' }
  const parsed = parseArgs({ args, options })
  return parsed.values
}

function renderSupervisorScript() {
  return `import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const stateDir = path.dirname(fileURLToPath(import.meta.url))
const configPath = path.join(stateDir, 'node-config.json')
const pidPath = path.join(stateDir, 'pc-node.pid')
const logPath = path.join(stateDir, 'pc-node.log')

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

async function acquirePidLock() {
  try {
    const existing = Number.parseInt((await readFile(pidPath, 'utf8')).trim(), 10)
    if (isProcessAlive(existing)) {
      process.exit(0)
    }
  } catch { /* No existing PID file. */ }
  await writeFile(pidPath, String(process.pid) + '\\n', 'utf8')
}

async function rotateLogIfNeeded() {
  try {
    const info = await stat(logPath)
    if (info.size > 5 * 1024 * 1024) {
      await rename(logPath, path.join(stateDir, 'pc-node.log.prev'))
    }
  } catch { /* Log does not exist yet. */ }
}

const config = JSON.parse(await readFile(configPath, 'utf8'))
await acquirePidLock()
await rotateLogIfNeeded()

const logStream = createWriteStream(logPath, { flags: 'a' })
const logLine = line => logStream.write(\`[\${new Date().toISOString()}] \${line}\\n\`)

let stopping = false
let activeChild = null

function buildRunnerArgs() {
  const args = [
    path.join(config.releaseDir, 'scripts', 'run-pc-desktop-node.mjs'),
    '--url', config.url,
    '--device-id', config.deviceId,
    '--name', config.name,
    '--platform', 'windows_pc',
    '--state-file', config.stateFile,
    '--token-env', config.tokenEnv,
    '--reconnect',
  ]
  if (config.allowedRoots?.length) args.push('--allowed-roots', config.allowedRoots.join(','))
  if (config.allowedApps?.length) args.push('--allowed-apps', config.allowedApps.join(','))
  if (config.allowScreenCapture) args.push('--allow-screen-capture')
  if (config.showUiNotifications) args.push('--show-ui-notifications')
  return args
}

function cleanupAndExit(code = 0) {
  stopping = true
  if (activeChild && !activeChild.killed) {
    try { activeChild.kill('SIGTERM') } catch { /* ignore */ }
  }
  void rm(pidPath, { force: true }).finally(() => {
    logStream.end(() => process.exit(code))
  })
}

process.once('SIGINT', () => cleanupAndExit(0))
process.once('SIGTERM', () => cleanupAndExit(0))

function launchChild() {
  if (stopping) return
  const args = buildRunnerArgs()
  logLine(\`Starting Shiloh PC desktop node (\${config.deviceId}) -> \${config.url}\`)
  const child = spawn(config.nodeBin, args, {
    cwd: config.releaseDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: process.env,
  })
  activeChild = child
  child.stdout.setEncoding('utf8').on('data', chunk => {
    for (const line of chunk.split(/\\r?\\n/u)) {
      if (line.trim()) logLine(line)
    }
  })
  child.stderr.setEncoding('utf8').on('data', chunk => {
    for (const line of chunk.split(/\\r?\\n/u)) {
      if (line.trim()) logLine(\`[stderr] \${line}\`)
    }
  })
  child.once('exit', (code, signal) => {
    activeChild = null
    logLine(\`PC desktop node exited (code=\${code ?? 'null'}, signal=\${signal ?? 'none'})\`)
    if (!stopping) {
      setTimeout(launchChild, 5000)
    }
  })
}

launchChild()
`
}

function renderHiddenVbs(nodeBin, supervisorPath) {
  const escapedNode = nodeBin.replaceAll('"', '""')
  const escapedScript = supervisorPath.replaceAll('"', '""')
  return [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run """${escapedNode}"" ""${escapedScript}""", 0, False`,
    '',
  ].join('\r\n')
}

function renderStopScript(stateDir) {
  const pidFile = path.join(stateDir, 'pc-node.pid')
  return [
    '@echo off',
    `if not exist "${pidFile}" (echo No PID file found & exit /b 0)`,
    `set /p NODE_PID=<"${pidFile}"`,
    'taskkill /PID %NODE_PID% /T /F >nul 2>&1',
    `del /f /q "${pidFile}" >nul 2>&1`,
    'echo Stopped Shiloh PC desktop node.',
    '',
  ].join('\r\n')
}

function lockWindowsDirectoryAcl(targetDir) {
  if (process.platform !== 'win32') return false
  const username = os.userInfo().username
  const principal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${username}` : username
  try {
    execFileSync('icacls', [targetDir, '/inheritance:r', '/grant:r', `${principal}:(OI)(CI)F`], {
      shell: false,
      stdio: 'ignore',
      timeout: 5_000,
    })
    return true
  } catch {
    return false
  }
}

async function registerWindowsLogon(taskName, vbsPath) {
  if (process.platform !== 'win32') return { method: 'skipped', detail: 'Non-Windows host' }
  const wscriptPath = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wscript.exe')
  const command = `"${wscriptPath}" "${vbsPath}"`
  try {
    execFileSync('schtasks', [
      '/Create',
      '/TN', taskName,
      '/SC', 'ONLOGON',
      '/TR', command,
      '/F',
    ], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 })
    return { method: 'scheduled_task', detail: taskName }
  } catch { /* Fall back to current-user Run registry key when not elevated. */ }

  const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
  try {
    execFileSync('reg', [
      'add', runKey,
      '/v', taskName,
      '/t', 'REG_SZ',
      '/d', command,
      '/f',
    ], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 })
    return { method: 'hkcu_run', detail: `${runKey}\\${taskName}` }
  } catch { /* Fall back to user Startup folder. */ }

  try {
    const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
    const startupDir = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
    await mkdir(startupDir, { recursive: true })
    const startupVbs = path.join(startupDir, `${taskName}.vbs`)
    const escapedWscript = wscriptPath.replaceAll('"', '""')
    const escapedTarget = vbsPath.replaceAll('"', '""')
    await writeFile(
      startupVbs,
      `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run """${escapedWscript}"" ""${escapedTarget}""", 0, False\r\n`,
      'ascii',
    )
    return { method: 'startup_folder', detail: startupVbs }
  } catch {
    return { method: 'manual', detail: vbsPath }
  }
}

async function main(args) {
  const options = readOptions(args)
  if (options.help) {
    process.stdout.write(usage)
    return
  }

  const url = options.url
  const deviceId = options['device-id']
  const name = options.name?.trim() || deviceId
  const stateDir = path.resolve(options['state-dir'] ?? defaultStateDir)
  const releaseDir = path.resolve(options['release-dir'] ?? repoRoot)
  const nodeBin = path.resolve(options['node-bin'] ?? process.execPath)
  const tokenEnv = options['token-env'] ?? defaultTokenEnv
  const taskName = options['task-name'] ?? defaultTaskName
  const allowedRoots = (options['allowed-roots'] ?? '').split(',').map(item => item.trim()).filter(Boolean)
  const allowedApps = (options['allowed-apps'] ?? '').split(',').map(item => item.trim()).filter(Boolean)

  if (!url || !endpointPattern.test(url) || !URL.canParse(url)) throw new Error('Invalid or missing --url.')
  if (!deviceId || !deviceIdPattern.test(deviceId)) throw new Error('Invalid or missing --device-id.')
  if (!envNamePattern.test(tokenEnv)) throw new Error('Invalid --token-env.')
  if (!taskNamePattern.test(taskName)) throw new Error('Invalid --task-name.')

  const stateFile = path.join(stateDir, 'credentials.json')
  const config = {
    schema: 1,
    url,
    deviceId,
    name,
    platform: 'windows_pc',
    releaseDir,
    nodeBin,
    stateFile,
    tokenEnv,
    allowedRoots,
    allowedApps,
    allowScreenCapture: options['allow-screen-capture'] === true,
    showUiNotifications: options['show-ui-notifications'] === true,
  }

  if (options['render-only']) {
    console.log(JSON.stringify(config, null, 2))
    return
  }

  await mkdir(stateDir, { recursive: true })
  const aclLocked = lockWindowsDirectoryAcl(stateDir)

  const configPath = path.join(stateDir, 'node-config.json')
  const supervisorPath = path.join(stateDir, 'start-pc-node.mjs')
  const vbsPath = path.join(stateDir, 'start-pc-node.vbs')
  const stopPath = path.join(stateDir, 'stop-pc-node.cmd')

  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8')
  await writeFile(supervisorPath, renderSupervisorScript(), 'utf8')
  await writeFile(vbsPath, renderHiddenVbs(nodeBin, supervisorPath), 'ascii')
  await writeFile(stopPath, renderStopScript(stateDir), 'ascii')

  let startup = { method: 'not_requested', detail: '' }
  if (options['register-startup']) {
    startup = await registerWindowsLogon(taskName, vbsPath)
  }

  console.log(JSON.stringify({
    ok: true,
    deviceId,
    stateDir,
    configPath,
    supervisorPath,
    vbsPath,
    stopPath,
    aclLocked,
    startup,
  }, null, 2))
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Windows PC node installation failed.')
  process.exitCode = 1
}
