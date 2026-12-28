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

export function consoleFetch(path: string, init: RequestInit = {}, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('x-shiloh-messages','1')
  const credential = consoleToken()
  if (credential) headers.set('x-console-token', credential)
  if (init.body && !(init.body instanceof FormData) && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  return fetchImpl(path, { ...init, headers, credentials: 'same-origin' })
}
