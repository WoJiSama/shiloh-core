import type { PcDesktopAllowedCommand, PcDesktopMediaAction, PcDesktopToolName } from '../../../contracts/pcDesktopNode.js'

const read = Object.freeze({ riskTier: 'L0_READ', readOnly: true, reversible: true } as const)
const safeWrite = Object.freeze({ riskTier: 'L1_SAFE_WRITE', readOnly: false, reversible: true } as const)
const confirmedWrite = Object.freeze({ riskTier: 'L2_CONFIRM_REQUIRED', readOnly: false, reversible: false } as const)

export const PC_DESKTOP_TOOL_RISK = Object.freeze({
  pc_system_info: read,
  pc_list_dir: read,
  pc_read_file: read,
  pc_clipboard_read: read,
  pc_active_window: read,
  pc_capture_screen: read,
  pc_process_list: read,
  pc_disk_usage: read,
  pc_network_ports: read,
  pc_search_files: read,
  pc_clipboard_write: safeWrite,
  pc_notify_desktop: safeWrite,
  pc_open_target: safeWrite,
  pc_media_control: safeWrite,
  pc_write_file: confirmedWrite,
  pc_launch_app: confirmedWrite,
  pc_run_command: confirmedWrite,
  pc_kill_process: confirmedWrite,
  pc_run_shell: confirmedWrite,
  pc_lock_screen: confirmedWrite,
} satisfies Record<PcDesktopToolName, typeof read | typeof safeWrite | typeof confirmedWrite>)

const controlCharacters = /\p{Cc}/u
const protectedProcessNames = new Set([
  'system', 'idle', 'system idle process', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass',
  'svchost', 'dwm', 'explorer', 'registry', 'memory compression', 'fontdrvhost', 'ntoskrnl',
  'launchd', 'kernel_task', 'windowserver',
])
export const PC_DESKTOP_MEDIA_ACTIONS = Object.freeze([
  'volume_up', 'volume_down', 'mute_toggle', 'play_pause', 'next_track', 'prev_track',
] satisfies PcDesktopMediaAction[])
export const PC_DESKTOP_MAX_URL_LENGTH = 2048
export const PC_DESKTOP_MAX_SHELL_COMMAND_LENGTH = 4000

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.trunc(value)))
    : fallback
}

export function clampPcFileBytes(value?: number): number {
  return clampInteger(value, 256 * 1024, 1024, 2 * 1024 * 1024)
}

export function clampPcDirEntries(value?: number): number {
  return clampInteger(value, 200, 1, 500)
}

export function clampPcProcessLimit(value?: number): number {
  return clampInteger(value, 15, 1, 50)
}

export function clampPcPortLimit(value?: number): number {
  return clampInteger(value, 40, 1, 100)
}

export function clampPcSearchLimit(value?: number): number {
  return clampInteger(value, 20, 1, 50)
}

export function validateHttpTargetUrl(url: string): string {
  if (typeof url !== 'string' || url.length > PC_DESKTOP_MAX_URL_LENGTH || url !== url.trim() ||
      controlCharacters.test(url) || url.includes('\\') || !/^https?:\/\/[^/?#]/iu.test(url)) {
    throw new TypeError('Expected an HTTP(S) URL with a host')
  }
  const target = URL.parse(url)
  if (!target?.hostname || (target.protocol !== 'http:' && target.protocol !== 'https:') ||
      target.href.length > PC_DESKTOP_MAX_URL_LENGTH) {
    throw new TypeError('Expected an HTTP(S) URL with a host')
  }
  return target.href
}

export function validateMediaAction(action: unknown): PcDesktopMediaAction {
  const accepted = PC_DESKTOP_MEDIA_ACTIONS.find(candidate => candidate === action)
  if (!accepted) throw new TypeError('Invalid media action')
  return accepted
}

export function isProtectedProcessName(name: string): boolean {
  const baseName = name.trim().toLowerCase().split(/[\\/]/u).at(-1) ?? ''
  return protectedProcessNames.has(baseName.replace(/\.exe$/u, '').trim())
}

export function validateKillTarget({ pid, processName, selfPid, parentPid }: {
  pid: number
  processName?: string
  selfPid?: number
  parentPid?: number
}): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError('Invalid process PID')
  if (pid === selfPid || pid === parentPid || (processName !== undefined && isProtectedProcessName(processName))) {
    throw new TypeError('Cannot terminate a protected process')
  }
}

export function validateShellCommand(command: unknown): string {
  if (typeof command !== 'string' || !command.trim() ||
      command.length > PC_DESKTOP_MAX_SHELL_COMMAND_LENGTH || command.includes('\0')) {
    throw new TypeError('Invalid shell command')
  }
  return command
}

export function isPathWithinCanonicalRoots(
  candidatePath: string,
  canonicalRoots: readonly string[],
  caseInsensitive = false,
): boolean {
  if (!candidatePath || controlCharacters.test(candidatePath)) return false
  return canonicalRoots.some(root => {
    if (!root || controlCharacters.test(root)) return false
    // Backslashes can be literal file name characters on POSIX.
    const windowsPath = /^(?:[a-z]:[\\/]|\\|\/\/[^/])/iu.test(root)
    const candidate = windowsPath ? candidatePath.replaceAll('\\', '/') : candidatePath
    const directory = windowsPath ? root.replaceAll('\\', '/') : root
    const path = caseInsensitive ? candidate.toLowerCase() : candidate
    const prefix = caseInsensitive ? directory.toLowerCase() : directory
    return path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
  })
}

/**
 * Validate the launch target as a safe application name. Allowlist membership is
 * not a rejection condition: pc_launch_app is always an L2 Owner approval action,
 * and the approval prompt shows the exact appName. Keep malformed input rejected.
 */
export function validateAppLaunchName(appName: string, allowedApps?: readonly string[]): string {
  void allowedApps // Legacy allowlist input; the Owner approval gate decides launches.
  if (typeof appName !== 'string' || !appName.trim() || appName.length > 256 || controlCharacters.test(appName)) {
    throw new TypeError('Invalid application name')
  }
  return appName
}

export function resolveAllowedCommand(input: {
  commandId: string
  extraArgs?: readonly string[]
  allowedCommands?: readonly PcDesktopAllowedCommand[]
}): { executable: string; args: readonly string[] } {
  const command = input.allowedCommands?.find(command => command.id === input.commandId)
  if (!command) throw new TypeError('Command ID is not allowlisted')
  if (typeof command.executable !== 'string' || !command.executable.trim() || controlCharacters.test(command.executable)) {
    throw new TypeError('Invalid allowlisted executable')
  }
  const { extraArgs = [] } = input
  const { baseArgs = [], maxExtraArgs = 8 } = command
  if (!Array.isArray(extraArgs) || !Array.isArray(baseArgs)) throw new TypeError('Command arguments must be arrays')
  if (extraArgs.length > 0) {
    if (command.allowExtraArgs !== true) throw new TypeError('Extra command arguments are not allowed')
    if (!Number.isSafeInteger(maxExtraArgs) || extraArgs.length > maxExtraArgs) {
      throw new TypeError('Too many extra command arguments')
    }
  }
  const args = [...baseArgs, ...extraArgs]
  if (args.some(arg => typeof arg !== 'string' || controlCharacters.test(arg))) throw new TypeError('Invalid command argument')
  return { executable: command.executable, args }
}
