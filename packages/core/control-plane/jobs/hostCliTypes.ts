export type HostCliKind = 'codex' | 'agy' | 'dsh'
export type HostCliMode = 'read_only' | 'controlled_write'
export interface HostCliProfile {
  readonly executable: string
  readonly version: string
  readonly sha256: string
  /** Trusted host policy verifying OS confinement and the effective native CLI configuration. */
  readonly authorize: (claims: HostCliPolicyClaims) => boolean | Promise<boolean>
  /** True only when local checks can prove no external Antigravity instance is using the slot. */
  readonly agyIdle?: () => boolean | Promise<boolean>
  /** Reviewed host profile for adapters that do not have verified per-turn flags. */
  readonly restrictedMode?: HostCliMode
  readonly nativeSubagents?: boolean
  readonly dshProfile?: 'headless' | 'acp'
}
export interface HostCliPolicyClaims {
  readonly adapter: HostCliKind
  readonly mode: HostCliMode
  readonly workspaceRoot: string
  readonly allowNativeSubagents: boolean
}
export interface HostCliRequest {
  readonly adapter: HostCliKind
  readonly profile: HostCliProfile
  readonly mode: HostCliMode
  readonly workspaceRoot: string
  readonly runId?: string
  /** Canonical, independently provisioned worktree belonging to this run. */
  readonly worktreeRoot?: string
  readonly sessionId?: string
  readonly prompt: string
  readonly responseFormat?: 'plan' | 'handoff'
  readonly experience?: readonly string[]
  readonly expiresAt: number
  readonly signal: AbortSignal
  readonly modelEgress: true
  readonly allowNativeSubagents?: boolean
  /** Trusted host review of a complete turn's buffered text. Missing means no live text. */
  readonly allowLiveText?: (text: string) => boolean
  readonly onLive?: (text: string) => void
  /** Last complete native assistant message, emitted after a confirmed successful turn. */
  readonly onFinal?: (text: string) => void
}
export interface HostCliOutcome {
  readonly notStarted?: true
  readonly status: 'succeeded' | 'failed' | 'unknown'
  readonly evidenceSha256: string
  readonly reason: string
  readonly sessionId?: string
}
