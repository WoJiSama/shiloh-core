import type { DataScope } from '../../../packages/core/contracts/persistence.js'
import type { AccountChannel, AccountKey } from '../../../packages/core/storage-sql/accounts/infrastructure/accountPool.js'
import { modelSecretSuffix } from './platformModelStream.js'
import { normalizeSharedModelEndpoint, sendSharedModelRequest, type ModelResource } from './platformPrivateModelTransport.js'
import { openSharedModelKey, sealSharedModelKey } from './standaloneModelCredentials.js'

export const poolSlots: readonly string[] = Object.freeze([
  'model', 'developmentModel', 'textTriggerModel', 'vision', 'personMemoryExtraction', 'midtermSummary', 'groupMemoryExtraction',
])
export const singleSlots: readonly string[] = Object.freeze(['tools.search', 'semanticMemory.embedding', 'semanticMemory.rerank'])
export const imageSlots: readonly string[] = Object.freeze(['tools.images.generation', 'tools.images.edit'])
export const modelSlots: readonly string[] = Object.freeze([...poolSlots, ...singleSlots, ...imageSlots])
export const sharedKeyId = 'shared-model-key'

type ApiChannel = Extract<AccountChannel, { track: 'api' }>

export type SharedModelBinding = {
  channelId: string
  slot: string
  baseUrl: string
  model: string
  sealed: string
  credentialGeneration: number
  revision: number
  enabled: boolean
  createdMs: number
  updatedMs: number
}

const uuidFromId = (id: string) => id.replace(/^shared-v1:/u, '')
export const sharedEndpoint = (row: Pick<SharedModelBinding, 'channelId' | 'revision'>) =>
  `shared-endpoint:${uuidFromId(row.channelId)}:${row.revision}`
export const sharedCredential = (row: Pick<SharedModelBinding, 'channelId' | 'credentialGeneration'>) =>
  `shared-key:${uuidFromId(row.channelId)}:${row.credentialGeneration}`

const channelIdFormat = /^shared-v1:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u
const keyFormat = /^[\x21-\x7e]{8,8192}$/u
const modelFormat = /^[^\u0000-\u001f\u007f-\u009f\ud800-\udfff]{1,128}$/u
const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0
const invalid = () => new Error('invalid_request')

type SealBinding = Pick<SharedModelBinding, 'channelId' | 'slot' | 'baseUrl'>
type Loaded = { row: Readonly<SharedModelBinding>; key: string | undefined; endpointAllowed: boolean }

export class SharedModelRegistry {
  readonly #identity: { directory: string; instance: string; tenantId: string; ownerUserId: string }
  readonly #loopbackPorts: ReadonlySet<number>
  #revision = -1
  #rows = new Map<string, Loaded>()
  #keys = new Set<string>()
  readonly #retired = new Map<string, number>()
  readonly #reserved = new Map<string, number>()
  readonly #active = new Map<number, number>()
  #guarded: readonly string[] = []

  constructor({ directory, instance, scope, env }: { directory: string; instance: string; scope: DataScope; env: NodeJS.ProcessEnv }) {
    this.#identity = { directory, instance, tenantId: scope.tenantId, ownerUserId: scope.ownerUserId }
    const ports = (env.SHILOH_SHARED_MODEL_LOOPBACK_PORTS ?? '').split(',').map(port => port.trim())
    this.#loopbackPorts = new Set(ports.filter(port => /^\d{1,5}$/u.test(port)).map(Number).filter(port => port > 0 && port <= 65535))
  }

  belongsTo(scope: DataScope, instance: string) {
    return scope.tenantId === this.#identity.tenantId && scope.ownerUserId === this.#identity.ownerUserId && instance === this.#identity.instance
  }

  normalize(baseUrl: unknown): string {
    return normalizeSharedModelEndpoint(baseUrl, this.#loopbackPorts).href
  }

  seal(row: SealBinding, key: string): string {
    if (!channelIdFormat.test(row.channelId) || !modelSlots.includes(row.slot) || !keyFormat.test(key)) throw invalid()
    return sealSharedModelKey({ ...this.#identity, channelId: row.channelId, slot: row.slot, baseUrl: this.normalize(row.baseUrl) }, key)
  }

  publish(revision: number, rows: readonly SharedModelBinding[]): void {
    if (!Number.isSafeInteger(revision) || revision <= this.#revision) return
    const bindings = new Map<string, Loaded>()
    const keys = new Set<string>()
    for (const input of rows) {
      if (!input || !channelIdFormat.test(input.channelId) || !modelSlots.includes(input.slot) ||
        !positiveInteger(input.credentialGeneration) || typeof input.model !== 'string' || typeof input.baseUrl !== 'string' ||
        !positiveInteger(input.revision) || !modelFormat.test(input.model) || input.model !== input.model.trim() ||
        typeof input.enabled !== 'boolean') continue
      const row = Object.freeze({ ...input })
      const opened = openSharedModelKey({ ...this.#identity, channelId: row.channelId, slot: row.slot, baseUrl: row.baseUrl }, row.sealed)
      const key = opened && keyFormat.test(opened) ? opened : undefined
      let endpointAllowed = false
      try { endpointAllowed = this.normalize(row.baseUrl) === row.baseUrl } catch { /* A previously allowed endpoint can be blocked on restart. */ }
      if (key) keys.add(key)
      bindings.set(row.channelId, { row, key, endpointAllowed })
    }
    for (const key of this.#keys) if (!keys.has(key)) this.#retired.set(key, revision)
    for (const key of keys) this.#retired.delete(key)
    this.#rows = bindings
    this.#keys = keys
    this.#revision = revision
    this.#pruneRetired()
    this.#refreshGuard()
  }

  configured(row: SharedModelBinding): boolean {
    const loaded = this.#rows.get(row.channelId)
    return !!loaded?.key && loaded.endpointAllowed && loaded.row.slot === row.slot && loaded.row.baseUrl === row.baseUrl && loaded.row.sealed === row.sealed &&
      loaded.row.model === row.model && loaded.row.enabled === row.enabled && loaded.row.revision === row.revision &&
      loaded.row.credentialGeneration === row.credentialGeneration
  }

  hasEndpoint(slot: string) {
    for (const { row, key, endpointAllowed } of this.#rows.values()) {
      if (row.slot === slot && row.enabled && key && endpointAllowed) return true
    }
    return false
  }

  resolve(channel: ApiChannel, key: AccountKey, model?: string) {
    const loaded = this.#rows.get(channel.channelId)
    if (!loaded?.key || !loaded.endpointAllowed) return
    const { row } = loaded
    if (channel.endpointRef !== sharedEndpoint(row) || channel.enabled !== row.enabled ||
      !Object.hasOwn(channel.aliases, row.slot) || channel.aliases[row.slot] !== row.model ||
      key.channelId !== row.channelId || key.keyId !== sharedKeyId || key.credentialRef !== sharedCredential(row) ||
      (model !== undefined && model !== row.model)) return
    return { base: new URL(row.baseUrl), key: loaded.key, slot: row.slot }
  }

  send(base: URL, resource: ModelResource, key: string, signal: AbortSignal, body?: string | FormData, stream = false,
    current?: () => boolean) {
    return sendSharedModelRequest(base, resource, key, signal, this.#loopbackPorts, body, stream, current)
  }

  allowsText(text: string): boolean {
    return this.#guarded.every(secret => !text.includes(secret))
  }

  heldSecretSuffix(text: string) {
    return modelSecretSuffix(text, this.#guarded)
  }

  maxSecretLength() {
    return this.#guarded.reduce((max, secret) => Math.max(max, secret.length), 0)
  }

  reserveSecret(key: string): () => void {
    if (!keyFormat.test(key)) throw invalid()
    const release = this.#retain(this.#reserved, key)
    this.#refreshGuard()
    return () => { release(); this.#refreshGuard() }
  }

  /** Keep keys in the output guard while any running call could still expose them. */
  retainSecrets(): () => void {
    const release = this.#retain(this.#active, this.#revision)
    return () => {
      release()
      if (this.#pruneRetired()) this.#refreshGuard()
    }
  }

  #retain<K>(references: Map<K, number>, item: K) {
    references.set(item, (references.get(item) ?? 0) + 1)
    let held = true
    return () => {
      if (!held) return
      held = false
      const remaining = references.get(item)! - 1
      if (remaining) references.set(item, remaining)
      else references.delete(item)
    }
  }

  #pruneRetired() {
    if (!this.#retired.size) return false
    let oldest = this.#revision
    for (const revision of this.#active.keys()) oldest = Math.min(oldest, revision)
    let changed = false
    for (const [key, retired] of this.#retired) {
      if (retired <= oldest) changed = this.#retired.delete(key) || changed
    }
    return changed
  }

  #refreshGuard() {
    const variants = new Set<string>()
    for (const key of new Set([...this.#keys, ...this.#retired.keys(), ...this.#reserved.keys()])) {
      variants.add(key)
      variants.add(JSON.stringify(key).slice(1, -1))
      variants.add(encodeURIComponent(key))
      variants.add(Buffer.from(key).toString('base64'))
      variants.add(Buffer.from(key).toString('base64url'))
    }
    this.#guarded = [...variants]
  }
}
