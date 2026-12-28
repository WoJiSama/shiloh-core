import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { QuotaRing, RawContent, translate, translatePublicMessage, useUiPreferences } from '../shared-ui'
import { ConsoleQueryCache } from './consoleQueries'
import { consoleTransport } from './consoleTransport'

describe('shared UI', () => {
  it('switches language and theme and renders unknown quota accessibly', async () => {
    const preferences = useUiPreferences()
    preferences.setLocale('en-US')
    preferences.setTheme('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.lang).toBe('en-US')
    expect(translate('zh-CN', 'public.status', { status: 503 })).toBe('请求失败（503）')
    expect(translatePublicMessage('en-US', { code: 'toString' })).toBe('Unable to complete the request')
    const ring = mount(QuotaRing, { props: { value: null, label: 'API' } })
    expect(ring.attributes('aria-label')).toBe('API: Unknown')
    expect(ring.find('circle').attributes('stroke-dasharray')).toBe('4 3')
    await ring.setProps({ value: 125 })
    expect(ring.attributes('aria-label')).toBe('API: 100%')
    expect(mount(RawContent, { props: { text: '<img />' } }).find('img').exists()).toBe(false)
    preferences.setLocale('zh-CN')
    preferences.setTheme('light')
  })
})

describe('console query cache', () => {
  it('coalesces concurrent reads and prevents an invalidated response from repopulating the cache', async () => {
    const cache = new ConsoleQueryCache()
    let finish!: (value: number) => void
    const load = vi.fn(() => new Promise<number>((resolve) => { finish = resolve }))
    const first = cache.get('query', ['tasks'], load)
    expect(cache.get('query', ['tasks'], load)).toBe(first)
    await Promise.resolve()
    const listener = vi.fn()
    cache.subscribe(listener)
    cache.invalidate(['tasks'])
    finish(1)
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    expect(listener).toHaveBeenCalledWith(['tasks'])
    await expect(cache.get('query', ['tasks'], async () => 2)).resolves.toBe(2)
    expect(load).toHaveBeenCalledOnce()
  })

  it('expires reads and evicts the least recently used entry', async () => {
    const cache = new ConsoleQueryCache(2, 10)
    const time = vi.spyOn(Date, 'now').mockReturnValue(100)
    const load = vi.fn(async () => 1)
    await cache.get('first', ['tasks'], load)
    await cache.get('second', ['devices'], load)
    await cache.get('first', ['tasks'], load)
    await cache.get('third', ['models'], load)
    await cache.get('second', ['devices'], load)
    expect(load).toHaveBeenCalledTimes(4)
    time.mockReturnValue(110)
    await cache.get('second', ['devices'], load)
    expect(load).toHaveBeenCalledTimes(5)
  })
})

it('preserves supplied SSE headers and dispatches delimited JSON events', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(
    'event: updated\r\ndata: {"scope":"models"}\r\n\r\n',
    { headers: { 'content-type': 'text/event-stream' } },
  ))
  const receive = vi.fn()
  await consoleTransport.stream('/api/events', { headers: { 'last-event-id': '3' } }, receive, { fetchImpl })
  const headers = new Headers(fetchImpl.mock.calls[0][1]?.headers)
  expect(headers.get('last-event-id')).toBe('3')
  expect(headers.get('accept')).toBe('text/event-stream')
  expect(receive).toHaveBeenCalledExactlyOnceWith('updated', { scope: 'models' })
})
