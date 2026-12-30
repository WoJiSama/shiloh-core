import { createRouter, createWebHashHistory } from 'vue-router'
import { confirmLeave } from './composables/useUnsavedGuard'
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
    { path: '/overview/storage', component: () => import('./pages/WorkspaceOverview.vue') },
    { path: '/', component: () => import('./pages/ConsoleHome.vue') },
    { path: '/robots', component: () => import('./pages/WorkspaceRobots.vue') },
    { path: '/robots/:id/:tab?', component: () => import('./pages/WorkspaceRobot.vue') },
    { path: '/connections/:id?', component: () => import('./pages/WorkspaceConnections.vue') },
    { path: '/project-knowledge', component: () => import('./pages/ProjectKnowledge.vue') },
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
      path: '/robots/accounts/:qq(\\d{4,12})',
      component: () => import('./pages/LegacyBotRoute.vue'),
      props: true
    },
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
  scrollBehavior: () => ({ top: 0 })
})
router.beforeEach((to, from) => to.fullPath === from.fullPath || confirmLeave())
