import { createRouter, createWebHashHistory } from 'vue-router'
import { confirmLeave } from './composables/useUnsavedGuard'

const HASH_POLL_INTERVAL_MS = 50
const HASH_POLL_TIMEOUT_MS = 500
const HASH_HIGHLIGHT_MS = 1800
const highlightTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>()

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

export function highlightHashTarget(element: HTMLElement): void {
  const previous = highlightTimers.get(element)
  if (previous) clearTimeout(previous)
  element.classList.remove('hash-target-highlight')
  // Force reflow so repeated navigation to the same anchor replays the highlight animation.
  void element.offsetWidth
  element.classList.add('hash-target-highlight')
  const timer = setTimeout(() => {
    element.classList.remove('hash-target-highlight')
    highlightTimers.delete(element)
  }, HASH_HIGHLIGHT_MS)
  highlightTimers.set(element, timer)
}

function scrollToElement(element: HTMLElement): void {
  const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth'
  if (typeof element.scrollIntoView === 'function') {
    element.scrollIntoView({ behavior, block: 'start' })
  }
  highlightHashTarget(element)
}

export function scrollToHashOrTop(hash: string): Promise<false | { top: number }> {
  if (!hash || hash === '#') return Promise.resolve({ top: 0 })
  let id = hash.slice(1)
  try {
    id = decodeURIComponent(id)
  } catch {
    // Keep raw fragment when percent-encoding is malformed.
  }
  if (!id || typeof document === 'undefined') return Promise.resolve({ top: 0 })
  const existing = document.getElementById(id)
  if (existing) {
    scrollToElement(existing)
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const check = () => {
      const target = document.getElementById(id)
      if (target) {
        scrollToElement(target)
        resolve(false)
        return
      }
      if (Date.now() - startedAt >= HASH_POLL_TIMEOUT_MS) {
        resolve({ top: 0 })
        return
      }
      setTimeout(check, HASH_POLL_INTERVAL_MS)
    }
    setTimeout(check, HASH_POLL_INTERVAL_MS)
  })
}

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/overview', component: () => import('./domains/overview/index.vue') },
    { path: '/projects', component: () => import('./domains/workspace/ProjectsPage.vue') },
    { path: '/workspace', component: () => import('./domains/workspace/index.vue') },
    { path: '/tasks', component: () => import('./domains/tasks/index.vue') },
    { path: '/sessions', component: () => import('./domains/sessions/index.vue') },
    { path: '/devices', component: () => import('./domains/devices/index.vue') },
    { path: '/models', component: () => import('./domains/models/index.vue') },
    { path: '/plugins', component: () => import('./domains/plugins/index.vue') },
    { path: '/members', component: () => import('./components/MemberManagement.vue') },
    { path: '/settings', component: () => import('./domains/settings/index.vue') },
    { path: '/', component: () => import('./pages/ConsoleHome.vue') },
    { path: '/robots', component: () => import('./pages/WorkspaceRobots.vue') },
    { path: '/robots/:id/:tab?', component: () => import('./pages/WorkspaceRobot.vue') },
    { path: '/connections/:id?', component: () => import('./pages/WorkspaceConnections.vue') },
    ...(['features', 'resources', 'runtime', 'system'] as const).map((section) => ({
      path: '/' + section,
      component: () => import('./pages/WorkspaceHub.vue'),
      props: { section }
    })),
    {
      path: '/workspace/chat',
      component: () => import('./pages/JarvisChatPage.vue'),
      meta: { flush: true }
    },
    { path: '/personas', component: () => import('./pages/ShilohPersonasPage.vue') },
    { path: '/devices/access', component: () => import('./pages/ShilohDevicesPage.vue') },
    { path: '/tasks/automation', component: () => import('./pages/TaskCenterPage.vue') },
    { path: '/memory', component: () => import('./pages/ShilohMemoryPage.vue') },
    { path: '/channels', component: () => import('./pages/ShilohChannelsPage.vue') },
    { path: '/models/providers', component: () => import('./pages/ShilohModelsPage.vue') },
    { path: '/plugins/extensions', component: () => import('./pages/PluginsPage.vue') },
    {
      path: '/groups',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'groups' }
    },
    {
      path: '/group-admin',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'group-admin' }
    },
    {
      path: '/persona',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'persona' }
    },
    {
      path: '/conversation',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'conversation' }
    },
    {
      path: '/ai',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'ai' }
    },
    {
      path: '/pipeline',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'pipeline' }
    },
    {
      path: '/risk',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'risk' }
    },
    {
      path: '/games',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'games' }
    },
    {
      path: '/draw',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'draw' }
    },
    {
      path: '/observe',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'observe' }
    },
    {
      path: '/invocations',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'invocations' }
    },
    {
      path: '/tokens',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'tokens' }
    },
    {
      path: '/observe/details',
      component: () => import('./pages/EmbeddedPage.vue'),
      props: { kind: 'observe' }
    },
    {
      path: '/commands',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'commands' }
    },
    {
      path: '/feature-switches',
      component: () => import('./pages/ConsoleFeaturePage.vue'),
      props: { feature: 'feature-switches' }
    },
    { path: '/qzone', redirect: '/' },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ],
  scrollBehavior: (to, _from, savedPosition) => {
    if (to.hash) return scrollToHashOrTop(to.hash)
    if (savedPosition) return savedPosition
    return { top: 0 }
  }
})
router.beforeEach((to, from) => to.fullPath === from.fullPath || confirmLeave())
