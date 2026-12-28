import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, link, lstat, mkdtemp, open, opendir, realpath, rename, rm } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import type { DeviceGatewayFrame, DeviceToolDescriptor } from '../../../../plugin-sdk/contracts/deviceGateway.js'
import type {
  PcDesktopAllowlistConfig,
  PcDesktopDiskInfo,
  PcDesktopFileEntry,
  PcDesktopFileSearchMatch,
  PcDesktopMediaAction,
  PcDesktopNode,
  PcDesktopPlatform,
  PcDesktopPortInfo,
  PcDesktopProcessInfo,
  PcDesktopScreenCapture,
  PcDesktopToolName,
  PcDesktopWindowInfo,
} from '../../../contracts/pcDesktopNode.js'
import { sanitizeDeviceCapabilities, validateDeviceId } from '../../../../plugin-sdk/modules/devices/domain/deviceProtocol.js'
import {
  clampPcDirEntries,
  clampPcFileBytes,
  clampPcPortLimit,
  clampPcProcessLimit,
  clampPcSearchLimit,
  classifyPcPathSensitivity,
  isDestructiveCommandPattern,
  isPathWithinCanonicalRoots,
  PC_DESKTOP_MAX_SHELL_COMMAND_LENGTH,
  PC_DESKTOP_MAX_URL_LENGTH,
  PC_DESKTOP_MEDIA_ACTIONS,
  PC_DESKTOP_TOOL_RISK,
  resolveAllowedCommand,
  validateAppLaunchName,
  validateHttpTargetUrl,
  validateKillTarget,
  validateMediaAction,
  validateShellCommand,
} from '../../../contracts/modules/devices/domain/pcDesktopPolicy.js'
import { parseDfPosixOutput } from '../domain/serverOpsPolicy.js'
import {
  createDeviceClientConnection, notifyDeviceObserver, type DeviceFrame, type DeviceFramePayload,
  type DeviceInvocationContext, type InteractiveDeviceConnectionOptions,
} from './deviceClientConnection.js'
import { parseDeviceToolArguments } from './deviceToolArguments.js'
import { createPcJobManager } from './pcJobManager.js'
import { discoverPcSoftware, windowsSoftwareRegistryScript } from './pcSoftwareDiscovery.js'

const execFileAsync = promisify(execFile)
const commandTimeoutMs = 30_000
const maxPathBytes = 4096
const maxClipboardBytes = 256 * 1024
const maxAppNameBytes = 256
const maxCommandIdBytes = 128
const maxCommandArgBytes = 4096
const maxNotificationTitleBytes = 256
const maxNotificationMessageBytes = 2048
const maxScreenBytes = 8 * 1024 * 1024
const maxSearchQueryBytes = 256
const maxSearchContentQueryBytes = 1024
const maxSearchDepth = 8
const maxSearchFiles = 50
const maxSearchEntries = 5_000
const maxExternalWindowAgeMs = 30_000
const minShellTimeoutMs = 1_000
const defaultShellTimeoutMs = 20_000
const maxShellTimeoutMs = 60_000
const maxShellOutputBytes = 64 * 1024
const maxHelpOutputBytes = 8 * 1024
const helpArguments = ['--help', '-h', '--version', '-V', '-version', 'help'] as const
const maxCommandArgs = 64
const bytesPerMb = 1024 ** 2
const bytesPerGb = 1024 ** 3
const controlCharacters = /\p{Cc}/u

type CommandOutput = { stdout: string; stderr: string }
type ShellOutput = CommandOutput & { exitCode: number; truncated: boolean }
type ProcessListOptions = { readonly sortBy?: 'memory' | 'cpu'; readonly limit?: number }
type PortListOptions = { readonly port?: number; readonly limit?: number }
type TargetKind = 'url' | 'path'
type FileSearchOptions = {
  readonly canonicalRoots: readonly string[]
  readonly query: string
  readonly contentQuery?: string
  readonly limit: number
  readonly maxFileBytes: number
  readonly canReadPath?: (path: string) => boolean
  readonly signal?: AbortSignal
}
type FileSearchResult = { readonly matches: readonly PcDesktopFileSearchMatch[]; readonly truncated: boolean }
type DesktopCommandOptions = {
  readonly stdin?: string
  readonly emptyOnExitOne?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly cwd?: string | undefined
}
class DesktopShellInterrupted extends Error {}

interface DesktopAdapters {
  readonly readSystemInfo: () => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>
  readonly readClipboard: (timeoutMs: number) => string | Promise<string>
  readonly writeClipboard: (text: string, timeoutMs: number) => void | Promise<void>
  readonly readActiveWindow: (timeoutMs: number) => PcDesktopWindowInfo | Promise<PcDesktopWindowInfo>
  readonly captureScreen: (timeoutMs: number) => PcDesktopScreenCapture | Promise<PcDesktopScreenCapture>
  readonly notifyDesktop: (title: string, message: string, timeoutMs: number) => void | Promise<void>
  readonly launchApp: (appName: string, timeoutMs: number, cwd?: string, leased?: boolean) => void | Promise<void>
  readonly runCommand: (executable: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal, cwd?: string) => CommandOutput | Promise<CommandOutput>
  readonly listProcesses: (options?: ProcessListOptions, timeoutMs?: number) => readonly PcDesktopProcessInfo[] | Promise<readonly PcDesktopProcessInfo[]>
  readonly listDisks: (timeoutMs?: number) => readonly PcDesktopDiskInfo[] | Promise<readonly PcDesktopDiskInfo[]>
  readonly listNetworkPorts: (options?: PortListOptions, timeoutMs?: number) => readonly PcDesktopPortInfo[] | Promise<readonly PcDesktopPortInfo[]>
  readonly searchFiles: (options: FileSearchOptions) => FileSearchResult | Promise<FileSearchResult>
  readonly openTarget: (kind: TargetKind, target: string, timeoutMs: number) => void | Promise<void>
  readonly controlMedia: (action: PcDesktopMediaAction, steps: number, timeoutMs: number) => void | Promise<void>
  readonly readProcessName: (pid: number, timeoutMs: number) => string | undefined | Promise<string | undefined>
  readonly killProcess: (pid: number, verifiedName: string, timeoutMs: number) => void | Promise<void>
  readonly runShell: (command: string, cwd: string | undefined, timeoutMs: number, signal?: AbortSignal) => ShellOutput | Promise<ShellOutput>
  readonly lockScreen: (timeoutMs: number) => void | Promise<void>
}

export interface PcDesktopNodeOptions extends Partial<DesktopAdapters>, InteractiveDeviceConnectionOptions {
  readonly name: string
  readonly platform: PcDesktopPlatform
  readonly stateDir?: string
  readonly protectedPaths?: readonly string[]
  readonly allowlist?: PcDesktopAllowlistConfig
  readonly getLastExternalWindow?: () => PcDesktopWindowInfo | undefined
  readonly onConnectionStateChanged?: (connected: boolean) => void | Promise<void>
  readonly onClientReply?: (frame: DeviceFrame<'client_reply'>) => void | Promise<void>
  readonly onCompanionState?: (frame: DeviceFrame<'companion_state'>) => void | Promise<void>
  readonly onClientStreamDelta?: (frame: DeviceFrame<'client_stream_delta'>) => void | Promise<void>
  readonly onClientToolEvent?: (frame: DeviceFrame<'client_tool_event'>) => void | Promise<void>
  readonly onCompanionMood?: (frame: DeviceFrame<'companion_mood'>) => void | Promise<void>
  readonly onCompanionBubble?: (frame: DeviceFrame<'companion_bubble'>) => void | Promise<void>
  readonly onCompanionHistory?: (frame: DeviceFrame<'companion_history'>) => void | Promise<void>
}

export interface PcDesktopNodeHandle extends PcDesktopNode {
  sendFrame(frame: DeviceGatewayFrame): Promise<boolean>
  sendClientPrompt(input: DeviceFramePayload<'client_prompt'>): Promise<boolean>
  sendApprovalDecision(input: DeviceFramePayload<'approval_decision'>): Promise<boolean>
  requestCompanionSync(requestId: string): Promise<boolean>
  requestCompanionHistory(input: DeviceFramePayload<'companion_request_history'>): Promise<boolean>
  setCompanionSession(input: DeviceFramePayload<'companion_set_session'>): Promise<boolean>
  submitCrossDeviceTask(input: DeviceFramePayload<'task_submit'>): Promise<boolean>
  reportUpdateStatus(status: DeviceFramePayload<'update_status'>): Promise<boolean>
  reportCompanionPresence?(input: DeviceFramePayload<'companion_presence'>): Promise<boolean>
}

async function defaultRunCommand(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  options?: DesktopCommandOptions,
): Promise<CommandOutput> {
  if (options?.signal?.aborted) throw new DesktopShellInterrupted('Desktop command was cancelled')
  let interruption: string | undefined
  const killProcessTree = (pid: number | undefined) => {
    if (process.platform !== 'win32' || !pid) return
    try {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {})
    } catch { /* The process may already have exited. */ }
  }
  try {
    const execution = execFileAsync(executable, [...args], {
      shell: false, encoding: 'utf8', maxBuffer: 512 * 1024, windowsHide: true,
      cwd: options?.cwd, env: options?.env, signal: options?.signal,
    })
    const stream = execution.child.stdin
    stream?.on('error', () => { /* The process may close its input before it exits. */ })
    stream?.end(options?.stdin)
    const deadline = setTimeout(() => {
      interruption = 'Desktop command timed out'
      killProcessTree(execution.child.pid)
      execution.child.kill('SIGKILL')
    }, timeoutMs)
    const abort = () => {
      interruption = 'Desktop command was cancelled'
      killProcessTree(execution.child.pid)
      execution.child.kill('SIGKILL')
    }
    options?.signal?.addEventListener('abort', abort, { once: true })
    try { return await execution }
    finally {
      clearTimeout(deadline)
      options?.signal?.removeEventListener('abort', abort)
    }
  } catch (error) {
    if (interruption) throw new DesktopShellInterrupted(interruption)
    if (options?.emptyOnExitOne && error instanceof Error && 'code' in error && error.code === 1 &&
        'stdout' in error && error.stdout === '' && 'stderr' in error && error.stderr === '') {
      return { stdout: '', stderr: '' }
    }
    throw new Error('Desktop command failed')
  }
}

function windowsSystemPath(...segments: string[]): string {
  return path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...segments)
}

const powerShellExecutable = windowsSystemPath('WindowsPowerShell', 'v1.0', 'powershell.exe')

function powerShellArgs(script: string): string[] {
  const command = Buffer.from([
    "$ErrorActionPreference = 'Stop'",
    '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    script,
  ].join('\n'), 'utf16le').toString('base64')
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', command]
}

function runPowerShell(script: string, timeoutMs: number, options?: DesktopCommandOptions): Promise<CommandOutput> {
  return defaultRunCommand(powerShellExecutable, powerShellArgs(script), timeoutMs, options)
}

const windowsActiveWindowScript = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ShilohForegroundWindow {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr window, StringBuilder title, int length);
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
}
'@
$window = [ShilohForegroundWindow]::GetForegroundWindow()
if ($window -eq [IntPtr]::Zero) { throw 'No active window' }
$title = [System.Text.StringBuilder]::new(4096)
$null = [ShilohForegroundWindow]::GetWindowText($window, $title, $title.Capacity)
[uint32]$windowPid = 0
$null = [ShilohForegroundWindow]::GetWindowThreadProcessId($window, [ref]$windowPid)
$app = [Diagnostics.Process]::GetProcessById([int]$windowPid)
[Console]::Write((@{ appName = $app.ProcessName; title = $title.ToString(); pid = $windowPid } | ConvertTo-Json -Compress))
`

const macosActiveWindowScript = `
const app = Application('System Events').applicationProcesses.whose({ frontmost: true })()[0]
let title = ''
try { title = app.windows[0].name() || '' } catch {}
JSON.stringify({ appName: app.name(), title, pid: app.unixId() })
`

const windowsCaptureScript = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$destination = [Console]::In.ReadToEnd()
$bounds = [Windows.Forms.SystemInformation]::VirtualScreen
$bitmap = [Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
$graphics = [Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bitmap.Size)
  $bitmap.Save($destination, [Drawing.Imaging.ImageFormat]::Png)
} finally {
  $graphics.Dispose()
  $bitmap.Dispose()
}
`

// The launcher detaches the app so it can keep running after the tool returns.
const detachedLaunchScript = `
import { spawn } from 'node:child_process'
const app = spawn(process.argv[1], [], { detached: true, stdio: 'ignore', shell: false })
app.once('error', () => { process.exitCode = 1 })
app.once('spawn', () => app.unref())
`

const windowsShortcutLaunchScript = `
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($request.path)
if (-not $shortcut.TargetPath) { throw 'Shortcut has no executable target' }
$launchOptions = @{ FilePath = $shortcut.TargetPath }
if ($shortcut.Arguments) { $launchOptions.ArgumentList = $shortcut.Arguments }
if ($request.cwd) { $launchOptions.WorkingDirectory = $request.cwd }
elseif ($shortcut.WorkingDirectory) { $launchOptions.WorkingDirectory = $shortcut.WorkingDirectory }
Start-Process @launchOptions
`

function probeDesktopSoftware(platform: PcDesktopPlatform, query: string, limit: number, timeoutMs: number, signal: AbortSignal) {
  const env = desktopChildEnvironment()
  return discoverPcSoftware({
    platform, query, limit, signal,
    lookup: value => defaultRunCommand(platform === 'windows_pc' ? windowsSystemPath('where.exe') : '/usr/bin/which',
      [value], timeoutMs, { env, signal }),
    registry: () => runPowerShell(windowsSoftwareRegistryScript, timeoutMs, { stdin: JSON.stringify({ query, limit }), env, signal }),
  })
}

async function windowsAppExecutable(appName: string, timeoutMs: number): Promise<string> {
  if (/[\\/]/u.test(appName) || path.win32.isAbsolute(appName)) return appName
  const name = path.win32.parse(appName).name
  const probeMs = Math.max(1, Math.min(4_000, timeoutMs))
  const result = await probeDesktopSoftware('windows_pc', name, 30, probeMs, AbortSignal.timeout(probeMs)).catch(() => undefined)
  const candidates = (result?.candidates ?? []).filter(candidate => /\.(?:exe|com|lnk)$/iu.test(candidate.path))
  const key = name.toLowerCase()
  const match = candidates.find(candidate =>
    path.win32.parse(candidate.name).name.toLowerCase() === key ||
    path.win32.parse(candidate.path).name.toLowerCase() === key)
  return match?.path ?? appName
}

async function macosAppExecutable(appName: string, cwd: string, timeoutMs: number): Promise<string> {
  const localPath = path.resolve(cwd, appName)
  const bundleName = appName.toLowerCase().endsWith('.app') ? appName : `${appName}.app`
  const bundles = path.basename(appName) === appName
    ? [path.resolve(cwd, bundleName), path.join('/Applications', bundleName),
      path.join('/System/Applications', bundleName), path.join(os.homedir(), 'Applications', bundleName)]
    : appName.toLowerCase().endsWith('.app') ? [localPath] : []
  for (const bundle of bundles) {
    if (!(await lstat(bundle).catch(() => undefined))?.isDirectory()) continue
    const { stdout } = await defaultRunCommand('/usr/libexec/PlistBuddy', [
      '-c', 'Print :CFBundleExecutable', path.join(bundle, 'Contents', 'Info.plist'),
    ], timeoutMs, { env: desktopChildEnvironment() })
    const name = stdout.trim()
    if (!name || name === '.' || name === '..' || path.basename(name) !== name || controlCharacters.test(name)) {
      throw new TypeError('Invalid application executable')
    }
    return path.join(bundle, 'Contents', 'MacOS', name)
  }
  return path.basename(appName) === appName ? appName : localPath
}

const windowsProcessListScript = `
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$property = if ($request.sortBy -eq 'cpu') { 'CPU' } else { 'WorkingSet64' }
$rows = @(Get-Process | Sort-Object -Property $property -Descending |
  Select-Object -First ([int]$request.limit) | ForEach-Object {
    $row = @{
      pid = $_.Id
      name = $_.ProcessName
      memoryMb = [Math]::Round($_.WorkingSet64 / 1MB, 2)
      cpuSeconds = [Math]::Round([double]$_.CPU, 2)
    }
    $title = $_.MainWindowTitle
    if ($title) { $row.windowTitle = $title.Substring(0, [Math]::Min(512, $title.Length)) }
    $row
  })
[Console]::Write((ConvertTo-Json -InputObject $rows -Compress))
`

const windowsDiskListScript = `
$rows = @(foreach ($drive in [IO.DriveInfo]::GetDrives()) {
  if ($drive.IsReady) {
    try {
      @{
        name = $drive.Name.TrimEnd([char]92)
        label = $drive.VolumeLabel
        totalBytes = $drive.TotalSize
        freeBytes = $drive.TotalFreeSpace
      }
    } catch [IO.IOException] { }
  }
})
[Console]::Write((ConvertTo-Json -InputObject $rows -Compress))
`

// With -a, TCP rows whose peer is the zero endpoint are listeners. The
// endpoint test also works when netstat localizes the TCP state column.
const windowsPortListScript = String.raw`
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$ports = [Collections.Generic.List[object]]::new()
$processNames = @{}
& ([IO.Path]::Combine($env:SystemRoot, 'System32', 'netstat.exe')) -ano | ForEach-Object {
  if ($ports.Count -lt $request.limit -and $_ -match '^\s*(TCP|UDP)\s+(\S+)\s+(\S+)\s+(?:\S+\s+)?(\d+)\s*$') {
    $protocol = $Matches[1]
    $local = $Matches[2]
    $peer = $Matches[3]
    $owner = [int]$Matches[4]
    if (($protocol -eq 'UDP' -or $peer -in @('0.0.0.0:0', '[::]:0')) -and $local -match '^(.+):(\d+)$') {
      $address = $Matches[1].Trim([char[]]'[]')
      $port = [int]$Matches[2]
      if ($port -gt 0 -and ($null -eq $request.port -or $port -eq $request.port)) {
        if (!$processNames.ContainsKey($owner)) {
          $processNames[$owner] = [string](Get-Process -Id $owner -ErrorAction SilentlyContinue).ProcessName
        }
        $ports.Add(@{ protocol = $protocol.ToLowerInvariant(); localAddress = $address; localPort = $port
          pid = $owner; processName = $processNames[$owner] })
      }
    }
  }
}
if ($LASTEXITCODE -ne 0) { throw 'Could not read local endpoints' }
[Console]::Write((ConvertTo-Json -InputObject ($ports.ToArray()) -Compress))
`

const windowsMediaKeys = {
  mute_toggle: 0xAD, volume_down: 0xAE, volume_up: 0xAF, next_track: 0xB0, prev_track: 0xB1, play_pause: 0xB3,
} satisfies Record<PcDesktopMediaAction, number>

const windowsMediaScript = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ShilohMediaKeys {
  [DllImport("user32.dll")]
  public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extraInfo);
}
'@
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
for ($i = 0; $i -lt $request.steps; $i++) {
  [ShilohMediaKeys]::keybd_event($request.key, 0, 0, [UIntPtr]::Zero)
  [ShilohMediaKeys]::keybd_event($request.key, 0, 2, [UIntPtr]::Zero)
}
`

const macosMediaKeys = {
  volume_up: 0, volume_down: 1, mute_toggle: 7, play_pause: 16, next_track: 17, prev_track: 18,
} satisfies Record<PcDesktopMediaAction, number>

const macosMediaScript = `
ObjC.import('AppKit')
ObjC.import('ApplicationServices')
function run(argv) {
  if (!$.AXIsProcessTrusted()) throw new Error('Accessibility permission is required')
  const [key, steps] = argv.map(Number)
  for (let index = 0; index < steps; index++) {
    for (const state of [0x0a, 0x0b]) {
      const event = $.NSEvent.otherEventWithTypeLocationModifierFlagsTimestampWindowNumberContextSubtypeData1Data2(
        14, $.NSMakePoint(0, 0), state << 8, 0, 0, null, 8, (key << 16) | (state << 8), -1)
      $.CGEventPost(0, event.CGEvent)
    }
  }
}
`

const windowsTerminateScript = `
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$target = [Diagnostics.Process]::GetProcessById([int]$request.pid)
try {
  $null = $target.Handle
  $target.Refresh()
  if ($target.HasExited -or ![string]::Equals($target.ProcessName, $request.name, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Process identity changed'
  }
  $target.Kill()
} finally {
  $target.Dispose()
}
`

function parseWindowsRows<T>(stdout: string): T[] {
  const rows: unknown = JSON.parse(stdout)
  if (!Array.isArray(rows)) throw new Error('Invalid desktop inspection result')
  return rows as T[]
}

function roundDesktopMetric(value: number): number {
  return Math.round(value * 100) / 100
}

function diskInfo(name: string, label: string, total: number, free: number): PcDesktopDiskInfo {
  const available = Math.max(0, Math.min(total, free))
  const used = total - available
  return {
    name, label,
    totalGb: roundDesktopMetric(total / bytesPerGb),
    freeGb: roundDesktopMetric(available / bytesPerGb),
    usedGb: roundDesktopMetric(used / bytesPerGb),
    usedPercent: total > 0 ? roundDesktopMetric(100 * used / total) : 0,
  }
}

function parseMacosProcesses(stdout: string): PcDesktopProcessInfo[] {
  const processes: PcDesktopProcessInfo[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    const fields = /^\s*(\d+)\s+(\d+)\s+(\d+(?:-\d+)?(?::\d+){0,2}(?:\.\d+)?)\s+(.+)$/u.exec(line)
    if (!fields) continue
    const [, pid, rss, time, executable] = fields
    if (!time || !executable) continue
    const [daysOrClock, clock] = time.split('-')
    const days = clock === undefined ? 0 : Number(daysOrClock)
    const elapsed = (clock ?? time).split(':').reduce((total, value) => total * 60 + Number(value), 0)
    const cpuSeconds = days * 86_400 + elapsed
    processes.push({ pid: Number(pid), name: path.posix.basename(executable), memoryMb: Number(rss) / 1024, cpuSeconds })
  }
  return processes
}

function parseMacosPorts(
  stdout: string, protocol: PcDesktopPortInfo['protocol'], requestedPort: number | undefined, limit: number,
): PcDesktopPortInfo[] {
  if (limit === 0) return []
  const ports: PcDesktopPortInfo[] = []
  let pid = 0
  let processName = ''
  for (const line of stdout.split('\n')) {
    const value = line.slice(1)
    if (line.startsWith('p')) {
      pid = Number(value)
      processName = ''
    } else if (line.startsWith('c')) {
      processName = value
    } else if (line.startsWith('n') && pid > 0 && !value.includes('->')) {
      const endpoint = /^(.+):(\d+)$/u.exec(value)
      if (!endpoint?.[1]) continue
      const localPort = Number(endpoint[2])
      if (localPort < 1 || localPort > 65535 || (requestedPort !== undefined && requestedPort !== localPort)) continue
      ports.push({ protocol, localAddress: endpoint[1].replace(/^\[|\]$/gu, ''), localPort, pid, processName })
      if (ports.length === limit) break
    }
  }
  return ports
}

const desktopEnvironmentNames = new Set([
  'APPDATA', 'COMSPEC', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LOCALAPPDATA',
  'LOGNAME', 'PATH', 'PATHEXT', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'SYSTEMDRIVE',
  'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'USER', 'USERNAME', 'USERPROFILE', 'WINDIR',
])

function desktopChildEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => desktopEnvironmentNames.has(name.toUpperCase())))
}

function validateLocalKillTarget(pid: number, processName?: string): void {
  validateKillTarget({
    pid, selfPid: process.pid, parentPid: process.ppid,
    ...(processName === undefined ? {} : { processName }),
  })
}

function limitShellOutput(output: ShellOutput, byteLimit = maxShellOutputBytes): ShellOutput {
  const stdout = Buffer.from(output.stdout)
  const stderr = Buffer.from(output.stderr)
  if (stdout.length + stderr.length <= byteLimit) return output
  return {
    ...output,
    stdout: new StringDecoder('utf8').write(stdout.subarray(0, byteLimit)),
    stderr: new StringDecoder('utf8').write(stderr.subarray(0, Math.max(0, byteLimit - stdout.length))),
    truncated: true,
  }
}

function runBoundedShell(
  executable: string, args: readonly string[], cwd: string | undefined, timeoutMs: number, signal?: AbortSignal,
  maxOutputBytes = maxShellOutputBytes,
): Promise<ShellOutput> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DesktopShellInterrupted('Desktop shell command was cancelled'))
      return
    }
    const child = spawn(executable, args, {
      cwd, env: desktopChildEnvironment(), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let remaining = maxOutputBytes
    let truncated = false
    let settled = false
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const collect = (buffers: Buffer[]) => (chunk: Buffer) => {
      const length = Math.min(chunk.length, remaining)
      if (length > 0) buffers.push(chunk.subarray(0, length))
      remaining -= length
      if (length < chunk.length) truncated = true
    }
    const killProcessTree = () => {
      if (process.platform !== 'win32' || !child.pid) return
      try { execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {}) }
      catch { /* The process may already have exited. */ }
    }
    const interrupt = (message: string) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      signal?.removeEventListener('abort', abort)
      reject(new DesktopShellInterrupted(message))
      killProcessTree()
      child.kill('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const deadline = setTimeout(() => interrupt('Desktop shell command timed out'), timeoutMs)
    const abort = () => interrupt('Desktop shell command was cancelled')
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    child.once('error', () => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      signal?.removeEventListener('abort', abort)
      reject(new Error('Could not start desktop shell command'))
    })
    child.once('close', exitCode => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      signal?.removeEventListener('abort', abort)
      if (exitCode === null) {
        reject(new DesktopShellInterrupted('Desktop shell command was interrupted'))
        return
      }
      resolve(limitShellOutput({
        stdout: new StringDecoder('utf8').write(Buffer.concat(stdout)),
        stderr: new StringDecoder('utf8').write(Buffer.concat(stderr)),
        exitCode, truncated,
      }, maxOutputBytes))
    })
  })
}

export function createPcDesktopAdapters(
  platform: PcDesktopPlatform,
  now: () => number = Date.now,
  _allowlist?: Pick<PcDesktopAllowlistConfig, 'allowShellCommands'>,
) {
  const windows = platform === 'windows_pc'

  async function readProcessName(pid: number, timeoutMs: number): Promise<string | undefined> {
    readInteger(pid, 'process PID', 1)
    if (windows) {
      const { stdout } = await runPowerShell(
        '$target = Get-Process -Id ([int][Console]::In.ReadToEnd()) -ErrorAction SilentlyContinue\n' +
        'if ($target) { [Console]::Write($target.ProcessName) }', timeoutMs, { stdin: String(pid) },
      )
      return stdout || undefined
    }
    const { stdout } = await defaultRunCommand('/bin/ps', ['-ww', '-p', String(pid), '-o', 'comm='], timeoutMs, { emptyOnExitOne: true })
    return stdout.trim() ? path.posix.basename(stdout.trim()) : undefined
  }

  return {
    readSystemInfo() {
      return {
        hostname: os.hostname(), platform, release: os.release(), arch: os.arch(),
        uptimeSeconds: os.uptime(), cpuCount: os.cpus().length,
        memoryTotalBytes: os.totalmem(), memoryFreeBytes: os.freemem(),
      }
    },
    async listProcesses({ sortBy = 'memory', limit: requestedLimit } = {}, timeoutMs = commandTimeoutMs) {
      const limit = clampPcProcessLimit(requestedLimit)
      if (windows) {
        const { stdout } = await runPowerShell(windowsProcessListScript, timeoutMs, { stdin: JSON.stringify({ sortBy, limit }) })
        return parseWindowsRows<PcDesktopProcessInfo>(stdout)
      }
      const { stdout } = await defaultRunCommand('/bin/ps', ['-A', '-ww', '-o', 'pid=', '-o', 'rss=', '-o', 'time=', '-o', 'comm='], timeoutMs)
      const order = sortBy === 'cpu' ? 'cpuSeconds' : 'memoryMb'
      return parseMacosProcesses(stdout).sort((a, b) => b[order] - a[order]).slice(0, limit)
    },
    async listDisks(timeoutMs = commandTimeoutMs) {
      if (windows) {
        const { stdout } = await runPowerShell(windowsDiskListScript, timeoutMs)
        return parseWindowsRows<{ name: string; label: string; totalBytes: number; freeBytes: number }>(stdout)
          .map(drive => diskInfo(drive.name, drive.label, drive.totalBytes, drive.freeBytes))
      }
      const { stdout } = await defaultRunCommand('/bin/df', ['-kP', '-l'], timeoutMs)
      return parseDfPosixOutput(stdout).filter(drive => drive.filesystem.startsWith('/dev/')).slice(0, 100)
        .map(drive => diskInfo(drive.filesystem, path.posix.basename(drive.mount) || drive.mount,
          drive.sizeKb * 1024, drive.availableKb * 1024))
    },
    async listNetworkPorts({ port, limit: requestedLimit } = {}, timeoutMs = commandTimeoutMs) {
      const limit = clampPcPortLimit(requestedLimit)
      if (windows) {
        const { stdout } = await runPowerShell(windowsPortListScript, timeoutMs, { stdin: JSON.stringify({ port, limit }) })
        return parseWindowsRows<PcDesktopPortInfo>(stdout)
      }
      const filter = port === undefined ? '' : ':' + port
      const lsof = (protocol: 'TCP' | 'UDP', args: readonly string[]) => defaultRunCommand('/usr/sbin/lsof',
        ['-nP', '-w', ...args, '-i' + protocol + filter, '-Fpcn'], timeoutMs, { emptyOnExitOne: true })
      const [tcp, udp] = await Promise.all([lsof('TCP', ['-a', '-sTCP:LISTEN']), lsof('UDP', [])])
      const listeners = parseMacosPorts(tcp.stdout, 'tcp', port, limit)
      return [...listeners, ...parseMacosPorts(udp.stdout, 'udp', port, limit - listeners.length)]
    },
    searchFiles: searchDesktopFiles,
    async readClipboard(timeoutMs) {
      const { stdout } = windows
        ? await runPowerShell(`
Add-Type -AssemblyName System.Windows.Forms
[Console]::Write([Windows.Forms.Clipboard]::GetText())
`, timeoutMs)
        : await defaultRunCommand('/usr/bin/pbpaste', [], timeoutMs)
      return stdout
    },
    async writeClipboard(text, timeoutMs) {
      if (windows) {
        await runPowerShell(`
Add-Type -AssemblyName System.Windows.Forms
$text = [Console]::In.ReadToEnd()
if ($text.Length -eq 0) { [Windows.Forms.Clipboard]::Clear() }
else { [Windows.Forms.Clipboard]::SetText($text) }
`, timeoutMs, { stdin: text })
      } else {
        await defaultRunCommand('/usr/bin/pbcopy', [], timeoutMs, { stdin: text })
      }
    },
    async readActiveWindow(timeoutMs) {
      const { stdout } = windows
        ? await runPowerShell(windowsActiveWindowScript, timeoutMs)
        : await defaultRunCommand('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macosActiveWindowScript], timeoutMs)
      const window = JSON.parse(stdout) as Omit<PcDesktopWindowInfo, 'capturedAt'>
      return { ...window, capturedAt: now() }
    },
    async captureScreen(timeoutMs) {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'shiloh-pc-screen-'))
      try {
        const imagePath = path.join(directory, 'screen.png')
        if (windows) await runPowerShell(windowsCaptureScript, timeoutMs, { stdin: imagePath })
        else await defaultRunCommand('/usr/sbin/screencapture', ['-x', '-m', '-t', 'png', imagePath], timeoutMs)
        const image = await readBoundedFile(imagePath, maxScreenBytes)
        if (image.length < 24 || image.toString('hex', 0, 8) !== '89504e470d0a1a0a') {
          throw new Error('Invalid PNG capture')
        }
        return {
          mime: 'image/png', width: image.readUInt32BE(16), height: image.readUInt32BE(20),
          base64: image.toString('base64'), capturedAt: now(),
        }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
    async notifyDesktop(title, message, timeoutMs) {
      if (windows) {
        await runPowerShell(`
$notification = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$desktop = New-Object -ComObject WScript.Shell
$null = $desktop.Popup($notification.message, 3, $notification.title, 64)
`, timeoutMs, { stdin: JSON.stringify({ title, message }) })
      } else {
        await defaultRunCommand('/usr/bin/osascript', [
          '-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)',
          '-e', 'end run', '--', title, message,
        ], timeoutMs)
      }
    },
    async launchApp(appName, timeoutMs, cwd?: string, leased = false) {
      const env = desktopChildEnvironment()
      if (!windows && cwd === undefined) {
        await defaultRunCommand('/usr/bin/open', ['-a', appName], timeoutMs, { env })
        return
      }
      const deadline = performance.now() + timeoutMs
      let executable = windows ? await windowsAppExecutable(appName, Math.floor(timeoutMs / 2))
        : await macosAppExecutable(appName, cwd ?? process.cwd(), timeoutMs)
      if (/[\\/]/u.test(executable)) executable = path.resolve(cwd ?? process.cwd(), executable)
      const remaining = Math.floor(deadline - performance.now())
      if (remaining < 1) throw new DesktopShellInterrupted('Application launch timed out')
      if (windows && executable.toLowerCase().endsWith('.lnk')) {
        if (leased) throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Shortcut arguments need individual Owner approval')
        await runPowerShell(windowsShortcutLaunchScript, remaining, { stdin: JSON.stringify({ path: executable, cwd }), env })
      } else {
        await defaultRunCommand(process.execPath, ['--input-type=module', '-e', detachedLaunchScript, '--', executable], remaining, { cwd, env })
      }
    },
    runCommand: (executable, args, timeoutMs, signal, cwd) => defaultRunCommand(executable, args, timeoutMs,
      { ...(signal === undefined ? {} : { signal }), cwd, env: desktopChildEnvironment() }),
    async openTarget(kind, target, timeoutMs) {
      const validated = kind === 'url' ? validateHttpTargetUrl(target) : target
      const env = desktopChildEnvironment()
      if (windows) {
        await runPowerShell('Start-Process -FilePath ([Console]::In.ReadToEnd())', timeoutMs, { stdin: validated, env })
      } else {
        await defaultRunCommand('/usr/bin/open', ['--', validated], timeoutMs, { env })
      }
    },
    async controlMedia(action, steps, timeoutMs) {
      if (windows) {
        await runPowerShell(windowsMediaScript, timeoutMs, { stdin: JSON.stringify({ key: windowsMediaKeys[action], steps }) })
      } else {
        await defaultRunCommand('/usr/bin/osascript', [
          '-l', 'JavaScript', '-e', macosMediaScript, '--', String(macosMediaKeys[action]), String(steps),
        ], timeoutMs)
      }
    },
    readProcessName,
    async killProcess(pid, verifiedName, timeoutMs) {
      validateLocalKillTarget(pid, verifiedName)
      if (windows) {
        await runPowerShell(windowsTerminateScript, timeoutMs, { stdin: JSON.stringify({ pid, name: verifiedName }) })
      } else {
        const currentName = await readProcessName(pid, timeoutMs)
        if (currentName !== verifiedName) throw new TypeError('Process identity changed')
        process.kill(pid, 'SIGTERM')
      }
    },
    runShell(command, cwd, timeoutMs, signal?: AbortSignal) {
      const validated = validateShellCommand(command)
      return windows
        ? runBoundedShell(powerShellExecutable, powerShellArgs(validated), cwd, timeoutMs, signal)
        : runBoundedShell('/bin/sh', ['-c', validated], cwd, timeoutMs, signal)
    },
    async lockScreen(timeoutMs) {
      if (windows) await defaultRunCommand(windowsSystemPath('rundll32.exe'), ['user32.dll,LockWorkStation'], timeoutMs)
      else await defaultRunCommand('/usr/bin/pmset', ['displaysleepnow'], timeoutMs)
    },
  } satisfies DesktopAdapters
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

async function resolveCanonicalRoots(roots: readonly string[]): Promise<readonly string[]> {
  const canonical = new Set<string>()
  for (const root of roots) {
    try {
      const directory = await realpath(root)
      if ((await lstat(directory)).isDirectory()) canonical.add(directory)
    } catch (error) {
      if (!isMissingFile(error)) throw error
    }
  }
  return [...canonical]
}

function readString(value: unknown, label: string, maxBytes: number, allowEmpty = false): string {
  if (typeof value !== 'string' || !allowEmpty && !value.trim()) throw new TypeError(`Invalid ${label}`)
  if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new RangeError(`${label} exceeds its byte limit`)
  return value
}

function readRequestedPath(value: unknown): string {
  const requested = readString(value, 'path', maxPathBytes)
  if (controlCharacters.test(requested) || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(requested) ||
      process.platform === 'win32' &&
      (/^[\\/]{2}[.?][\\/]/u.test(requested) || requested.replace(/^[a-z]:/iu, '').includes(':'))) {
    throw new TypeError('Invalid path')
  }
  return path.resolve(requested)
}

function readExecutable(value: unknown): string {
  const executable = readString(value, 'executable', maxPathBytes)
  if (controlCharacters.test(executable)) throw new TypeError('Invalid executable')
  return executable
}

function readArguments(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maxCommandArgs) throw new TypeError('Invalid command arguments')
  return value.map(argument => {
    const arg = readString(argument, 'command argument', maxCommandArgBytes, true)
    if (controlCharacters.test(arg)) throw new TypeError('Invalid command argument')
    return arg
  })
}

async function findHelpExecutable(executable: string): Promise<string> {
  if (/[\\/]/u.test(executable) || path.isAbsolute(executable)) return readRequestedPath(executable)
  if (process.platform === 'win32' && (executable.includes(':') || /[ .]$/u.test(executable))) throw new TypeError('Invalid executable')
  const windows = process.platform === 'win32'
  const names = windows && !path.extname(executable) ? [executable + '.exe', executable + '.com'] : [executable]
  const directories = (process.env.PATH ?? '').split(path.delimiter).slice(0, 96)
  for (const directory of directories) {
    if (!path.isAbsolute(directory) || classifyPcPathSensitivity(directory) === 'sensitive') continue
    for (const name of names) {
      const candidate = path.join(directory, name)
      const metadata = await lstat(candidate).catch(() => undefined)
      if ((metadata?.isFile() || metadata?.isSymbolicLink()) && await access(candidate, constants.X_OK).then(() => true, () => false)) {
        return candidate
      }
    }
  }
  throw new TypeError('Help executable was not found on PATH')
}

function readInteger(value: unknown, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError('Invalid ' + label)
  }
  return value
}

async function readBoundedFile(filePath: string, maxBytes: number, verifyPath = false, signal?: AbortSignal): Promise<Buffer> {
  const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const metadata = await file.stat({ bigint: true })
    if (!metadata.isFile()) throw new TypeError('Expected a regular file')
    if (metadata.size > BigInt(maxBytes)) throw new RangeError('File exceeds its byte limit')
    if (verifyPath) {
      const currentPath = await realpath(filePath)
      if (filePath !== currentPath) throw new TypeError('File path changed while opening')
      const current = await lstat(currentPath, { bigint: true })
      if (!current.isFile() || current.dev !== metadata.dev || current.ino !== metadata.ino) {
        throw new TypeError('File changed while opening')
      }
    }
    const data = Buffer.allocUnsafe(maxBytes + 1)
    let total = 0
    while (total < data.length) {
      throwIfAborted(signal)
      const { bytesRead } = await file.read(data, total, data.length - total)
      if (!bytesRead) break
      total += bytesRead
    }
    if (total > maxBytes) throw new RangeError('File exceeds its byte limit')
    return data.subarray(0, total)
  } finally {
    await file.close()
  }
}

const ignoredSearchNames = new Set(['.git', 'node_modules'])
const nonTextControls = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/u

function isSkippableSearchError(error: unknown): boolean {
  return isMissingFile(error) || (error instanceof Error && 'code' in error &&
    (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'ELOOP'))
}

function isSearchPath(candidate: string, roots: readonly string[]): boolean {
  return Buffer.byteLength(candidate, 'utf8') <= maxPathBytes && isPathWithinCanonicalRoots(candidate, roots) &&
    !candidate.split(path.sep).some(name => ignoredSearchNames.has(name.toLowerCase()))
}

function decodeSearchText(data: Buffer): string | undefined {
  const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le'
    : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8'
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(data)
    return nonTextControls.test(text) ? undefined : text
  } catch {
    return undefined
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DesktopShellInterrupted('Desktop tool execution was cancelled')
}

function shellLiteralTokens(command: string): string[] {
  if (/[`$%^*?~]|--%/u.test(command) || process.platform !== 'win32' && command.includes('\\')) {
    throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Shell expansion requires individual Owner approval')
  }
  const tokens: string[] = []
  let end = 0
  for (const match of command.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'|&;()<>])+/gu)) {
    if (/[^\s|&;()<>]/u.test(command.slice(end, match.index))) {
      throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Shell quoting requires individual Owner approval')
    }
    tokens.push(match[0].replace(/["']/gu, ''))
    end = match.index + match[0].length
  }
  if (/[^\s|&;()<>]/u.test(command.slice(end))) {
    throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Shell quoting requires individual Owner approval')
  }
  return tokens
}

async function searchDesktopFiles({
  canonicalRoots, query, contentQuery, limit, maxFileBytes, signal, canReadPath,
}: FileSearchOptions): Promise<FileSearchResult> {
  const matches: PcDesktopFileSearchMatch[] = []
  const filenameSubstring = query.toLowerCase()
  const contentSubstring = contentQuery?.toLowerCase()
  const queue = canonicalRoots.map(directory => ({ directory, depth: 0 }))
  const visited = new Set<string>()
  let scannedEntries = 0
  let scannedFiles = 0
  let truncated = false

  for (const { directory, depth } of queue) {
    throwIfAborted(signal)
    if (visited.has(directory) || !isSearchPath(directory, canonicalRoots)) continue
    if (canReadPath && !canReadPath(directory)) continue
    visited.add(directory)
    try {
      if (await realpath(directory) !== directory) continue
      const handle = await opendir(directory)
      for await (const entry of handle) {
        throwIfAborted(signal)
        if (scannedEntries++ === maxSearchEntries) return { matches, truncated: true }
        if (entry.isSymbolicLink() || ignoredSearchNames.has(entry.name.toLowerCase())) continue
        const candidate = path.join(directory, entry.name)
        if (!isSearchPath(candidate, canonicalRoots)) continue
        if (canReadPath && !canReadPath(candidate)) continue
        if (entry.isDirectory()) {
          if (depth < maxSearchDepth) queue.push({ directory: candidate, depth: depth + 1 })
          else truncated = true
          continue
        }
        if (!entry.isFile()) continue
        if (!entry.name.toLowerCase().includes(filenameSubstring)) continue
        if (scannedFiles === maxSearchFiles) return { matches, truncated: true }
        try {
          if (await realpath(candidate) !== candidate) continue
          const data = await readBoundedFile(candidate, maxFileBytes, true, signal)
          scannedFiles++
          const text = decodeSearchText(data)
          if (text === undefined || (contentSubstring !== undefined && !text.toLowerCase().includes(contentSubstring))) continue
          if (matches.length === limit) return { matches, truncated: true }
          matches.push({ path: candidate, name: entry.name, sizeBytes: data.length })
        } catch (error) {
          if (!isSkippableSearchError(error) && !(error instanceof TypeError || error instanceof RangeError)) throw error
        }
      }
    } catch (error) {
      if (!isSkippableSearchError(error)) throw error
    }
  }
  return { matches, truncated }
}

async function listDirectory(directory: string, maxEntries: number, skip: (candidate: string) => boolean) {
  const entries: PcDesktopFileEntry[] = []
  const handle = await opendir(directory)
  let scanned = 0
  for await (const entry of handle) {
    if (entries.length === maxEntries || scanned++ >= maxSearchEntries) return { path: directory, entries, truncated: true }
    if (skip(path.join(directory, entry.name))) continue
    try {
      const details = await lstat(path.join(directory, entry.name))
      entries.push({
        name: entry.name,
        kind: details.isDirectory() ? 'directory' : details.isFile() ? 'file' : 'other',
        sizeBytes: details.size,
        mtimeMs: details.mtimeMs,
      })
    } catch (error) {
      if (!isMissingFile(error)) throw error
    }
  }
  return { path: directory, entries, truncated: false }
}

async function writeTextFile(parent: string, name: string, content: string, allowReplace: boolean) {
  if (process.platform === 'win32' &&
      (/[ .]$/u.test(name) || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu.test(name))) {
    throw new TypeError('Invalid file name')
  }
  const target = path.join(parent, name)
  let mode = 0o600
  try {
    const existing = await lstat(target)
    if (!allowReplace) throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Replacing an existing file requires individual Owner approval')
    if (existing.isSymbolicLink()) throw new TypeError('Cannot write through a symbolic link')
    if (!existing.isFile()) throw new TypeError('Expected a regular file')
    mode = existing.mode & 0o777
  } catch (error) {
    if (!isMissingFile(error)) throw error
  }
  const temporary = path.join(parent, `.shiloh-write-${randomUUID()}`)
  const file = await open(temporary, 'wx', mode)
  try {
    try { await file.writeFile(content, 'utf8') }
    finally { await file.close() }
    if (await realpath(parent) !== parent) throw new TypeError('Target directory changed while writing')
    if (allowReplace) await rename(temporary, target)
    else {
      try { await link(temporary, target) }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
          throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Replacing an existing file requires individual Owner approval')
        }
        throw error
      }
    }
  } finally {
    await rm(temporary, { force: true })
  }
  return target
}

const windowsExecutableOrLinkExtensions = new Set([
  '.exe', '.com', '.bat', '.cmd', '.ps1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta', '.scr', '.cpl',
  '.msi', '.msp', '.lnk', '.url', '.website', '.pif', '.scf', '.appref-ms', '.application', '.reg', '.msc',
  '.library-ms', '.search-ms', '.settingcontent-ms', '.appx', '.appxbundle', '.msix', '.msixbundle', '.appinstaller',
])
const macosExecutableOrLinkExtensions = new Set([
  '.app', '.command', '.workflow', '.terminal', '.inetloc', '.fileloc', '.webloc', '.pkg', '.mpkg',
])

async function validateOpenPath(target: string, platform: PcDesktopPlatform): Promise<void> {
  const metadata = await lstat(target)
  if (!metadata.isFile() && !metadata.isDirectory()) throw new TypeError('Expected a file or directory')
  const extension = path.extname(target.trimEnd()).toLowerCase()
  const canExecuteOrRedirect = platform === 'windows_pc'
    ? metadata.isFile() && windowsExecutableOrLinkExtensions.has(extension)
    : macosExecutableOrLinkExtensions.has(extension) || (metadata.isFile() && (metadata.mode & 0o111) !== 0)
  if (canExecuteOrRedirect) throw new TypeError('Executable and shortcut targets cannot be opened by this tool')
}

function toolDescriptor(
  name: PcDesktopToolName,
  description: string,
  properties: Readonly<Record<string, unknown>> = {},
  required: readonly string[] = Object.keys(properties),
  timeoutMs?: number,
): DeviceToolDescriptor {
  const { riskTier, readOnly, reversible } = PC_DESKTOP_TOOL_RISK[name]
  return {
    name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    declaredRiskTier: riskTier, readOnly, reversible,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
}

function createCapabilities(maxFileBytes: number, allowScreenCapture: boolean): readonly DeviceToolDescriptor[] {
  const text = (maxLength: number) => ({ type: 'string', maxLength })
  const nonEmptyText = (maxLength: number) => ({ ...text(maxLength), minLength: 1 })
  const integer = (minimum: number, maximum: number, defaultValue?: number) => ({
    type: 'integer', minimum, maximum, ...(defaultValue === undefined ? {} : { default: defaultValue }),
  })
  const filePath = text(maxPathBytes)
  const args = { type: 'array', maxItems: maxCommandArgs, items: text(maxCommandArgBytes) }
  const jobId = nonEmptyText(128)
  return Object.freeze(sanitizeDeviceCapabilities([
    toolDescriptor('pc_system_info', 'Read desktop system information.'),
    toolDescriptor('pc_list_dir', 'List directory entries. Sensitive paths require Owner approval.', { path: filePath }),
    toolDescriptor('pc_read_file', 'Read a UTF-8 file. Sensitive paths require Owner approval.', { path: filePath }),
    toolDescriptor('pc_clipboard_read', 'Read text from the desktop clipboard.'),
    toolDescriptor('pc_active_window', 'Read the foreground application and window title.'),
    toolDescriptor('pc_capture_screen', 'Capture a PNG image of the desktop.'),
    toolDescriptor('pc_clipboard_write', 'Write text to the desktop clipboard.', { text: text(maxClipboardBytes) }),
    toolDescriptor('pc_notify_desktop', 'Show a desktop notification.', {
      title: text(maxNotificationTitleBytes), message: text(maxNotificationMessageBytes),
    }),
    toolDescriptor('pc_write_file', 'Write UTF-8 text to a file after Owner approval.', {
      path: filePath, content: text(maxFileBytes),
    }),
    toolDescriptor('pc_launch_app', 'Launch an application after Owner approval.', { appName: text(maxAppNameBytes), cwd: filePath }, ['appName']),
    toolDescriptor('pc_run_command', 'Run an executable with argv or a configured alias after Owner approval.', {
      executable: nonEmptyText(maxPathBytes), args, cwd: filePath,
      commandId: text(maxCommandIdBytes), extraArgs: args,
    }, []),
    toolDescriptor('pc_discover_software', 'Find installed applications and CLI tools by name.', {
      query: nonEmptyText(maxSearchQueryBytes), limit: integer(1, 50, 20),
    }, ['query'], 6_000),
    toolDescriptor('pc_inspect_tool_help', 'Show bounded help or version output from a CLI executable.', {
      executable: nonEmptyText(maxPathBytes), argument: { type: 'string', enum: helpArguments, default: '--help' },
    }, ['executable'], 6_000),
    toolDescriptor('pc_stat_path', 'Check existence, type, size, and modification time. Optionally hash a bounded regular file.', {
      path: filePath, sha256: { type: 'boolean' },
    }, ['path']),
    toolDescriptor('pc_job_start', 'Start a background job with either an executable and argv or a shell command after Owner approval.', {
      executable: nonEmptyText(maxPathBytes), args, command: nonEmptyText(PC_DESKTOP_MAX_SHELL_COMMAND_LENGTH),
      cwd: filePath, timeoutMs: integer(1, 1_800_000),
    }, []),
    toolDescriptor('pc_job_status', 'List managed jobs or check one job and read a page of its output.', {
      jobId, cursor: integer(0, Number.MAX_SAFE_INTEGER), limitBytes: integer(1, 131_072, 4096),
    }, []),
    toolDescriptor('pc_job_stop', 'Stop a managed background job.', { jobId }, ['jobId']),
    toolDescriptor('pc_process_list', '查看内存与进程排行。 List top processes by memory or cumulative CPU time, with total and free RAM.', {
      sortBy: { type: 'string', enum: ['memory', 'cpu'], default: 'memory' },
      limit: integer(1, 50, 15),
    }, []),
    toolDescriptor('pc_disk_usage', '查询磁盘空间。 Report total, free, and used space for local drives or volumes.'),
    toolDescriptor('pc_network_ports', '检查端口占用。 List local TCP listeners and bound UDP ports, optionally filtered by port number.', {
      port: integer(1, 65535), limit: integer(1, 100, 40),
    }, []),
    toolDescriptor('pc_search_files', '搜索本机文件。 Find text files at the selected path by filename substring and optional content substring, ignoring case.', {
      path: filePath, query: nonEmptyText(maxSearchQueryBytes), contentQuery: nonEmptyText(maxSearchContentQueryBytes), limit: integer(1, 50, 20),
    }, ['query']),
    toolDescriptor('pc_open_target', '打开网页或本机文件。 Open an HTTP(S) URL or a file or folder in the default desktop handler.', {
      kind: { type: 'string', enum: ['url', 'path'] },
      target: { ...nonEmptyText(maxPathBytes), description: 'HTTP(S) URL (up to ' + PC_DESKTOP_MAX_URL_LENGTH + ' characters) or a local path.' },
    }),
    toolDescriptor('pc_media_control', '控制音量与播放。 Adjust volume or send a playback control.', {
      action: { type: 'string', enum: PC_DESKTOP_MEDIA_ACTIONS },
      steps: { ...integer(1, 20), description: 'Number of volume steps (default 2). Playback and mute controls act once.' },
    }, ['action']),
    toolDescriptor('pc_kill_process', '结束指定进程。 Terminate a verified process by PID after Owner approval. Protected processes are blocked.', {
      pid: integer(1, Number.MAX_SAFE_INTEGER), expectedName: nonEmptyText(maxAppNameBytes),
    }, ['pid']),
    toolDescriptor('pc_run_shell', '执行受控命令。 Run a PowerShell or sh command after Owner approval.', {
      command: nonEmptyText(PC_DESKTOP_MAX_SHELL_COMMAND_LENGTH), cwd: nonEmptyText(maxPathBytes),
      timeoutMs: { type: 'integer', default: defaultShellTimeoutMs, description: 'Execution timeout clamped to 1000–60000 milliseconds.' },
    }, ['command'], maxShellTimeoutMs + 5_000),
    toolDescriptor('pc_lock_screen', '锁定电脑屏幕。 Lock the desktop after Owner approval.'),
  ].filter(tool => allowScreenCapture || tool.name !== 'pc_capture_screen')))
}

function parseToolArguments(frame: DeviceFrame<'invoke_tool'>, tool: DeviceToolDescriptor, maxJsonBytes: number): Record<string, unknown> {
  if (typeof frame.argumentsJson !== 'string' || Buffer.byteLength(frame.argumentsJson, 'utf8') > maxJsonBytes) {
    throw new TypeError('Invalid tool arguments size')
  }
  const value = parseDeviceToolArguments(frame.argumentsJson, tool)
  if ((tool.parameters.required as readonly string[]).some(key => !Object.hasOwn(value, key))) {
    throw new TypeError('Missing required tool argument')
  }
  return value
}

export function createPcDesktopNode(options: PcDesktopNodeOptions): PcDesktopNodeHandle {
  const deviceId = validateDeviceId(options.deviceId)
  const { name, platform, version = '1.0.0', now = Date.now } = options
  const allowlist = options.allowlist
  const allowedRoots = allowlist?.allowedRoots
    ?.filter(root => root.trim() && !controlCharacters.test(root))
    .map(root => path.resolve(root)) ?? []
  const protectedPaths = (options.protectedPaths ?? []).map(protectedPath => path.resolve(protectedPath))
  if (options.stateDir) protectedPaths.push(path.resolve(options.stateDir, '.pc-jobs.json'))
  const allowedCommands = allowlist?.allowedCommands?.map(command => ({
    ...command, baseArgs: [...(command.baseArgs ?? [])],
  })) ?? []
  const maxFileBytes = clampPcFileBytes(allowlist?.maxFileBytes)
  const maxDirEntries = clampPcDirEntries(allowlist?.maxDirEntries)
  const allowScreenCapture = allowlist?.allowScreenCapture === true
  const capabilities = createCapabilities(maxFileBytes, allowScreenCapture)
  // A JSON escape can use six bytes for a single content byte.
  const maxJsonBytes = 6 * (Math.max(maxFileBytes, maxClipboardBytes, maxCommandArgs * maxCommandArgBytes) + 2 * maxPathBytes) + 1024
  const defaults = createPcDesktopAdapters(platform, now)
  const jobs = createPcJobManager({ ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }), platform, env: desktopChildEnvironment() })
  const {
    readSystemInfo = defaults.readSystemInfo,
    readClipboard = defaults.readClipboard,
    writeClipboard = defaults.writeClipboard,
    readActiveWindow = defaults.readActiveWindow,
    captureScreen = defaults.captureScreen,
    notifyDesktop = defaults.notifyDesktop,
    launchApp = defaults.launchApp,
    runCommand = defaults.runCommand,
    listProcesses = defaults.listProcesses,
    listDisks = defaults.listDisks,
    listNetworkPorts = defaults.listNetworkPorts,
    searchFiles = defaults.searchFiles,
    openTarget = defaults.openTarget,
    controlMedia = defaults.controlMedia,
    readProcessName = defaults.readProcessName,
    killProcess = defaults.killProcess,
    runShell = defaults.runShell,
    lockScreen = defaults.lockScreen,
  } = options
  const windows = process.platform === 'win32'

  function isSensitive(candidate: string): boolean {
    return classifyPcPathSensitivity(candidate) === 'sensitive' ||
      isPathWithinCanonicalRoots(candidate, protectedPaths, windows)
  }

  function checkRead(requested: string, frame: DeviceFrame<'invoke_tool'>): void {
    if (frame.sensitiveReadApproved !== true && isSensitive(requested)) {
      throw new TypeError('SENSITIVE_PATH_APPROVAL_REQUIRED: ' + requested)
    }
  }

  async function readablePath(requested: string, frame: DeviceFrame<'invoke_tool'>): Promise<string> {
    checkRead(requested, frame)
    const canonical = await realpath(requested)
    checkRead(canonical, frame)
    if (frame.approvedReadPath !== undefined && (!frame.sensitiveReadApproved || canonical !== frame.approvedReadPath)) {
      throw new TypeError('Protected path changed after approval. Request a new confirmation.')
    }
    return canonical
  }

  function requestedLeaseRoot(requested: string, frame: DeviceFrame<'invoke_tool'>): string | undefined {
    if (frame.leaseWorkingDir === undefined) return undefined
    const leasePath = readRequestedPath(frame.leaseWorkingDir)
    if (isSensitive(requested) || isSensitive(leasePath) ||
        !isPathWithinCanonicalRoots(requested, [leasePath], windows)) {
      throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Path is outside the approved task scope')
    }
    return leasePath
  }

  async function checkLeasePath(requested: string, canonical: string, frame: DeviceFrame<'invoke_tool'>): Promise<void> {
    const leasePath = requestedLeaseRoot(requested, frame)
    if (leasePath === undefined) return
    const leaseRoot = await realpath(leasePath).catch(() => undefined)
    if (leaseRoot === undefined || isSensitive(canonical) || isSensitive(leaseRoot) ||
        !isPathWithinCanonicalRoots(leaseRoot, [leasePath], windows) ||
        !isPathWithinCanonicalRoots(leasePath, [leaseRoot], windows) ||
        !isPathWithinCanonicalRoots(canonical, [leaseRoot], windows)) {
      throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Path is outside the approved task scope')
    }
  }

  async function validatedCwd(value: unknown, frame: DeviceFrame<'invoke_tool'>): Promise<string | undefined> {
    const workingDir = value === undefined ? frame.leaseWorkingDir : value
    if (workingDir === undefined) return undefined
    const requested = readRequestedPath(workingDir)
    const leasePath = requestedLeaseRoot(requested, frame)
    const canonical = await realpath(requested).catch(error => {
      if (leasePath !== undefined) throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Working directory could not be verified')
      throw error
    })
    await checkLeasePath(requested, canonical, frame)
    if (!(await lstat(canonical)).isDirectory()) throw new TypeError('Expected a working directory')
    return canonical
  }

  function checkLeaseCommand(command: string, frame: DeviceFrame<'invoke_tool'>): void {
    if (frame.leaseWorkingDir !== undefined && isDestructiveCommandPattern(command)) {
      throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Destructive commands require individual Owner approval')
    }
  }

  async function checkLeaseArguments(
    values: readonly string[], cwd: string | undefined, frame: DeviceFrame<'invoke_tool'>,
  ): Promise<void> {
    if (frame.leaseWorkingDir === undefined) return
    if (cwd === undefined) throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Expected an approved working directory')
    for (const rawValue of values) {
      if (/^(?:-e|-c|--eval|--command|-command|-encodedcommand|--%)(?:$|=)/iu.test(rawValue)) {
        throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Nested execution requires individual Owner approval')
      }
      const value = rawValue.replace(/^-{1,2}[\w-]+=/u, '').replace(/^@/u, '')
      if (/^https?:\/\//iu.test(value)) continue
      if (/[\u0000-\u001f]/u.test(value) || /^(?:file:|[a-z]:(?![\\/]))/iu.test(value) ||
          /(?:\$[(\{]|%[^%]+%|^~)/u.test(value)) {
        throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Unable to verify an execution argument against the approved task scope')
      }
      const explicitPath = /[\\/]/u.test(value) || value === '.' || value.startsWith('.') ||
        (!value.startsWith('-') && /\.[\p{L}\d_-]{1,16}$/u.test(value))
      if (!value || (!explicitPath && (value.startsWith('-') || value.length > maxPathBytes))) continue
      try {
        const requested = readRequestedPath(path.isAbsolute(value) ? value : cwd + path.sep + value)
        requestedLeaseRoot(requested, frame)
        let ancestor = requested
        let canonical: string
        for (;;) {
          try {
            canonical = await realpath(ancestor)
            break
          } catch (error) {
            if (!isMissingFile(error)) throw error
            const unresolved = await lstat(ancestor).catch(error => {
              if (!isMissingFile(error)) throw error
            })
            if (unresolved) throw new TypeError('Unresolved link in execution argument')
            if (!explicitPath && ancestor === requested) { canonical = requested; break }
            const parent = path.dirname(ancestor)
            if (parent === ancestor) throw error
            ancestor = parent
          }
        }
        const target = path.resolve(canonical, path.relative(ancestor, requested))
        await checkLeasePath(requested, target, frame)
      } catch {
        throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: Unable to verify an execution argument against the approved task scope')
      }
    }
  }

  async function checkLeasedShell(command: string, cwd: string | undefined, frame: DeviceFrame<'invoke_tool'>): Promise<void> {
    if (frame.leaseWorkingDir === undefined) return
    checkLeaseCommand(command, frame)
    await checkLeaseArguments(shellLiteralTokens(command), cwd, frame)
  }

  async function runTool(
    toolName: string, input: Record<string, unknown>, timeoutMs: number, signal: AbortSignal,
    frame: DeviceFrame<'invoke_tool'>,
  ) {
    throwIfAborted(signal)
    switch (toolName) {
      case 'pc_system_info': return readSystemInfo()
      case 'pc_list_dir': {
        const directory = await readablePath(readRequestedPath(input.path), frame)
        const approvedDirectory = frame.sensitiveReadApproved === true && isSensitive(directory)
        return listDirectory(directory, maxDirEntries, candidate => !approvedDirectory && isSensitive(candidate))
      }
      case 'pc_read_file': {
        const filePath = await readablePath(readRequestedPath(input.path), frame)
        const data = await readBoundedFile(filePath, maxFileBytes, true, signal)
        return { path: filePath, content: data.toString('utf8'), sizeBytes: data.length }
      }
      case 'pc_write_file': {
        const requested = readRequestedPath(input.path)
        requestedLeaseRoot(requested, frame)
        const content = readString(input.content, 'file content', maxFileBytes, true)
        const parent = await realpath(path.dirname(requested))
        const candidate = path.join(parent, path.basename(requested))
        await checkLeasePath(requested, candidate, frame)
        const filePath = await writeTextFile(parent, path.basename(requested), content, frame.leaseWorkingDir === undefined)
        return { path: filePath, sizeBytes: Buffer.byteLength(content, 'utf8') }
      }
      case 'pc_clipboard_read': {
        const text = readString(await readClipboard(timeoutMs), 'clipboard text', maxClipboardBytes, true)
        return { text }
      }
      case 'pc_clipboard_write': {
        const text = readString(input.text, 'clipboard text', maxClipboardBytes, true)
        if (text.includes('\0')) throw new TypeError('Invalid clipboard text')
        await writeClipboard(text, timeoutMs)
        return { ok: true }
      }
      case 'pc_active_window': {
        const window = await readActiveWindow(timeoutMs)
        if (window.appName.toLowerCase() !== 'shilohcompanion') return window
        const previous = options.getLastExternalWindow?.()
        if (previous && previous.appName.toLowerCase() !== 'shilohcompanion') {
          const age = now() - previous.capturedAt
          if (age >= 0 && age <= maxExternalWindowAgeMs) return previous
        }
        return window
      }
      case 'pc_capture_screen': return captureScreen(timeoutMs)
      case 'pc_notify_desktop': {
        const title = readString(input.title, 'notification title', maxNotificationTitleBytes)
        const message = readString(input.message, 'notification message', maxNotificationMessageBytes)
        if (title.includes('\0') || message.includes('\0')) throw new TypeError('Invalid notification text')
        await notifyDesktop(title, message, timeoutMs)
        return { ok: true }
      }
      case 'pc_launch_app': {
        const appName = validateAppLaunchName(readString(input.appName, 'application name', maxAppNameBytes))
        const cwd = await validatedCwd(input.cwd, frame)
        await checkLeaseArguments([appName], cwd, frame)
        if (frame.leaseWorkingDir !== undefined && /\.(?:lnk|url|appref-ms|website)$/iu.test(appName)) {
          throw new TypeError('LEASE_SCOPE_APPROVAL_REQUIRED: A shortcut requires individual Owner approval')
        }
        await launchApp(appName, timeoutMs, cwd, frame.leaseWorkingDir !== undefined)
        return { ok: true }
      }
      case 'pc_run_command': {
        const cwd = await validatedCwd(input.cwd, frame)
        let executable: string
        let args: readonly string[]
        if (input.executable !== undefined) {
          if (input.commandId !== undefined || input.extraArgs !== undefined) throw new TypeError('Specify an executable or a command ID')
          executable = readExecutable(input.executable)
          args = readArguments(input.args)
        } else {
          if (input.args !== undefined) throw new TypeError('Use extraArgs with a command ID')
          const commandId = readString(input.commandId, 'command ID', maxCommandIdBytes)
          if (controlCharacters.test(commandId)) throw new TypeError('Invalid command ID')
          const alias = resolveAllowedCommand({ commandId, allowedCommands, extraArgs: readArguments(input.extraArgs) })
          executable = alias.executable
          args = alias.args
        }
        checkLeaseCommand([executable, ...args].join(' '), frame)
        await checkLeaseArguments([executable, ...args], cwd, frame)
        return runCommand(executable, args, timeoutMs, signal, cwd)
      }
      case 'pc_stat_path': {
        if (input.sha256 !== undefined && typeof input.sha256 !== 'boolean') throw new TypeError('Invalid SHA-256 option')
        const requested = readRequestedPath(input.path)
        try {
          const canonical = await readablePath(requested, frame)
          const metadata = await lstat(canonical)
          if (metadata.isSymbolicLink()) throw new TypeError('Path changed while checking metadata')
          const kind = metadata.isFile() ? 'file' : metadata.isDirectory() ? 'directory' : 'other'
          const sha256 = input.sha256 === true && kind === 'file'
            ? createHash('sha256').update(await readBoundedFile(canonical, maxFileBytes, true, signal)).digest('hex')
            : undefined
          return { path: canonical, exists: true, kind, sizeBytes: metadata.size, mtimeMs: metadata.mtimeMs, sha256 }
        } catch (error) {
          if (isMissingFile(error)) return { path: requested, exists: false }
          throw error
        }
      }
      case 'pc_discover_software': {
        const query = readString(input.query, 'software query', maxSearchQueryBytes).trim()
        if (controlCharacters.test(query)) throw new TypeError('Invalid software query')
        const limit = input.limit === undefined ? 20 : readInteger(input.limit, 'candidate limit', 1, 50)
        const probeMs = Math.min(4_000, timeoutMs)
        return probeDesktopSoftware(platform, query, limit, probeMs, signal)
      }
      case 'pc_inspect_tool_help': {
        const executable = readExecutable(input.executable)
        const argument = input.argument === undefined ? '--help' : input.argument
        if (!helpArguments.some(option => option === argument)) throw new TypeError('Expected a single fixed help or version argument')
        const deadline = performance.now() + Math.min(5_000, timeoutMs)
        const resolved = await readablePath(await findHelpExecutable(executable), frame)
        if (!(await lstat(resolved)).isFile()) throw new TypeError('Expected a regular executable')
        const directory = await mkdtemp(path.join(os.tmpdir(), 'shiloh-pc-help-'))
        try {
          const remaining = Math.floor(deadline - performance.now())
          if (remaining < 1) throw new DesktopShellInterrupted('Desktop help probe timed out')
          return await runBoundedShell(resolved, [argument as string], directory, remaining, signal, maxHelpOutputBytes)
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      }
      case 'pc_job_start': {
        const cwd = await validatedCwd(input.cwd, frame)
        if (input.command !== undefined) await checkLeasedShell(validateShellCommand(input.command), cwd, frame)
        if (input.executable !== undefined) {
          const values = [readExecutable(input.executable), ...readArguments(input.args)]
          checkLeaseCommand(values.join(' '), frame)
          await checkLeaseArguments(values, cwd, frame)
        }
        return jobs.start(cwd === undefined ? input : { ...input, cwd })
      }
      case 'pc_job_status': return jobs.status(input)
      case 'pc_job_stop': return jobs.stop(input)
      case 'pc_process_list': {
        const sortBy = input.sortBy === undefined ? 'memory' : input.sortBy
        if (sortBy !== 'memory' && sortBy !== 'cpu') throw new TypeError('Invalid process sort order')
        const limit = input.limit === undefined ? clampPcProcessLimit() : readInteger(input.limit, 'process limit', 1, 50)
        const [processes, system] = await Promise.all([listProcesses({ sortBy, limit }, timeoutMs), readSystemInfo()])
        return {
          processes,
          memoryTotalBytes: typeof system.memoryTotalBytes === 'number' ? system.memoryTotalBytes : os.totalmem(),
          memoryFreeBytes: typeof system.memoryFreeBytes === 'number' ? system.memoryFreeBytes : os.freemem(),
        }
      }
      case 'pc_disk_usage': return { disks: await listDisks(timeoutMs) }
      case 'pc_network_ports': {
        const port = input.port === undefined ? undefined : readInteger(input.port, 'port', 1, 65535)
        const limit = input.limit === undefined ? clampPcPortLimit() : readInteger(input.limit, 'port limit', 1, 100)
        return { ports: await listNetworkPorts({ limit, ...(port === undefined ? {} : { port }) }, timeoutMs) }
      }
      case 'pc_search_files': {
        const query = readString(input.query, 'filename query', maxSearchQueryBytes)
        const contentQuery = input.contentQuery === undefined ? undefined : readString(input.contentQuery, 'content query', maxSearchContentQueryBytes)
        if (controlCharacters.test(query) || contentQuery?.includes('\0')) throw new TypeError('Invalid file search query')
        const limit = input.limit === undefined ? clampPcSearchLimit() : readInteger(input.limit, 'match limit', 1, 50)
        const requested = input.path === undefined ? undefined : readRequestedPath(input.path)
        const canonicalRoots = requested === undefined
          ? (await resolveCanonicalRoots((allowedRoots.length ? allowedRoots : [process.cwd()]).filter(root => !isSensitive(root))))
            .filter(root => !isSensitive(root))
          : [await readablePath(requested, frame)]
        const approvedRoot = requested !== undefined && frame.sensitiveReadApproved === true &&
          (isSensitive(requested) || isSensitive(canonicalRoots[0]!)) ? canonicalRoots[0] : undefined
        return searchFiles({ canonicalRoots, query, limit, maxFileBytes,
          canReadPath: candidate => !isSensitive(candidate) ||
            (approvedRoot !== undefined && isPathWithinCanonicalRoots(candidate, [approvedRoot], windows)),
          ...(contentQuery === undefined ? {} : { contentQuery }), signal })
      }
      case 'pc_open_target': {
        const { kind } = input
        if (kind !== 'url' && kind !== 'path') throw new TypeError('Invalid target kind')
        const target = kind === 'url'
          ? validateHttpTargetUrl(readString(input.target, 'target URL', PC_DESKTOP_MAX_URL_LENGTH * 4))
          : await readablePath(readRequestedPath(input.target), frame)
        if (kind === 'path') await validateOpenPath(target, platform)
        await openTarget(kind, target, timeoutMs)
        return { ok: true }
      }
      case 'pc_media_control': {
        const action = validateMediaAction(input.action)
        const requestedSteps = input.steps === undefined ? 2 : readInteger(input.steps, 'media steps', 1, 20)
        const steps = action === 'volume_up' || action === 'volume_down' ? requestedSteps : 1
        await controlMedia(action, steps, timeoutMs)
        return { ok: true, action, steps }
      }
      case 'pc_kill_process': {
        const { pid } = input
        if (typeof pid !== 'number') throw new TypeError('Invalid process PID')
        validateLocalKillTarget(pid)
        const expectedName = input.expectedName === undefined ? undefined : readString(input.expectedName, 'expected process name', maxAppNameBytes)
        if (expectedName !== undefined && controlCharacters.test(expectedName)) throw new TypeError('Invalid expected process name')
        const deadline = performance.now() + timeoutMs
        const actualName = await readProcessName(pid, timeoutMs)
        if (!actualName?.trim() || controlCharacters.test(actualName)) throw new TypeError('Could not verify the process name')
        validateLocalKillTarget(pid, actualName)
        const compareName = (name: string) => platform === 'windows_pc' ? name.toLowerCase().replace(/\.exe$/u, '') : name
        if (expectedName !== undefined && compareName(expectedName) !== compareName(actualName)) {
          throw new TypeError('Process name does not match expectedName')
        }
        const remaining = Math.floor(deadline - performance.now())
        if (remaining < 1) throw new Error('Process verification timed out')
        await killProcess(pid, actualName, remaining)
        return { ok: true, pid, name: actualName }
      }
      case 'pc_run_shell': {
        const command = validateShellCommand(input.command)
        const requestedMs = input.timeoutMs === undefined ? defaultShellTimeoutMs
          : readInteger(input.timeoutMs, 'shell timeout', Number.MIN_SAFE_INTEGER)
        const deadline = performance.now() + timeoutMs
        const cwd = await validatedCwd(input.cwd, frame)
        await checkLeasedShell(command, cwd, frame)
        const remaining = Math.floor(deadline - performance.now())
        if (remaining < minShellTimeoutMs) throw new Error('Insufficient invocation time for the desktop shell')
        const effectiveTimeoutMs = Math.min(remaining, Math.max(minShellTimeoutMs, Math.min(maxShellTimeoutMs, requestedMs)))
        const result = limitShellOutput(await runShell(command, cwd, effectiveTimeoutMs, signal))
        if (result.exitCode !== 0) throw new Error(JSON.stringify(result))
        return result
      }
      case 'pc_lock_screen': {
        await lockScreen(timeoutMs)
        return { ok: true }
      }
      default: throw new TypeError('Unknown PC desktop tool')
    }
  }

  async function invoke(frame: DeviceFrame<'invoke_tool'>, { respond, signal }: DeviceInvocationContext): Promise<void> {
    let status: DeviceFrame<'tool_result'>['status'] = 'succeeded'
    let content: string
    try {
      if (!Number.isSafeInteger(frame.timeoutMs) || frame.timeoutMs < 1) throw new TypeError('Invalid invocation timeout')
      if (frame.toolName === 'pc_capture_screen' && !allowScreenCapture) throw new TypeError('Screen capture is disabled')
      const tool = capabilities.find(tool => tool.name === frame.toolName)
      if (!tool) throw new TypeError('Unknown PC desktop tool')
      const input = parseToolArguments(frame, tool, maxJsonBytes)
      const timeoutMs = tool.name === 'pc_run_shell' ? frame.timeoutMs : Math.min(frame.timeoutMs, commandTimeoutMs)
      content = JSON.stringify(await runTool(tool.name, input, timeoutMs, signal, frame))
    } catch (error) {
      status = error instanceof DesktopShellInterrupted ? 'unknown' : 'failed'
      content = error instanceof Error ? error.message : 'Tool execution failed'
    }
    await respond(status, content)
  }

  function handleCompanionFrame(frame: DeviceGatewayFrame): void {
    switch (frame.type) {
      case 'client_reply':
        void notifyDeviceObserver(options.onClientReply, frame)
        break
      case 'companion_state':
        void notifyDeviceObserver(options.onCompanionState, frame)
        break
      case 'client_stream_delta':
        void notifyDeviceObserver(options.onClientStreamDelta, frame)
        break
      case 'client_tool_event':
        void notifyDeviceObserver(options.onClientToolEvent, frame)
        break
      case 'companion_mood':
        void notifyDeviceObserver(options.onCompanionMood, frame)
        break
      case 'companion_bubble':
        void notifyDeviceObserver(options.onCompanionBubble, frame)
        break
      case 'companion_history':
        void notifyDeviceObserver(options.onCompanionHistory, frame)
        break
    }
  }

  const { connect, disconnect, isConnected, sendFrame } = createDeviceClientConnection(options, {
    deviceId, version, now, capabilities, invoke, interactive: options,
    onFrame: handleCompanionFrame,
    connectionObserver: options,
    // The runner can still finish starting after the authenticated transport drops during credential persistence.
    readyAfterDisconnect: true,
    async prepareTransport(signal) {
      const canonicalPaths = await Promise.all(protectedPaths.map(async configured =>
        await realpath(configured).catch(async () => {
          const parent = await realpath(path.dirname(configured)).catch(() => undefined)
          return parent === undefined ? configured : path.join(parent, path.basename(configured))
        })))
      if (!signal.aborted) {
        for (const canonical of canonicalPaths) {
          if (!protectedPaths.includes(canonical)) protectedPaths.push(canonical)
        }
      }
    },
  })

  return {
    connect,
    disconnect,
    sendFrame,
    sendClientPrompt: input => sendFrame({ ...input, type: 'client_prompt' }),
    sendApprovalDecision: input => sendFrame({ ...input, type: 'approval_decision' }),
    requestCompanionSync: requestId => sendFrame({ type: 'companion_sync', requestId }),
    requestCompanionHistory: input => sendFrame({ ...input, type: 'companion_request_history' }),
    setCompanionSession: input => sendFrame({ ...input, type: 'companion_set_session' }),
    submitCrossDeviceTask: input => sendFrame({ ...input, type: 'task_submit' }),
    reportUpdateStatus: status => sendFrame({ ...status, type: 'update_status' }),
    reportCompanionPresence: input => sendFrame({ ...input, type: 'companion_presence' }),
    getStatus() {
      return { deviceId, name, platform, connected: isConnected(), capabilities }
    },
  }
}
