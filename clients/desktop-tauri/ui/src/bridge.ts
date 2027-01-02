export interface DesktopState {
  connected: boolean
  deviceId?: string
  enrollmentEpoch?: string
  verificationCode?: string
  lastError?: string
  credentialStorage?: 'privateFile' | 'systemKeyring'
  hubProtocol?: 'http' | 'https'
  phase: string
}

export interface ClipboardValue {
  text: string
  sourceApp: string
  originId?: string
}

export interface DirectPeer {
  deviceId: string
  name: string
  online: boolean
  route: 'lan' | 'mesh' | 'public' | 'hub'
  rttMs?: number
}

export interface DirectState {
  enabled: boolean
  publicEnabled: boolean
  publicEndpoint: string
  phase: string
  peers: DirectPeer[]
  maxBytes: number
  received: number
}

export interface UpdateInfo {
  available: boolean
  currentVersion: string
  version?: string
  notes?: string
  date?: string
}

export type UpdateCheckResult =
  | { status: 'available' | 'current'; info: UpdateInfo }
  | { status: 'error'; code: string }

export interface UpdateProgress {
  downloaded: number
  total?: number
  stage: 'downloading' | 'installing' | 'restarting'
}

export interface PetPrefs {
  size: number
  opacity: number
  orb: boolean
  docked: boolean
  dockSide?: 'left' | 'right'
  visible: boolean
  passthrough: boolean
  x?: number
  y?: number
}

type StopListening = () => void
interface NativeBridge {
  core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> }
  event: { listen<T>(name: string, callback: (event: { payload: T }) => void): Promise<StopListening> }
}

const native = (window as Window & { __TAURI__?: NativeBridge }).__TAURI__
export const hasNative = Boolean(native)

export function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return native ? native.core.invoke<T>(command, args) : Promise.reject(new Error('桌面功能仅可在应用中使用'))
}

export function listen<T>(name: string, callback: (payload: T) => void): Promise<StopListening> {
  return native ? native.event.listen<T>(name, event => callback(event.payload)) : Promise.resolve(() => {})
}
