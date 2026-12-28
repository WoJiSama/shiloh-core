import type { PersonProfileExtractionContext } from '../../../../../packages/core/contracts/personProfileExtraction.js'

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function modelSecrets(...values: (string | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string' && !!value))]
}

export function hasSecret(text: string, secrets: readonly string[]): boolean {
  const decoded = text.replace(/\\u([\da-f]{4})/giu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
  return secrets.some(secret => [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), Buffer.from(secret).toString('base64')]
    .some(value => text.includes(value) || decoded.includes(value)))
}

export function containsSecret(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value === 'string') return hasSecret(value, secrets)
  return !!value && typeof value === 'object' && Object.entries(value)
    .some(([key, item]) => hasSecret(key, secrets) || containsSecret(item, secrets))
}

export function modelTimeout(requested: number | undefined, maximum: number): number {
  return requested !== undefined && Number.isFinite(requested) ? Math.max(1, Math.min(maximum, Math.floor(requested))) : maximum
}

export function recordModelUsage(context: PersonProfileExtractionContext, model: string, value: unknown) {
  const usage = object(value)
  const counts = Object.fromEntries(['prompt_tokens', 'completion_tokens', 'total_tokens']
    .filter(key => typeof usage[key] === 'number' && Number.isSafeInteger(usage[key]) && Number(usage[key]) >= 0)
    .map(key => [key, usage[key]]))
  if (Object.keys(counts).length) context.recordUsage?.(model, counts)
}

export function createMemoryModelTransport(failure: string, maxResponseBytes: number, tolerateLockedReader = false) {
  function assertCurrent(context: PersonProfileExtractionContext, signal: AbortSignal, isCurrent?: () => boolean): void {
    signal.throwIfAborted()
    context.signal.throwIfAborted()
    if (!context.isCurrent() || isCurrent?.() === false) throw new Error(failure)
  }

  /** Observe late failures even when an injected operation ignores cancellation. */
  async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return await new Promise<T>((resolve, reject) => {
      const abort = () => reject(new Error(failure))
      operation.then(value => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      }, error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      })
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    })
  }

  async function ensureCurrent(context: PersonProfileExtractionContext, signal: AbortSignal, isCurrent?: () => boolean): Promise<void> {
    assertCurrent(context, signal, isCurrent)
    await abortable(Promise.resolve().then(() => {
      assertCurrent(context, signal, isCurrent)
      return context.ensureCurrent()
    }), signal)
    assertCurrent(context, signal, isCurrent)
  }

  async function readResponse(response: Response, signal: AbortSignal) {
    if (Number(response.headers.get('content-length')) > maxResponseBytes || !response.body) throw new Error(failure)
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const result = await abortable(reader.read(), signal)
        if (result.done) break
        size += result.value.byteLength
        if (size > maxResponseBytes) throw new Error(failure)
        chunks.push(result.value)
      }
      signal.throwIfAborted()
      const raw = Buffer.concat(chunks, size).toString('utf8')
      return { data: object(JSON.parse(raw)), raw }
    } finally {
      void reader.cancel().catch(() => {})
      try { reader.releaseLock() } catch (error) {
        // An injected semantic stream can keep its reader locked during cancellation.
        if (!tolerateLockedReader) throw error
      }
    }
  }

  return { assertCurrent, abortable, ensureCurrent, readResponse }
}
