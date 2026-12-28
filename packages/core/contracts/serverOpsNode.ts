/**
 * First Authorized Device Node (Linux Server / NAS Ops MCP Node) contracts.
 *
 * Uses strict allowlists and argv-based process execution (never raw shell strings),
 * separating L0 read-only monitoring from L2 confirmation-required restarts.
 */
import type { DeviceNodeIdentity, DevicePlatformKind, DeviceToolDescriptor } from '../../plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEventInput } from '../../plugin-sdk/contracts/eventBus.js'

export type ServerOpsToolName =
  | 'system_health'
  | 'disk_usage'
  | 'docker_ps'
  | 'journal_tail'
  | 'backup_status'
  | 'docker_restart'
  | 'service_restart'

export interface ServerOpsAlertThresholds {
  readonly diskWarnPercent?: number
  readonly diskCriticalPercent?: number
  readonly memoryWarnPercent?: number
  readonly memoryCriticalPercent?: number
  readonly loadPerCpuWarn?: number
}

export interface ServerOpsAllowlistConfig {
  readonly allowedUnits?: readonly string[]
  readonly allowedContainers?: readonly string[]
  readonly allowedBackupDirs?: readonly string[]
  readonly maxJournalLines?: number
}

export interface ServerOpsDiskEntry {
  readonly filesystem: string
  readonly mount: string
  readonly sizeKb: number
  readonly usedKb: number
  readonly availableKb: number
  readonly usePercent: number
}

export interface ServerOpsContainerEntry {
  readonly name: string
  readonly status: string
  readonly state: string
  readonly image?: string
}

export interface ServerOpsHealthSnapshot {
  readonly hostname: string
  readonly platform: string
  readonly uptimeSeconds: number
  readonly cpuCount: number
  readonly loadAvg1m: number
  readonly memoryTotalBytes: number
  readonly memoryFreeBytes: number
  readonly memoryUsedPercent: number
  readonly disks: readonly ServerOpsDiskEntry[]
  readonly containers: readonly ServerOpsContainerEntry[]
  readonly checkedAt: number
}

export interface ServerOpsNodeStatus {
  readonly deviceId: string
  readonly name: string
  readonly platform: Extract<DevicePlatformKind, 'linux_server' | 'nas'>
  readonly connected: boolean
  readonly identity?: DeviceNodeIdentity
  readonly capabilities: readonly DeviceToolDescriptor[]
}

export interface ServerOpsNode {
  connect(): Promise<boolean>
  disconnect(reason?: string): void
  getStatus(): ServerOpsNodeStatus
  runHealthCheck(now?: number): Promise<{ readonly snapshot: ServerOpsHealthSnapshot; readonly alerts: readonly JarvisEventInput[] }>
}
