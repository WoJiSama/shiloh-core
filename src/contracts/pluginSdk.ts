/** Versioned host surface. Plugins receive scoped ports, never a DB handle or transport. */
export const SHILOH_PLUGIN_API = 2 as const
export const pluginPhases = ['discover', 'validate', 'configure', 'activate', 'running', 'drain', 'deactivate', 'dispose'] as const
export type PluginPhase = typeof pluginPhases[number]
export type PluginData = null | string | boolean | number | readonly PluginData[] | { readonly [key: string]: PluginData }
export type PluginRisk = 'L0_READ' | 'L1_SAFE_WRITE' | 'L2_CONFIRM_REQUIRED'
export interface CapabilityDeclaration {
  readonly id: string
  readonly version: string
  readonly risk: PluginRisk
  readonly permissions: readonly string[]
}
export interface PluginManifest {
  readonly apiVersion: typeof SHILOH_PLUGIN_API
  readonly id: string
  readonly version: string
  readonly kind: 'official' | 'mcp' | 'pack' | 'skin'
  readonly capabilities: readonly CapabilityDeclaration[]
  readonly tables: readonly string[]
}
export interface PluginStorage {
  read(table: string, key: string): { readonly value: PluginData; readonly revision: number } | null
  /** Zero for unseen keys. Removed keys keep their latest revision. */
  revision(table: string, key: string): number
  write(table: string, key: string, expectedRevision: number, value: PluginData): number
  remove(table: string, key: string, expectedRevision: number): void
}
export interface PluginInvocation {
  readonly tenantId: string
  readonly principalId: string
  readonly ownerUserId: string
  readonly agentId: string
  readonly taskId: string
  readonly executionId: string
  readonly correlationId: string
  readonly policyVersion: string
  readonly capabilityId: string
  readonly input: PluginData
  readonly signal: AbortSignal
}
export interface PluginContext {
  readonly storage: PluginStorage
  readonly signal: AbortSignal
  /** Every output, including diagnostics and streaming chunks, goes through this guard. */
  emit(value: PluginData): Promise<void>
}
export interface OfficialPlugin {
  readonly manifest: PluginManifest
  configure(settings: PluginData): void | Promise<void>
  activate(context: PluginContext): void | Promise<void>
  invoke(request: PluginInvocation): Promise<PluginData>
  drain(): void | Promise<void>
  deactivate(): void | Promise<void>
  dispose(): void | Promise<void>
}
export interface WorkDispatcher {
  dispatch(request: PluginInvocation): Promise<PluginData>
}
