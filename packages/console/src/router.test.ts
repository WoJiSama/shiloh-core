import { afterEach, expect, it, vi } from 'vitest'
import { workspaceFeaturePath, workspaceFeatures, type WorkspaceFeature } from './lib/navigation'
import JarvisChatPage from './pages/JarvisChatPage.vue'
import OverviewDomain from './domains/overview/index.vue'
import WorkspaceDomain from './domains/workspace/index.vue'
import TasksDomain from './domains/tasks/index.vue'
import SessionsDomain from './domains/sessions/index.vue'
import DevicesDomain from './domains/devices/index.vue'
import ModelsDomain from './domains/models/index.vue'
import PluginsDomain from './domains/plugins/index.vue'
import SettingsDomain from './domains/settings/index.vue'
import ShilohPersonasPage from './pages/ShilohPersonasPage.vue'
import ShilohDevicesPage from './pages/ShilohDevicesPage.vue'
import TaskCenterPage from './pages/TaskCenterPage.vue'
import ShilohMemoryPage from './pages/ShilohMemoryPage.vue'
import ShilohChannelsPage from './pages/ShilohChannelsPage.vue'
import ShilohModelsPage from './pages/ShilohModelsPage.vue'
import PluginsPage from './pages/PluginsPage.vue'
import { router, scrollToHashOrTop } from './router'

afterEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
})

it('opens a full conversation and retains its session deep link', async () => {
  await router.push('/workspace/chat?session=default')
  expect(window.location.hash).toBe('#/workspace/chat?session=default')
  expect(router.currentRoute.value.matched[0]?.components?.default).toBe(JarvisChatPage)
  expect(router.currentRoute.value.meta.flush).toBe(true)
})

it('registers each first-class domain page with the standard workspace layout', async () => {
  const routes = {
    '/overview': OverviewDomain,
    '/workspace': WorkspaceDomain,
    '/tasks': TasksDomain,
    '/sessions': SessionsDomain,
    '/devices': DevicesDomain,
    '/models': ModelsDomain,
    '/plugins': PluginsDomain,
    '/settings': SettingsDomain,
    '/personas': ShilohPersonasPage,
    '/devices/access': ShilohDevicesPage,
    '/tasks/automation': TaskCenterPage,
    '/memory': ShilohMemoryPage,
    '/channels': ShilohChannelsPage,
    '/models/providers': ShilohModelsPage,
    '/plugins/extensions': PluginsPage
  }
  for (const [path, component] of Object.entries(routes)) {
    await router.push(path)
    expect(router.currentRoute.value.path).toBe(path)
    expect(router.currentRoute.value.matched[0]?.components?.default).toBe(component)
    expect(router.currentRoute.value.meta.flush).toBeUndefined()
  }
})

it('retains compatibility routes for secondary pages and all standalone features', () => {
  const paths = [
    '/robots',
    '/robots/alice',
    '/robots/alice/actions',
    '/connections',
    '/connections/qq',
    '/features',
    '/resources',
    '/runtime',
    '/system',
    '/groups',
    '/observe/details',
    ...(Object.keys(workspaceFeatures) as WorkspaceFeature[]).map(workspaceFeaturePath)
  ]
  for (const path of paths) {
    const [record] = router.resolve(path).matched
    expect(record?.components?.default, path).toBeDefined()
    expect(record?.redirect, path).toBeUndefined()
  }
})

it.each(['/simulation', '/life', '/person-profiles', '/trusteeship', '/style', '/semantic'])(
  'routes retired URL %s through the standard fallback',
  async (path) => {
    expect(router.getRoutes().some((route) => route.path === path)).toBe(false)
    await router.push(path)
    expect(router.currentRoute.value.path).toBe('/')
  }
)

it('scrolls to an existing hash anchor and applies a temporary highlight class', async () => {
  vi.useFakeTimers()
  const section = document.createElement('section')
  section.id = 'transport-security'
  const scrollIntoView = vi.fn()
  section.scrollIntoView = scrollIntoView
  document.body.appendChild(section)

  const result = await scrollToHashOrTop('#transport-security')
  expect(result).toBe(false)
  expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth', block: 'start' })
  expect(section.classList.contains('hash-target-highlight')).toBe(true)

  vi.advanceTimersByTime(1800)
  expect(section.classList.contains('hash-target-highlight')).toBe(false)
})

it('waits briefly for async hash anchor elements before scrolling', async () => {
  vi.useFakeTimers()
  const pending = scrollToHashOrTop('#desktop-companion')
  vi.advanceTimersByTime(150)

  const section = document.createElement('section')
  section.id = 'desktop-companion'
  const scrollIntoView = vi.fn()
  section.scrollIntoView = scrollIntoView
  document.body.appendChild(section)

  vi.advanceTimersByTime(50)
  await expect(pending).resolves.toBe(false)
  expect(scrollIntoView).toHaveBeenCalledOnce()
  expect(section.classList.contains('hash-target-highlight')).toBe(true)
})

it('falls back to scrolling to top when a hash target never renders', async () => {
  vi.useFakeTimers()
  const pending = scrollToHashOrTop('#missing-anchor')
  vi.advanceTimersByTime(550)
  await expect(pending).resolves.toEqual({ top: 0 })
})

it('returns top 0 synchronously when route has no hash', () => {
  type ScrollTo = Parameters<NonNullable<typeof router.options.scrollBehavior>>[0]
  type ScrollFrom = Parameters<NonNullable<typeof router.options.scrollBehavior>>[1]
  const result = router.options.scrollBehavior?.(
    { ...router.resolve('/overview'), name: undefined } as unknown as ScrollTo,
    { ...router.resolve('/'), name: undefined } as unknown as ScrollFrom,
    null
  )
  expect(result).toEqual({ top: 0 })
})
