import { checkSessionLifetime,consoleSession,switchSession,type ConsoleIdentity } from './consoleSession'
import { ref } from 'vue'
import { ConsoleBindingError, createConsoleBindings } from './consoleBindings'
import { consoleRestart, isConfigurationRead, isConfigurationWrite } from './consoleRestart'
import { parseWorkspace } from './workspaceModel'
import { parseConfigurationCommitResult } from './workspaceChangeModel'
import { consoleQueries } from './consoleQueries'
import { clearConsoleToken, consoleFetch, consoleToken } from './transportFetch'

export class ApiError extends Error {
  status: number
  details: Record<string, any>
  constructor(status: number, details: Record<string, any>) {
    super(details.error || `请求失败 (${status})`)
    this.status = status
    this.details = details
  }
}
let sessionCheck: Promise<void> | null = null
async function checkSession(headers: HeadersInit | undefined) {
  if (!sessionCheck)
    sessionCheck = (async () => {
      try {
        const response = await consoleFetch('/api/auth/state', { headers })
        if (!response.ok) return
        const state = await response.json()
        if (!state.username && !state.tokenWorks)
          window.dispatchEvent(new CustomEvent('console:unauthorized'))
      } catch {
        /* An unavailable upstream does not establish that the console session expired. */
      }
    })().finally(() => {
      sessionCheck = null
    })
  await sessionCheck
}
async function request<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const session=consoleSession()
  const response = await consoleFetch(path, options)
  const data = await response.json().catch(() => ({}))
  checkSessionLifetime(session.signal)
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/api/auth/')) {
      if (path.startsWith('/shiloh/')) await checkSession(options.headers)
      else window.dispatchEvent(new CustomEvent('console:unauthorized'))
    }
    throw new ApiError(response.status, data)
  }
  return data as T
}
const conversationBindings = createConsoleBindings((signal) =>
  request('/api/bindings', signal ? { signal } : {})
)
export async function api<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const started=consoleSession()
  const method = options.method || 'GET'
  consoleRestart.assertAllowed(path, method)
  const generation = consoleRestart.state.generation
  const ticket =
    consoleRestart.state.standalone && isConfigurationWrite(path, method)
      ? consoleRestart.begin(path)
      : undefined
  let selected: { path: string; options: RequestInit }
  try {
    selected = await conversationBindings.prepare(path, options)
  } catch (error) {
    if (ticket) consoleRestart.failed(ticket, error, path)
    if (error instanceof ConsoleBindingError)
      throw new ApiError(error.status, {
        error: error.message,
        code: error.status === 409 ? 'conflict' : 'unavailable'
      })
    throw error
  }
  try {
    checkSessionLifetime(started.signal)
    if (!ticket) consoleRestart.assertAllowed(path, method)
    let result: T = await request<T>(selected.path, selected.options)
    if (path === '/api/configuration/commit' && method.toUpperCase() === 'POST')
      result = parseConfigurationCommitResult(result) as T
    if (path === '/api/workspace') {
      if (generation !== consoleRestart.state.generation)
        throw new DOMException('工作区读取已过期，请重新检查', 'AbortError')
      parseWorkspace(result)
    } else if (path === '/api/config-state') {
      if (generation !== consoleRestart.state.generation)
        throw new DOMException('配置状态读取已过期，请重新检查', 'AbortError')
      consoleRestart.process(result)
    } else if (ticket) consoleRestart.complete(ticket, result)
    else if (!path.startsWith('/api/auth/')) consoleRestart.observe(result, generation)
    conversationBindings.observe(selected.path, selected.options, result)
    return result
  } catch (error) {
    if (ticket) consoleRestart.failed(ticket, error, path)
    else if (generation === consoleRestart.state.generation) {
      consoleRestart.failed(undefined, error, path)
      if (
        method.toUpperCase() === 'GET' &&
        isConfigurationRead(path) &&
        (error as { status?: number })?.status === 409
      )
        consoleRestart.invalidate()
    }
    throw error
  }
}
export async function downloadTransfer(objectId: string, ticket: string, signal: AbortSignal) {
  if (!/^[0-9a-f-]{36}$/u.test(objectId) || !/^[A-Za-z0-9_-]{43}$/u.test(ticket)) throw new Error('无效的下载凭证')
  const headers = new Headers({ 'x-shiloh-ticket': ticket, 'x-shiloh-transfer': '1' })
  const response = await consoleFetch('/api/transfers/files/' + objectId, {
    signal, headers, credentials: 'same-origin', redirect: 'error', cache: 'no-store'
  })
  if (!response.ok || response.headers.get('content-type') !== 'application/octet-stream' ||
      !response.headers.get('content-disposition')?.startsWith('attachment;')) throw new Error('下载失败，请刷新重试')
  return response.arrayBuffer()
}

export function imageUrl(path: string): string {
  if (!path || /^(data:|blob:)/.test(path)) return path
  const url = new URL(path, location.origin)
  if (url.origin !== location.origin) return path
  const token = consoleToken()
  if (token && (url.pathname.startsWith('/img/') || url.pathname.startsWith('/shiloh/')))
    url.searchParams.set('token', token)
  return `${url.pathname}${url.search}${url.hash}`
}
export function resetSession(identity?:ConsoleIdentity) {
  switchSession(identity)
  conversationBindings.reset()
  consoleQueries.clear(false)
}
export function clearToken() {
  clearConsoleToken()
  resetSession()
}
export interface AuthState {
  identity?:ConsoleIdentity
  hasUser: boolean
  setupTicketRequired?: boolean
  username: string | null
  tokenWorks: boolean
  via?: string
}
export const authState = ref<AuthState | null>(null)
