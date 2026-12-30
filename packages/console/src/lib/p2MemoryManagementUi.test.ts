import { flushPromises, mount } from '@vue/test-utils'
import { NMessageProvider, NSelect } from 'naive-ui'
import { afterEach, expect, test, vi } from 'vitest'
import { h } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import ShilohMemoryPage from '../pages/ShilohMemoryPage.vue'

const pathname = '/api/jarvis/memories'
const entry = {
  id: 'memory-1', kind: 'self_note', scopeKind: 'owner', scopeId: 'work:analyst:ws-first', scopeKey: 'scope',
  trustDomain: 'owner', content: 'A reviewed memory', tags: [], importance: 0.5, updatedAt: Date.now(),
  hasEmbedding: false, portable: false, version: 2, status: 'archived'
}

function respond(memories: unknown[] = []) {
  return Response.json({ memories, total: 75, limit: 50, offset: 0, embeddingConfigured: true,
    health: { active: 75, missingEmbeddings: 2, peakScopeEntries: 60, softQuota: 500, canBackfill: true } })
}

afterEach(() => vi.unstubAllGlobals())

test('memory permalink opens archived content and restores the reviewed version', async () => {
  const fetcher = vi.fn<typeof fetch>(async (request) => {
    const url = new URL(String(request), 'http://localhost')
    return url.pathname === pathname ? respond([entry]) : Response.json({ memory: { ...entry, status: 'active' } })
  })
  vi.stubGlobal('fetch', fetcher)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/memory', component: ShilohMemoryPage }] })
  await router.push('/memory?id=memory-1')
  const wrapper = mount(NMessageProvider, {
    slots: { default: () => h(ShilohMemoryPage) }, global: { plugins: [router], stubs: { teleport: true } }
  })
  try {
    await flushPromises()
    expect(fetcher.mock.calls[0]?.[0]).toBe(`${pathname}?id=memory-1`)
    expect(wrapper.get('article').attributes('aria-current')).toBe('true')
    await wrapper.findAll('button').find(button => button.text() === '恢复')?.trigger('click')
    await flushPromises()
    const restore = fetcher.mock.calls.find(([url]) => String(url).endsWith('/memory-1/status'))
    expect(restore?.[1]?.method).toBe('PATCH')
    expect(JSON.parse(String(restore?.[1]?.body))).toEqual({ status: 'active', expectedVersion: 2 })
  } finally {
    wrapper.unmount()
  }
})

test('workspace sessions filter recall, paginate and require explicit vector backfill confirmation', async () => {
  const fetcher = vi.fn<typeof fetch>(async (request) => {
    const url = new URL(String(request), 'http://localhost')
    if (url.pathname === '/api/jarvis/sessions') return Response.json({ sessions: [{ sessionId: 'web-a', title: 'Web A' }] })
    if (url.pathname === '/api/workspace-sessions') return Response.json({
      roles: [{ personaId: 'analyst', name: 'Analyst' }],
      sessions: [{ sessionId: 'ws-first', personaId: 'analyst', title: 'Research' }]
    })
    if (url.pathname.endsWith('/backfill')) return Response.json({ attempted: 2, embedded: 2 })
    return respond()
  })
  vi.stubGlobal('fetch', fetcher)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/memory', component: ShilohMemoryPage }] })
  await router.push('/memory')
  const wrapper = mount(NMessageProvider, {
    slots: { default: () => h(ShilohMemoryPage) }, global: { plugins: [router], stubs: { teleport: true } }
  })
  try {
    await flushPromises()
    expect(wrapper.get('meter').attributes('value')).toBe('60')
    expect(wrapper.get('meter').attributes('max')).toBe('500')
    const selector = wrapper.findAllComponents(NSelect).find(select => select.attributes('aria-label') === 'Web 会话')
    expect(selector).toBeTruthy()
    selector?.vm.$emit('update:show', true)
    await flushPromises()
    expect(selector?.props('options')).toContainEqual({ value: 'ws-first', label: 'Analyst · Research' })
    selector?.vm.$emit('update:value', 'ws-first')
    await flushPromises()
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe(`${pathname}?trustDomain=owner&sessionId=ws-first`)
    await wrapper.findAll('button').find(button => button.text() === '下一页')?.trigger('click')
    await flushPromises()
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe(`${pathname}?trustDomain=owner&offset=50&sessionId=ws-first`)
    await wrapper.findAll('button').find(button => button.text() === '补齐向量')?.trigger('click')
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/backfill'))).toBe(false)
    await wrapper.findAll('button').find(button => button.text() === '确认补齐')?.trigger('click')
    await flushPromises()
    const backfill = fetcher.mock.calls.find(([url]) => String(url).endsWith('/backfill'))
    expect(backfill?.[1]?.method).toBe('POST')
    expect(JSON.parse(String(backfill?.[1]?.body))).toEqual({ confirmed: true, sessionId: 'ws-first' })
  } finally {
    wrapper.unmount()
  }
})
