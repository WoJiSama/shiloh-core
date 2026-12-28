import { expect, it } from 'vitest'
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
import { router } from './router'

it('opens the Shiloh chat page and redirects legacy Jarvis links', async () => {
  await router.push('/shiloh')
  expect(window.location.hash).toBe('#/shiloh')
  expect(router.currentRoute.value.matched[0]?.components?.default).toBe(JarvisChatPage)
  expect(router.currentRoute.value.meta.flush).toBe(true)

  await router.push('/jarvis?session=default')
  expect(window.location.hash).toBe('#/shiloh?session=default')
  expect(router.currentRoute.value).toMatchObject({
    path: '/shiloh',
    redirectedFrom: { path: '/jarvis' },
    meta: { flush: true }
  })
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
    '/manage/devices': ShilohDevicesPage,
    '/manage/tasks': TaskCenterPage,
    '/memory': ShilohMemoryPage,
    '/channels': ShilohChannelsPage,
    '/manage/models': ShilohModelsPage,
    '/manage/plugins': PluginsPage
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
    '/project-knowledge',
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
