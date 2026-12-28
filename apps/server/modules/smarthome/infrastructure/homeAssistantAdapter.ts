import type { SmartHomeAdapter, SmartHomeEntity } from '../../../../../packages/core/contracts/smartHomeNode.js'
import { validateEntityId, validateSmartHomeServiceCall } from '../domain/smartHomePolicy.js'

export interface HomeAssistantAdapterOptions {
  readonly baseUrl: string
  readonly token: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

function homeAssistantUrl(value: string): URL {
  let url: URL
  try { url = new URL(value) } catch { throw new TypeError('Invalid Home Assistant base URL') }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.href.includes('#')) {
    throw new TypeError('Invalid Home Assistant base URL')
  }
  return url
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function mapEntity(value: unknown): SmartHomeEntity {
  if (!isRecord(value) || typeof value.entity_id !== 'string' || typeof value.state !== 'string') {
    throw new TypeError('Invalid Home Assistant entity response')
  }
  const { entity_id: entityId, state, last_changed: lastChanged } = value
  const separator = entityId.indexOf('.')
  if (separator < 1 || separator === entityId.length - 1) throw new TypeError('Invalid Home Assistant entity response')
  const attributes = isRecord(value.attributes) ? value.attributes : {}
  const name = typeof attributes.friendly_name === 'string' ? attributes.friendly_name : entityId
  const area = typeof attributes.area === 'string' ? attributes.area : undefined
  const lastChangedAt = typeof lastChanged === 'string' ? Date.parse(lastChanged) : NaN
  return {
    entityId, domain: entityId.slice(0, separator), name, state, attributes,
    ...(area === undefined ? {} : { area }),
    ...(Number.isFinite(lastChangedAt) ? { lastChangedAt } : {}),
  }
}

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => {})
}

async function readJson(response: Response): Promise<unknown> {
  try { return await response.json() } catch { throw new Error('Invalid Home Assistant JSON response') }
}

export function createHomeAssistantAdapter(options: HomeAssistantAdapterOptions): SmartHomeAdapter {
  const baseUrl = homeAssistantUrl(options.baseUrl)
  const { token, timeoutMs = 10_000, fetchImpl = fetch } = options
  if (typeof token !== 'string' || !token.trim() || /[\u0000-\u001f\u007f]/u.test(token)) {
    throw new TypeError('Invalid Home Assistant token')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new TypeError('Invalid Home Assistant timeout')
  }

  async function request(path: string, input: { body?: string; signal?: AbortSignal; allowNotFound?: boolean } = {}): Promise<Response> {
    const { body, signal: callerSignal, allowNotFound } = input
    const deadline = AbortSignal.timeout(timeoutMs)
    let response: Response
    try {
      response = await fetchImpl(new URL(path, baseUrl), {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        redirect: 'error',
        signal: callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline,
        ...(body === undefined ? {} : { body }),
      })
    } catch {
      if (callerSignal?.aborted) throw new Error('Home Assistant request was cancelled')
      if (deadline.aborted) throw new Error('Home Assistant request timed out')
      throw new Error('Home Assistant request failed')
    }
    if (response.ok) return response
    discardBody(response)
    if (allowNotFound && response.status === 404) return response
    throw new Error(`Home Assistant request failed (HTTP ${response.status})`)
  }

  return {
    providerName: 'Home Assistant',
    async listEntities(filter) {
      const rows = await readJson(await request('/api/states'))
      if (!Array.isArray(rows)) throw new TypeError('Invalid Home Assistant states response')
      return rows.map(mapEntity).filter(entity =>
        (filter?.domain === undefined || entity.domain === filter.domain) &&
        (filter?.area === undefined || entity.area === filter.area),
      )
    },
    async getEntityState(entityId) {
      const id = validateEntityId(entityId)
      const response = await request(`/api/states/${encodeURIComponent(id)}`, { allowNotFound: true })
      return response.status === 404 ? null : mapEntity(await readJson(response))
    },
    async callService(call, callOptions) {
      validateSmartHomeServiceCall(call)
      const { domain, service, entityId, data } = call
      let body: string
      try {
        body = JSON.stringify({ ...data, ...(entityId === undefined ? {} : { entity_id: entityId }) })
      } catch {
        throw new TypeError('Invalid Home Assistant service data')
      }
      const { signal } = callOptions ?? {}
      const response = await request(`/api/services/${domain}/${service}`, { body, ...(signal === undefined ? {} : { signal }) })
      discardBody(response)
      return { ok: true, ...(entityId === undefined ? {} : { entityId }) }
    },
  }
}
