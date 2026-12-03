/**
 * Omni-Device Reverse-WebSocket Gateway & Action Risk Policy contracts.
 *
 * Provides clean Phase 3-4 extension seams for Server/NAS ops nodes, PC Desktop nodes,
 * Smart Home bridges, and Mobile companion apps connecting to the central Jarvis brain
 * over authenticated reverse WebSocket tunnels with MCP-compatible capability manifests.
 */
import type { KernelToolDefinition } from './agentKernel.js'
import type { ActionRiskTier, TrustDomain, UnifiedScopeKey } from './unifiedStorage.js'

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
  | { readonly type: 'invoke_tool'; readonly requestId: string; readonly toolName: string; readonly argumentsJson: string; readonly timeoutMs: number }
  | { readonly type: 'tool_result'; readonly requestId: string; readonly status: 'succeeded' | 'failed' | 'unknown'; readonly content: string }
  | { readonly type: 'revoke'; readonly reason: string }

export interface DeviceTransportConnection {
  send(frame: DeviceGatewayFrame): void | Promise<void>
  close(reason?: string): void | Promise<void>
}

export interface ActionRiskEvaluationInput {
  readonly trustDomain: TrustDomain
  readonly scope: UnifiedScopeKey
  readonly toolName: string
  readonly deviceTool: boolean
  readonly declaredRiskTier?: ActionRiskTier
  readonly readOnly?: boolean
  readonly reversible?: boolean
}

export interface ActionRiskDecision {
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
  reapStaleDevices(now: number, maxSilentMs?: number): readonly string[]
  /** Projects all currently connected devices' capabilities as risk-tagged `KernelToolDefinition`s for Owner turns. */
  projectKernelTools(options: { readonly ownerUserId: string; readonly now?: () => number }): readonly KernelToolDefinition[]
}
