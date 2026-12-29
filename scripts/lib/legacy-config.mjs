import { createHash } from 'node:crypto'
import { block } from './legacy-offline.mjs'

const pools = ['model', 'developmentModel', 'textTriggerModel', 'vision', 'personMemoryExtraction', 'midtermSummary', 'groupMemoryExtraction']
const singles = ['tools.search', 'semanticMemory.embedding', 'semanticMemory.rerank']
const images = ['tools.images.generation', 'tools.images.edit']
const retiredToolEnvSlots = [
  'tools.deltaForce',
  'tools.modrinth.translation',
  'tools.localEmoji.analysis',
  'tools.localEmoji.embedding',
  'tools.localEmoji.tools',
]
const snakePlaintext = /^(?:api[_-]?key|access[_-]?token|bot[_-]?token|auth[_-]?token|client[_-]?secret|password|secret)$/iu
const immutableAlias = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const locate = (root, slot) => slot.split('.').reduce((value, segment) => value?.[segment], root)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const id = (slot, index) => 'v8-' + createHash('sha256').update(JSON.stringify([slot, index])).digest('hex').slice(0, 32)
const modelEnvironment = /^SHILOH_MODEL_[A-Z0-9_]+$/u
const budgetEnvironment = 'SHILOH_MODEL_CALL_BUDGET'

export function normalizeModelEnvironment(routes) {
  const occupied = new Set()
  for (const route of routes) {
    if (route.sealed) continue
    const source = route.credentialRef.slice(4)
    if (source === budgetEnvironment || (modelEnvironment.test(source) && route.credentialRef.length > 128)) {
      block('invalid_model_environment_reference')
    }
    if (modelEnvironment.test(source)) occupied.add(source)
  }
  const generated = []
  for (const route of routes) {
    if (route.sealed) continue
    const source = route.credentialRef.slice(4)
    const retained = modelEnvironment.test(source)
    const name = retained ? source : 'SHILOH_MODEL_V8_' + route.slot.replaceAll('.', '_').toUpperCase() + '_' + route.index
    if (!retained) {
      if (occupied.has(name)) block('model_environment_reference_collision')
      occupied.add(name)
      generated.push({ slot: route.slot, index: route.index, name })
    }
    route.value.apiKeyEnv = name
    route.credentialRef = 'env:' + name
  }
  return generated
}

// Inventory all three documents before any writes, including credential-shaped keys outside known slots.
export function inventory(documents) {
  const accepted = new Set()
  const acceptedEnvironment = new Set()
  const routes = []
  const host = documents.host
  const collect = (slot, value, index) => {
    if (!object(value)) block('invalid_model_slot')
    let endpoint
    try { endpoint = new URL(value.baseUrl) } catch { block('invalid_model_endpoint') }
    if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))) ||
        endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      block('invalid_model_endpoint')
    }
    const name = (images.includes(slot) && typeof value.model === 'string' ? value.model : value.name)?.trim?.()
    const weight = value.weight ?? 1
    if (!name || [...name].length > 128 || /[\u0000-\u001f]/u.test(name) ||
        !Number.isSafeInteger(weight) || weight < 1 || weight > 100) block('invalid_model_route')
    const sealed = Object.hasOwn(value, 'apiKeySealed')
    const env = typeof value.apiKeyEnv === 'string' ? value.apiKeyEnv.replace(/^\$/u, '') : ''
    if (sealed) {
      if (Object.hasOwn(value, 'apiKeyEnv') || typeof value.apiKeySealed !== 'string' ||
          !/^[A-Za-z0-9_-]{39,10960}$/u.test(value.apiKeySealed)) block('invalid_sealed_slot')
      accepted.add(value)
    } else {
      if (!/^[A-Z_][A-Z0-9_]{0,127}$/u.test(env)) block('unresolved_model_credential')
      acceptedEnvironment.add(value)
    }
    const ref = 'config:' + slot + ':' + index
    if (value.aliases !== undefined && (!Array.isArray(value.aliases) || value.aliases.length > 125 ||
      value.aliases.some(alias => typeof alias !== 'string' || !alias || alias.trim() !== alias || [...alias].length > 128 ||
        /[\u0000-\u001f\ud800-\udfff]/u.test(alias) || alias === 'platform-owner-chat'))) block('invalid_model_alias')
    const aliases = Object.fromEntries([[slot, name], ['model', name], ...(Array.isArray(value.aliases) ? value.aliases.map(alias => [alias, name]) : [])])
    if (slot === 'model') aliases['platform-owner-chat'] = name
    routes.push({
      slot, index, value, endpoint: endpoint.href, sealed, credentialRef: sealed ? ref : 'env:' + env,
      channel: { channelId: id(slot, index), track: 'api', provider: value.protocol === 'images' ? 'images' : 'openai',
        endpointRef: ref, aliases, priority: images.includes(slot) ? index : 0, weight,
        enabled: !slot.startsWith('semanticMemory.') || host.semanticMemory.enabled === true },
    })
  }
  for (const slot of pools) {
    const value = locate(host, slot)
    if (value === undefined) continue
    collect(slot, value, 0)
    if (value.alternates !== undefined) {
      if (!Array.isArray(value.alternates) || value.alternates.length > 15) block('invalid_model_alternates')
      value.alternates.forEach((row, index) => collect(slot, row, index + 1))
    }
  }
  for (const slot of singles) {
    const value = locate(host, slot)
    if (value !== undefined) collect(slot, value, 0)
  }
  for (const slot of images) {
    const value = locate(host, slot)
    if (Array.isArray(value) && (!value.length || value.length > 8)) block('invalid_image_models')
    if (value !== undefined) (Array.isArray(value) ? value : [value]).forEach((row, index) => collect(slot, row, index))
  }
  for (const slot of retiredToolEnvSlots) {
    const value = locate(host, slot)
    if (object(value) && Object.hasOwn(value, 'apiKeyEnv') && !Object.hasOwn(value, 'apiKeySealed')) {
      const env = typeof value.apiKeyEnv === 'string' ? value.apiKeyEnv.replace(/^\$/u, '') : ''
      if (!/^[A-Z_][A-Z0-9_]{0,127}$/u.test(env)) block('unresolved_model_credential')
      acceptedEnvironment.add(value)
    }
  }
  let unresolved = 0
  function walk(value, depth) {
    if (depth > 64) block('configuration_nesting_limit')
    if (!value || typeof value !== 'object') return
    for (const [field, child] of Object.entries(value)) {
      if ((/sealed$/iu.test(field) && !(field === 'apiKeySealed' && accepted.has(value))) ||
        (/^apiKeyEnv$/iu.test(field) && !(field === 'apiKeyEnv' && acceptedEnvironment.has(value))) ||
        (snakePlaintext.test(field) && typeof child === 'string' && child.trim())) unresolved++
      walk(child, depth + 1)
    }
  }
  walk(documents, 0)
  if (unresolved) block('unresolved_configuration_slots', unresolved)
  return routes
}

export function targetHost(source, identity, instance) {
  for (const field of [identity.tenantId, identity.ownerUserId, identity.agentId]) if (!immutableAlias.test(field ?? '')) block('explicit_identity_required')
  if (identity.agentId.length > 64) block('invalid_agent_identity')
  const host = { ...source, instance, identity: { tenantId: identity.tenantId, ownerUserId: identity.ownerUserId, agentId: identity.agentId },
    assembly: 'standard', dataDir: '../data/production', personaLiving: source.personaLiving ?? true }
  // Deployment connection endpoints and legacy approval grants cannot remain active in the isolated standard host.
  for (const field of ['connections', 'channelHistoryLinks', 'personalSocial', 'dingtalkMcp', 'memorySpaces', 'textGroups', 'simulationGroups',
    'projectKnowledge', 'bilibiliQuality', 'torrentDownload', 'mediaRelay', 'groupLog', 'chatCommands', 'accountBlacklist']) delete host[field]
  if (host.console) {
    host.console = { ...host.console }
    delete host.console.qqLogin
  }
  if (host.tools) {
    host.tools = { ...host.tools }
    for (const field of ['qqActions', 'deferredActions', 'deltaForce', 'magnetSearch', 'modrinth', 'localEmoji']) delete host.tools[field]
  }
  return host
}

export function transcode(routes, source, target, credentials, mode) {
  const sourceBinding = route => ({ ...source, slot: route.slot, baseUrl: route.endpoint })
  const targetBinding = route => ({ ...target, slot: route.slot, baseUrl: route.endpoint })
  for (const route of routes) {
    if (!route.sealed) continue
    const binding = sourceBinding(route)
    const before = credentials.openModelKey(binding, route.value.apiKeySealed, true)
    if (!before || Buffer.byteLength(before) > 8192 || /[\u0000-\u001f\u007f]/u.test(before)) block('invalid_model_credential')
    if (mode === 're-seal') route.value.apiKeySealed = credentials.sealModelKey(targetBinding(route), before)
    const actual = credentials.openModelKey(targetBinding(route), route.value.apiKeySealed, true)
    if (actual !== before) block('credential_round_trip_failed')
  }
}
