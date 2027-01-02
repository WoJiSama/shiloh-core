import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, expect, test } from 'vitest'
import { computed, effectScope, ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { useUiPreferences } from '../shared-ui'
import RecentVisits from './RecentVisits.vue'
import { recentVisitAllowed, useRecentVisits } from './recentVisits'

const paths = ['/overview', '/workspace', '/tasks', '/sessions', '/devices', '/models', '/settings', '/projects', '/plugins', '/robots/:id']
const Page = { template: '<main />' }
function routerFixture() {
  return createRouter({ history: createMemoryHistory(), routes: [...paths.map(path => ({ path, component: Page })),
    { path: '/redirect', redirect: '/overview' }] })
}
const scopes: ReturnType<typeof effectScope>[] = []
enableAutoUnmount(afterEach)
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop()
  useUiPreferences().setLocale('zh-CN')
})

async function fixture(initial = '/overview') {
  const router = routerFixture()
  await router.push(initial)
  const session = ref<string | undefined>('session-one')
  const operations = ref(new Set(['overview.read', 'workspace.sessions.read', 'tasks.list', 'business-tasks.list',
    'platform.inbox', 'nodes.list', 'platform.accounts.read', 'workspace.read', 'projects.read', 'plugins.list']))
  const access = computed(() => {
    const current = operations.value
    return (visit: Parameters<typeof recentVisitAllowed>[0]) => recentVisitAllowed(visit, operation => current.has(operation))
  })
  const scope = effectScope()
  scopes.push(scope)
  const recent = scope.run(() => useRecentVisits(router, session, access))!
  return { router, session, operations, recent }
}

test('remembers six distinct successful permitted destinations and discards private route data', async () => {
  const { router, recent } = await fixture('/overview?sensitive=alpha#notice')
  expect(recent.visits.value).toEqual(['/overview'])
  await router.push('/robots/private-identity')
  await router.push('/tasks?view=business&businessTaskId=private-task#sensitive-anchor')
  await router.push('/tasks?view=approvals&runId=private-run')
  for (const path of ['/workspace?sessionId=private-session', '/sessions', '/devices#private-device', '/models', '/settings']) {
    await router.push(path)
  }
  expect(recent.visits.value).toEqual(['/settings', '/models', '/devices', '/sessions', '/workspace', '/tasks'])
  await router.push('/tasks?view=business&businessTaskId=another-private-task')
  expect(recent.visits.value).toEqual(['business-tasks', '/settings', '/models', '/devices', '/sessions', '/workspace'])
  await router.push('/devices')
  expect(recent.visits.value).toEqual(['/devices', 'business-tasks', '/settings', '/models', '/sessions', '/workspace'])
  expect(JSON.stringify(recent.visits.value)).not.toContain('private')
})

test('keeps router guards, discards closed items, and purges visits when authority changes', async () => {
  const { router, session, operations, recent } = await fixture()
  const removeGuard = router.beforeEach(to => to.path !== '/models')
  await router.push('/models')
  expect(router.currentRoute.value.path).toBe('/overview')
  expect(recent.visits.value).toEqual(['/overview'])
  removeGuard()
  await router.push('/projects')
  await router.push('/tasks?view=business&businessTaskId=example')
  recent.close('business-tasks')
  expect(router.currentRoute.value.query.businessTaskId).toBe('example')
  expect(recent.visits.value).toEqual(['/projects', '/overview'])
  await router.push('/tasks?view=business&businessTaskId=another')
  expect(recent.visits.value).toEqual(['/projects', '/overview'])

  operations.value = new Set(['workspace.read', 'tasks.list'])
  await router.push('/projects')
  expect(recent.visits.value).toEqual(['/overview'])
  session.value = 'new-identity'
  expect(recent.visits.value).toEqual([])
  await router.push('/redirect')
  expect(recent.visits.value).toEqual(['/overview'])
  session.value = undefined
  await router.push('/settings')
  expect(recent.visits.value).toEqual([])
})

test('renders only fixed localized labels and sanitized links, with an independent close button', async () => {
  const { router, recent } = await fixture('/tasks?view=business&businessTaskId=private-task#private-hash')
  useUiPreferences().setLocale('en-US')
  const view = mount(RecentVisits, { props: { visits: recent.visits.value, current: recent.current() }, global: { plugins: [router] } })
  expect(view.get('nav').attributes('aria-label')).toBe('Recent visits')
  expect(view.get('a').attributes('href')).toBe('/tasks?view=business')
  expect(view.get('a').attributes('aria-current')).toBe('page')
  expect(view.text()).toBe('Business tasks')
  expect(view.get('button').attributes('aria-label')).toBe('Remove Business tasks from recent visits')
  await view.get('button').trigger('click')
  expect(view.emitted('close')).toEqual([['business-tasks']])
  expect(router.currentRoute.value.query.businessTaskId).toBe('private-task')
  useUiPreferences().setLocale('zh-CN')
  await view.vm.$nextTick()
  expect(view.get('nav').attributes('aria-label')).toBe('最近访问')
  expect(view.text()).toBe('业务任务')
})
