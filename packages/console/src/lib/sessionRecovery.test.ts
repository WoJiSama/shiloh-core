import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, expect, it, vi } from 'vitest'
import App from '../App.vue'
import { api, authState, resetSession, type AuthState } from './api'
import { consoleSession, sessionChangeKey } from './consoleSession'
import { consoleRestart } from './consoleRestart'
import { jarvisTransport } from './jarvisTransport'
import { jarvisChatStorage, jarvisChatUserKey } from './jarvisChatStorage'
import { jarvisChatWorkspace } from './jarvisChatState'
import { workspace } from './workspace'

const state = (epoch: string, userId = 'alice'): AuthState => ({
  hasUser: true, username: userId, tokenWorks: false, via: 'session',
  identity: { tenantId: 'tenant', userId, sessionEpoch: epoch, role: 'member', capabilities: [], policyRevision: 1, grantGeneration: 1 }
})
const loggedOut: AuthState = { hasUser: true, username: null, tokenWorks: false }
const view = (processEpoch: string) => Response.json({
  mode: 'standalone', version: 1, observedAt: 1, revision: 'r1', agents: [], connections: [], capabilities: [],
  cognition: { status: 'planned' },
  configState: { processEpoch, loadedRevision: 'r1', storedRevision: 'r1', requiresRestart: false, phase: 'active' }
})
let wrapper: VueWrapper | undefined
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  resetSession()
  authState.value = null
  workspace.reset()
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

function browserEntries() {
  return Array.from({ length: localStorage.length }, (_, index) => {
    const key = localStorage.key(index)!
    return [key, localStorage.getItem(key)]
  }).flat().join('\n')
}

async function start() {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workspace/chat', component: { template: '<div />' } }] })
  await router.push('/workspace/chat?session=private&projectId=project&panel=verification&keep=ok')
  let probe = async () => Response.json(state('old'))
  const fetcher = vi.fn(async (path: string, options: RequestInit) => {
    const headers = new Headers(options.headers)
    if (path === '/api/auth/state') {
      expect(headers.has('x-shiloh-session')).toBe(false)
      expect(headers.has('x-shiloh-ticket')).toBe(false)
      return probe()
    }
    if (path === '/api/workspace') return view(headers.get('x-shiloh-session')!)
    return Response.json({ error: 'unauthorized' }, { status: 401 })
  })
  vi.stubGlobal('fetch', fetcher)
  wrapper = mount(App, { global: { plugins: [router], stubs: { AppShell: true, AuthPage: true } } })
  await flushPromises()
  expect(consoleSession().epoch).toBe('old')
  expect(wrapper.find('app-shell-stub').exists()).toBe(true)
  const saved = jarvisChatStorage(jarvisChatUserKey(authState.value))
  saved.saveSelection('private')
  saved.saveTurn({ sessionId: 'private', clientTurnId: 'receipt', createdAt: Date.now() })
  expect(browserEntries()).toContain('private')
  expect(browserEntries()).toContain('receipt')
  fetcher.mockClear()
  return { router, saved, fetcher, respond: (next: typeof probe) => { probe = next } }
}

it('shares a single epoch probe across focus, API and Jarvis 401s and rebuilds once without replaying a write', async () => {
  const { router, saved, fetcher, respond } = await start()
  const old = consoleSession()
  let finish!: (value: Response) => void
  respond(() => new Promise(resolve => { finish = resolve }))
  const requests = Promise.allSettled([
    api('/api/notifications', { method: 'POST', body: '{}', headers: { 'x-shiloh-ticket': 'private' } }),
    jarvisTransport.requestJson('/api/jarvis/goals'),
    jarvisTransport.streamSse('/api/events', {}, vi.fn())
  ])
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(fetcher.mock.calls.filter(([path]) => path === '/api/auth/state')).toHaveLength(1)
  finish(Response.json(state('new')))
  await requests
  await flushPromises()
  expect(old.signal.aborted).toBe(true)
  expect(consoleSession().epoch).toBe('new')
  expect(authState.value?.identity?.sessionEpoch).toBe('new')
  expect(consoleRestart.state.processEpoch).toBe('new')
  expect(fetcher.mock.calls.map(([path]) => path).sort()).toEqual([
    '/api/auth/state', '/api/events', '/api/jarvis/goals', '/api/notifications', '/api/workspace'
  ])
  expect(saved.selection()).toBe('private')
  expect(saved.pendingTurns()).toHaveLength(1)
  expect(router.currentRoute.value.query.session).toBe('private')
})

it('can recheck after a temporary gateway failure and ignores an endpoint-only 401', async () => {
  const { respond, saved } = await start()
  for (const status of [502, 503, 200]) {
    respond(async () => Response.json(state('old'), { status }))
    await expect(api('/api/notifications')).rejects.toMatchObject({ status: 401 })
    expect(authState.value?.username).toBe('alice')
    expect(saved.selection()).toBe('private')
  }
  respond(async () => Response.json(state('new')))
  await expect(api('/api/notifications')).rejects.toMatchObject({ name: 'AbortError' })
  expect(consoleSession().epoch).toBe('new')
})

it.each([loggedOut, state('second', 'bob')])('clears private state after confirmation of $username', async next => {
  const { router, respond } = await start()
  respond(async () => Response.json(next))
  await Promise.allSettled([api('/api/notifications')])
  await flushPromises()
  expect(router.currentRoute.value.query).toEqual({ keep: 'ok' })
  expect(authState.value?.username).toBe(next.username)
  expect(browserEntries()).not.toContain('private')
  expect(browserEntries()).not.toContain('receipt')
})

it('clears the private route and partition when the state probe itself confirms expiry', async () => {
  const { router, respond } = await start()
  respond(async () => new Response(null, { status: 401 }))
  await Promise.allSettled([api('/api/notifications')])
  await flushPromises()
  expect(authState.value?.username).toBeNull()
  expect(router.currentRoute.value.query).toEqual({ keep: 'ok' })
  expect(browserEntries()).not.toContain('private')
  expect(browserEntries()).not.toContain('receipt')
})

it('aborts the old chat immediately on cross-tab login and keeps the storage decision until the probe completes', async () => {
  const { router, respond } = await start()
  const oldChat = jarvisChatWorkspace()
  let finish!: (value: Response) => void
  respond(() => new Promise(resolve => { finish = resolve }))
  window.dispatchEvent(new StorageEvent('storage', { key: sessionChangeKey }))
  expect(oldChat.signal.aborted).toBe(true)
  expect(authState.value).toBeNull()
  await flushPromises()
  expect(browserEntries()).toContain('receipt')
  finish(Response.json(state('second', 'bob')))
  await flushPromises()
  expect(authState.value?.username).toBe('bob')
  expect(router.currentRoute.value.query).toEqual({ keep: 'ok' })
  expect(browserEntries()).not.toContain('private')
  expect(browserEntries()).not.toContain('receipt')
})

it('keeps same-user history across restart but strips private queries when going back after a user switch', async () => {
  const { router, respond } = await start()
  await router.push('/workspace/chat?session=second&keep=ok')
  respond(async () => Response.json(state('renewed')))
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  router.back()
  await flushPromises()
  expect(router.currentRoute.value.query.session).toBe('private')
  router.forward()
  await flushPromises()
  expect(router.currentRoute.value.query.session).toBe('second')
  respond(async () => Response.json(state('another', 'bob')))
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(authState.value?.username).toBe('bob')
  router.back()
  await flushPromises()
  expect(router.currentRoute.value.query).toEqual({ keep: 'ok' })
})

it('a probe that ignores cancellation cannot restore an identity after explicit logout', async () => {
  const { router, respond } = await start()
  let finish!: (value: Response) => void
  respond(() => new Promise(resolve => { finish = resolve }))
  window.dispatchEvent(new Event('focus'))
  wrapper!.findComponent({ name: 'AppShell' }).vm.$emit('logout')
  finish(Response.json(state('late')))
  await flushPromises()
  expect(authState.value?.username).toBeNull()
  expect(consoleSession().epoch).toBe('')
  expect(router.currentRoute.value.query).toEqual({ keep: 'ok' })
})
