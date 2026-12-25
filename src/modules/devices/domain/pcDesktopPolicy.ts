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
  pc_discover_software: read,
  pc_inspect_tool_help: read,
  pc_stat_path: read,
  pc_job_start: confirmedWrite,
  pc_job_status: read,
  pc_job_stop: safeWrite,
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

const credentialNames = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials',
  'credentials.json', 'secrets.json', 'service-account.json', 'companion-session.json', '.pc-jobs.json',
  'keychains', 'login data', 'login data for account', 'cookies', 'cookies.sqlite', 'local state',
  'logins.json', 'key3.db', 'key4.db', 'signons.sqlite', 'credential manager',
])

export function classifyPcPathSensitivity(candidate: string): 'normal' | 'sensitive' {
  const parts = candidate.toLowerCase().split(/[\\/]+/u).filter(Boolean)
    .map(part => part.split(':', 1)[0]!.replace(/[ .]+$/u, ''))
  const normalized = parts.join('/')
  if (/^[\\/]{2}[^\\/]/u.test(candidate) || parts.some(part => credentialNames.has(part) || part === '.env' || part.startsWith('.env.') ||
      part.startsWith('.pc-jobs.json.') ||
      /^(?:credentials|service[-_]account)[-_.].*\.json$/u.test(part) ||
      /^(?:login data(?: for account)?|cookies(?:\.sqlite)?|key[34]\.db)(?:-journal|-wal|-shm)$/u.test(part) ||
      /\.(?:keychain(?:-db)?|pfx|p12|pem)$/u.test(part)) ||
      /^(?:proc|sys|dev)(?:\/|$)/u.test(normalized) ||
      /(?:^|\/)(?:etc\/(?:shadow|gshadow|master\.passwd|sudoers(?:\.d)?|ssh|ssl\/private)|(?:system32|sysnative)\/(?:config|winevt\/logs)|microsoft\/(?:credentials|protect|vault)|var\/(?:db\/dslocal|root|lib\/secret)|library\/keychains|system volume information)(?:\/|$)/u.test(normalized)) {
    return 'sensitive'
  }
  return 'normal'
}

export function isDestructiveCommandPattern(command: string): boolean {
  const text = command.toLowerCase().replace(/["'`^]/gu, '').replaceAll('\\', '/')
  if (/(?:^|[\s/&|;()])(?:format(?:\.com|-volume)?|diskpart(?:\.exe)?|clear-disk|initialize-disk|mkfs(?:\.[\w-]+)?|wipefs|shred|sdelete|dd|shutdown(?:\.exe)?|restart-computer|stop-computer|kill(?:all)?|pkill|taskkill(?:\.exe)?|stop-process|clear-content|set-content|truncate)(?:$|[\s;&|()])/u.test(text)) return true
  return /(?:^|[\s/&|;()])(?:rm|remove-item|ri|del|erase|rd|rmdir|unlink)(?:\.exe)?(?:$|[\s;&|()])/u.test(text) ||
    /(?:^|[\s/&|;()])(?:reg(?:\.exe)?\s+(?:delete|add|import|restore)|remove-itemproperty|clear-itemproperty|set-itemproperty|stop-service|restart-service|reboot|poweroff|halt)(?:$|[\s;&|()])/u.test(text) ||
    /(?:^|[\s/&|;()])git(?:\.exe)?\s+[^;&|\r\n]*\b(?:push\b[^;&|\r\n]*(?:\s--force(?:-with-lease|-if-includes)?\b|\s-f\b|\s\+\S)|reset\b[^;&|\r\n]*\s--hard\b|clean\b[^;&|\r\n]*\s-[a-z]*f[a-z]*\b)/u.test(text) ||
    /(?:^|[\s/&|;()])(?:cp|mv|copy-item|move-item)(?:\.exe)?(?=\s)[^;&|\r\n]*(?:\s--?force\b|\s-[a-z]*f[a-z]*\b)|(?:^|[^>])>(?!>)/u.test(text)
}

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

export function validateAppLaunchName(appName: string, _allowedApps?: readonly string[]): string {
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
  // Legacy command IDs are convenience aliases. An unknown ID names a single executable.
  const executable = command ? command.executable : input.commandId
  if (typeof executable !== 'string' || !executable.trim() || controlCharacters.test(executable)) {
    throw new TypeError('Invalid executable')
  }
  const { extraArgs = [] } = input
  const baseArgs = command?.baseArgs ?? []
  if (!Array.isArray(extraArgs) || !Array.isArray(baseArgs)) throw new TypeError('Command arguments must be arrays')
  if (extraArgs.length + baseArgs.length > 64) throw new TypeError('Too many command arguments')
  const args = [...baseArgs, ...extraArgs]
  if (args.some(arg => typeof arg !== 'string' || controlCharacters.test(arg))) throw new TypeError('Invalid command argument')
  return { executable, args }
}
