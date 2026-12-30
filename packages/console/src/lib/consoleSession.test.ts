import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetSession } from './api'
import { consoleSession, type ConsoleIdentity } from './consoleSession'
import { consoleTransport } from './consoleTransport'
import { jarvisTransport } from './jarvisTransport'
import { consoleFetch } from './transportFetch'

const first: ConsoleIdentity = {
  tenantId: 'one', userId: 'alice', role: 'member', capabilities: [], sessionEpoch: 'a',
  policyRevision: 1, grantGeneration: 1,
}

afterEach(() => {
  resetSession()
  vi.unstubAllGlobals()
})

describe('console identity changes', () => {
  it.each([{ tenantId: 'two' }, { userId: 'bob' }, { sessionEpoch: 'b' }])(
    'separates cached responses when %o changes', async change => {
      resetSession(first)
      const previous = consoleSession()
      const load = vi.fn()
        .mockResolvedValueOnce(Response.json({ result: 'before' }))
        .mockResolvedValueOnce(Response.json({ result: 'after' }))
      vi.stubGlobal('fetch', load)
      const get = () => consoleTransport.query('/api/jarvis/goals', ['goals'])
      expect(await get()).toEqual({ result: 'before' })
      await get()
      expect(load).toHaveBeenCalledTimes(1)
      resetSession({ ...first, ...change })
      expect(previous.signal.aborted).toBe(true)
      expect(previous.key).not.toBe(consoleSession().key)
      expect(await get()).toEqual({ result: 'after' })
    },
  )

  it('rejects a late response even when a fetch implementation ignores cancellation', async () => {
    resetSession(first)
    let complete!: (response: Response) => void
    const request = consoleFetch('/api/notifications', {}, (_, init) => {
      expect(new Headers(init?.headers).get('x-shiloh-session')).toBe('a')
      return new Promise(resolve => { complete = resolve })
    })
    resetSession({ ...first, userId: 'bob', sessionEpoch: 'b' })
    complete(Response.json({ old: true }))
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('cancels a live stream immediately and ignores queued events on logout', async () => {
    resetSession(first)
    const cancelled = vi.fn()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: first\ndata: {}\n\nevent: second\ndata: {}\n\n'))
      },
      cancel: cancelled,
    })
    const onFrame = vi.fn(() => resetSession())
    await jarvisTransport.streamSse('/api/events', {}, onFrame, {
      fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    })
    expect(onFrame).toHaveBeenCalledOnce()
    expect(cancelled).toHaveBeenCalledOnce()
  })
})
