import { expect, it } from 'vitest'
import { workspaceFeaturePath, workspaceFeatures, type WorkspaceFeature } from './lib/navigation'
import JarvisChatPage from './pages/JarvisChatPage.vue'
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
    '/overview': () => import('./domains/overview/index.vue'),
    '/workspace': () => import('./domains/workspace/index.vue'),
    '/tasks': () => import('./domains/tasks/index.vue'),
    '/sessions': () => import('./domains/sessions/index.vue'),
    '/devices': () => import('./domains/devices/index.vue'),
    '/models': () => import('./domains/models/index.vue'),
    '/plugins': () => import('./domains/plugins/index.vue'),
    '/settings': () => import('./domains/settings/index.vue'),
    '/personas': () => import('./pages/ShilohPersonasPage.vue'),
    '/manage/devices': () => import('./pages/ShilohDevicesPage.vue'),
    '/manage/tasks': () => import('./pages/TaskCenterPage.vue'),
    '/memory': () => import('./pages/ShilohMemoryPage.vue'),
    '/channels': () => import('./pages/ShilohChannelsPage.vue'),
    '/manage/models': () => import('./pages/ShilohModelsPage.vue'),
    '/manage/plugins': () => import('./pages/PluginsPage.vue')
  }
  for (const [path, component] of Object.entries(routes)) {
    await router.push(path)
    expect(router.currentRoute.value.path).toBe(path)
    expect(router.currentRoute.value.matched[0]?.components?.default).toBe(
      (await component()).default
    )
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
