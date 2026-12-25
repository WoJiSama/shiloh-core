import { execFileSync } from 'node:child_process'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const defaultStateDir = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'ShilohNode')
const defaultTaskName = 'ShilohPcDesktopNode'
const defaultTokenEnv = 'SHILOH_PC_PAIRING_TOKEN'
const defaultCompanionPort = 17890

const usage = `Usage
  node scripts/install-windows-pc-node.mjs --url <ws://...|wss://...> --device-id <id> [options]

Configures a persistent background Shiloh PC Desktop Node on Windows.

Options
  --url <ws://...|wss://...>     Device Gateway WebSocket URL
  --device-id <id>               Paired device ID (e.g. win-pc-main)
  --name <name>                  Friendly display name (defaults to --device-id)
  --state-dir <path>             State/log/launcher directory (default %LOCALAPPDATA%\\ShilohNode)
  --install-root <path>          OTA installation root (default <state-dir>)
  --release-dir <path>           Built Shiloh repository/release directory (default current repo)
  --node-bin <path>              Node.js executable path (default current process.execPath)
  --token-env <ENV_VAR>          Env var for initial pairing code (default ${defaultTokenEnv})
  --allowed-roots <r1,r2>        Comma-separated directories allowed for file tools
  --allowed-apps <a1,a2>         Comma-separated applications allowed for launch
  --allow-screen-capture         Enable desktop screen capture capability
  --allow-shell-commands         Enable shell commands that require Owner approval
  --show-ui-notifications        Show incoming Hub ui_notify frames as Windows balloon tips
  --companion-port <port>        Loopback companion port (default ${defaultCompanionPort}, 0 disables the server)
  --companion-exe <path>          Path to ShilohCompanion.exe (default <state-dir>/companion/ShilohCompanion.exe if present)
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
    'url', 'device-id', 'name', 'state-dir', 'install-root', 'release-dir', 'node-bin', 'token-env',
    'allowed-roots', 'allowed-apps', 'task-name', 'companion-port', 'companion-exe',
  ]
  const options = Object.fromEntries(stringFlags.map(name => [name, { type: 'string' }]))
  options['allow-screen-capture'] = { type: 'boolean' }
  options['allow-shell-commands'] = { type: 'boolean' }
  options['show-ui-notifications'] = { type: 'boolean' }
  options['register-startup'] = { type: 'boolean' }
  options['render-only'] = { type: 'boolean' }
  options.help = { type: 'boolean' }
  const parsed = parseArgs({ args, options })
  return parsed.values
}

function renderSupervisorScript() {
  return `import { spawn, spawnSync } from 'node:child_process'
import { createWriteStream } from 'node:fs'
 import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const stateDir = path.dirname(fileURLToPath(import.meta.url))
const configPath = path.join(stateDir, 'node-config.json')
const pidPath = path.join(stateDir, 'pc-node.pid')
 const companionPidPath = path.join(stateDir, 'companion.pid')
 const lockPath = path.join(stateDir, 'pc-node.lock')
const logPath = path.join(stateDir, 'pc-node.log')
const config = JSON.parse(await readFile(configPath, 'utf8'))
const installRoot = config.installRoot || stateDir

async function readPid(file) {
  return Number((await readFile(file, 'utf8').catch(() => '')).trim())
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

 function isOurNodeProcess(pid) {
   if (!isProcessAlive(pid)) return false
   const result = spawnSync('powershell.exe', [
     '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
     \`(Get-Process -Id \${pid} -ErrorAction Stop).Path\`,
   ], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 })
   if (result.status !== 0) return true
   const actual = result.stdout.trim()
   return actual === '' || path.resolve(actual).toLowerCase() === path.resolve(config.nodeBin).toLowerCase()
 }

 let lockHandle
 async function acquirePidLock() {
   try {
     lockHandle = await open(lockPath, 'wx', 0o600)
   } catch (error) {
     if (error?.code !== 'EEXIST') throw error
     if (isOurNodeProcess(await readPid(pidPath))) return false
     await rm(lockPath, { force: true })
     try { lockHandle = await open(lockPath, 'wx', 0o600) }
     catch (retryError) { if (retryError?.code === 'EEXIST') return false; throw retryError }
   }
   await lockHandle.writeFile(String(process.pid) + '\\n', 'utf8')
   await writeFile(pidPath, String(process.pid) + '\\n', { mode: 0o600 })
   return true
 }

async function rotateLogIfNeeded() {
  try {
    const info = await stat(logPath)
    if (info.size > 5 * 1024 * 1024) {
      await rename(logPath, path.join(stateDir, 'pc-node.log.prev'))
    }
  } catch { /* Log does not exist yet. */ }
}

function buildRunnerArgs(releaseDir) {
  const args = [
    path.join(releaseDir, 'scripts', 'run-pc-desktop-node.mjs'),
    '--url', config.url,
    '--device-id', config.deviceId,
    '--name', config.name,
    '--platform', 'windows_pc',
    '--state-file', config.stateFile,
    '--token-env', config.tokenEnv,
    '--reconnect',
    '--install-root', installRoot,
  ]
  if (config.allowedRoots?.length) args.push('--allowed-roots', config.allowedRoots.join(','))
  if (config.allowedApps?.length) args.push('--allowed-apps', config.allowedApps.join(','))
  if (config.allowScreenCapture) args.push('--allow-screen-capture')
  if (config.allowShellCommands === true) args.push('--allow-shell-commands')
  if (config.showUiNotifications) args.push('--show-ui-notifications')
  if (config.companionPort > 0) {
    args.push('--companion-port', String(config.companionPort), '--companion-session-file', config.companionSessionFile)
  }
  return args
}

function stopWindowsProcess(pid, executable) {
  if (!isProcessAlive(pid)) return
  const result = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F', '/FI', 'IMAGENAME eq ' + path.basename(executable)], {
    windowsHide: true, stdio: 'ignore', timeout: 5000,
  })
  if (result.status !== 0 && isProcessAlive(pid)) throw new Error('Could not stop ' + path.basename(executable) + '.')
}

async function stopCompanion() {
  const pid = await readPid(companionPidPath)
  if (config.companionExe && isProcessAlive(pid)) {
    const result = spawnSync(config.companionExe, ['--stop', String(pid)], {
      windowsHide: true, stdio: 'ignore', timeout: 3000,
    })
    if (result.status === 0) {
      for (let attempt = 0; attempt < 20 && isProcessAlive(pid); attempt++) await delay(100)
    }
    stopWindowsProcess(pid, config.companionExe)
  }
  if (await readPid(companionPidPath) === pid) await rm(companionPidPath, { force: true })
}

async function supervise() {
  if (!await acquirePidLock()) return
  await rotateLogIfNeeded()
  const logStream = createWriteStream(logPath, { flags: 'a' })
  const logLine = line => logStream.write(\`[\${new Date().toISOString()}] \${line}\\n\`)
  let stopping = false
  let activeChild = null
  let childRestartTimer = null
  let companionRestartTimer = null
  let companionRestartAttempt = 0

  async function startCompanion() {
    const exe = config.companionExe
    if (stopping || !exe || !(await stat(exe).catch(() => null))?.isFile()) return
    if (isProcessAlive(await readPid(companionPidPath)) || stopping) return
    const env = { ...process.env }
    for (const name of Object.keys(env)) {
      if (name.toUpperCase() === config.tokenEnv?.toUpperCase()) delete env[name]
    }
    const companion = spawn(exe, ['--state-dir', stateDir, '--session-file', config.companionSessionFile], {
      cwd: path.dirname(exe), detached: true, windowsHide: false, stdio: 'ignore', env,
    })
    companion.once('error', error => logLine(\`Could not start Shiloh companion (\${error.code ?? 'unknown'})\`))
    const pid = companion.pid
    if (!pid) return
    const startedAt = performance.now()
    const recorded = writeFile(companionPidPath, String(pid) + '\\n', 'utf8').catch(() => {
      logLine('Could not record the Shiloh companion PID.')
    })
    companion.once('exit', async () => {
      if (performance.now() - startedAt >= 60_000) companionRestartAttempt = 0
      await recorded
      if (await readPid(companionPidPath) === pid) await rm(companionPidPath, { force: true }).catch(() => {})
      if (stopping) return
      companionRestartAttempt = Math.min(companionRestartAttempt + 1, 6)
      const delayMs = 1_000 * 2 ** (companionRestartAttempt - 1)
      companionRestartTimer = setTimeout(() => { companionRestartTimer = null; void startCompanion() }, delayMs)
      companionRestartTimer.unref?.()
    })
    companion.unref()
  }

  async function cleanupAndExit() {
    if (stopping) return
    stopping = true
    if (childRestartTimer) { clearTimeout(childRestartTimer); childRestartTimer = null }
    if (companionRestartTimer) { clearTimeout(companionRestartTimer); companionRestartTimer = null }
    activeChild?.kill('SIGTERM')
    try { await stopCompanion() } catch (error) { logLine(error.message) }
    await rm(pidPath, { force: true })
     if (lockHandle) await lockHandle.close().catch(() => {})
     await rm(lockPath, { force: true })
    logStream.end(() => process.exit(0))
  }
  process.once('SIGINT', cleanupAndExit)
  process.once('SIGTERM', cleanupAndExit)

  async function resolveReleaseDir() {
    try {
      const pointer = (await readFile(path.join(installRoot, '.current-release'), 'utf8')).trim()
      if (pointer) {
        const candidate = path.resolve(installRoot, pointer)
        if ((await stat(candidate)).isDirectory()) return candidate
      }
    } catch { /* A legacy current directory may still be available. */ }
    const current = path.join(installRoot, 'current')
    if ((await stat(current).catch(() => null))?.isDirectory()) return current
    return config.releaseDir
  }

   async function launchChild() {
    if (stopping) return
     const releaseDir = await resolveReleaseDir()
    logLine(\`Starting Shiloh PC desktop node (\${config.deviceId}) -> \${config.url}\`)
     const child = spawn(config.nodeBin, buildRunnerArgs(releaseDir), {
       cwd: releaseDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: process.env,
    })
    activeChild = child
    for (const [stream, prefix] of [[child.stdout, ''], [child.stderr, '[stderr] ']]) {
      stream.setEncoding('utf8').on('data', chunk => {
        for (const line of chunk.split(/\\r?\\n/u)) {
          if (line.trim()) logLine(prefix + line)
        }
      })
    }
    child.once('error', error => logLine(\`Could not start PC desktop node (\${error.code ?? 'unknown'})\`))
    child.once('close', (code, signal) => {
      activeChild = null
      logLine(\`PC desktop node exited (code=\${code ?? 'null'}, signal=\${signal ?? 'none'})\`)
      if (!stopping) {
        const restartDelayMs = code === 0 ? 1_000 : 5_000
        // Keep the restart timer referenced so the supervisor stays alive while the child restarts after OTA.
        childRestartTimer = setTimeout(() => { childRestartTimer = null; void launchChild() }, restartDelayMs)
      }
    })
  }

  launchChild()
  await startCompanion()
}

if (process.argv[2] === '--stop') {
  try {
    await stopCompanion()
  } finally {
    const pid = await readPid(pidPath)
    stopWindowsProcess(pid, config.nodeBin)
    if (await readPid(pidPath) === pid) await rm(pidPath, { force: true })
  }
  console.log('Stopped Shiloh PC desktop node and companion.')
} else {
  await supervise()
}
`
}

export function renderHiddenVbs(nodeBin, supervisorPath) {
  const escapedNode = nodeBin.replaceAll('"', '""')
  const escapedScript = supervisorPath.replaceAll('"', '""')
  return [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run """${escapedNode}"" ""${escapedScript}""", 0, False`,
    '',
  ].join('\r\n')
}

export function utf16LeWithBom(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
}

function renderStopScript(nodeBin) {
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'chcp 65001 >nul',
    `"${nodeBin.replaceAll('%', '%%')}" "%~dp0start-pc-node.mjs" --stop`,
    'exit /b %errorlevel%',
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
      '/IT',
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
      utf16LeWithBom(`Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run """${escapedWscript}"" ""${escapedTarget}""", 0, False\r\n`),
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
  const installRoot = path.resolve(options['install-root'] ?? stateDir)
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

  const portArg = options['companion-port'] ?? String(defaultCompanionPort)
  const companionPort = Number(portArg)
  if (!/^[0-9]+$/u.test(portArg) || companionPort > 65535) {
    throw new Error('Provide an integer from 0 to 65535 for --companion-port.')
  }
  if (options['companion-exe'] === '') throw new Error('Provide a path for --companion-exe.')
  const defaultCompanionExe = path.join(stateDir, 'companion', 'ShilohCompanion.exe')
  let companionExe
  if (options['companion-exe'] !== undefined) companionExe = path.resolve(options['companion-exe'])
  else if ((await stat(defaultCompanionExe).catch(() => null))?.isFile()) companionExe = defaultCompanionExe
  const stateFile = path.join(stateDir, 'credentials.json')
  const config = {
    schema: 1,
    url,
    deviceId,
    name,
    platform: 'windows_pc',
    releaseDir,
    installRoot,
    nodeBin,
    stateFile,
    tokenEnv,
    companionPort,
    companionSessionFile: path.join(stateDir, 'companion-session.json'),
    ...(companionExe && { companionExe }),
    allowedRoots,
    allowedApps,
    allowScreenCapture: options['allow-screen-capture'] === true,
    allowShellCommands: options['allow-shell-commands'] === true,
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
  await writeFile(vbsPath, utf16LeWithBom(renderHiddenVbs(nodeBin, supervisorPath)))
  await writeFile(stopPath, renderStopScript(nodeBin), 'utf8')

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
