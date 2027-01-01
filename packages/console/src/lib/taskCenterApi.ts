import type {
  ExecutionRecord,
  ExecutionReceipt,
  ExecutionStatus,
  ExecutionTask
} from '../../../core/contracts/execution'
import type {
  ExternalSessionKey as SessionKey,
  ExternalSessionProjection,
  ExternalSessionMessage as SessionMessage
} from '../../../core/contracts/externalSession'
import { api } from './api'

export type { SessionKey, SessionMessage }

export interface TaskSession extends ExternalSessionProjection {
  nativeVerified?: boolean
  nativeReview?: boolean
  remoteTurn?: boolean
  remoteWatch?: boolean
  remoteInterrupt?: boolean
  remoteIde?: boolean
  modelGrantedUntil?: number
}

export interface CenterTask extends ExecutionTask {
  status: 'pending' | ExecutionStatus
  reason?: string
  repairPlan?:string
  event?: {ruleId:string;event:string}
  branch?: {node:string; dependencies:string[]; evidencePending:boolean}
  approvalId?: string
  job?: {
    capability: string
    profileId: string
    sessionId: string
    modelEgress: boolean
    prompt?: string
  }
  runs: Array<ExecutionRecord & { receipts: ExecutionReceipt[] }>
}

export type TaskAction =
  | { action: 'discover' }
  | { action: 'approve'; taskId: string; approvalId: string }
  | { action: 'cancel' | 'retry'; taskId: string }
  | { action: 'reconcile'; taskId: string; executionId: string }
  | { action: 'display'; key: SessionKey; archived: boolean; briefing: boolean }
  | { action: 'grant'; key: SessionKey; content: boolean; model: boolean; expiresAt: number }
  | { action: 'revoke'; key: SessionKey }
  | { action: 'submit'; key: SessionKey; capability: 'session.index' | 'session.collect' }
  | { action: 'submit'; key: SessionKey; capability: 'cli.resume'; prompt: string }

const path = '/api/task-center'
const requestOptions = { cache: 'no-store', redirect: 'error' } as const

export interface QuotaSummary {
  windows: Array<{
    provider:string; quotaSubjectId:string; modelGroup:string; windowKind:string; windowIdentity:string
    limit:number|null; officialUsed:number|null; observedUsed:number; estimatedUsed:number
    inFlight:number; remaining:number; resetAt:number|null; cooldownUntil:number|null
  }>
  devices:Array<{ deviceId:string; version:string; processState:string; configState:string; receivedAt:number }>
  capabilities:Array<{ deviceId:string; provider:string; version:string; capability:string; support:string; verifiedAt:number }>
  suggestion?:{ profileId:string; provider:string; deviceId:string }
}
export function fetchTaskCenter(signal?: AbortSignal) {
  return api<{ nativeSessions?: boolean; tasks: CenterTask[]; sessions: TaskSession[]; selfDeviceId: string; quota?:QuotaSummary }>(path, {
    ...requestOptions,
    signal
  })
}

export function getSessionKey({
  workspaceId,
  deviceId,
  profileId,
  sessionId,
  provider
}: SessionKey): SessionKey {
  return { workspaceId, deviceId, profileId, sessionId, provider }
}

export function performTaskAction(action: TaskAction) {
  return api<{ ok: true }>(path + '/action', {
    ...requestOptions,
    method: 'POST',
    body: JSON.stringify(action)
  })
}

export function readTaskSession(key: SessionKey, signal?: AbortSignal) {
  return api<{ messages: SessionMessage[] }>(path + '/read', {
    ...requestOptions,
    method: 'POST',
    body: JSON.stringify({ key }),
    signal
  })
}
