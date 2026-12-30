import { api } from './api'

export type EnrollmentKind = 'HostAgent' | 'Desktop'
export type EnrollmentStatus = 'pending' | 'approved' | 'revoked' | 'expired' | 'denied'
export type EnrollmentDecision =
  { decision: 'approve'; verificationCode: string } | { decision: 'deny' | 'revoke' }

export interface EnrollmentDevice {
  configurationManaged?: boolean
  deviceId: string
  name: string
  platform: 'windows' | 'macos' | 'linux'
  kind: EnrollmentKind
  status: EnrollmentStatus
  verificationCode?: string
  expiresAt: number | null
  createdAt?: number
  online: boolean
}

export interface EnrollmentSnapshot {
  managedBy?: 'platform'
  self?: {
    deviceId: string
    name: string
    kind: 'HubSelfNode'
    environment: 'container' | 'process'
  }
  endpoint?: string
  allowInsecureHttp?: boolean
  desktopDownloadBaseUrl?: string
  devices: EnrollmentDevice[]
}

export interface EnrollmentInvite {
  deepLink: string
  bootstrap: {
    version: 2
    hub: string
    invitationId: string
    secret: string
    expiresAt: number
  }
  command?: string
}

const path = '/api/enrollment'

function request<T>(url: string, options: RequestInit) {
  return api<T>(url, { ...options, cache: 'no-store', redirect: 'error' })
}

export function fetchEnrollment(signal: AbortSignal) {
  return request<EnrollmentSnapshot>(path, { signal })
}

export function inviteEnrollment(
  kind: EnrollmentKind,
  preauthorizeLinux: boolean,
  signal: AbortSignal
) {
  return request<EnrollmentInvite>(`${path}/invite`, {
    signal,
    method: 'POST',
    body: JSON.stringify({ kind, preauthorizeLinux })
  })
}

export function decideEnrollment(
  deviceId: string,
  decision: EnrollmentDecision,
  signal: AbortSignal
) {
  return request<{ status: EnrollmentStatus }>(`${path}/decision`, {
    signal,
    method: 'POST',
    body: JSON.stringify({ deviceId, ...decision })
  })
}
