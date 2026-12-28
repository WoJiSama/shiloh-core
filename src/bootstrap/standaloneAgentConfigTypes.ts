export type ConfigSourceName = 'host' | 'personas' | 'bindings'
export type ConfigSources = Readonly<{ host: string; personas: string | undefined; bindings: string; format?: 'json' }>
export interface SourceSnapshot {
  readonly hostFile: string
  readonly root: string
  readonly revision: string
  readonly versions: Readonly<Record<ConfigSourceName, string>>
  readonly sources: ConfigSources
  /** Opaque terminal transaction fence, also included in revision. */
  readonly fence: string
}
