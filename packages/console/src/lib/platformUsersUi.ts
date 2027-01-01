import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef } from 'vue'
import { ApiError, api, authState } from './api'

export const taskPermissionLabels = {
  '*': 'members.perm.all',
  'tasks.submit': 'members.perm.submit',
  'tasks.submit.as_any': 'members.perm.submitAny',
  'tasks.read.own': 'members.perm.readOwn',
  'tasks.read.all': 'members.perm.readAll',
  'tasks.edit_workflow': 'members.perm.editWorkflow',
  'tasks.transition': 'members.perm.transition',
  'tasks.approve': 'members.perm.approve',
  'roles.manage': 'members.perm.manageRoles',
  'clients.manage': 'members.perm.manageClients',
} as const
export type TaskPermission = keyof typeof taskPermissionLabels
export function canGrantTaskPermission(permission: TaskPermission) {
  const identity = authState.value?.identity
  return !identity || identity.role === 'owner' || identity.taskPermissions?.includes('*') === true ||
    identity.taskPermissions?.includes(permission) === true
}
export const externalPermissions: readonly TaskPermission[] = [
  'tasks.submit', 'tasks.read.own', 'tasks.submit.as_any', 'tasks.read.all', 'tasks.edit_workflow', 'tasks.transition', 'tasks.approve',
]
export interface AssignmentMember {
  userId: string
  username: string
  revision: number
  disabled: boolean
  roleIds: string[]
}
export interface BusinessRole {
  roleId: string
  name: string
  permissions: TaskPermission[]
  builtIn: boolean
  revision: number
}
export interface ExternalClientConfig {
  name: string
  defaultSubmitterUserId: string
  permissions: TaskPermission[]
  baselineIds: string[]
}
export interface ExternalClient extends ExternalClientConfig {
  clientId: string
  disabled: boolean
  revision: number
}
type ExpectedRole = { roleId: string; expectedRevision: number }
type ExpectedClient = { clientId: string; expectedRevision: number }
type RoleForm = Pick<BusinessRole, 'name' | 'permissions'>
type RoleChange =
  | ({ action: 'create' } & RoleForm)
  | ({ action: 'update' } & ExpectedRole & RoleForm)
  | ({ action: 'delete' } & ExpectedRole)
  | { action: 'assign'; userId: string; expectedRevision: number; roleIds: string[] }
type ClientChange =
  | ({ action: 'create' } & ExternalClientConfig)
  | ({ action: 'update'; disabled: boolean } & ExpectedClient & ExternalClientConfig)
  | ({ action: 'rotate' } & ExpectedClient)
const rolesPath = '/api/platform/roles'
const clientsPath = '/api/platform/external-clients'

function request<T>(path: string, signal: AbortSignal, body?: object) {
  return api<T>(path, { signal, cache: 'no-store', redirect: 'error',
    ...(body && { method: 'POST', body: JSON.stringify(body) }) })
}
export const fetchBusinessRoles = (signal: AbortSignal) =>
  request<{ roles: BusinessRole[]; users: AssignmentMember[] }>(rolesPath, signal)
export const fetchExternalClients = (signal: AbortSignal) =>
  request<{ clients: ExternalClient[]; users: AssignmentMember[] }>(clientsPath, signal)
export async function changeBusinessRole(body: RoleChange, signal: AbortSignal) {
  const result = await request<{ ok: true } | { role: BusinessRole }>(rolesPath, signal, body)
  if (body.action === 'assign' && body.userId === authState.value?.identity?.userId)
    window.dispatchEvent(new CustomEvent('console:unauthorized'))
  return result
}
export const changeExternalClient = (body: ClientChange, signal: AbortSignal) =>
  request<{ client: ExternalClient; secret?: string }>(clientsPath, signal, body)

/** Cancel management requests when the current console page is no longer visible. */
export function useManagementDirectory<T>(fetchDirectory: (signal: AbortSignal) => Promise<T>, clear: () => void) {
  const directory = shallowRef<T>()
  const loadError = shallowRef<unknown>()
  const actionError = shallowRef<unknown>()
  const loading = ref(true)
  const busy = ref(false)
  let query: AbortController | undefined
  let mutation: AbortController | undefined

  async function refresh() {
    query?.abort()
    const request = new AbortController()
    query = request
    loading.value = true
    loadError.value = undefined
    try {
      const next = await fetchDirectory(request.signal)
      if (!request.signal.aborted) directory.value = next
    } catch (cause) {
      if (!request.signal.aborted) loadError.value = cause
    } finally {
      if (!request.signal.aborted) {
        query = undefined
        loading.value = false
      }
    }
  }
  async function perform(work: (signal: AbortSignal) => Promise<void>) {
    if (busy.value || loading.value) return
    const request = new AbortController()
    mutation = request
    busy.value = true
    actionError.value = undefined
    try { await work(request.signal) }
    catch (cause) {
      if (request.signal.aborted) return
      actionError.value = cause
      if (cause instanceof ApiError && cause.details.code === 'conflict') {
        clear()
        await refresh()
      }
    }
    finally {
      if (mutation === request) {
        mutation = undefined
        busy.value = false
      }
    }
  }
  function stop() {
    query?.abort()
    mutation?.abort()
    clear()
  }

  onMounted(refresh)
  onActivated(() => { if (!query || query.signal.aborted) void refresh() })
  onDeactivated(stop)
  onBeforeUnmount(stop)
  return { directory, loadError, actionError, loading, busy, perform, refresh }
}
