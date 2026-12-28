import { onScopeDispose, ref, shallowRef, toValue, watch, type MaybeRefOrGetter } from 'vue'
import { ApiError } from '../lib/api'
import { consoleQueries } from '../lib/consoleQueries'
import { consoleTransport } from '../lib/consoleTransport'
import { translatePublicMessage, type Locale, type PublicMessage } from '../shared-ui'

type State = 'pending' | 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'cancelled'
export function taskStatus(status: string): `status.${State}` {
  switch (status) {
    case 'pending': case 'queued': case 'running': case 'succeeded': case 'failed': case 'cancelled':
      return `status.${status}`
    default: return 'status.unknown'
  }
}

export function publicError(locale: Locale, error: unknown): string {
  if (error instanceof ApiError) {
    const detail = (error.details.publicMessage ?? error.details.message) as PublicMessage | undefined
    if (detail && typeof detail.code === 'string') return translatePublicMessage(locale, detail)
    if (typeof error.details.code === 'string') return translatePublicMessage(locale, { code: error.details.code })
    return translatePublicMessage(locale, { code: 'status', params: { status: error.status } })
  }
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return translatePublicMessage(locale, { code: error.code })
  }
  return translatePublicMessage(locale, { code: 'unknown' })
}

export function useDomainResource<T>(path: MaybeRefOrGetter<string>, tag: string) {
  const data = shallowRef<T>()
  const error = shallowRef<unknown>()
  const loading = ref(true)
  let generation = 0
  async function load() {
    const current = ++generation
    loading.value = true
    error.value = undefined
    try {
      const next = await consoleTransport.query<T>(toValue(path), [tag])
      if (current === generation) data.value = next
    } catch (cause) {
      if (current === generation) error.value = cause
    } finally {
      if (current === generation) loading.value = false
    }
  }
  const unsubscribe = consoleQueries.subscribe((tags) => {
    if (tags.includes(tag)) void load()
  })
  onScopeDispose(() => {
    generation += 1
    unsubscribe()
  })
  watch(() => toValue(path), () => {
    data.value = undefined
    void load()
  }, { immediate: true, flush: 'sync' })
  return {
    data,
    error,
    loading,
    refresh: () => consoleQueries.invalidate([tag]),
  }
}

export function post<T>(path: string, body: object, invalidate: readonly string[] = []): Promise<T> {
  return consoleTransport.mutate<T>(path, {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    body: JSON.stringify(body),
  }, invalidate)
}
