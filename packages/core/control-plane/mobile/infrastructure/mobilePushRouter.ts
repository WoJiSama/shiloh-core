import type { MobilePushChannelKind, MobilePushDeliveryReceipt, MobilePushPayload, MobilePushProvider } from '../../../../plugin-sdk/contracts/mobileCompanion.js'
import { shouldDeferForQuietHours, type QuietHours } from '../../events/domain/eventPolicy.js'
import { validateMobilePushPayload } from '../domain/mobilePolicy.js'

export interface MobilePushRouterOptions {
  readonly providers: readonly MobilePushProvider[]
  readonly quietHours?: QuietHours | null
  readonly dedupeWindowMs?: number
  readonly onDeferred?: (payload: MobilePushPayload, wakeAt: number) => void | Promise<void>
  readonly now?: () => number
}

export interface MobilePushRouter {
  send(payload: MobilePushPayload, options?: { readonly signal?: AbortSignal }): Promise<readonly MobilePushDeliveryReceipt[]>
}

export function createMobilePushRouter(options: MobilePushRouterOptions): MobilePushRouter {
  const { dedupeWindowMs = 60_000, onDeferred, now = Date.now } = options
  const providers = [...options.providers]
  if (!Number.isFinite(dedupeWindowMs) || dedupeWindowMs < 0) throw new TypeError('Invalid push dedupe window')
  const seenKeys = new Map<string, number>()

  function undelivered(flags: Pick<MobilePushDeliveryReceipt, 'deduplicated' | 'deferredForQuietHours' | 'error'>) {
    return providers.map(({ channel, targetId }) => ({ channel, targetId, delivered: false, ...flags }))
  }

  return {
    async send(input, sendOptions) {
      const payload = validateMobilePushPayload(input)
      if (sendOptions?.signal?.aborted) return undelivered({ error: 'Push delivery cancelled' })

      const sentAt = now()
      const cutoff = sentAt - dedupeWindowMs
      for (const [key, seenAt] of seenKeys) {
        if (seenAt <= cutoff) seenKeys.delete(key)
      }
      const key = payload.dedupeKey === undefined || dedupeWindowMs === 0
        ? undefined
        : JSON.stringify([payload.severity === 'critical', payload.dedupeKey])
      if (key !== undefined) {
        if (seenKeys.has(key)) return undelivered({ deduplicated: true })
        seenKeys.set(key, sentAt)
      }

      const decision = shouldDeferForQuietHours({ severity: payload.severity, now: sentAt, quietHours: options.quietHours ?? null })
      if (decision.defer) {
        try { await onDeferred?.(payload, decision.wakeAt) }
        catch (error) {
          if (key !== undefined && seenKeys.get(key) === sentAt) seenKeys.delete(key)
          throw error
        }
        return undelivered({ deferredForQuietHours: true })
      }

      return Promise.all(providers.map(async provider => {
        const { channel, targetId } = provider
        try {
          const result = await provider.send(payload, sendOptions)
          return result.ok ? { channel, targetId, delivered: true }
            : { channel, targetId, delivered: false, error: result.error ?? 'Push provider failed' }
        } catch {
          return { channel, targetId, delivered: false, error: 'Push provider failed' }
        }
      }))
    },
  }
}

export function createWebhookPushProvider(options: {
  targetId: string
  url: string
  channel?: MobilePushChannelKind
  headers?: Readonly<Record<string, string>>
  fetch: typeof fetch
  timeoutMs?: number
}): MobilePushProvider {
  const { targetId, channel = 'webhook', fetch: fetcher, timeoutMs = 10_000 } = options
  let endpoint: URL
  try { endpoint = new URL(options.url) } catch { throw new TypeError('Invalid push webhook URL') }
  if ((endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') || endpoint.username || endpoint.password) {
    throw new TypeError('Invalid push webhook URL')
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new TypeError('Invalid push webhook timeout')
  }
  let headers: Headers
  try {
    headers = new Headers(options.headers)
    headers.set('content-type', 'application/json')
  } catch { throw new TypeError('Invalid push webhook headers') }

  return {
    channel,
    targetId,
    async send(payload, sendOptions) {
      try {
        const deadline = AbortSignal.timeout(timeoutMs)
        const signal = sendOptions?.signal ? AbortSignal.any([sendOptions.signal, deadline]) : deadline
        const response = await fetcher(endpoint.href, { method: 'POST', redirect: 'error', signal,
          headers: new Headers(headers), body: JSON.stringify(payload) })
        void response.body?.cancel().catch(() => {})
        return response.ok ? { ok: true } : { ok: false, error: `HTTP ${response.status}` }
      } catch {
        return { ok: false, error: 'Push webhook request failed' }
      }
    },
  }
}
