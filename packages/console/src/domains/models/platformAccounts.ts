export const accountPoolPath = '/api/platform/accounts'
export const accountPoolTag = 'platform-accounts'

export const knownModelSlots = [
  'model',
  'developmentModel',
  'vision',
  'textTriggerModel',
  'tools.images.generation',
  'tools.images.edit',
  'tools.search',
  'semanticMemory.embedding',
  'semanticMemory.rerank',
  'personMemoryExtraction',
  'midtermSummary',
  'groupMemoryExtraction',
] as const
export type KnownModelSlot = (typeof knownModelSlots)[number]

export type ChannelCategoryId = 'chat' | 'images' | 'search' | 'memory' | 'other'
export type SlotCategoryId = Exclude<ChannelCategoryId, 'other'>

export interface ModelSlotSpec {
  readonly id: KnownModelSlot
  readonly category: SlotCategoryId
  readonly required: boolean
  readonly fallbackTo?: KnownModelSlot
  readonly defaultProvider: 'openai' | 'images'
  readonly supportsMultiple: boolean
  readonly endpointSuffix?: '/embeddings' | '/rerank'
  readonly envSample: string
}

export const modelSlotCatalog: readonly ModelSlotSpec[] = [
  { id: 'model', category: 'chat', required: true, defaultProvider: 'openai', supportsMultiple: true, envSample: 'SHILOH_MODEL_MAIN' },
  { id: 'developmentModel', category: 'chat', required: false, fallbackTo: 'model', defaultProvider: 'openai', supportsMultiple: true, envSample: 'SHILOH_MODEL_DEV' },
  { id: 'vision', category: 'chat', required: false, defaultProvider: 'openai', supportsMultiple: true, envSample: 'SHILOH_MODEL_VISION' },
  { id: 'textTriggerModel', category: 'chat', required: false, fallbackTo: 'model', defaultProvider: 'openai', supportsMultiple: true, envSample: 'SHILOH_MODEL_TRIGGER' },
  { id: 'tools.images.generation', category: 'images', required: false, defaultProvider: 'images', supportsMultiple: true, envSample: 'SHILOH_MODEL_IMAGE_GEN' },
  { id: 'tools.images.edit', category: 'images', required: false, defaultProvider: 'images', supportsMultiple: true, envSample: 'SHILOH_MODEL_IMAGE_EDIT' },
  { id: 'tools.search', category: 'search', required: false, defaultProvider: 'openai', supportsMultiple: false, envSample: 'SHILOH_MODEL_SEARCH' },
  { id: 'semanticMemory.embedding', category: 'memory', required: false, defaultProvider: 'openai', supportsMultiple: false, endpointSuffix: '/embeddings', envSample: 'SHILOH_MODEL_EMBEDDING' },
  { id: 'semanticMemory.rerank', category: 'memory', required: false, defaultProvider: 'openai', supportsMultiple: false, endpointSuffix: '/rerank', envSample: 'SHILOH_MODEL_RERANK' },
  { id: 'personMemoryExtraction', category: 'memory', required: false, defaultProvider: 'openai', supportsMultiple: true, envSample: 'SHILOH_MODEL_PERSON_MEM' },
  { id: 'midtermSummary', category: 'memory', required: false, defaultProvider: 'openai', supportsMultiple: true, envSample: 'SHILOH_MODEL_SUMMARY' },
  { id: 'groupMemoryExtraction', category: 'memory', required: false, defaultProvider: 'openai', supportsMultiple: true, envSample: 'SHILOH_MODEL_GROUP_MEM' },
]

export function parseEndpointRef(ref: string): { slot: KnownModelSlot | string; index: number } | undefined {
  const match = /^config:(.+):(\d+)$/u.exec(ref)
  if (!match) return undefined
  return { slot: match[1]!, index: Number(match[2]!) }
}

export function slotConfigSnippet(spec: ModelSlotSpec): string {
  const baseUrl = `https://api.example.com/v1${spec.endpointSuffix ?? ''}`
  if (spec.id === 'tools.images.generation' || spec.id === 'tools.images.edit') {
    const key = spec.id === 'tools.images.generation' ? 'generation' : 'edit'
    return JSON.stringify({
      tools: {
        images: {
          [key]: [{ protocol: 'images', baseUrl, model: 'your-image-model', apiKeyEnv: spec.envSample }],
        },
      },
    }, null, 2)
  }
  if (spec.id === 'tools.search') {
    return JSON.stringify({
      tools: {
        search: { baseUrl, name: 'your-search-model', apiKeyEnv: spec.envSample, webSearch: 'auto' },
      },
    }, null, 2)
  }
  if (spec.id === 'semanticMemory.embedding' || spec.id === 'semanticMemory.rerank') {
    const key = spec.id === 'semanticMemory.embedding' ? 'embedding' : 'rerank'
    return JSON.stringify({
      semanticMemory: {
        enabled: true,
        [key]: { baseUrl, name: `your-${key}-model`, apiKeyEnv: spec.envSample },
      },
    }, null, 2)
  }
  return JSON.stringify({
    [spec.id]: { baseUrl, name: 'your-model-name', apiKeyEnv: spec.envSample },
  }, null, 2)
}

export interface ChannelPresentation {
  category: ChannelCategoryId
  primarySlot?: KnownModelSlot
  primaryModel: string
  extraAliases: string[]
  isAutoChannel: boolean
}

export function describeApiChannel(channel: Extract<AccountChannel, { track: 'api' }>): ChannelPresentation {
  const entries = Object.entries(channel.aliases)
  const keys = Object.keys(channel.aliases)
  const specificSlot = knownModelSlots.find((slot) => slot !== 'model' && Object.hasOwn(channel.aliases, slot))
  const primarySlot: KnownModelSlot | undefined =
    channel.slot ?? specificSlot ?? (Object.hasOwn(channel.aliases, 'model') ? 'model' : undefined)

  const primaryModel =
    (primarySlot ? channel.aliases[primarySlot] : undefined) ||
    channel.aliases.model ||
    entries[0]?.[1] ||
    ''

  const extraAliases = keys.filter((alias) => alias !== 'model' && alias !== primarySlot && alias !== primaryModel)

  let category: ChannelCategoryId = 'other'
  if (primarySlot === 'tools.images.generation' || primarySlot === 'tools.images.edit' || channel.provider === 'images') {
    category = 'images'
  } else if (
    primarySlot === 'model' ||
    primarySlot === 'developmentModel' ||
    primarySlot === 'textTriggerModel' ||
    primarySlot === 'vision'
  ) {
    category = 'chat'
  } else if (
    primarySlot === 'personMemoryExtraction' ||
    primarySlot === 'midtermSummary' ||
    primarySlot === 'groupMemoryExtraction' ||
    primarySlot === 'semanticMemory.embedding' ||
    primarySlot === 'semanticMemory.rerank'
  ) {
    category = 'memory'
  } else if (primarySlot === 'tools.search') {
    category = 'search'
  }

  return {
    category,
    primarySlot,
    primaryModel,
    extraAliases,
    isAutoChannel: /^v8-[0-9a-f]{16,}$/iu.test(channel.channelId),
  }
}

export interface SlotCapability {
  slot: KnownModelSlot
  runtimeSupported: boolean
  policyEnabled: boolean
  supportsMultiple: boolean
  canCreate: boolean
}
export interface CliInventoryItem {
  bindingId: string
  source: 'host' | 'isolated-host' | 'static-device' | 'paired-device'
  adapter: 'codex' | 'agy' | 'dsh'
  deviceId: string
  deviceLabel: string
  workspaceLabel: string
  profileLabel: string
  version?: string
  permissions: { readOnly: boolean; controlledWrite: boolean }
  online: boolean | null
  busy: boolean | null
  workflowReady: boolean | null
  canBind: boolean
  blockedReason?: string
}
type ChannelBase = {
  channelId: string; provider: string; priority: number; weight: number; enabled: boolean
  source?: 'web' | 'host' | 'reference'
  revision?: number
  canToggle?: boolean
  canDelete?: boolean
  canRoute?: boolean
}
export type AccountChannel = ChannelBase & (
  { track: 'api'; aliases: Record<string, string>; slot?: KnownModelSlot; model?: string; baseUrl?: string
    credentialConfigured?: boolean; canEditEndpoint?: boolean; canProbe?: boolean
    effectiveState?: 'ready' | 'disabled' | 'cooling' | 'missing_credential' | 'blocked_by_policy' | 'unavailable' | 'configured' } |
  { track: 'cli'; deviceId: string; profileId: string; bindingId?: string; bindingAvailable?: boolean }
)
export type ManagedChange =
  | { action: 'slot-save'; slot: KnownModelSlot; channelId?: string; baseUrl: string; model: string; apiKey?: string
      enabled: boolean; priority: number; weight: number; aliases?: string[]; expectedRevision: number; requestId?: string }
  | { action: 'slot-delete' | 'slot-test' | 'remove-cli-channel'; channelId: string; expectedRevision: number }
  | { action: 'add-cli-channel'; bindingId: string; enabled: boolean; priority: number; weight: number; expectedRevision: 0 }
  | { action: 'toggle-channel'; channelId: string; enabled: boolean; expectedRevision: number }
  | { action: 'channel-route'; channelId: string; priority: number; weight: number; expectedRevision: number }
export type ManagedResult = {
  ok: true; channelId: string; revision: number; reachable?: boolean; modelListed?: boolean | null; latencyMs?: number; inconclusive?: boolean
}
export type AccountKey = {
  channelId: string
  keyId: string
  state: 'active' | 'cooling' | 'disabled' | 'manual'
  reason: string
  changedMs: number
  cooldownUntil: number
  latencyMs: number
}
export type AccountUsage = { accountId: string; model: string; hourMs: number; usedUnits: number; callCount: number }
type Budget = { limit: number; used: number; held: number; remaining: number }
export type DailyModelBudgets = { startsAt: number; resetsAt: number; public: Budget; personal?: Budget; publicRemaining: number }
export type PrivateModelChannel = {
  channelId: string
  baseUrl: string
  model: string
  enabled: boolean
  credentialConfigured: boolean
  credentialState?: AccountKey['state'] | 'missing'
  reason?: string
  cooldownUntil?: number
  revision: number
}
export type PrivateModelChange =
  | { action: 'private-save'; channelId?: string; baseUrl: string; model: string; enabled: boolean; apiKey?: string; expectedRevision: number }
  | { action: 'private-delete' | 'private-test'; channelId: string; expectedRevision: number }
export type AccountPoolSnapshot = {
  management?: { sharedSlots: boolean; cliInventory: boolean; cliChannels: boolean }
  slotCapabilities?: SlotCapability[]
  cliInventory?: CliInventoryItem[]
  cliHostStatus?: 'host_config_missing' | 'host_config_unavailable'
  channels: AccountChannel[]
  keys: AccountKey[]
  hourly: AccountUsage[]
  dailyBudgets?: DailyModelBudgets
  endpointRefs?: string[]
  privateChannels: PrivateModelChannel[]
  canManagePublic: boolean
  canRoutePublic: boolean
  canUsePrivate: boolean
}
export type NewApiChannel = { channelId: string; provider: string; endpointRef: string; priority: number; weight: number;
  enabled: boolean; aliases: Record<string, string> }

export function aliasText(aliases: Record<string, string>): string {
  return Object.entries(aliases).map(([alias, model]) => alias + ' = ' + model).join('\n')
}
export function readAliases(text: string): Record<string, string> {
  const aliases = new Map<string, string>()
  const valid = (value: string) => !!value && [...value].length <= 128 && !/[\u0000-\u001f\ud800-\udfff]/u.test(value)
  for (const input of text.split('\n')) {
    const line = input.trim()
    if (!line) continue
    const boundary = line.indexOf('=')
    const alias = line.slice(0, boundary).trim()
    const model = line.slice(boundary + 1).trim()
    if (boundary < 1 || !valid(alias) || !valid(model) || aliases.has(alias) || aliases.size >= 128) {
      throw new Error('invalid_alias')
    }
    aliases.set(alias, model)
  }
  return Object.fromEntries(aliases)
}
