/**
 * Phase 4 PC Desktop Control Node (Windows / macOS) contracts.
 *
 * Connects to the central Jarvis `DeviceNodeGateway` over reverse WebSocket,
 * enforcing canonical directory allowlists and L0/L1/L2 risk tiers.
 */
import type { DevicePlatformKind, DeviceToolDescriptor } from './deviceGateway.js'

export type PcDesktopPlatform = Extract<DevicePlatformKind, 'windows_pc' | 'macos_pc'>

export type PcDesktopToolName =
  | 'pc_system_info'
  | 'pc_list_dir'
  | 'pc_read_file'
  | 'pc_clipboard_read'
  | 'pc_active_window'
  | 'pc_capture_screen'
  | 'pc_clipboard_write'
  | 'pc_notify_desktop'
  | 'pc_write_file'
  | 'pc_launch_app'
  | 'pc_run_command'
  | 'pc_process_list'
  | 'pc_disk_usage'
  | 'pc_network_ports'
  | 'pc_search_files'
  | 'pc_open_target'
  | 'pc_media_control'
  | 'pc_kill_process'
  | 'pc_run_shell'
  | 'pc_lock_screen'

export interface PcDesktopAllowedCommand {
  /** Logical command alias (e.g. `git-status`, `npm-test`) exposed to the model. */
  readonly id: string
  /** Absolute executable path or verified binary name executed with `shell: false`. */
  readonly executable: string
  /** Fixed base arguments prepended before any validated user arguments. */
  readonly baseArgs?: readonly string[]
  /** Optional allowlist of additional argument prefixes/patterns; omitted means no extra args allowed. */
  readonly allowExtraArgs?: boolean
  readonly maxExtraArgs?: number
  readonly description?: string
}

export interface PcDesktopAllowlistConfig {
  /** Canonical roots for file tools, opening local targets, and an explicit shell working directory. */
  readonly allowedRoots?: readonly string[]
  /** Legacy launch hint kept for node-config compatibility; launches now require Owner approval instead of allowlist rejection. */
  readonly allowedApps?: readonly string[]
  /** Allowlisted structured commands for `pc_run_command` (argv-only, never raw shell strings). */
  readonly allowedCommands?: readonly PcDesktopAllowedCommand[]
  /** Maximum file read/write byte size (default 256 KiB, hard-capped at 2 MiB). */
  readonly maxFileBytes?: number
  /** Maximum directory listing entries returned (default 200, hard-capped at 500). */
  readonly maxDirEntries?: number
  /** Whether screen capture is explicitly enabled by the Owner (default false). */
  readonly allowScreenCapture?: boolean
  /** Whether the Owner has enabled shell commands that still require individual approval (default false). */
  readonly allowShellCommands?: boolean
}

export interface PcDesktopFileEntry {
  readonly name: string
  readonly kind: 'file' | 'directory' | 'other'
  readonly sizeBytes: number
  readonly mtimeMs: number
}

export interface PcDesktopWindowInfo {
  readonly appName: string
  readonly title: string
  readonly pid?: number
  readonly capturedAt: number
}

export interface PcDesktopProcessInfo {
  readonly pid: number
  readonly name: string
  readonly memoryMb: number
  readonly cpuSeconds: number
  readonly windowTitle?: string
}

export interface PcDesktopDiskInfo {
  readonly name: string
  readonly label: string
  readonly totalGb: number
  readonly freeGb: number
  readonly usedGb: number
  readonly usedPercent: number
}

export interface PcDesktopPortInfo {
  readonly protocol: 'tcp' | 'udp'
  readonly localAddress: string
  readonly localPort: number
  readonly pid: number
  readonly processName: string
}

export interface PcDesktopFileSearchMatch {
  readonly path: string
  readonly name: string
  readonly sizeBytes: number
}

export type PcDesktopMediaAction = 'volume_up' | 'volume_down' | 'mute_toggle' | 'play_pause' | 'next_track' | 'prev_track'

export interface PcDesktopScreenCapture {
  readonly mime: 'image/png' | 'image/jpeg' | 'image/webp'
  readonly width?: number
  readonly height?: number
  readonly base64: string
  readonly capturedAt: number
}

export interface PcDesktopNodeStatus {
  readonly deviceId: string
  readonly name: string
  readonly platform: PcDesktopPlatform
  readonly connected: boolean
  readonly capabilities: readonly DeviceToolDescriptor[]
}

export interface PcDesktopNode {
  connect(): Promise<boolean>
  disconnect(reason?: string): void
  getStatus(): PcDesktopNodeStatus
}
