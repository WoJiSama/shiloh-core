import type {
  CrossDeviceTaskRecord,
  CrossDeviceTaskSubmitInput,
  DeviceOtaTriggerRequest,
  DeviceOtaTriggerResult,
  DeviceUpdateRecord,
  NodeReleaseManifest
} from '../../../../src/contracts/deviceOta'
import { jarvisTransport, queryPath } from './jarvisTransport'

export type {
  CrossDeviceTaskRecord,
  CrossDeviceTaskStatus,
  DeviceOtaTriggerResult,
  DeviceUpdateRecord,
  DeviceUpdateStatus,
  NodeReleaseManifest
} from '../../../../src/contracts/deviceOta'

export interface LatestNodeReleaseResponse {
  readonly available: boolean
  readonly release: NodeReleaseManifest | null
}

export interface DeviceUpdatesResponse {
  readonly available: boolean
  readonly updates: DeviceUpdateRecord[]
}

export interface CrossDeviceTasksResponse {
  readonly available: boolean
  readonly tasks: CrossDeviceTaskRecord[]
}

export type TriggerDeviceUpdateInput = Pick<
  DeviceOtaTriggerRequest,
  'confirmed' | 'deviceIds' | 'allOutdated'
>

export type SubmitCrossDeviceTaskInput = Pick<
  CrossDeviceTaskSubmitInput,
  'targetDeviceId' | 'title' | 'instruction'
>

export interface NotifyDeviceInput {
  readonly title: string
  readonly message: string
  readonly severity?: 'info' | 'warn' | 'critical'
  readonly mood?: 'neutral' | 'happy' | 'busy' | 'alert'
}

export interface DeviceUpdateResponse extends DeviceOtaTriggerResult {
  readonly ok: true
}

export interface CrossDeviceTaskResponse {
  readonly ok: true
  readonly task: CrossDeviceTaskRecord
}

export interface NotifyDeviceResponse {
  readonly ok: true
  readonly delivered: boolean
}

interface QueryOptions {
  signal?: AbortSignal
}

const devicesPath = '/api/jarvis/devices'

const { requestJson, postJson } = jarvisTransport

export function fetchLatestNodeRelease(options?: QueryOptions) {
  return requestJson<LatestNodeReleaseResponse>(`${devicesPath}/releases/latest`, {
    method: 'GET',
    ...options
  })
}

export function triggerDeviceUpdate(input: TriggerDeviceUpdateInput) {
  return postJson<DeviceUpdateResponse>(`${devicesPath}/update`, input)
}

export function fetchDeviceUpdates(limit?: number, options?: QueryOptions) {
  return requestJson<DeviceUpdatesResponse>(queryPath(`${devicesPath}/updates`, { limit }), {
    method: 'GET',
    ...options
  })
}

export function fetchCrossDeviceTasks(limit?: number, options?: QueryOptions) {
  return requestJson<CrossDeviceTasksResponse>(queryPath(`${devicesPath}/tasks`, { limit }), {
    method: 'GET',
    ...options
  })
}

export function submitCrossDeviceTask(input: SubmitCrossDeviceTaskInput) {
  return postJson<CrossDeviceTaskResponse>(`${devicesPath}/tasks`, input)
}

export function notifyDevice(deviceId: string, input: NotifyDeviceInput) {
  return postJson<NotifyDeviceResponse>(
    `${devicesPath}/${encodeURIComponent(deviceId)}/notify`,
    input
  )
}

export function isDeviceOutdated(deviceVersion: string, latestVersion?: string | null): boolean {
  return Boolean(latestVersion) && deviceVersion !== latestVersion
}
