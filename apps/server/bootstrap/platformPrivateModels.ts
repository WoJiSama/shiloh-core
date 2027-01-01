import { createHash, randomUUID } from 'node:crypto'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import type { ApiRoute } from '../../../packages/core/storage-sql/accounts/infrastructure/accountControlPlane.js'
import type { AccountChannel, AccountKey, KeyFailure } from '../../../packages/core/storage-sql/accounts/infrastructure/accountPool.js'
import { lockScope } from '../../../packages/core/storage-sql/accounts/infrastructure/scoped.js'
import { ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { normalizePrivateModelEndpoint } from './platformPrivateModelTransport.js'
import { openPrivateModelKey, sealPrivateModelKey } from './standaloneModelCredentials.js'
import { modelSecretSuffix } from './platformModelStream.js'

export interface PrivateModelChannel {
  channelId: string
  baseUrl: string
  model: string
  enabled: boolean
  credentialConfigured: boolean
  credentialState: AccountKey['state'] | 'missing'
  reason: string
  cooldownUntil: number
  revision: number
}

type StoredChannel = Omit<PrivateModelChannel, 'credentialConfigured' | 'credentialState'> & {
  sealed: string
  state: AccountKey['state']
  cooldownUntil: number
  reason: string
  changedMs: number
}

const documentKind = 'private-model-pool'
const documentId = 'channels'
const maxChannels = 16
const credentialId = 'private-model-key'
const invalid = () => new Error('invalid_request')
const accountId = (channelId: string) => 'private-v1:' + createHash('sha256').update(channelId).digest('hex')
const isId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
const isModel = (value: unknown): value is string => typeof value === 'string' && !!value && value === value.trim() &&
  [...value].length <= 128 && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)
const isKey = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{1,8192}$/u.test(value)

function parseChange(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid()
  const { action, channelId, baseUrl, model, enabled, apiKey, expectedRevision } = body as Record<string, unknown>
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw invalid()
  const keys = Object.keys(body)
  if ((action === 'private-delete' || action === 'private-test') && isId(channelId) && expectedRevision > 0 &&
    keys.every(key => ['action', 'channelId', 'expectedRevision'].includes(key))) {
    return { action, channelId, expectedRevision } as const
  }
  if (action !== 'private-save' || (channelId !== undefined && !isId(channelId)) || (!channelId && expectedRevision) ||
    !isModel(model) || typeof enabled !== 'boolean' || (apiKey !== undefined && apiKey !== '' && !isKey(apiKey)) ||
    keys.some(key => !['action', 'channelId', 'baseUrl', 'model', 'enabled', 'apiKey', 'expectedRevision'].includes(key))) throw invalid()
  return { action, channelId: channelId ?? randomUUID(), baseUrl: normalizePrivateModelEndpoint(baseUrl).href,
    model, enabled, apiKey, expectedRevision } as const
}

export async function openPrivateModelPool(options: {
  db: SqlDatabase
  scope: DataScope
  directory: string
  instance: string
  ownerChatAlias: string
  allowsPublicText: (text: string) => boolean
  now?: () => number
}) {
  const { db, scope, directory, instance, allowsPublicText, ownerChatAlias } = options
  const now = options.now ?? Date.now
  const documents = new ScopedDocuments(db, scope)
  let secrets: readonly string[] = []
  let readRevision = -1
  const binding = (row: Pick<StoredChannel, 'channelId' | 'baseUrl'>) => ({
    directory, instance, tenantId: scope.tenantId, ownerUserId: scope.ownerUserId, channelId: row.channelId, baseUrl: row.baseUrl,
  })
  const unseal = (row: StoredChannel) => openPrivateModelKey(binding(row), row.sealed)
  const read = async (tx?: SqlExecutor) => await documents.read<StoredChannel[]>(documentKind, documentId, tx) ?? { value: [], revision: 0 }
  function remember({ value, revision }: Awaited<ReturnType<typeof read>>) {
    if (revision <= readRevision) return
    secrets = value.map(unseal).filter(isKey)
    readRevision = revision
  }
  const allowsPrivateText = (value: string) => secrets.every(secret => !value.includes(secret))
  function summarize(channels: readonly StoredChannel[]): PrivateModelChannel[] {
    const safe = (value: string) => allowsPublicText(value) && allowsPrivateText(value) ? value : '[redacted]'
    return channels.map(row => {
      const configured = isKey(unseal(row))
      const cooldownElapsed = row.state === 'cooling' && row.cooldownUntil <= now()
      return { channelId: safe(row.channelId), baseUrl: safe(row.baseUrl), model: safe(row.model), enabled: row.enabled,
        revision: row.revision, credentialConfigured: configured, credentialState: configured ? (cooldownElapsed ? 'active' : row.state) : 'missing',
        reason: configured ? (cooldownElapsed ? '' : safe(row.reason)) : 'credential_missing',
        cooldownUntil: configured && !cooldownElapsed ? row.cooldownUntil : 0 }
    })
  }
  async function load() {
    const document = await read()
    remember(document)
    return document.value
  }
  await load()

  return {
    allowsPrivateText,
    heldSecretSuffix: (value: string) => modelSecretSuffix(value, secrets),
    maxSecretLength: () => Math.max(0, ...secrets.map(secret => secret.length)),
    async refresh() { await load() },
    async matchesChat(alias: string) {
      return (await load()).some(row => row.enabled && (alias === ownerChatAlias || alias === 'model' || alias === row.model))
    },
    async privateChannels() { return summarize(await load()) },
    async changePrivate(body: unknown, authorize: (tx: SqlExecutor) => Promise<void>,
      probe?: (base: URL, key: string, model: string) => Promise<KeyFailure | undefined>) {
      const change = parseChange(body)
      // Seal and validate against a snapshot before acquiring any database locks.
      // Master key access may involve synchronous filesystem work.
      const { value, revision } = await read()
      const previous = value.find(row => row.channelId === change.channelId)
      if ((previous?.revision ?? 0) !== change.expectedRevision) throw new Error('Concurrent document change')
      const next = value.filter(row => row !== previous)
      if (change.action === 'private-save') {
        if (next.length >= maxChannels) throw invalid()
        const replacement = isKey(change.apiKey) ? change.apiKey : undefined
        if (!replacement && (!previous || previous.baseUrl !== change.baseUrl || !isKey(unseal(previous)))) throw invalid()
        const privateSecrets = value.map(unseal).filter(isKey)
        if (replacement) {
          if (next.some(row => [row.channelId, row.baseUrl, row.model].some(text => text.includes(replacement)))) throw invalid()
          privateSecrets.push(replacement)
        }
        if (![change.channelId, change.baseUrl, change.model].every(text =>
          allowsPublicText(text) && privateSecrets.every(secret => !text.includes(secret)))) throw invalid()
        next.push({
          channelId: change.channelId, baseUrl: change.baseUrl, model: change.model, enabled: change.enabled,
          revision: revision + 1, sealed: replacement ? sealPrivateModelKey(binding(change), replacement) : previous!.sealed,
          state: replacement ? 'active' : previous!.state, reason: replacement ? '' : previous!.reason,
          cooldownUntil: replacement ? 0 : previous!.cooldownUntil, changedMs: now(),
        })
      }
      if (change.action === 'private-test') {
        const key = previous && unseal(previous)
        if (!previous || !isKey(key) || !probe) throw invalid()
        const reason = await probe(new URL(previous.baseUrl), key, previous.model)
        const transient = reason === 'rate_limited' || reason === 'unavailable'
        const at = now()
        next.push({ ...previous, revision: revision + 1, changedMs: at,
          state: reason ? (transient && previous.state !== 'disabled' ? 'cooling' : 'disabled') : 'active',
          reason: transient && previous.state === 'disabled' ? previous.reason : reason ?? '',
          cooldownUntil: transient ? at + 60_000 : 0 })
      }
      const document = await db.transaction(async tx => {
        await authorize(tx)
        await lockScope(tx, scope)
        if ((await read(tx)).revision !== revision) throw new Error('Concurrent document change')
        return { value: next, revision: await documents.save(documentKind, documentId, next, revision, tx) }
      })
      remember(document)
      return summarize(document.value)
    },
    async snapshot() {
      const rows = await load()
      const channels: AccountChannel[] = []
      const keys: AccountKey[] = []
      for (const row of rows) {
        if (!isKey(unseal(row))) continue
        const channelId = accountId(row.channelId)
        channels.push({ channelId, track: 'api', provider: 'openai', endpointRef: channelId, priority: 0, weight: 1,
          enabled: row.enabled, aliases: Object.fromEntries([[ownerChatAlias, row.model], ['model', row.model], [row.model, row.model]]) })
        keys.push({ channelId, keyId: credentialId, credentialRef: channelId, revision: row.revision, latencyMs: 0,
          state: row.state, reason: row.reason, changedMs: row.changedMs, cooldownUntil: row.cooldownUntil })
      }
      return { channels, keys }
    },
    async resolve(route: ApiRoute) {
      const row = (await load()).find(row => accountId(row.channelId) === route.channel.channelId)
      if (!row || !row.enabled || row.state === 'disabled' || row.state === 'manual' ||
        row.cooldownUntil > now() || row.revision !== route.key.revision || row.model !== route.model) return
      const key = unseal(row)
      if (!isKey(key)) return
      return { base: new URL(row.baseUrl), key }
    },
    async recordFailure(_scope: DataScope, key: AccountKey, failure: KeyFailure, nowMs: number, cooldownMs: number) {
      await db.transaction(async tx => {
        await lockScope(tx, scope)
        const { value, revision } = await read(tx)
        const row = value.find(row => accountId(row.channelId) === key.channelId)
        if (!row || row.revision !== key.revision || row.state === 'disabled') return
        row.state = failure === 'rate_limited' || failure === 'unavailable' ? 'cooling' : 'disabled'
        row.reason = failure
        row.changedMs = nowMs
        row.cooldownUntil = row.state === 'cooling' ? Math.max(row.cooldownUntil, nowMs + cooldownMs) : 0
        await documents.save(documentKind, documentId, value, revision, tx)
      })
    },
  }
}
