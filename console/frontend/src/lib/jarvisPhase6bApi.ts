import type {
  CrossDeviceTaskRecord,
  CrossDeviceTaskSubmitInput,
  DeviceOtaTriggerRequest,
  DeviceOtaTriggerResult,
  DeviceUpdateRecord,
  NodeReleaseManifest
} from '../../../../src/contracts/deviceOta'
import { ApiError } from './api'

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

function consoleToken(): string {
  try {
    return localStorage.getItem('shiloh-console-token') || ''
  } catch {
    return ''
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function requestJson<T>(path: string, init: RequestInit): Promise<T> {
  const headers = new Headers(init.headers)
  const token = consoleToken()
  if (token) headers.set('x-console-token', token)
  if (!headers.has('accept')) headers.set('accept', 'application/json')
  if (init.body) headers.set('content-type', 'application/json')

  const response = await fetch(path, {
    ...init,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error'
  })
  if (response.ok) return (await response.json()) as T

  const data: unknown = await response.json().catch(() => undefined)
  if (response.status === 401 && typeof window !== 'undefined' && !init.signal?.aborted) {
    window.dispatchEvent(new CustomEvent('console:unauthorized'))
  }
  const details = isRecord(data)
    ? { ...data, error: typeof data.error === 'string' ? data.error : undefined }
    : {}
  throw new ApiError(response.status, details)
}

function postJson<T>(path: string, input: object) {
  return requestJson<T>(path, { method: 'POST', body: JSON.stringify(input) })
}

function withLimit(path: string, limit?: number) {
  return limit === undefined ? path : `${path}?${new URLSearchParams({ limit: String(limit) })}`
}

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
  return requestJson<DeviceUpdatesResponse>(withLimit(`${devicesPath}/updates`, limit), {
    method: 'GET',
    ...options
  })
}

export function fetchCrossDeviceTasks(limit?: number, options?: QueryOptions) {
  return requestJson<CrossDeviceTasksResponse>(withLimit(`${devicesPath}/tasks`, limit), {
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
