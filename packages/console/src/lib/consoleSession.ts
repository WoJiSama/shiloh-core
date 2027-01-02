export interface ConsoleIdentity {
  tenantId:string
  userId:string
  sessionEpoch:string
  role:'owner'|'member'
  capabilities:string[]
  taskPermissions?:readonly string[]
  policyRevision:number
  grantGeneration:number
}

export interface AuthState {
  identity?: ConsoleIdentity
  hasUser: boolean
  setupTicketRequired?: boolean
  username: string | null
  tokenWorks: boolean
  via?: string
}

let lifetime = new AbortController()
let key = ''
let epoch = ''
export function consoleSession() {
  return { key, epoch, signal:lifetime.signal }
}
export function switchSession(identity?:ConsoleIdentity, force = false) {
  const next = identity ? JSON.stringify([identity.tenantId,identity.userId,identity.sessionEpoch]) : ''
  if (!force && next===key) return false
  const previous=lifetime
  lifetime=new AbortController()
  epoch=identity?.sessionEpoch??''
  key=next
  previous.abort()
  return true
}
export function checkSessionLifetime(signal:AbortSignal) {
  if (signal.aborted) throw new DOMException('Session changed','AbortError')
}
export const sessionChangeKey='shiloh-console-session-change'
export function announceSessionChange() {
  try { localStorage.setItem(sessionChangeKey,String(Date.now())) } catch { /* Recheck on focus if storage is disabled. */ }
}
