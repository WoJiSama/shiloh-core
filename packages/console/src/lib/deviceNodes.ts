import { api } from './api'
import { sha256Bytes } from './browserCrypto'
import { allowsInsecureHttp } from './workspace'

export const deviceTransports = [
  { id: 'desktop-tauri', label: '桌面客户端' },
  { id: 'headless-daemon', label: '无头代理' },
  { id: 'ssh', label: 'SSH 接入' }
] as const

export const sshOperations = [
  { id: 'exec', label: '固定诊断' },
  { id: 'repo_diff', label: '查看仓库差异' },
  { id: 'sftp_file_read', label: '读取文本文件' },
  { id: 'sftp_file_write', label: '写入文本文件' },
  { id: 'upgrade', label: '升级到无头代理' }
] as const

export type Operation = (typeof sshOperations)[number]['id']

export interface DeviceNode {
  deviceId: string
  name: string
  transport: (typeof deviceTransports)[number]['id'] | 'workflow'
  platform: string
  online: boolean
  workflowReady?: boolean
  busy?: boolean
  connectedAt?: number | null
  disconnectedAt?: number | null
  capabilities: { id: string; riskTier: string }[]
  status: string
  fingerprint?: string
  upgrade?: 'idle' | 'pending' | 'online' | 'expired' | 'revoked'
  fileWriteApprovalExpired?: true
  pending?: {
    taskId: string
    approvalId: string
    operation: string
    expiresAt: number
    path?: string
    contentSha256?: string
    artifactSha256?: string
  }
  unknown?: { taskId: string; executionId: string; operation: string }
}

export interface DeviceNodesSnapshot {
  nodes: DeviceNode[]
  sshReady: boolean
  upgradeReady: boolean
  controls?: { deviceId: string; enabled: boolean }[]
}

export interface PinnedHost {
  host: string
  port: number
  user: string
  hostKey: string
  fingerprint: string
}

export type DeviceNodeAction =
  | {
      action: 'add'
      name: string
      target: PinnedHost & { jump?: PinnedHost }
      privateKey: string
      confirmed: true
    }
  | { action: 'request'; deviceId: string; operation: Operation; path?: string; content?: string }
  | { action: 'approve' | 'deny'; deviceId: string; taskId: string; approvalId: string }
  | { action: 'reconcile'; deviceId: string; taskId: string; executionId: string }
  | { action: 'retire-unknown'; deviceId: string; executionId: string }
  | { action: 'erase' | 'status' | 'start' | 'stop'; deviceId: string }

const endpoint = '/api/device-nodes'

export function fetchDeviceNodes(signal: AbortSignal) {
  if (!globalThis.isSecureContext && !allowsInsecureHttp()) throw new Error('insecure_context')
  return api<DeviceNodesSnapshot>(endpoint, { signal, cache: 'no-store', redirect: 'error' })
}

export function actOnDeviceNode(action: DeviceNodeAction, signal: AbortSignal) {
  if (!globalThis.isSecureContext && !allowsInsecureHttp()) throw new Error('insecure_context')
  return api<{ status: string; output?: string }>(`${endpoint}/action`, {
    signal,
    cache: 'no-store',
    redirect: 'error',
    method: 'POST',
    body: JSON.stringify(action)
  })
}

export function operationLabel(operation: string) {
  return sshOperations.find(({ id }) => id === operation)?.label ?? operation
}

export function isFileOperation(operation: string) {
  return operation === 'sftp_file_read' || operation === 'sftp_file_write'
}

export function availableOperations(node: DeviceNode, snapshot: DeviceNodesSnapshot, now: number) {
  if (
    node.transport !== 'ssh' ||
    !snapshot.sshReady ||
    node.unknown ||
    (node.pending && node.pending.expiresAt > now) ||
    node.upgrade === 'pending' ||
    node.upgrade === 'online'
  )
    return []
  return sshOperations.filter(({ id }) =>
    id === 'upgrade'
      ? snapshot.upgradeReady && node.platform === 'linux'
      : node.capabilities.some((capability) => capability.id === id)
  )
}

export function canEraseSsh(node: DeviceNode, now: number) {
  return (
    node.transport === 'ssh' &&
    node.upgrade !== 'pending' &&
    !node.unknown &&
    (!node.pending || node.pending.expiresAt <= now)
  )
}

export async function verifyPinnedHost(host: PinnedHost) {
  const match = /^ssh-ed25519 ([A-Za-z0-9+/]{68})$/.exec(host.hostKey)
  if (
    !host.host ||
    !host.user ||
    !Number.isInteger(host.port) ||
    host.port < 1 ||
    host.port > 65535 ||
    !match ||
    !/^SHA256:[A-Za-z0-9+/]{43}$/.test(host.fingerprint)
  )
    return false

  const blob = atob(match[1])
  if (!blob.startsWith('\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20')) return false
  const hash = await sha256Bytes(Uint8Array.from(blob, (byte) => byte.charCodeAt(0)))
  const fingerprint = btoa(String.fromCharCode(...hash)).replace(/=+$/, '')
  return host.fingerprint === `SHA256:${fingerprint}`
}
