import { consoleSession,checkSessionLifetime,type AuthState } from './consoleSession'

const tokenKey = 'shiloh-console-token'
let token = ''

try {
  token = localStorage.getItem(tokenKey) || ''
} catch {
  // Cookie sessions work with storage disabled.
}

try {
  const url = new URL(location.href)
  const linkToken = url.searchParams.get('token')
  if (linkToken) {
    token = linkToken
    try {
      localStorage.setItem(tokenKey, token)
    } catch {}
    url.searchParams.delete('token')
    history.replaceState(history.state, '', url)
  }
} catch {
  // Location and history are optional in non-browser consumers.
}

export function consoleToken(): string {
  try {
    return localStorage.getItem(tokenKey) ?? ''
  } catch {
    return token
  }
}

export function clearConsoleToken(): void {
  token = ''
  try {
    localStorage.removeItem(tokenKey)
  } catch {}
}

const checks = new WeakMap<AbortSignal, Promise<void>>()

/** Share one independent, read-only probe across API, downloads, SSE and focus checks. */
export function recheckConsoleSession(fetchImpl: typeof fetch = fetch) {
  const session = consoleSession()
  const pending = checks.get(session.signal)
  if (pending) return pending
  const check = (async () => {
    try {
      const response = await consoleFetch('/api/auth/state', {
        cache: 'no-store', redirect: 'error', signal: AbortSignal.any([session.signal, AbortSignal.timeout(10_000)])
      }, fetchImpl)
      if (session.signal.aborted || typeof window === 'undefined') return
      if (response.status === 401) {
        window.dispatchEvent(new CustomEvent('console:unauthorized'))
        return
      }
      if (!response.ok) return
      const state: AuthState = await response.json()
      if (session.signal.aborted || typeof state?.tokenWorks !== 'boolean') return
      if (state.username === null && (!state.tokenWorks || session.epoch)) {
        window.dispatchEvent(new CustomEvent('console:unauthorized'))
        return
      }
      const identity = state.identity
      if (!session.epoch || !state.username || !identity || !identity.tenantId || !identity.userId || !identity.sessionEpoch) return
      if (session.key !== JSON.stringify([identity.tenantId, identity.userId, identity.sessionEpoch])) {
        window.dispatchEvent(new CustomEvent<AuthState>('console:session-updated', { detail: state }))
      }
    } catch {
      // A network error or a restarting host does not establish logout. The next request can check again.
    }
  })().finally(() => checks.delete(session.signal))
  checks.set(session.signal, check)
  return check
}

export function consoleFetch(path: string, init: RequestInit = {}, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('x-shiloh-messages','1')
  const credential = consoleToken()
  if (credential) headers.set('x-console-token', credential)
  if (init.body && !(init.body instanceof FormData) && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  const session=consoleSession()
  if (path === '/api/auth/state') headers.delete('x-shiloh-session')
  if (!session.epoch || path==='/api/auth/state') return fetchImpl(path,{...init,headers,credentials:'same-origin'})
  headers.set('x-shiloh-session',session.epoch)
  const signal=init.signal?AbortSignal.any([session.signal,init.signal]):session.signal
  return fetchImpl(path,{...init,headers,signal,credentials:'same-origin'}).then(async response=>{
    checkSessionLifetime(session.signal)
    if (response.status === 401) {
      await recheckConsoleSession(fetchImpl)
      // Never replay the original operation, including when only the epoch changed.
      checkSessionLifetime(session.signal)
    }
    return response
  })
}
