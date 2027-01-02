import { onScopeDispose, shallowRef, watch, type Ref } from 'vue'
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router'
import type { MessageKey } from '../shared-ui/i18n'

const destinations = {
  '/overview': { path: '/overview', label: 'workbench.summary', operations: ['overview.read', 'workspace.read'] },
  '/workspace': { path: '/workspace', label: 'nav.workspace', operations: ['jarvis.workspace.read', 'workspace.sessions.read'] },
  '/tasks': { path: '/tasks', label: 'nav.tasks', operations: ['tasks.list'] },
  'business-tasks': { path: '/tasks', query: { view: 'business' }, label: 'businessTasks.tab',
    operations: ['business-tasks.list', 'business-tasks.submit'] },
  '/sessions': { path: '/sessions', label: 'nav.sessions', operations: ['platform.inbox', 'tasks.list'] },
  '/devices': { path: '/devices', label: 'nav.devices', operations: ['nodes.list', 'enrollment.list'] },
  '/channels': { path: '/channels', label: 'workbench.channels', operations: ['workspace.read'] },
  '/projects': { path: '/projects', label: 'workbench.projects', operations: ['projects.read'] },
  '/models': { path: '/models', label: 'workbench.pool', operations: ['platform.accounts.read', 'account-pool.read'] },
  '/tokens': { path: '/tokens', label: 'workbench.usage', operations: ['tokens.summary'] },
  '/personas': { path: '/personas', label: 'workbench.roles', operations: ['jarvis.personas.read', 'jarvis.settings.read'] },
  '/memory': { path: '/memory', label: 'workbench.memory', operations: ['jarvis.memories.read'] },
  '/plugins': { path: '/plugins', label: 'nav.plugins', operations: ['plugins.list'] },
  '/observe': { path: '/observe', label: 'nav.observe', operations: ['observe.read'] },
  '/members': { path: '/members', label: 'nav.members', operations: ['platform.users.list', 'platform.roles.read', 'platform.clients.read'] },
  '/settings': { path: '/settings', label: 'nav.settings', operations: ['workspace.read', 'host.readiness'] },
} as const satisfies Record<string, {
  path: string; query?: { view: 'business' }; label: MessageKey; operations: readonly string[]
}>

export type RecentVisit = keyof typeof destinations
export const recentVisitDestination = (visit: RecentVisit) => destinations[visit]
type Access = (visit: RecentVisit) => boolean
export function recentVisitAllowed(visit: RecentVisit, available: (operation: string) => boolean) {
  return destinations[visit].operations.some(available)
}

type VisitRoute = Pick<RouteLocationNormalizedLoaded, 'path' | 'query' | 'matched'>
export function recentVisitFor(route: VisitRoute): RecentVisit | undefined {
  if (!route.matched.length) return undefined
  if (route.path === '/tasks' && route.query.view === 'business') return 'business-tasks'
  if (route.path.startsWith('/') && Object.hasOwn(destinations, route.path)) return route.path as RecentVisit
}

export function useRecentVisits(router: Router, session: Readonly<Ref<string | undefined>>, access: Readonly<Ref<Access>>) {
  const visits = shallowRef<RecentVisit[]>([])
  let observed: RecentVisit | undefined
  function remember(route: VisitRoute) {
    if (!session.value) return
    const visit = recentVisitFor(route)
    if (visit === observed) return
    observed = visit
    if (visit === undefined || !access.value(visit)) return
    visits.value = [visit, ...visits.value.filter(entry => entry !== visit)].slice(0, 6)
  }
  const clear = () => { observed = undefined; visits.value = [] }
  watch(session, clear, { flush: 'sync' })
  watch(access, allowed => { visits.value = visits.value.filter(allowed) }, { flush: 'sync' })
  const removeHook = router.afterEach((route, _from, failure) => { if (!failure) remember(route) })
  if (router.currentRoute.value.matched.length) remember(router.currentRoute.value)
  onScopeDispose(() => { removeHook(); clear() })
  return {
    visits,
    current: () => recentVisitFor(router.currentRoute.value),
    close: (visit: RecentVisit) => { visits.value = visits.value.filter(entry => entry !== visit) },
    clear,
  }
}
