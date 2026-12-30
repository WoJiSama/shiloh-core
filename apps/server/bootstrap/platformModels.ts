import { messageFile } from './platformAttachments.js'
import { createHash, randomUUID } from 'node:crypto'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import { providerFailure, type ApiAttempt, type ApiResult, type ApiRoute, type ApiTurn,
  type AsyncAccountControlPlane } from '../../../packages/core/storage-sql/accounts/infrastructure/accountControlPlane.js'
import type { AccountChannel, KeyFailure } from '../../../packages/core/storage-sql/accounts/infrastructure/accountPool.js'
import { openPrivateModelPool } from './platformPrivateModels.js'
import { PrivateModelConnectError, sendPrivateModelChat } from './platformPrivateModelTransport.js'
import { openModelKey } from './standaloneModelCredentials.js'

const poolSlots = ['model', 'developmentModel', 'textTriggerModel', 'vision', 'personMemoryExtraction', 'midtermSummary', 'groupMemoryExtraction']
const singleSlots = ['tools.search', 'semanticMemory.embedding', 'semanticMemory.rerank']
const imageSlots = ['tools.images.generation', 'tools.images.edit']
const budgetId = 'platform-model-calls'
const personalBudgetId = 'platform-personal-model-calls'
export const ownerChatAlias = 'platform-owner-chat'
export type PlatformModelMessage = { readonly role: 'system' | 'user' | 'assistant'; readonly content: string }
// Only explicitly provisioned model credentials may be read. Arbitrary process
// environment variables and CLI secrets are never eligible for account keys.
const environmentName = /^SHILOH_MODEL_[A-Z0-9_]{1,119}$/u
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const unsupported = () => new Error('Invalid platform model configuration')
const unavailable = () => new Error('Platform model unavailable')

interface ModelBinding {
  channel: Extract<AccountChannel, { track: 'api' }>
  credentialRef: string
  resolve(): string | undefined
}

function endpoint(value: unknown): URL {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/u.test(value)) throw unsupported()
  let parsed: URL
  try { parsed = new URL(value) } catch { throw unsupported() }
  if (parsed.username || parsed.password || parsed.search || parsed.hash ||
    (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)))) throw unsupported()
  return parsed
}
function apiPath(base: URL, resource: 'chat/completions' | 'models' | 'embeddings' | 'images/generations' | 'images/edits') {
  const url = new URL(base)
  const pathname = url.pathname.replace(/\/+$/u, '').replace(/\/(chat\/completions|embeddings|rerank|images\/(generations|edits)|models)$/u, '')
  url.pathname = pathname + '/' + resource
  return url
}
function safeId(value: unknown): value is string {
  return typeof value === 'string' && !!value && value === value.trim() && [...value].length <= 128 && !/[\u0000-\u001f\ud800-\udfff]/u.test(value)
}
function credentials(value: string | undefined) {
  const secret = value?.trim()
  return secret && /^[\x21-\x7e]{1,8192}$/u.test(secret) ? secret : undefined
}
function locate(host: Record<string, unknown>, slot: string) {
  let value: unknown = host
  for (const segment of slot.split('.')) value = plain(value) ? value[segment] : undefined
  return value
}
function provisionedEnvironmentName(slot: string, index: number, value: unknown) {
  const configured = typeof value === 'string' ? value.replace(/^\$/u, '') : ''
  if (configured === 'SHILOH_MODEL_CALL_BUDGET' || (environmentName.test(configured) && configured.length > 124)) throw unsupported()
  return environmentName.test(configured)
    ? configured : 'SHILOH_MODEL_V8_' + slot.replaceAll('.', '_').toUpperCase() + '_' + index
}

function callLimit(raw: string | undefined) {
  const limit = raw === undefined || raw === '' ? 1000 : Number(raw)
  if (!Number.isSafeInteger(limit) || limit < 0 || (raw && !/^\d+$/u.test(raw))) throw unsupported()
  return limit
}

function configuration(host: Record<string, unknown>, env: NodeJS.ProcessEnv, directory: string, instance: string) {
  const bindings: ModelBinding[] = []
  const endpoints = new Map<string, URL>()
  const secrets = new Set<string>()
  function collect(slot: string, item: unknown, index: number) {
    if (!plain(item)) throw unsupported()
    const base = endpoint(item.baseUrl)
    const model = typeof item.model === 'string' && imageSlots.includes(slot) ? item.model.trim() :
      typeof item.name === 'string' ? item.name.trim() : ''
    const ref = 'config:' + slot + ':' + index
    const channelId = 'v8-' + createHash('sha256').update(JSON.stringify([slot, index])).digest('hex').slice(0, 32)
    const weight = item.weight ?? 1
    if (!safeId(model) || typeof weight !== 'number' || !Number.isSafeInteger(weight) || weight < 1 || weight > 100 ||
      (item.apiKeySealed !== undefined && item.apiKeyEnv !== undefined) || item.apiKey !== undefined) throw unsupported()
    let credentialRef: string
    let resolve: ModelBinding['resolve']
    if (item.apiKeySealed !== undefined) {
      const key = credentials(openModelKey({ directory, instance, slot, baseUrl: base.href }, item.apiKeySealed, true))
      if (!key) throw unsupported()
      secrets.add(key)
      credentialRef = ref
      resolve = () => key
    } else {
      const name = provisionedEnvironmentName(slot, index, item.apiKeyEnv)
      credentialRef = 'env:' + name
      const issued = credentials(env[name])
      if (issued) secrets.add(issued)
      resolve = () => {
        const value = credentials(env[name])
        if (value) secrets.add(value)
        return value
      }
    }
    const aliases = Object.fromEntries([[slot, model], ['model', model]])
    if (slot === 'model') aliases[ownerChatAlias] = model
    if (Array.isArray(item.aliases)) {
      for (const alias of item.aliases) {
        if (!safeId(alias) || alias === ownerChatAlias) throw unsupported()
        if (!Object.hasOwn(aliases, alias)) Object.defineProperty(aliases, alias, { value: model, enumerable: true, configurable: true })
      }
    }
    const channel: ModelBinding['channel'] = {
      channelId, track: 'api', provider: item.protocol === 'images' ? 'images' : 'openai', endpointRef: ref,
      aliases, priority: imageSlots.includes(slot) ? index : 0, weight, enabled: !slot.startsWith('semanticMemory.') ||
        locate(host, 'semanticMemory.enabled') === true,
    }
    endpoints.set(ref, base)
    bindings.push({ channel, credentialRef, resolve })
  }
  for (const slot of poolSlots) {
    const value = locate(host, slot)
    if (value === undefined) continue
    if (!plain(value)) throw unsupported()
    const alternates = value.alternates ?? []
    if (!Array.isArray(alternates) || alternates.length > 15) throw unsupported()
    collect(slot, value, 0)
    alternates.forEach((item, index) => collect(slot, item, index + 1))
  }
  for (const slot of singleSlots) {
    const value = locate(host, slot)
    if (value !== undefined) collect(slot, value, 0)
  }
  for (const slot of imageSlots) {
    const value = locate(host, slot)
    if (value === undefined) continue
    const list = Array.isArray(value) ? value : [value]
    if (!list.length || list.length > 8) throw unsupported()
    list.forEach((item, index) => collect(slot, item, index))
  }
  return { bindings, endpoints, secrets }
}

async function boundedJson(response: Response,limit=256*1024): Promise<unknown> {
  const stream = response.body?.getReader()
  if (!stream) throw unavailable()
  const parts: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await stream.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw unavailable()
      parts.push(value)
    }
  } finally { await stream.cancel() }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
}

// A plain 403 can be an unsupported model, a policy denial or a region limit.
// Only a structured provider assertion can permanently quarantine this key.
async function rejected(response: Response) {
  const status = response.status
  let failure = providerFailure(status)
  if (status === 403) {
    try {
      const body = await boundedJson(response)
      const code = plain(body) && plain(body.error) ? body.error.code : undefined
      if (code === 'account_banned' || code === 'account_deactivated') failure = 'banned'
      if (code === 'insufficient_balance' || code === 'billing_hard_limit_reached') failure = 'arrears'
    } catch { /* An unreadable denial is not evidence for disabling an account. */ }
  } else void response.body?.cancel().catch(() => {})
  const kind = [400, 401, 402, 403, 404, 429].includes(status) ? 'not_billed' as const : 'unknown' as const
  return { kind, ...(failure ? { failure } : {}) }
}

export async function openPlatformModels(options: {
  db: SqlDatabase
  scope: DataScope
  publicScope?: DataScope
  personalEnabled?: boolean
  accounts: AsyncAccountControlPlane
  env: NodeJS.ProcessEnv
  host: Record<string, unknown>
  dataDir: string
  instance: string
  signal: AbortSignal
  fetch?: typeof fetch
}) {
  const { scope, env, accounts, signal } = options
  const publicScope = options.publicScope ?? scope
  if (publicScope.tenantId !== scope.tenantId) throw unsupported()
  const isPublicOwner = publicScope.ownerUserId === scope.ownerUserId
  const personalEnabled = options.personalEnabled === true
  // Every actor view has a personal ledger, including a demoted directory owner.
  // Only the standalone public pool bootstrap lacks both actor-view options.
  const billPersonally = options.publicScope !== undefined || options.personalEnabled !== undefined
  const send = options.fetch ?? fetch
  const { bindings, endpoints, secrets } = configuration(options.host, env, options.dataDir, options.instance)
  const byChannel = new Map(bindings.map(binding => [binding.channel.channelId, binding]))
  const byEndpoint = new Map(bindings.map(binding=>[binding.channel.endpointRef,binding]))
  const permitted = new Map<string,string>()
  if (env.SHILOH_POOL_KEY_BINDINGS) {
    const refs:unknown=JSON.parse(env.SHILOH_POOL_KEY_BINDINGS)
    if (!plain(refs) || Object.keys(refs).length>256) throw unsupported()
    for(const [name,ref] of Object.entries(refs)) {
      if(!environmentName.test(name) || name.length>124 || name==='SHILOH_MODEL_CALL_BUDGET' ||
        typeof ref!=='string' || !byEndpoint.has(ref)) throw unsupported()
      const key=credentials(env[name])
      if(!key) throw unsupported()
      permitted.set('env:'+name,ref)
      secrets.add(key)
    }
  }
  const rawBudget = env.SHILOH_MODEL_CALL_BUDGET
  const limit = callLimit(rawBudget)
  const semantic = options.host.semanticMemory
  const allowOwnerEmbedding = plain(semantic) && semantic.enabled === true && semantic.groupOnly === false &&
    bindings.some(binding => binding.channel.endpointRef === 'config:semanticMemory.embedding:0')
  signal.throwIfAborted()
  if (isPublicOwner) {
    const snapshot = await accounts.pool.snapshot(publicScope)
    const existingChannels = new Map(snapshot.channels.map(channel => [channel.channelId, channel]))
    const existingKeys = new Map(snapshot.keys.filter(key => key.keyId === 'legacy-v8').map(key => [key.channelId, key]))
    for (const binding of bindings) {
      signal.throwIfAborted()
      const { channel, credentialRef } = binding
      const previous = existingChannels.get(channel.channelId)
      if (previous) {
        if (previous.track !== 'api' || previous.endpointRef !== channel.endpointRef) throw unsupported()
        if (channel.endpointRef.startsWith('config:model:') && previous.aliases[ownerChatAlias] !== (previous.aliases.model ?? channel.aliases.model)) {
          await accounts.pool.saveChannel(publicScope, { ...previous, aliases: { ...previous.aliases, [ownerChatAlias]: previous.aliases.model ?? channel.aliases.model! } })
        } else if (!channel.endpointRef.startsWith('config:model:') && Object.hasOwn(previous.aliases, ownerChatAlias)) {
          const { [ownerChatAlias]: _untrusted, ...aliases } = previous.aliases
          await accounts.pool.saveChannel(publicScope, { ...previous, aliases })
        }
      } else await accounts.pool.saveChannel(publicScope, channel)
      if (existingKeys.get(channel.channelId)?.credentialRef !== credentialRef) {
        await accounts.pool.saveKey(publicScope, channel.channelId, 'legacy-v8', credentialRef, Date.now())
      }
    }
    if (allowOwnerEmbedding || bindings.some(binding => binding.channel.endpointRef.startsWith('config:tools.') ||
      Object.hasOwn(binding.channel.aliases, ownerChatAlias))) {
      const existing = await accounts.budgets.budget(publicScope, budgetId)
      if (!existing || (rawBudget && existing.limit !== limit)) await accounts.budgets.configureBudget(publicScope, budgetId, limit)
    }
  }
  if (billPersonally) {
    const rawPersonalBudget = env.SHILOH_PERSONAL_MODEL_CALL_BUDGET
    const personalLimit = callLimit(rawPersonalBudget)
    const existing = await accounts.budgets.budget(scope, personalBudgetId)
    if (!existing || (rawPersonalBudget && existing.limit !== personalLimit)) {
      await accounts.budgets.configureBudget(scope, personalBudgetId, personalLimit)
    }
  }
  function routeOf(route: ApiRoute) {
    const fixed=byChannel.get(route.channel.channelId)
    const binding = fixed ?? byEndpoint.get(route.channel.endpointRef)
    if (!binding || route.channel.endpointRef !== binding.channel.endpointRef || !safeId(route.model)) return
    let key: string | undefined
    if (fixed && binding.credentialRef === route.key.credentialRef) key = binding.resolve()
    else if (permitted.get(route.key.credentialRef)===binding.channel.endpointRef) {
      const variable = route.key.credentialRef.slice(4)
      if (environmentName.test(variable)) key = credentials(env[variable])
    }
    if (!key) return
    secrets.add(key)
    return { key, base: endpoints.get(binding.channel.endpointRef)!, binding }
  }
  const allowsPublicText = (value: string) => {
    for (const binding of bindings) binding.resolve()
    for (const secret of secrets) if (value.includes(secret)) return false
    return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)
  }
  const ownPool = billPersonally ? await openPrivateModelPool({ db: options.db, scope,
    directory: options.dataDir, instance: options.instance, ownerChatAlias, allowsPublicText }) : undefined
  const allowsText = (value: string) => allowsPublicText(value) && (ownPool?.allowsPrivateText(value) ?? true)
  const publicSecretLength = () => Math.max(0, ...Array.from(secrets, key => key.length))
  Object.defineProperty(allowsPublicText, 'maxSecretLength', { get: publicSecretLength })
  Object.defineProperty(allowsText, 'maxSecretLength', { get: () =>
    Math.max(ownPool?.maxSecretLength() ?? 0, publicSecretLength()) })
  const requestSignal = (requested: AbortSignal, timeout: number) => AbortSignal.any([requested, signal, AbortSignal.timeout(timeout)])
  const headers = (key: string) => ({ authorization: 'Bearer ' + key, accept: 'application/json' })
  const runPublic = <T>(turn: Omit<ApiTurn, 'budgetId'>, attempt: (input: ApiAttempt) => Promise<ApiResult<T>>,
    eligible: (route: ApiRoute) => boolean) => accounts.runApi(publicScope,
    { ...turn, budgetId: billPersonally ? personalBudgetId : budgetId }, attempt, eligible,
    billPersonally ? { billingScope: scope, capacityBudgetId: budgetId, affinityPartition: 'public' } : undefined)
  return {
    endpointRefs: [...endpoints.keys()],
    allowsText,
    allowsPublicText,
    hasEndpoint: (ref:string)=>byEndpoint.has(ref),
    permitsKey: (ref:string,credential:string)=>permitted.get(credential)===ref,
    async privateChannels() { return personalEnabled ? ownPool?.privateChannels() ?? [] : [] },
    async changePrivate(body: unknown, authorize: (tx: SqlExecutor) => Promise<void>) {
      if (!personalEnabled || !ownPool) throw new Error('forbidden')
      return ownPool.changePrivate(body, authorize)
    },
    async probe(route: ApiRoute, requested: AbortSignal): Promise<KeyFailure | undefined> {
      const selected = routeOf(route)
      if (!selected) return 'unauthorized'
      try {
        const response = await send(apiPath(selected.base, 'models'), {
          method: 'GET', headers: headers(selected.key), signal: requestSignal(requested, 5000), redirect: 'error',
        })
        if (!response.ok) return (await rejected(response)).failure ?? 'unavailable'
        await response.body?.cancel()
        return undefined
      } catch { return 'unavailable' }
    },
    async tool(tool:unknown,prompt:unknown,image:unknown,requested:AbortSignal) {
      await ownPool?.refresh()
      if(typeof tool!=='string'||!['tools.search',...imageSlots].includes(tool)||typeof prompt!=='string' ||
        !prompt.trim() || Buffer.byteLength(prompt)>8192 || !allowsText(prompt)) throw unavailable()
      const search=tool==='tools.search',edit=tool==='tools.images.edit'
      if(edit!==!!image || image!==undefined && (!plain(image)||Object.keys(image).some(k=>!['name','base64'].includes(k)))) throw unavailable()
      const file=plain(image)?messageFile(image.name,image.base64,allowsText):undefined
      if(edit && !file?.data?.startsWith('data:image/png;')) throw unavailable()
      const routeMatches=(route:ApiRoute)=>route.channel.endpointRef.startsWith('config:'+tool+':') && !!routeOf(route)
      const stop=requestSignal(requested,search?30000:90000)
      return runPublic<{text?:string;image?:string}>({reservationId:randomUUID(),model:tool,amount:1},
        async ({route,commitOutput})=>{
          const selected=routeOf(route)
          if(stop.aborted||!selected||!routeMatches(route)) return {kind:'not_billed'}
          const url=apiPath(selected.base,search?'chat/completions':edit?'images/edits':'images/generations')
          const form=new FormData()
          if(file?.data) {
            form.append('model',route.model)
            form.append('prompt',prompt)
            form.append('response_format','b64_json')
            form.append('image',new Blob([Uint8Array.from(Buffer.from(file.data.split(',')[1]!,'base64'))],{type:'image/png'}),'input.png')
          }
          const response=await send(url,{method:'POST',redirect:'error',signal:stop,
            headers:{...headers(selected.key),...(!edit?{'content-type':'application/json'}:{})},
            body:edit?form:JSON.stringify(search?{model:route.model,stream:false,messages:[{role:'user',content:prompt}]}:
              {model:route.model,prompt,n:1,response_format:'b64_json'})})
          if(!response.ok) return rejected(response)
          const data=await boundedJson(response,search?256*1024:9*1024*1024)
          if(!plain(data)) return {kind:'unknown'}
          if(search) {
            const choice=Array.isArray(data.choices)?data.choices[0]:undefined
            const text=plain(choice)&&plain(choice.message)?choice.message.content:undefined
            if(typeof text!=='string'||!text.trim()||!allowsText(text)) return {kind:'unknown'}
            commitOutput()
            return {kind:'success',amount:1,value:{text:text.slice(0,16384)}}
          }
          const item=Array.isArray(data.data)?data.data[0]:undefined
          if(!plain(item) || typeof item.b64_json!=='string') return {kind:'unknown'}
          const result=messageFile('generated.png',item.b64_json,allowsText)
          if(!result.data) return {kind:'unknown'}
          commitOutput()
          return {kind:'success',amount:1,value:{image:result.data}}
        },routeMatches)
    },
    ownerEmbeddingConfigured: isPublicOwner && allowOwnerEmbedding,
    async ownerQueryEmbedding(input: string, requested: AbortSignal, purpose: 'query' | 'memory' = 'query') {
      const privateMatch = await ownPool?.matchesChat(ownerChatAlias)
      // Enabling group retrieval must never opt private messages into remote processing.
      if (!isPublicOwner || (personalEnabled && privateMatch) || !allowOwnerEmbedding ||
        !input.trim() || input.length > (purpose === 'memory' ? 2000 : 512) || !allowsText(input)) return
      const stop = requestSignal(requested, 5000)
      stop.throwIfAborted()
      const ref = 'config:semanticMemory.embedding:0'
      return runPublic<{ queryEmbedding: number[]; embeddingModel: string }>({
        reservationId: randomUUID(), model: 'semanticMemory.embedding', amount: 1,
      }, async ({ route, commitOutput }) => {
        const selected = routeOf(route)
        if (!selected || route.channel.endpointRef !== ref || stop.aborted) return { kind: 'not_billed' }
        const response = await send(apiPath(selected.base, 'embeddings'), {
          method: 'POST', redirect: 'error', signal: stop, headers: { ...headers(selected.key), 'content-type': 'application/json' },
          body: JSON.stringify({ model: route.model, input, encoding_format: 'float' }),
        })
        if (!response.ok) return rejected(response)
        const payload = await boundedJson(response)
        const first = plain(payload) && Array.isArray(payload.data) && payload.data.length === 1 ? payload.data[0] : undefined
        const values: unknown = plain(first) ? first.embedding : undefined
        if (!Array.isArray(values) || !values.length || values.length > 8192 || !values.every(Number.isFinite) ||
          !plain(payload) || (payload.model !== undefined && payload.model !== route.model)) return { kind: 'unknown' }
        commitOutput()
        return { kind: 'success', amount: 1, value: { queryEmbedding: values, embeddingModel: route.model } }
      }, route => route.channel.endpointRef === ref && routeOf(route) !== undefined)
    },
    async chat(text: string, requested: AbortSignal, context: readonly PlatformModelMessage[] = [], affinityId?:string, alias=ownerChatAlias,images:readonly string[]=[]): Promise<string> {
      const privateMatch = await ownPool?.matchesChat(alias)
      const input = text.trim()
      if (!input || input.length > 32_000 || !allowsText(input) || context.length > 32 ||
        context.reduce((size, message) => size + message.content.length, 0) > 32_000 ||
        context.some(message => !allowsText(message.content))) throw unavailable()
      const stop = requestSignal(requested, 45_000)
      stop.throwIfAborted()
      const turn = { reservationId: randomUUID(), model: alias, amount: 1, ...(affinityId ? { affinityId } : {}) }
      const attempt = async ({ route, commitOutput }: ApiAttempt, selected: { base: URL; key: string } | undefined,
        sendChat: typeof sendPrivateModelChat): Promise<ApiResult<string>> => {
        if (stop.aborted || !selected || !allowsText(input) || context.some(message => !allowsText(message.content))) return { kind: 'not_billed' }
        const content = images.length ? [{ type: 'text', text: input }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))] : input
        const body = JSON.stringify({ model: route.model, stream: false, messages: [...context, { role: 'user', content }] })
        let response: Response
        try { response = await sendChat(selected.base, selected.key, body, stop) } catch (error) {
          if (error instanceof PrivateModelConnectError) return { kind: 'not_billed' }
          throw error
        }
        if (!response.ok) return rejected(response)
        const payload = await boundedJson(response)
        const choice = plain(payload) && Array.isArray(payload.choices) ? payload.choices[0] : undefined
        const message = plain(choice) ? choice.message : undefined
        const output = plain(message) ? message.content : undefined
        if (typeof output !== 'string' || !output.trim()) return { kind: 'unknown' }
        if (!allowsText(output) || output.includes(selected.key)) return { kind: 'success', amount: 1, value: 'Model output was withheld.' }
        commitOutput()
        return { kind: 'success', amount: 1, value: output.trim() }
      }
      if (personalEnabled && privateMatch && ownPool) {
        return accounts.runApi<string>(scope, { ...turn, budgetId: personalBudgetId }, async input =>
          attempt(input, await ownPool.resolve(input.route), sendPrivateModelChat), undefined,
        { pool: ownPool, affinityPartition: 'private' })
      }
      return runPublic<string>(turn, input => attempt(input, routeOf(input.route), (base, key, body, stop) =>
        send(apiPath(base, 'chat/completions'), { method: 'POST', redirect: 'error', signal: stop,
          headers: { ...headers(key), 'content-type': 'application/json' }, body })),
      route => route.channel.endpointRef.startsWith('config:model:') && routeOf(route) !== undefined)
    },
  }
}
