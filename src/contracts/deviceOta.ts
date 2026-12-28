/**
 * Phase 6B Device Persistence, Controlled OTA One-Click Updates,
 * and Dual-Role Cross-Device Orchestration contracts.
 */
import type { DeviceGatewayFrame, DevicePlatformKind } from './deviceGateway.js'

export interface NodeReleaseManifest {
  readonly schema: 1
  readonly releaseId: string
  readonly version: string
  readonly commit: string
  readonly createdAt: number
  readonly tarballFile: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly files: Readonly<Record<string, string>>
}

export type DeviceUpdateStatus =
  | 'queued'
  | 'downloading'
  | 'verifying'
  | 'applying'
  | 'restarting'
  | 'succeeded'
  | 'rolled_back'
  | 'failed'
  | 'unknown'

export interface DeviceUpdateRecord {
  readonly updateId: string
  readonly deviceId: string
  readonly ownerUserId: string
  readonly fromVersion: string
  readonly targetVersion: string
  readonly releaseId: string
  readonly status: DeviceUpdateStatus
  readonly detail?: string
  readonly createdAt: number
  readonly updatedAt: number
}

export type CrossDeviceTaskStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'unknown'

export interface CrossDeviceTaskRecord {
  readonly taskId: string
  readonly ownerUserId: string
  readonly sourceDeviceId: string
  readonly targetDeviceId: string
  readonly title: string
  readonly instruction: string
  readonly status: CrossDeviceTaskStatus
  readonly resultSummary?: string
  readonly createdAt: number
  readonly updatedAt: number
}

export interface PersistedDeviceRecord {
  readonly deviceId: string
  readonly name: string
  readonly platform: DevicePlatformKind
  readonly ownerUserId: string
  readonly sessionTokenHashHex: string
  readonly version: string
  readonly lastSeenAt: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly revokedAt?: number | null
}

export interface DeviceRegistryStore {
  listActive(ownerUserId?: string): readonly PersistedDeviceRecord[]
  get(deviceId: string): PersistedDeviceRecord | null
  upsert(record: PersistedDeviceRecord): void
  updateLastSeen(deviceId: string, version: string, at: number): void
  markRevoked(deviceId: string, at: number): boolean
}

export interface DeviceUpdateStore {
  create(record: DeviceUpdateRecord): void
  updateStatus(updateId: string, status: DeviceUpdateStatus, detail: string | undefined, at: number): boolean
  get(updateId: string): DeviceUpdateRecord | null
  list(options?: { readonly ownerUserId?: string; readonly deviceId?: string; readonly limit?: number }): readonly DeviceUpdateRecord[]
}

export interface TaskExecutionSummary {
  readonly completed: number
  readonly failed: number
  readonly failures: readonly Pick<CrossDeviceTaskRecord, 'title' | 'targetDeviceId' | 'resultSummary'>[]
}

export interface CrossDeviceTaskStore {
  create(record: CrossDeviceTaskRecord): void
  updateStatus(taskId: string, status: CrossDeviceTaskStatus, resultSummary: string | undefined, at: number): boolean
  get(taskId: string): CrossDeviceTaskRecord | null
  list(options?: { readonly ownerUserId?: string; readonly deviceId?: string; readonly limit?: number }): readonly CrossDeviceTaskRecord[]
  summarizeExecutions?(ownerUserId: string, since: number, through: number, sampleLimit: number): TaskExecutionSummary
}

export interface DeviceOtaTriggerRequest {
  readonly ownerUserId: string
  readonly deviceIds?: readonly string[]
  readonly allOutdated?: boolean
  readonly confirmed: boolean
  readonly now?: number
}

export interface DeviceOtaTriggerResult {
  readonly releaseId: string
  readonly targetVersion: string
  readonly dispatched: readonly DeviceUpdateRecord[]
  readonly skipped: readonly { readonly deviceId: string; readonly reason: string }[]
}

export interface DeviceOtaServicePort {
  getLatestRelease(): NodeReleaseManifest | null
  triggerUpdate(request: DeviceOtaTriggerRequest): Promise<DeviceOtaTriggerResult>
  handleUpdateStatus(deviceId: string, status: {
    readonly updateId: string
    readonly phase: Exclude<DeviceUpdateStatus, 'queued' | 'unknown'>
    readonly version: string
    readonly detail?: string
    readonly ts: number
  }): void
  listUpdates(options?: { readonly ownerUserId?: string; readonly deviceId?: string; readonly limit?: number }): readonly DeviceUpdateRecord[]
}

/** Selected by the authenticated entry point and carried through approval and continuation. */
export interface DeviceTaskBinding {
  readonly parentTaskId?: string
  readonly executionSubject?: string
  readonly workspaceId?: string
  readonly leaseGeneration?: number
  readonly targetDeviceId?: string
  readonly taskId?: string
}

export interface CrossDeviceTaskSubmitInput extends DeviceTaskBinding {
  readonly ownerUserId: string
  readonly sourceDeviceId: string
  readonly targetDeviceId: string
  readonly title: string
  readonly instruction: string
  readonly now?: number
}

export interface CrossDeviceOrchestratorPort {
  submitTask(input: CrossDeviceTaskSubmitInput): Promise<CrossDeviceTaskRecord>
  handleClientPrompt(
    deviceId: string,
    input: Omit<Extract<DeviceGatewayFrame, { readonly type: 'client_prompt' }>, 'type'>,
  ): Promise<{ readonly reply: string; readonly taskId?: string }>
  listTasks(options?: { readonly ownerUserId?: string; readonly deviceId?: string; readonly limit?: number }): readonly CrossDeviceTaskRecord[]
  summarizeTaskExecutions?(ownerUserId: string, since: number, through: number, sampleLimit: number): TaskExecutionSummary | undefined
}
