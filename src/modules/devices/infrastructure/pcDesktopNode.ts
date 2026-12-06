import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, opendir, realpath, rename, rm } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { DeviceGatewayFrame, DeviceToolDescriptor, DeviceTransportConnection } from '../../../contracts/deviceGateway.js'
import type {
  PcDesktopAllowlistConfig,
  PcDesktopFileEntry,
  PcDesktopNode,
  PcDesktopPlatform,
  PcDesktopScreenCapture,
  PcDesktopToolName,
  PcDesktopWindowInfo,
} from '../../../contracts/pcDesktopNode.js'
import { sanitizeDeviceCapabilities, validateDeviceId } from '../domain/deviceProtocol.js'
import {
  clampPcDirEntries,
  clampPcFileBytes,
  isPathWithinCanonicalRoots,
  PC_DESKTOP_TOOL_RISK,
  resolveAllowedCommand,
  validateAppLaunchName,
} from '../domain/pcDesktopPolicy.js'

const execFileAsync = promisify(execFile)
const commandTimeoutMs = 30_000
const authTimeoutMs = 15_000
const maxPathBytes = 4096
const maxClipboardBytes = 256 * 1024
const maxAppNameBytes = 256
const maxCommandIdBytes = 128
const maxCommandArgBytes = 4096
const maxNotificationTitleBytes = 256
const maxNotificationMessageBytes = 2048
const maxScreenBytes = 8 * 1024 * 1024
const controlCharacters = /\p{Cc}/u

type CommandOutput = { stdout: string; stderr: string }
type InvokeFrame = Extract<DeviceGatewayFrame, { type: 'invoke_tool' }>
type TransportHandlers = {
  onFrame(frame: DeviceGatewayFrame): void
  onClose(reason?: string): void
}

type Frame<T extends DeviceGatewayFrame['type']> = Extract<DeviceGatewayFrame, { type: T }>
type FramePayload<T extends DeviceGatewayFrame['type']> = Omit<Frame<T>, 'type'>

type ConnectionAttempt = {
  readonly ready: Promise<boolean>
  readonly resolve: (connected: boolean) => void
  authenticated: boolean
  helloDelivered: boolean
  tokenSaved?: Promise<void>
  transport?: DeviceTransportConnection
  authTimeout?: NodeJS.Timeout
  heartbeat?: NodeJS.Timeout
}

interface DesktopAdapters {
  readonly readSystemInfo: () => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>
  readonly readClipboard: (timeoutMs: number) => string | Promise<string>
  readonly writeClipboard: (text: string, timeoutMs: number) => void | Promise<void>
  readonly readActiveWindow: (timeoutMs: number) => PcDesktopWindowInfo | Promise<PcDesktopWindowInfo>
  readonly captureScreen: (timeoutMs: number) => PcDesktopScreenCapture | Promise<PcDesktopScreenCapture>
  readonly notifyDesktop: (title: string, message: string, timeoutMs: number) => void | Promise<void>
  readonly launchApp: (appName: string, timeoutMs: number) => void | Promise<void>
  readonly runCommand: (executable: string, args: readonly string[], timeoutMs: number) => CommandOutput | Promise<CommandOutput>
}

export interface PcDesktopNodeOptions extends Partial<DesktopAdapters> {
  readonly deviceId: string
  readonly name: string
  readonly platform: PcDesktopPlatform
  readonly version?: string
  readonly token: string
  readonly allowlist?: PcDesktopAllowlistConfig
  readonly connectTransport: (handlers: TransportHandlers) => Promise<DeviceTransportConnection>
  readonly now?: () => number
  readonly onSessionTokenRotated?: (sessionToken: string) => void | Promise<void>
  readonly onConnectionStateChanged?: (connected: boolean) => void | Promise<void>
  readonly autoReconnect?: { readonly enabled: boolean; readonly initialDelayMs?: number; readonly maxDelayMs?: number }
  readonly onUpdateCommand?: (frame: Frame<'update_command'>) => void | Promise<void>
  readonly onUpdateAvailable?: (frame: Frame<'update_available'>) => void | Promise<void>
  readonly onUiNotify?: (frame: Frame<'ui_notify'>) => void | Promise<void>
  readonly onTaskProgress?: (frame: Frame<'task_progress'>) => void | Promise<void>
  readonly onPresenceHint?: (frame: Frame<'presence_hint'>) => void | Promise<void>
  readonly onClientReply?: (frame: Frame<'client_reply'>) => void | Promise<void>
  readonly onCompanionState?: (frame: Frame<'companion_state'>) => void | Promise<void>
}

export interface PcDesktopNodeHandle extends PcDesktopNode {
  sendFrame(frame: DeviceGatewayFrame): Promise<boolean>
  sendClientPrompt(input: FramePayload<'client_prompt'>): Promise<boolean>
  sendApprovalDecision(input: FramePayload<'approval_decision'>): Promise<boolean>
  requestCompanionSync(requestId: string): Promise<boolean>
  submitCrossDeviceTask(input: FramePayload<'task_submit'>): Promise<boolean>
  reportUpdateStatus(status: FramePayload<'update_status'>): Promise<boolean>
}

async function defaultRunCommand(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  stdin?: string,
): Promise<CommandOutput> {
  try {
    const execution = execFileAsync(executable, [...args], {
      shell: false, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 512 * 1024, windowsHide: true,
    })
    const stream = execution.child.stdin
    stream?.on('error', () => { /* The process may close its input before it exits. */ })
    stream?.end(stdin)
    return await execution
  } catch {
    throw new Error('Desktop command failed')
  }
}

function runPowerShell(script: string, timeoutMs: number, stdin?: string): Promise<CommandOutput> {
  const executable = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = Buffer.from([
    "$ErrorActionPreference = 'Stop'",
    '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    script,
  ].join('\n'), 'utf16le').toString('base64')
  return defaultRunCommand(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', command], timeoutMs, stdin)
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
const windowsLaunchScript = `
import { spawn } from 'node:child_process'
const app = spawn(process.argv[1], [], { detached: true, stdio: 'ignore', shell: false })
app.once('error', () => { process.exitCode = 1 })
app.once('spawn', () => app.unref())
`

export function createPcDesktopAdapters(platform: PcDesktopPlatform, now: () => number = Date.now): DesktopAdapters {
  const windows = platform === 'windows_pc'
  return {
    readSystemInfo() {
      return {
        hostname: os.hostname(), platform, release: os.release(), arch: os.arch(),
        uptimeSeconds: os.uptime(), cpuCount: os.cpus().length,
        memoryTotalBytes: os.totalmem(), memoryFreeBytes: os.freemem(),
      }
    },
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
`, timeoutMs, text)
      } else {
        await defaultRunCommand('/usr/bin/pbcopy', [], timeoutMs, text)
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
        if (windows) await runPowerShell(windowsCaptureScript, timeoutMs, imagePath)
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
`, timeoutMs, JSON.stringify({ title, message }))
      } else {
        await defaultRunCommand('/usr/bin/osascript', [
          '-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)',
          '-e', 'end run', '--', title, message,
        ], timeoutMs)
      }
    },
    async launchApp(appName, timeoutMs) {
      if (windows) {
        await defaultRunCommand(process.execPath, ['--input-type=module', '-e', windowsLaunchScript, '--', appName], timeoutMs)
      } else {
        await defaultRunCommand('/usr/bin/open', ['-a', appName], timeoutMs)
      }
    },
    runCommand: defaultRunCommand,
  }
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

async function readBoundedFile(filePath: string, maxBytes: number): Promise<Buffer> {
  const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const metadata = await file.stat()
    if (!metadata.isFile()) throw new TypeError('Expected a regular file')
    if (metadata.size > maxBytes) throw new RangeError('File exceeds its byte limit')
    const data = Buffer.allocUnsafe(maxBytes + 1)
    let total = 0
    while (total < data.length) {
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

async function listDirectory(directory: string, maxEntries: number) {
  const entries: PcDesktopFileEntry[] = []
  const handle = await opendir(directory)
  for await (const entry of handle) {
    if (entries.length === maxEntries) return { path: directory, entries, truncated: true }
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

async function writeTextFile(parent: string, name: string, content: string) {
  if (process.platform === 'win32' &&
      (/[ .]$/u.test(name) || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu.test(name))) {
    throw new TypeError('Invalid file name')
  }
  const target = path.join(parent, name)
  let mode = 0o600
  try {
    const existing = await lstat(target)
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
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true })
  }
  return target
}

function toolDescriptor(
  name: PcDesktopToolName,
  description: string,
  properties: Readonly<Record<string, unknown>> = {},
  required: readonly string[] = Object.keys(properties),
): DeviceToolDescriptor {
  const { riskTier, readOnly, reversible } = PC_DESKTOP_TOOL_RISK[name]
  return {
    name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    declaredRiskTier: riskTier, readOnly, reversible,
  }
}

function createCapabilities(maxFileBytes: number, allowScreenCapture: boolean): readonly DeviceToolDescriptor[] {
  const text = (maxLength: number) => ({ type: 'string', maxLength })
  const filePath = text(maxPathBytes)
  return Object.freeze(sanitizeDeviceCapabilities([
    toolDescriptor('pc_system_info', 'Read desktop system information.'),
    toolDescriptor('pc_list_dir', 'List entries in an allowlisted directory.', { path: filePath }),
    toolDescriptor('pc_read_file', 'Read an allowlisted file as UTF-8 text.', { path: filePath }),
    toolDescriptor('pc_clipboard_read', 'Read text from the desktop clipboard.'),
    toolDescriptor('pc_active_window', 'Read the foreground application and window title.'),
    toolDescriptor('pc_capture_screen', 'Capture a PNG image of the desktop.'),
    toolDescriptor('pc_clipboard_write', 'Write text to the desktop clipboard.', { text: text(maxClipboardBytes) }),
    toolDescriptor('pc_notify_desktop', 'Show a desktop notification.', {
      title: text(maxNotificationTitleBytes), message: text(maxNotificationMessageBytes),
    }),
    toolDescriptor('pc_write_file', 'Write UTF-8 text to an allowlisted file after Owner approval.', {
      path: filePath, content: text(maxFileBytes),
    }),
    toolDescriptor('pc_launch_app', 'Launch an allowlisted application after Owner approval.', { appName: text(maxAppNameBytes) }),
    toolDescriptor('pc_run_command', 'Run an allowlisted command by ID after Owner approval.', {
      commandId: text(maxCommandIdBytes), extraArgs: { type: 'array', items: text(maxCommandArgBytes) },
    }, ['commandId']),
  ].filter(tool => allowScreenCapture || tool.name !== 'pc_capture_screen')))
}

function parseToolArguments(frame: InvokeFrame, tool: DeviceToolDescriptor, maxJsonBytes: number): Record<string, unknown> {
  if (typeof frame.argumentsJson !== 'string' || Buffer.byteLength(frame.argumentsJson, 'utf8') > maxJsonBytes) {
    throw new TypeError('Invalid tool arguments size')
  }
  let value: unknown
  try { value = JSON.parse(frame.argumentsJson) } catch { throw new TypeError('Invalid tool arguments JSON') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Tool arguments must be an object')
  }
  if (Object.keys(value).some(key => !Object.hasOwn(tool.parameters.properties as object, key))) {
    throw new TypeError('Unexpected tool argument')
  }
  if ((tool.parameters.required as readonly string[]).some(key => !Object.hasOwn(value, key))) {
    throw new TypeError('Missing required tool argument')
  }
  return value as Record<string, unknown>
}

async function closeTransport(transport: DeviceTransportConnection, reason?: string): Promise<void> {
  try { await transport.close(reason) } catch { /* Transport cleanup is best effort. */ }
}

async function notify<T>(callback: ((value: T) => void | Promise<void>) | undefined, value: T): Promise<void> {
  try { await callback?.(value) } catch { /* Observer failures leave the connection usable. */ }
}

function reconnectDelay(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.min(Math.trunc(value), 2_147_483_647))
}

export function createPcDesktopNode(options: PcDesktopNodeOptions): PcDesktopNodeHandle {
  const deviceId = validateDeviceId(options.deviceId)
  const { name, platform, version = '1.0.0', now = Date.now } = options
  const allowlist = options.allowlist
  const allowedRoots = allowlist?.allowedRoots
    ?.filter(root => root.trim() && !controlCharacters.test(root))
    .map(root => path.resolve(root)) ?? []
  const allowedApps = allowlist?.allowedApps?.slice()
  const allowedCommands = allowlist?.allowedCommands?.map(command => ({
    ...command, baseArgs: [...(command.baseArgs ?? [])],
  })) ?? []
  const maxFileBytes = clampPcFileBytes(allowlist?.maxFileBytes)
  const maxDirEntries = clampPcDirEntries(allowlist?.maxDirEntries)
  const allowScreenCapture = allowlist?.allowScreenCapture === true
  const capabilities = createCapabilities(maxFileBytes, allowScreenCapture)
  // A JSON escape can use six bytes for a single content byte.
  const maxJsonBytes = 6 * (Math.max(maxFileBytes, maxClipboardBytes) + maxPathBytes) + 1024
  const defaults = createPcDesktopAdapters(platform, now)
  const {
    readSystemInfo = defaults.readSystemInfo,
    readClipboard = defaults.readClipboard,
    writeClipboard = defaults.writeClipboard,
    readActiveWindow = defaults.readActiveWindow,
    captureScreen = defaults.captureScreen,
    notifyDesktop = defaults.notifyDesktop,
    launchApp = defaults.launchApp,
    runCommand = defaults.runCommand,
  } = options
  const maxReconnectDelay = reconnectDelay(options.autoReconnect?.maxDelayMs, 30_000)
  const initialReconnectDelay = Math.min(maxReconnectDelay, reconnectDelay(options.autoReconnect?.initialDelayMs, 2_000))
  let canonicalRoots: readonly string[] | undefined
  let token = options.token
  let tokenWrites = Promise.resolve()
  let active: ConnectionAttempt | undefined
  let revoked = false
  let wantsConnection = false
  let reconnectTimer: NodeJS.Timeout | undefined
  let nextReconnectDelay = initialReconnectDelay

  async function allowedPath(requested: string): Promise<string> {
    if (!canonicalRoots?.length) throw new TypeError('Path is outside the allowed roots')
    if (process.platform === 'win32' && requested.startsWith('\\\\') &&
        !isPathWithinCanonicalRoots(requested, canonicalRoots, true) &&
        !isPathWithinCanonicalRoots(requested, allowedRoots, true)) {
      throw new TypeError('Path is outside the allowed roots')
    }
    const canonical = await realpath(requested)
    if (!isPathWithinCanonicalRoots(canonical, canonicalRoots)) throw new TypeError('Path is outside the allowed roots')
    return canonical
  }

  async function runTool(toolName: string, input: Record<string, unknown>, timeoutMs: number) {
    switch (toolName) {
      case 'pc_system_info': return readSystemInfo()
      case 'pc_list_dir': return listDirectory(await allowedPath(readRequestedPath(input.path)), maxDirEntries)
      case 'pc_read_file': {
        const filePath = await allowedPath(readRequestedPath(input.path))
        const data = await readBoundedFile(filePath, maxFileBytes)
        return { path: filePath, content: data.toString('utf8'), sizeBytes: data.length }
      }
      case 'pc_write_file': {
        const requested = readRequestedPath(input.path)
        const content = readString(input.content, 'file content', maxFileBytes, true)
        const parent = await allowedPath(path.dirname(requested))
        const filePath = await writeTextFile(parent, path.basename(requested), content)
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
      case 'pc_active_window': return readActiveWindow(timeoutMs)
      case 'pc_capture_screen': return captureScreen(timeoutMs)
      case 'pc_notify_desktop': {
        const title = readString(input.title, 'notification title', maxNotificationTitleBytes)
        const message = readString(input.message, 'notification message', maxNotificationMessageBytes)
        if (title.includes('\0') || message.includes('\0')) throw new TypeError('Invalid notification text')
        await notifyDesktop(title, message, timeoutMs)
        return { ok: true }
      }
      case 'pc_launch_app': {
        const appName = validateAppLaunchName(readString(input.appName, 'application name', maxAppNameBytes), allowedApps)
        await launchApp(appName, timeoutMs)
        return { ok: true }
      }
      case 'pc_run_command': {
        const commandId = readString(input.commandId, 'command ID', maxCommandIdBytes)
        if (controlCharacters.test(commandId)) throw new TypeError('Invalid command ID')
        const extraArgs = input.extraArgs === undefined ? [] : input.extraArgs
        if (!Array.isArray(extraArgs)) throw new TypeError('Extra command arguments must be an array')
        const { executable, args } = resolveAllowedCommand({
          commandId, allowedCommands, extraArgs: extraArgs.map(arg => readString(arg, 'command argument', maxCommandArgBytes, true)),
        })
        return runCommand(executable, args, timeoutMs)
      }
      default: throw new TypeError('Unknown PC desktop tool')
    }
  }

  function endAttempt(attempt: ConnectionAttempt, reason?: string, close = true): void {
    if (active !== attempt) return
    const connected = attempt.authenticated && attempt.helloDelivered
    active = undefined
    clearTimeout(attempt.authTimeout)
    clearInterval(attempt.heartbeat)
    if (!connected || revoked) attempt.resolve(false)
    if (close && attempt.transport) void closeTransport(attempt.transport, reason)
    scheduleReconnect()
    if (connected) void notify(options.onConnectionStateChanged, false)
  }

  function scheduleReconnect(): void {
    if (!options.autoReconnect?.enabled || !wantsConnection || revoked || active || reconnectTimer) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      void startConnection()
    }, nextReconnectDelay)
    nextReconnectDelay = Math.min(maxReconnectDelay, nextReconnectDelay * 2)
  }

  function cancelReconnect(): void {
    clearTimeout(reconnectTimer)
    reconnectTimer = undefined
  }

  function completeAuthentication(attempt: ConnectionAttempt): void {
    if (active !== attempt || !attempt.authenticated || !attempt.helloDelivered) return
    clearTimeout(attempt.authTimeout)
    nextReconnectDelay = initialReconnectDelay
    if (attempt.tokenSaved) void attempt.tokenSaved.then(() => attempt.resolve(!revoked))
    else attempt.resolve(true)
    void notify(options.onConnectionStateChanged, true)
  }

  async function send(attempt: ConnectionAttempt, frame: DeviceGatewayFrame): Promise<boolean> {
    if (active !== attempt || !attempt.transport) return false
    try {
      await attempt.transport.send(frame)
      return true
    } catch {
      endAttempt(attempt, 'device_transport_error')
      return false
    }
  }

  async function sendFrame(frame: DeviceGatewayFrame): Promise<boolean> {
    const attempt = active
    return attempt?.authenticated && attempt.helloDelivered ? send(attempt, frame) : false
  }

  async function invoke(attempt: ConnectionAttempt, frame: InvokeFrame): Promise<void> {
    let status: 'succeeded' | 'failed' = 'succeeded'
    let content: string
    try {
      if (!Number.isSafeInteger(frame.timeoutMs) || frame.timeoutMs < 1) throw new TypeError('Invalid invocation timeout')
      if (frame.toolName === 'pc_capture_screen' && !allowScreenCapture) throw new TypeError('Screen capture is disabled')
      const tool = capabilities.find(tool => tool.name === frame.toolName)
      if (!tool) throw new TypeError('Unknown PC desktop tool')
      const input = parseToolArguments(frame, tool, maxJsonBytes)
      content = JSON.stringify(await runTool(tool.name, input, Math.min(frame.timeoutMs, commandTimeoutMs)))
    } catch (error) {
      status = 'failed'
      content = error instanceof Error ? error.message : 'Tool execution failed'
    }
    await send(attempt, { type: 'tool_result', requestId: frame.requestId, status, content })
  }

  function handleFrame(attempt: ConnectionAttempt, frame: DeviceGatewayFrame): void {
    if (active !== attempt || !attempt.transport) return
    switch (frame.type) {
      case 'auth_ok': {
        if (attempt.authenticated || frame.deviceId !== deviceId || !frame.sessionToken ||
            !Number.isSafeInteger(frame.heartbeatIntervalMs) || frame.heartbeatIntervalMs < 1) {
          endAttempt(attempt, 'invalid_auth_response')
          return
        }
        if (token !== frame.sessionToken && options.onSessionTokenRotated) {
          tokenWrites = tokenWrites.then(() => notify(options.onSessionTokenRotated, frame.sessionToken))
          attempt.tokenSaved = tokenWrites
        }
        token = frame.sessionToken
        attempt.authenticated = true
        attempt.heartbeat = setInterval(() => {
          void send(attempt, { type: 'heartbeat_ping', ts: now() })
        }, Math.min(frame.heartbeatIntervalMs, 2_147_483_647))
        attempt.heartbeat.unref()
        completeAuthentication(attempt)
        break
      }
      case 'auth_error':
        if (frame.code === 'device_revoked') {
          revoked = true
          token = ''
        }
        endAttempt(attempt, 'device_authentication_rejected')
        break
      case 'revoke':
        revoked = true
        token = ''
        endAttempt(attempt, frame.reason)
        break
      case 'heartbeat_ping':
        if (attempt.authenticated) void send(attempt, { type: 'heartbeat_pong', ts: frame.ts })
        break
      case 'invoke_tool':
        if (attempt.authenticated) void invoke(attempt, frame)
        break
      case 'update_command':
        if (attempt.authenticated) void notify(options.onUpdateCommand, frame)
        break
      case 'update_available':
        if (attempt.authenticated) void notify(options.onUpdateAvailable, frame)
        break
      case 'ui_notify':
        if (attempt.authenticated) void notify(options.onUiNotify, frame)
        break
      case 'task_progress':
        if (attempt.authenticated) void notify(options.onTaskProgress, frame)
        break
      case 'presence_hint':
        if (attempt.authenticated) void notify(options.onPresenceHint, frame)
        break
      case 'client_reply':
        if (attempt.authenticated) void notify(options.onClientReply, frame)
        break
      case 'companion_state':
        if (attempt.authenticated) void notify(options.onCompanionState, frame)
        break
    }
  }

  async function openConnection(attempt: ConnectionAttempt): Promise<void> {
    try {
      const roots = canonicalRoots ?? await resolveCanonicalRoots(allowedRoots)
      if (active !== attempt) return
      canonicalRoots = roots
      const transport = await options.connectTransport({
        onFrame: frame => handleFrame(attempt, frame),
        onClose: reason => endAttempt(attempt, reason, false),
      })
      if (active !== attempt) {
        await closeTransport(transport, 'connection_cancelled')
        return
      }
      attempt.transport = transport
      await transport.send({ type: 'auth_hello', deviceId, token, version, capabilities })
      attempt.helloDelivered = true
      completeAuthentication(attempt)
    } catch {
      endAttempt(attempt, 'device_connection_failed')
    }
  }

  function startConnection(): Promise<boolean> {
    if (active) return active.ready
    let resolve!: ConnectionAttempt['resolve']
    const ready = new Promise<boolean>(settle => { resolve = settle })
    const attempt: ConnectionAttempt = { ready, resolve, authenticated: false, helloDelivered: false }
    active = attempt
    attempt.authTimeout = setTimeout(() => endAttempt(attempt, 'device_authentication_timeout'), authTimeoutMs)
    void openConnection(attempt)
    return ready
  }

  return {
    connect() {
      if (revoked) return Promise.resolve(false)
      wantsConnection = true
      cancelReconnect()
      return startConnection()
    },
    disconnect(reason = 'node_disconnected') {
      wantsConnection = false
      cancelReconnect()
      nextReconnectDelay = initialReconnectDelay
      if (active) endAttempt(active, reason)
    },
    sendFrame,
    sendClientPrompt: input => sendFrame({ ...input, type: 'client_prompt' }),
    sendApprovalDecision: input => sendFrame({ ...input, type: 'approval_decision' }),
    requestCompanionSync: requestId => sendFrame({ type: 'companion_sync', requestId }),
    submitCrossDeviceTask: input => sendFrame({ ...input, type: 'task_submit' }),
    reportUpdateStatus: status => sendFrame({ ...status, type: 'update_status' }),
    getStatus() {
      return { deviceId, name, platform, connected: active?.authenticated === true && active.helloDelivered, capabilities }
    },
  }
}
