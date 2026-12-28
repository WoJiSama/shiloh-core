import type { CapabilityDeclaration, PluginData, SHILOH_PLUGIN_API, WorkDispatcher } from './pluginSdk.js'

/** The host supplies these records from its current capability registry. */
export interface PackTool extends CapabilityDeclaration {
  readonly source: {
    readonly kind: 'core' | 'official' | 'mcp'
    readonly id: string
  }
  readonly definition: PluginData
}

export interface PackToolLock {
  readonly id: string
  readonly fingerprint: string
}

export type PackSchema =
  | { readonly type: 'null' | 'boolean' | 'number' | 'integer' | 'string' }
  | { readonly type: 'array'; readonly items: PackSchema }
  | {
    readonly type: 'object'
    readonly properties: Readonly<Record<string, PackSchema>>
    readonly required: readonly string[]
  }

export interface ConsoleUiSchema {
  readonly title: string
  readonly fields: readonly {
    readonly component: 'text' | 'textarea' | 'number' | 'select' | 'toggle'
    readonly key: string
    readonly label: string
    readonly required?: boolean
    readonly options?: readonly string[]
  }[]
}

/** Static display and offline review material. Invocation never reads these fields. */
export interface ScenePackMetadata {
  readonly 'SKILL.md'?: string
  readonly prompts?: readonly { readonly id: string; readonly text: string }[]
  readonly evals?: readonly { readonly sceneId: string; readonly input: PluginData; readonly expected: PluginData }[]
}

export interface ScenePack extends ScenePackMetadata {
  readonly manifest: {
    readonly id: string
    readonly version: string
    readonly apiVersion: typeof SHILOH_PLUGIN_API
  }
  readonly 'tools.lock': readonly PackToolLock[]
  readonly policy: {
    readonly allow: readonly string[]
    readonly deny: readonly string[]
    readonly raiseRisk: Readonly<Record<string, PackTool['risk']>>
  }
  readonly budgets: {
    readonly maxSteps: number
    readonly maxInputBytes: number
    readonly maxOutputBytes: number
    readonly timeoutMs: number
  }
  readonly scenes: readonly {
    readonly id: string
    readonly inputSchema: PackSchema
    readonly outputSchema: PackSchema
    readonly steps: readonly {
      readonly toolId: string
      readonly input: 'request' | 'previous'
    }[]
  }[]
  readonly ui?: ConsoleUiSchema
}

export interface CompileScenePackOptions {
  readonly resolveTool: (id: string) => PackTool | undefined
  /** Receives the host's MCP source ID from the registry. */
  readonly approvedMcp: (id: string) => boolean
  readonly dispatcher: WorkDispatcher
}
