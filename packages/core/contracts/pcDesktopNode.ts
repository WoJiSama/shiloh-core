/**
 * Phase 4 PC Desktop Control Node (Windows / macOS) contracts.
 *
 * Connects to the central Jarvis `DeviceNodeGateway` over reverse WebSocket,
 * using risk tiers, canonical path checks, and Hub-issued approval.
 */
import type { DevicePlatformKind, DeviceToolDescriptor } from '../../plugin-sdk/contracts/deviceGateway.js'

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
  | 'pc_discover_software'
  | 'pc_inspect_tool_help'
  | 'pc_stat_path'
  | 'pc_job_start'
  | 'pc_job_status'
  | 'pc_job_stop'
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
  /** Legacy alias options, accepted for compatibility. All executions require Hub approval. */
  readonly allowExtraArgs?: boolean
  readonly maxExtraArgs?: number
  readonly description?: string
}

export interface PcDesktopAllowlistConfig {
  /** Legacy defaults for file searches that omit a path. */
  readonly allowedRoots?: readonly string[]
  /** Legacy option accepted for configuration compatibility. */
  readonly allowedApps?: readonly string[]
  /** Legacy aliases for `pc_run_command`. The tool also accepts an executable and argv. */
  readonly allowedCommands?: readonly PcDesktopAllowedCommand[]
  /** Maximum file read/write byte size (default 256 KiB, hard-capped at 2 MiB). */
  readonly maxFileBytes?: number
  /** Maximum directory listing entries returned (default 200, hard-capped at 500). */
  readonly maxDirEntries?: number
  /** Whether screen capture is explicitly enabled by the Owner (default false). */
  readonly allowScreenCapture?: boolean
  /** Legacy option accepted for configuration compatibility. */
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
