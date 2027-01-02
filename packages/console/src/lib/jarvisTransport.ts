import { consoleSession,checkSessionLifetime } from './consoleSession'
import { ApiError } from './api'
import { consoleFetch } from './transportFetch'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function queryPath(path: string, query: Record<string, string | number | undefined>) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) search.set(key, String(value))
  }
  return search.size ? `${path}?${search}` : path
}

export function createJarvisTransport({
  announceUnauthorizedAfterAbort = false,
  missingStreamMessage = '实时连接暂时中断，请重试'
} = {}) {
  async function request(path: string, init: RequestInit = {}, fetchImpl: typeof fetch = fetch) {
    const session = consoleSession()
    const headers = new Headers(init.headers)
    if (!headers.has('accept')) headers.set('accept', 'application/json')

    const response = await consoleFetch(path, {
      ...init,
      headers,
      cache: 'no-store',
      redirect: 'error'
    }, fetchImpl)
    if (response.ok) return response

    const data: unknown = await response.json().catch(() => undefined)
    checkSessionLifetime(session.signal)
    if (!session.epoch && response.status === 401 && typeof window !== 'undefined' &&
        (announceUnauthorizedAfterAbort || !init.signal?.aborted)) {
      window.dispatchEvent(new CustomEvent('console:unauthorized'))
    }
    const details = isRecord(data)
      ? { ...data, error: typeof data.error === 'string' ? data.error : undefined }
      : {}
    throw new ApiError(response.status, details)
  }

  async function requestJson<T>(path: string, init?: RequestInit, fetchImpl?: typeof fetch): Promise<T> {
    const session=consoleSession()
    const response = await request(path, init, fetchImpl)
    const value=await response.json()
    checkSessionLifetime(session.signal)
    return value as T
  }

  function postJson<T>(path: string, input: object) {
    return requestJson<T>(path, { method: 'POST', body: JSON.stringify(input) })
  }

  async function streamSse(
    path: string,
    init: RequestInit,
    onFrame: (type: string, payload: Record<string, unknown>) => void,
    { fetchImpl, onAccepted }: { fetchImpl?: typeof fetch; onAccepted?: () => void } = {}
  ): Promise<void> {
    const session=consoleSession()
    const signal=session.epoch ? (init.signal ? AbortSignal.any([init.signal,session.signal]) : session.signal) : init.signal
    if (signal?.aborted) return
    const decoder = new TextDecoder()
    let eventName = ''
    let dataLines: string[] = []
    let pendingLine = ''
    let dataSize = 0
    let skipLeadingLf = false
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let cancellation: Promise<void> | undefined
    let ended = false

    function cancel() {
      cancellation ??= reader?.cancel().catch(() => {})
    }

    function acceptLine(line: string) {
      if (!line) {
        const data = dataLines.join('\n')
        const name = eventName
        eventName = ''
        dataLines = []
        dataSize = 0
        if (!data) return
        let payload: unknown
        try {
          payload = JSON.parse(data)
        } catch {
          return
        }
        if (!isRecord(payload)) return
        const type = name && name !== 'message' ? name : payload.type
        if (typeof type === 'string' && (payload.type === undefined || payload.type === type)) {
          if (!session.signal.aborted) onFrame(type, payload)
        }
        return
      }
      const separator = line.indexOf(':')
      const field = separator < 0 ? line : line.slice(0, separator)
      const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '')
      if (field === 'event') eventName = value
      if (field === 'data') {
        dataSize += value.length + 1
        if (dataSize > 1_048_576) throw new Error('Event stream frame exceeds its size limit')
        dataLines.push(value)
      }
    }

    function acceptChunk(chunk: string) {
      if (!chunk) return
      let from = skipLeadingLf && chunk.startsWith('\n') ? 1 : 0
      skipLeadingLf = chunk.endsWith('\r')
      for (const separator of chunk.matchAll(/\r\n|[\r\n]/g)) {
        if (separator.index < from) continue
        const line = pendingLine + chunk.slice(from, separator.index)
        if (line.length > 1_048_576) throw new Error('Event stream line exceeds its size limit')
        pendingLine = ''
        from = separator.index + separator[0].length
        acceptLine(line)
        if (signal?.aborted) return
      }
      pendingLine += chunk.slice(from)
      if (pendingLine.length > 1_048_576) throw new Error('Event stream line exceeds its size limit')
    }

    try {
      const headers = new Headers(init.headers)
      headers.set('accept', 'text/event-stream')
      const response = await request(path, { ...init, headers }, fetchImpl)
      reader = response.body?.getReader()
      if (signal?.aborted && !onAccepted) return
      if (!reader) throw new Error(missingStreamMessage)
      const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
      if (mime && mime !== 'text/event-stream') throw new Error('实时连接暂时中断，请重试')
      onAccepted?.()

      signal?.addEventListener('abort', cancel, { once: true })
      while (!signal?.aborted) {
        const { done, value } = await reader.read()
        if (signal?.aborted) break
        if (done) {
          ended = true
          acceptChunk(decoder.decode())
          break
        }
        acceptChunk(decoder.decode(value, { stream: true }))
      }
    } catch (error) {
      if (!signal?.aborted) throw error
    } finally {
      signal?.removeEventListener('abort', cancel)
      if (reader) {
        if (!ended) cancel()
        await cancellation
        reader.releaseLock()
      }
    }
  }

  return { requestJson, postJson, streamSse }
}

export const jarvisTransport = createJarvisTransport()
