import type { PcDesktopAllowedCommand, PcDesktopToolName } from '../../../contracts/pcDesktopNode.js'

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
  pc_clipboard_write: safeWrite,
  pc_notify_desktop: safeWrite,
  pc_write_file: confirmedWrite,
  pc_launch_app: confirmedWrite,
  pc_run_command: confirmedWrite,
} satisfies Record<PcDesktopToolName, typeof read | typeof safeWrite | typeof confirmedWrite>)

const controlCharacters = /\p{Cc}/u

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

export function validateAppLaunchName(appName: string, allowedApps?: readonly string[]): string {
  if (typeof appName !== 'string' || !appName.trim() || appName.length > 256 || controlCharacters.test(appName)) {
    throw new TypeError('Invalid application name')
  }
  if (!Array.isArray(allowedApps) || !allowedApps.includes(appName)) throw new TypeError('Application is not allowlisted')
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
