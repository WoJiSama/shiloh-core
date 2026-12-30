import { consoleSession } from './consoleSession'
import { api } from './api'
import { consoleQueries } from './consoleQueries'
import { jarvisTransport } from './jarvisTransport'

export const consoleTransport = {
  request: api,
  query<T>(path: string, tags: readonly string[]): Promise<T> {
    return consoleQueries.get(JSON.stringify([consoleSession().key,path]), tags, (signal) => api<T>(path, { signal }))
  },
  async mutate<T>(path: string, options: RequestInit, invalidate: readonly string[]): Promise<T> {
    const result = await api<T>(path, options)
    consoleQueries.invalidate(invalidate)
    return result
  },
  stream: jarvisTransport.streamSse,
  watchInvalidations(
    path: string,
    init: RequestInit,
    tagsForEvent: (event: string, payload: Record<string, unknown>) => readonly string[],
    options?: Parameters<typeof jarvisTransport.streamSse>[3],
  ): Promise<void> {
    return jarvisTransport.streamSse(path, init, (event, payload) => {
      consoleQueries.invalidate(tagsForEvent(event, payload))
    }, options)
  },
}
