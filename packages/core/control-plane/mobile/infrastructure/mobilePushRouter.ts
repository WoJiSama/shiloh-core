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
  send(payload: MobilePushPayload, options?: { readonly signal?: AbortSignal; readonly excludeTargets?: readonly string[] }): Promise<readonly MobilePushDeliveryReceipt[]>
}

export function createMobilePushRouter(options: MobilePushRouterOptions): MobilePushRouter {
  const { dedupeWindowMs = 60_000, onDeferred, now = Date.now } = options
  const providers = [...options.providers]
  if (!Number.isFinite(dedupeWindowMs) || dedupeWindowMs < 0) throw new TypeError('Invalid push dedupe window')
  const seenKeys = new Map<string, number>()

  const inFlight = new Map<string, Promise<MobilePushDeliveryReceipt>>()

  return {
    async send(input, sendOptions) {
      const payload = validateMobilePushPayload(input)
      const destinations = providers.filter(({ channel, targetId }) => !sendOptions?.excludeTargets?.includes(`${channel}:${targetId}`))
      if (sendOptions?.signal?.aborted) {
        return destinations.map(({ channel, targetId }) => ({ channel, targetId, delivered: false, status: 'cancelled' }))
      }

      const sentAt = now()
      const cutoff = sentAt - dedupeWindowMs
      for (const [key, seenAt] of seenKeys) {
        if (seenAt <= cutoff) seenKeys.delete(key)
      }
      const decision = shouldDeferForQuietHours({ severity: payload.severity, now: sentAt, quietHours: options.quietHours ?? null })
      if (decision.defer) {
        if (destinations.length) await onDeferred?.(payload, decision.wakeAt)
        return destinations.map(({ channel, targetId }) => ({
          channel, targetId, delivered: false, status: 'deferred', deferredForQuietHours: true, wakeAt: decision.wakeAt,
        }))
      }

      return Promise.all(destinations.map(async provider => {
        const { channel, targetId } = provider
        const key = payload.dedupeKey === undefined || dedupeWindowMs === 0
          ? undefined : JSON.stringify([payload.severity === 'critical', payload.dedupeKey, channel, targetId])
        if (key !== undefined) {
          if (seenKeys.has(key)) return { channel, targetId, delivered: true, status: 'delivered' as const, deduplicated: true }
          const active = inFlight.get(key)
          if (active) return active
        }
        const dispatch = Promise.resolve().then(async (): Promise<MobilePushDeliveryReceipt> => {
          try {
            const result = await provider.send(payload, sendOptions)
            if (result.ok) {
              if (key !== undefined) seenKeys.set(key, now())
              return { channel, targetId, delivered: true, status: 'delivered' }
            }
            return { channel, targetId, delivered: false, status: result.unknown ? 'unknown' : 'rejected',
              error: result.error ?? 'Push provider failed' }
          } catch {
            return { channel, targetId, delivered: false, status: 'unknown', error: 'Push provider outcome unknown' }
          } finally {
            if (key !== undefined) inFlight.delete(key)
          }
        })
        if (key !== undefined) inFlight.set(key, dispatch)
        return dispatch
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
        if (response.ok) return { ok: true }
        const unknown = response.status === 408 || response.status >= 500
        return { ok: false, ...(unknown ? { unknown: true } : {}), error: `HTTP ${response.status}` }
      } catch {
        return { ok: false, unknown: true, error: 'Push webhook outcome unknown' }
      }
    },
  }
}
