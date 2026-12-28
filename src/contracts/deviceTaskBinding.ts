export interface DeviceTaskBinding {
  readonly executionId?: string
  readonly parentTaskId?: string
  readonly executionSubject?: string
  readonly workspaceId?: string
  readonly leaseGeneration?: number
  readonly targetDeviceId?: string
  readonly taskId?: string
}
