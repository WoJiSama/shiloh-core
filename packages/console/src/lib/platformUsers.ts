import { api, authState } from './api'

type PlatformRole = 'owner' | 'member'
export interface PlatformUser {
  userId: string
  username: string
  role: PlatformRole
  disabled: boolean
  revision: number
  roleIds?: string[]
  capabilities: string[]
  deviceAcl: Record<string, string[]>
}

export interface PlatformUserDirectory {
  tenantId: string
  rootUserId?: string
  users: PlatformUser[]
  devices: string[]
}

export interface PlatformUserInvite {
  code: string
  expiresMs: number
}

type NewUser = { username: string; password: string }
type ExpectedUser = { userId: string; expectedRevision: number }
export type PlatformUserChange =
  | ({ action: 'create' } & NewUser)
  | ({ action: 'delete' } & ExpectedUser)
  | ({ action: 'reset'; password: string } & ExpectedUser)
  | ({ action: 'update' } & ExpectedUser & Pick<PlatformUser, 'role' | 'disabled' | 'capabilities' | 'deviceAcl'>)

const directoryPath = '/api/platform/users'
const privateRequest = { cache: 'no-store', redirect: 'error' } as const
export const validUsername = (value: string) => /^[A-Za-z0-9_.-]{2,32}$/u.test(value)
export const validPassword = (value: string) => value.length >= 8 && value.length <= 1024 && !/[\u0000-\u001f\u007f]/u.test(value)
export const validInviteCode = (value: string) => /^[A-Za-z0-9_-]{43}$/u.test(value)

function post<T>(path: string, body: object, signal?: AbortSignal) {
  return api<T>(path, { ...privateRequest, ...(signal ? { signal } : {}), method: 'POST', body: JSON.stringify(body) })
}

export function fetchPlatformUsers(signal: AbortSignal) {
  return api<PlatformUserDirectory>(directoryPath, { ...privateRequest, signal })
}

export function invitePlatformUser(signal: AbortSignal) {
  return post<PlatformUserInvite>(directoryPath, { action: 'invite' }, signal)
}

export async function changePlatformUser(change: PlatformUserChange, signal: AbortSignal) {
  const result = await post<{ ok: true } | { userId: string }>(directoryPath, change, signal)
  if ('userId' in change && authState.value?.identity?.userId === change.userId)
    window.dispatchEvent(new CustomEvent('console:unauthorized'))
  return result
}

export function registerPlatformUser(input: NewUser & { code: string }) {
  return post('/api/auth/register', input)
}

export function memberInviteLink(code: string) {
  const link = new URL(location.pathname, location.origin)
  link.hash = '/?' + new URLSearchParams({ invite: code }).toString()
  return link.href
}
