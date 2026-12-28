/**
 * Omni-Device Reverse-WebSocket Gateway & Action Risk Policy contracts.
 *
 * Provides clean Phase 3-4 extension seams for Server/NAS ops nodes, PC Desktop nodes,
 * Smart Home bridges, and Mobile companion apps connecting to the central Jarvis brain
 * over authenticated reverse WebSocket tunnels with MCP-compatible capability manifests.
 */
import type { KernelToolDefinition } from './agentKernel.js'
import type { ActionRiskTier, DeviceTaskLease, TrustDomain, UnifiedScopeKey } from './unifiedStorage.js'

export type DevicePlatformKind =
  | 'linux_server'
  | 'nas'
  | 'windows_pc'
  | 'macos_pc'
  | 'android'
  | 'ios'
  | 'smart_home'
  | 'custom'

export interface DeviceToolDescriptor {
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
  /**
   * Declared risk hint from the node. Unclassified or unrecognized device tools
   * MUST always be elevated to `L2_CONFIRM_REQUIRED` by `ActionRiskPolicy`.
   */
  readonly declaredRiskTier?: ActionRiskTier
  readonly readOnly?: boolean
  readonly reversible?: boolean
  readonly timeoutMs?: number
}

export interface DeviceNodeIdentity {
  readonly deviceId: string
  readonly name: string
  readonly platform: DevicePlatformKind
  readonly ownerUserId: string
  readonly version: string
  readonly connectedAt: number
  readonly lastHeartbeatAt: number
  readonly capabilities: readonly DeviceToolDescriptor[]
}

export interface DevicePairingRequest {
  readonly deviceId: string
  readonly name: string
  readonly platform: DevicePlatformKind
  readonly ownerUserId: string
  readonly ttlMs?: number
  readonly now?: number
}

export interface DevicePairingTicket {
  readonly deviceId: string
  readonly token: string
  readonly expiresAt: number
}

export type ShilohMoodKind =
  | 'idle'
  | 'happy'
  | 'thinking'
  | 'working'
  | 'alert'
  | 'sleepy'
  | 'curious'
  | 'amused'
  | 'cozy'
  | 'focused'

export type CompanionFocusState = 'normal' | 'deep_focus' | 'fullscreen_game' | 'away'

export type DeviceGatewayFrame =
  | {
      readonly type: 'auth_hello'
      readonly deviceId: string
      readonly token: string
      readonly version: string
      readonly capabilities: readonly DeviceToolDescriptor[]
    }
  | { readonly type: 'auth_ok'; readonly deviceId: string; readonly sessionToken: string; readonly heartbeatIntervalMs: number }
  | { readonly type: 'auth_error'; readonly code: string; readonly message: string }
  | { readonly type: 'register_capabilities'; readonly capabilities: readonly DeviceToolDescriptor[] }
  | { readonly type: 'heartbeat_ping'; readonly ts: number }
  | { readonly type: 'heartbeat_pong'; readonly ts: number }
  | {
      readonly type: 'invoke_tool'
      readonly requestId: string
      readonly toolName: string
      readonly argumentsJson: string
      readonly timeoutMs: number
      /** Hub-issued authority, never part of the model's arguments. */
      readonly sensitiveReadApproved?: true
      /** Canonical target if the node detected a protected path behind a link or local setting. */
      readonly approvedReadPath?: string
      readonly leaseWorkingDir?: string
    }
  | { readonly type: 'tool_result'; readonly requestId: string; readonly status: 'succeeded' | 'failed' | 'unknown'; readonly content: string }
  | { readonly type: 'revoke'; readonly reason: string }
  // Phase 6B Dual-Role Interactive Client & Cross-Device Orchestration frames
  | {
      readonly type: 'client_prompt'
      readonly requestId: string
      readonly prompt: string
      readonly sessionId?: string
      readonly targetDeviceId?: string
      readonly attachments?: readonly {
        readonly kind: 'image' | 'file'
        readonly name?: string
        readonly mime?: string
        readonly base64?: string
      }[]
    }
  | {
      readonly type: 'approval_decision'
      readonly requestId: string
      readonly commitmentId: string
      readonly action: 'approve' | 'reject'
      readonly reason?: string
    }
  | { readonly type: 'companion_sync'; readonly requestId: string }
  | {
      readonly type: 'companion_request_history'
      readonly requestId: string
      readonly sessionId?: string
      readonly limit?: number
    }
  | {
      readonly type: 'companion_set_session'
      readonly requestId: string
      readonly sessionId?: string
      readonly personaId?: string | null
      readonly checkInBubblesEnabled?: boolean
    }
  | {
      readonly type: 'companion_presence'
      readonly focusState: CompanionFocusState
      readonly ts: number
    }
  | {
      readonly type: 'client_reply'
      readonly requestId: string
      readonly status: 'completed' | 'awaiting_approval' | 'failed'
      readonly reply: string
      readonly personaName?: string
      readonly taskId?: string
      readonly pendingApprovals?: readonly { readonly id: string; readonly title: string; readonly summary?: string }[]
      readonly ts: number
    }
  | {
      readonly type: 'companion_state'
      readonly requestId?: string
      readonly personaName: string
      readonly activeSessionId?: string
      readonly personaId?: string
      readonly mood?: ShilohMoodKind
      readonly availablePersonas?: readonly { readonly id: string; readonly name: string }[]
      readonly availableSessions?: readonly { readonly id: string; readonly title: string; readonly updatedAt: number }[]
      readonly checkInBubblesEnabled?: boolean
      readonly devices: readonly {
        readonly deviceId: string
        readonly name: string
        readonly platform: DevicePlatformKind
        readonly online: boolean
        readonly version: string
        readonly capabilitiesCount: number
      }[]
      readonly pendingApprovals: readonly {
        readonly id: string
        readonly title: string
        readonly summary?: string
        readonly riskTier: ActionRiskTier
        readonly createdAt: number
      }[]
      readonly recentTasks: readonly {
        readonly taskId: string
        readonly title: string
        readonly targetDeviceId: string
        readonly status: 'queued' | 'running' | 'awaiting_approval' | 'completed' | 'failed'
        readonly summary?: string
        readonly updatedAt: number
      }[]
      readonly ts: number
    }
  | {
      readonly type: 'client_stream_delta'
      readonly requestId: string
      readonly sessionId: string
      readonly delta: string
      readonly personaName?: string
      readonly ts: number
    }
  | {
      readonly type: 'client_tool_event'
      readonly requestId: string
      readonly sessionId: string
      readonly toolCallId: string
      readonly toolName: string
      readonly phase: 'start' | 'completed' | 'failed' | 'awaiting_approval'
      readonly summary?: string
      readonly ts: number
    }
  | {
      readonly type: 'companion_mood'
      readonly mood: ShilohMoodKind
      readonly activity: 'idle' | 'listening' | 'thinking' | 'working' | 'alert'
      readonly personaId: string
      readonly personaName: string
      readonly detail?: string
      readonly ts: number
    }
  | {
      readonly type: 'companion_bubble'
      readonly bubbleId: string
      readonly category: 'reply' | 'reminder' | 'briefing' | 'goal' | 'approval' | 'alert' | 'checkin'
      readonly title: string
      readonly message: string
      readonly mood: ShilohMoodKind
      readonly severity: 'info' | 'warn' | 'critical'
      readonly sessionId?: string
      readonly commitmentId?: string
      readonly ttlMs?: number
      readonly ts: number
    }
  | {
      readonly type: 'companion_history'
      readonly requestId?: string
      readonly sessionId: string
      readonly personaId: string
      readonly personaName: string
      readonly messages: readonly {
        readonly id: string
        readonly role: 'user' | 'assistant'
        readonly author: string
        readonly text: string
        readonly ts: number
      }[]
      readonly ts: number
    }
  | {
      readonly type: 'task_submit'
      readonly taskId: string
      readonly title: string
      readonly targetDeviceId: string
      readonly instruction: string
      readonly priority?: 'low' | 'normal' | 'high'
    }
  | {
      readonly type: 'ui_notify'
      readonly notificationId: string
      readonly title: string
      readonly message: string
      readonly severity: 'info' | 'warn' | 'critical'
      readonly mood?: 'neutral' | 'happy' | 'busy' | 'alert'
      readonly ttlMs?: number
    }
  | {
      readonly type: 'task_progress'
      readonly taskId: string
      readonly status: 'queued' | 'running' | 'awaiting_approval' | 'completed' | 'failed'
      readonly summary: string
      readonly targetDeviceId?: string
      readonly sourceDeviceId?: string
      readonly updatedAt: number
    }
  | {
      readonly type: 'presence_hint'
      readonly state: 'idle' | 'listening' | 'thinking' | 'working' | 'alert'
      readonly detail?: string
      readonly ts: number
    }
  // Phase 6B Controlled OTA Update frames
  | {
      readonly type: 'update_available'
      readonly targetVersion: string
      readonly releaseId: string
      readonly sha256: string
      readonly downloadPath: string
      readonly sizeBytes: number
      readonly mandatory?: boolean
    }
  | {
      readonly type: 'update_command'
      readonly updateId: string
      readonly targetVersion: string
      readonly releaseId: string
      readonly sha256: string
      readonly downloadPath: string
      readonly otaToken: string
      readonly sizeBytes: number
    }
  | {
      readonly type: 'update_status'
      readonly updateId: string
      readonly phase: 'downloading' | 'verifying' | 'applying' | 'restarting' | 'succeeded' | 'rolled_back' | 'failed'
      readonly version: string
      readonly detail?: string
      readonly ts: number
    }

export type DeviceInteractiveInboundFrame = Extract<
  DeviceGatewayFrame,
  { readonly type: 'client_prompt' | 'approval_decision' | 'companion_sync' | 'companion_request_history' |
    'companion_set_session' | 'companion_presence' | 'task_submit' | 'update_status' }
>

export interface KnownDeviceSummary {
  readonly deviceId: string
  readonly name: string
  readonly platform: DevicePlatformKind
  readonly ownerUserId: string
  readonly version: string
  readonly online: boolean
  readonly connectedAt: number | null
  readonly lastHeartbeatAt: number | null
  readonly lastSeenAt: number
  readonly capabilities: readonly DeviceToolDescriptor[]
}

export interface DeviceTransportConnection {
  send(frame: DeviceGatewayFrame): void | Promise<void>
  close(reason?: string): void | Promise<void>
}

export interface ActionRiskEvaluationInput {
  readonly parentTaskId?: string
  readonly executionSubject?: string
  readonly workspaceId?: string
  readonly leaseGeneration?: number
  readonly input?: Readonly<Record<string, unknown>>
  readonly deviceId?: string
  readonly deviceToolName?: string
  readonly ownerUserId?: string
  readonly taskId?: string
  readonly taskLeases?: readonly DeviceTaskLease[]
  readonly now?: number
  readonly trustDomain: TrustDomain
  readonly scope: UnifiedScopeKey
  readonly toolName: string
  readonly deviceTool: boolean
  readonly declaredRiskTier?: ActionRiskTier
  readonly readOnly?: boolean
  readonly reversible?: boolean
}

export interface ActionRiskDecision {
  readonly approvedByLeaseId?: string
  readonly allowed: boolean
  readonly riskTier: ActionRiskTier
  readonly requiresApproval: boolean
  readonly reason: string
}

export interface ActionRiskPolicy {
  evaluate(input: ActionRiskEvaluationInput): ActionRiskDecision
}

export interface DeviceNodeGateway {
  issuePairingTicket(request: DevicePairingRequest): DevicePairingTicket
  authenticateConnection(
    hello: Extract<DeviceGatewayFrame, { readonly type: 'auth_hello' }>,
    transport: DeviceTransportConnection,
    now?: number,
  ): Promise<{ readonly ok: true; readonly device: DeviceNodeIdentity; readonly sessionToken: string } | { readonly ok: false; readonly code: string; readonly message: string }>
  handleDeviceFrame(deviceId: string, frame: DeviceGatewayFrame, now?: number): void
  disconnectDevice(deviceId: string, reason?: string): void
  revokeDevice(deviceId: string, reason?: string): boolean
  listConnectedDevices(): readonly DeviceNodeIdentity[]
  listKnownDevices?(ownerUserId?: string): readonly KnownDeviceSummary[]
  sendToDevice?(deviceId: string, frame: DeviceGatewayFrame): Promise<boolean>
  onInteractiveFrame?(listener: (device: DeviceNodeIdentity, frame: DeviceInteractiveInboundFrame) => void | Promise<void>): () => void
  reapStaleDevices(now: number, maxSilentMs?: number): readonly string[]
  /** Projects all currently connected devices' capabilities as risk-tagged `KernelToolDefinition`s for Owner turns. */
  projectKernelTools(options: { readonly ownerUserId: string; readonly targetDeviceId?: string; readonly now?: () => number }): readonly KernelToolDefinition[]
}
