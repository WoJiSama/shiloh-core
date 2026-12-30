import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter, RouterLink } from 'vue-router'
import { NButton } from 'naive-ui'
import WorkspaceRobots from '../pages/WorkspaceRobots.vue'
import WorkspaceRobot from '../pages/WorkspaceRobot.vue'
import WorkspaceConnections from '../pages/WorkspaceConnections.vue'
import WorkspaceHub from '../pages/WorkspaceHub.vue'
import WorkspaceQqLogin from '../components/WorkspaceQqLogin.vue'
import StandalonePersonaConfig from '../components/StandalonePersonaConfig.vue'
import ConsoleFeaturePage from '../pages/ConsoleFeaturePage.vue'
import CapabilityGate from '../components/CapabilityGate.vue'
import { workspace } from './workspace'
import { consoleRestart } from './consoleRestart'
import { api } from './api'
import { parseWorkspace, robotLocation } from './workspaceModel'
const { warning, notice } = vi.hoisted(() => ({ warning: vi.fn(), notice: vi.fn() }))
vi.mock('./api', async () => ({
  api: vi.fn(),
  authState: (await vi.importActual<typeof import('vue')>('vue')).ref(null),
  imageUrl: (path: string) => path,
  clearToken: vi.fn()
}))
vi.mock('naive-ui', async () => ({
  ...(await vi.importActual<typeof import('naive-ui')>('naive-ui')),
  useDialog: () => ({ warning }),
  useMessage: () => ({ success: vi.fn(), error: vi.fn(), warning: notice })
}))
function scene(agentId = 'alice', accountId = '19001111', kind = 'group') {
  return {
    scopeKey: JSON.stringify([agentId, 'qq', 'global', accountId, kind, '33001111']),
    bindingToken: 'displayed-' + accountId,
    binding: {
      source: 'configured' as const,
      id: 'binding-' + accountId,
      revision: 'r1',
      agentId,
      personaId: 'shared',
      connectionId: accountId,
      target: {
        account: { platform: 'qq', namespace: 'global', id: accountId },
        kind,
        id: '33001111'
      }
    }
  }
}
function data() {
  const a = scene(),
    b = scene('bob', '19002222')
  return parseWorkspace({
    mode: 'standalone',
    version: 1,
    observedAt: 1,
    revision: 'workspace-r1',
    agents: [
      {
        id: 'alice',
        name: '希洛',
        personaId: 'shared',
        personaName: '同一模板',
        conversations: [a]
      },
      { id: 'bob', name: '阿白', personaId: 'shared', personaName: '同一模板', conversations: [b] }
    ],
    connections: [a, b].map((row) => ({
      id: row.binding.connectionId,
      account: row.binding.target.account,
      state: 'unknown',
      conversationCount: 1,
      capabilities: []
    })),
    capabilities: [
      'group-admin.read',
      'group-admin.write'
    ].map((operation) => ({
      operation,
      scope: 'conversation',
      effect: operation.includes('read') ? 'read' : 'write',
      status: 'available',
      reason: '',
      authorizedScopes: [a.scopeKey, b.scopeKey]
    })),
    cognition: { status: 'planned' },
    configState: {
      processEpoch: 'p1',
      loadedRevision: 'r1',
      storedRevision: 'r1',
      requiresRestart: false,
      phase: 'active'
    }
  })
}
const wrappers: VueWrapper[] = []
function page(component: any, props = {}, plugins: any[] = []) {
  const wrapper = mount(component, {
    props,
    global: {
      plugins,
      stubs: { RouterLink: plugins.length ? false : { template: '<a><slot /></a>' } }
    }
  })
  wrappers.push(wrapper)
  return wrapper
}

function offlineQqLogin(canRefresh = true) {
  const snapshot = data()
  const selected = snapshot.connections[0]
  selected.state = 'disconnected'
  selected.capabilities.push('qq.login')
  for (const operation of ['qq-login.read', 'qq-login.refresh']) {
    if (!canRefresh && operation === 'qq-login.refresh') continue
    snapshot.capabilities.push({ operation, scope: 'global', effect: operation.endsWith('read') ? 'read' : 'write',
      status: 'available', reason: '' })
  }
  workspace.data.value = snapshot
  const path = `/api/connections/${selected.id}/qq-login/${selected.account.id}`
  return { snapshot, selected, path }
}

async function openQqLogin(connection: ReturnType<typeof offlineQqLogin>['selected']) {
  const wrapper = mount(WorkspaceQqLogin, { props: { connection }, attachTo: document.body,
    global: { stubs: { teleport: true } } })
  wrappers.push(wrapper)
  await wrapper.get('button').trigger('click')
  await flushPromises()
  return wrapper
}

it('keeps a pending phone confirmation until the user requests a new QR code and allows retry', async () => {
  const { selected, path } = offlineQqLogin()
  const pending = { accountId: selected.account.id, state: 'awaiting-confirmation' }
  const replacement = { accountId: selected.account.id, state: 'awaiting-scan',
    qrImage: 'data:image/png;base64,bmV3', remainingMs: 100_000 }
  vi.mocked(api).mockResolvedValueOnce(pending).mockResolvedValueOnce(pending)
    .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(replacement)
  vi.useFakeTimers()
  const wrapper = await openQqLogin(selected)
  await vi.advanceTimersByTimeAsync(3000)
  await flushPromises()
  expect(wrapper.text()).toContain('已扫码，请在手机 QQ 上确认。')
  expect(vi.mocked(api).mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['GET', 'GET'])
  const rescan = () => wrapper.findAll('button').find(button => button.text() === '重新扫码')!
  await rescan().trigger('click')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('稍后重试')
  await rescan().trigger('click')
  await flushPromises()
  expect(api).toHaveBeenLastCalledWith(path, expect.objectContaining({ method: 'POST', body: '{"rescan":true}' }))
  expect(wrapper.get('img[alt="QQ 登录二维码"]').attributes('src')).toBe(replacement.qrImage)
  expect(wrapper.text()).toContain('刷新二维码')
  expect(wrapper.text()).not.toContain('重新扫码')
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
})

it('keeps pending QQ sign-in read-only without refresh permission', async () => {
  const { selected } = offlineQqLogin(false)
  vi.mocked(api).mockResolvedValue({ accountId: selected.account.id, state: 'awaiting-confirmation' })
  const wrapper = await openQqLogin(selected)
  expect(wrapper.text()).toContain('已扫码，请在手机 QQ 上确认。')
  expect(wrapper.text()).not.toContain('重新扫码')
  expect(api).toHaveBeenCalledTimes(1)
})

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })))
  workspace.reset()
  workspace.mode.value = 'standalone'
  workspace.data.value = data()
  Object.assign(consoleRestart.state, {
    standalone: true,
    phase: 'active',
    processEpoch: 'p1',
    committedRevision: '',
    generation: 0,
    reloadGeneration: 0
  })
  warning.mockReset()
  notice.mockReset()
  vi.mocked(api).mockReset()
})
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  workspace.reset()
  Object.assign(consoleRestart.state, { standalone: false, phase: 'active' })
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})
describe('robot workspace components', () => {
  it('searches connections by conversation name and retains the full selector for equal group IDs', async () => {
    const snapshot = data()
    const first = snapshot.agents[0]!.conversations[0]!
    const second = snapshot.agents[1]!.conversations[0]!
    first.name = '周末桌游'
    second.name = '晚间读书'
    snapshot.connections[0]!.name = '希洛 QQ'
    workspace.data.value = parseWorkspace(snapshot)
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/connections', component: { template: '<div />' } },
        { path: '/group-admin', component: { template: '<div />' } },
        { path: '/robots/:id/:tab', component: { template: '<div />' } }
      ]
    })
    await router.push('/connections')
    const wrapper = page(WorkspaceConnections, {}, [router])
    expect(wrapper.text()).toContain('希洛 QQ')
    expect(wrapper.text()).toContain('19001111')
    expect(wrapper.text()).toContain('晚间读书（群聊 33001111）')
    await wrapper.get('input[aria-label="搜索连接或会话"]').setValue(' 周末桌游 ')
    const rows = wrapper.findAll('.workspace-list-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.text()).toContain('周末桌游（群聊 33001111）')
    const link = new URL(rows[0]!.get('a').attributes('href')!, 'http://console')
    expect(link.pathname).toBe('/robots/alice/conversations')
    expect(link.searchParams.get('scopeKey')).toBe(first.scopeKey)
    expect(link.searchParams.get('bindingToken')).toBe(first.bindingToken)
  })
  it('renders separate people sharing one template without inventing online or activity state', () => {
    const wrapper = page(WorkspaceRobots)
    expect(wrapper.findAll('.robot-card')).toHaveLength(2)
    expect(wrapper.text()).toContain('希洛')
    expect(wrapper.text()).toContain('阿白')
    expect(wrapper.text()).toContain('状态未知')
    expect(wrapper.text()).not.toContain('在线')
    expect(api).not.toHaveBeenCalled()
  })
  it('distinguishes same-name people across robot cards and detail view', async () => {
    vi.stubGlobal('fetch', undefined)
    const snapshot = data()
    snapshot.agents.forEach((agent) => (agent.name = '本地联调角色'))
    snapshot.connections.forEach((connection) => (connection.name = '同名连接'))
    workspace.data.value = snapshot
    const labels = ['本地联调角色（本人标识 · alice）', '本地联调角色（本人标识 · bob）']
    const cards = page(WorkspaceRobots)
    expect(cards.findAll('h2').map((heading) => heading.text())).toEqual(labels)
    cards.unmount()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/robots/:id/:tab', component: { template: '<div />' } },
        { path: '/:pathMatch(.*)*', component: { template: '<div />' } }
      ]
    })
    await router.push('/robots/alice/home')
    await router.isReady()
    const detail = page(WorkspaceRobot, {}, [router])
    expect(detail.find('h1').text()).toBe(labels[0])
  })
  it('keeps opened editors mounted and inert after retirement so drafts survive', async () => {
    const wrapper = page(CapabilityGate, { operation: 'group-admin.read' })
    expect(wrapper.find('div[inert]').exists()).toBe(false)
    consoleRestart.state.phase = 'uncertain'
    await flushPromises()
    expect(wrapper.text()).not.toContain('当前执行已暂停')
    expect(wrapper.find('div[inert]').exists()).toBe(true)
  })
  it('rejects a stale deep link without selecting another account that shares the same group', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/robots/:id/:tab', component: WorkspaceRobot },
        { path: '/memory', component: { template: '<div />' } },
        { path: '/robots', component: { template: '<div />' } }
      ]
    })
    await router.push({
      path: '/robots/alice/self',
      query: { scopeKey: scene().scopeKey, bindingToken: 'old' }
    })
    await router.isReady()
    const wrapper = page(WorkspaceRobot, {}, [router])
    await flushPromises()
    expect(wrapper.text()).toContain('会话链接已失效')
    expect(api).not.toHaveBeenCalled()
    const location = robotLocation(workspace.data.value!.agents[0]!, 'self', scene())
    await router.push(location)
    await flushPromises()
    expect(wrapper.get('section[aria-label="绑定会话"]').text()).toContain('33001111')
    const tabs = wrapper.findAllComponents(RouterLink).filter((link) => link.text() === '行动')
    expect((tabs[0]?.props('to') as { query: { bindingToken: string } }).query.bindingToken).toBe(
      scene().bindingToken
    )
  })
  it('shows the interest update, source and unconfirmed share in the actions tab', async () => {
    workspace.data.value!.capabilities.push({
      operation: 'self-profile.read', scope: 'global', effect: 'read', status: 'available', reason: ''
    })
    const source = 'https://github.com/example/game', url = source + '/releases/tag/v2'
    const at = Date.UTC(2026, 10, 21, 10)
    vi.mocked(api).mockResolvedValue({ profiles: [], work: { goals: [], tools: [], followEnabled: true,
      lastWorkAt: at, nextWorkAt: at + 90 * 60_000, lastChoice: '休息',
      follows: [{ id: 'f1', title: '游戏版本', url: source, state: 'active', nextAt: at + 3600_000,
        lastCheckedAt: at, failures: 0, latest: { text: '新版本修复了存档。', url, at } }],
      actions: [{ id: 'a1', kind: 'follow-share', state: 'unknown', at, followId: 'f1' }]
    } })
    const router = createRouter({ history: createMemoryHistory(), routes: [
      { path: '/robots/:id/:tab', component: WorkspaceRobot },
      { path: '/robots', component: { template: '<div />' } }
    ] })
    await router.push('/robots/alice/actions')
    const wrapper = page(WorkspaceRobot, {}, [router])
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/self-profile/alice', expect.anything())
    expect(wrapper.text()).toContain('兴趣跟进')
    expect(wrapper.text()).toContain('上次自主醒来')
    expect(wrapper.text()).toContain('选择了「休息」')
    expect(wrapper.text()).toContain('下次自主醒来')
    expect(wrapper.text()).toContain('新版本修复了存档。')
    expect(wrapper.get(`a[href="${url}"]`).text()).toBe('查看原公告')
    expect(wrapper.text()).toContain('分享兴趣更新 · 待核实')
  })
  it('returns from shared resources to the same robot and rejects stale or foreign selectors', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }]
    })
    const location = robotLocation(workspace.data.value!.agents[0]!, 'boundaries', scene())
    await router.push({
      path: '/persona',
      query: { agentId: 'alice', returnTab: 'boundaries', ...location.query }
    })
    await router.isReady()
    const wrapper = page(ConsoleFeaturePage, { feature: 'persona' }, [router])
    expect(wrapper.findComponent(RouterLink).props('to')).toEqual(location)
    expect(wrapper.findComponent(RouterLink).text()).toContain('返回机器人')
    await router.push({
      path: '/persona',
      query: {
        agentId: 'alice',
        returnTab: 'boundaries',
        ...robotLocation(workspace.data.value!.agents[1]!, 'home', scene('bob', '19002222')).query
      }
    })
    await flushPromises()
    expect(wrapper.findComponent(RouterLink).props('to')).toEqual({
      path: '/robots/alice/boundaries',
      query: {}
    })
    await router.push({
      path: '/persona',
      query: { agentId: 'missing', returnTab: 'https://example.test' }
    })
    await flushPromises()
    expect((wrapper.findComponent(RouterLink).props('to') as { path: string }).path).toBe(
      '/personas'
    )
  })
  it('opens the linked robot persona instead of the first template in the library', () => {
    const wrapper = shallowMount(StandalonePersonaConfig, {
      props: {
        initial: {
          mode: 'standalone',
          processEpoch: 'p1',
          configRevision: 'r1',
          revision: 'library-r1',
          personas: [
            { id: 'other', name: '其他模板' },
            { id: 'shared', name: '当前机器人的模板' }
          ],
          defaultPersona: {}
        },
        initialPersonaId: 'shared'
      },
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } }
    })
    wrappers.push(wrapper)
    expect(wrapper.find('.template-editor h2').text()).toBe('当前机器人的模板')
  })
  it('links dice and games to channels and preserves their compatibility overview', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }]
    })
    await router.push('/commands')
    const dice = page(ConsoleFeaturePage, { feature: 'commands' }, [router])
    expect(dice.get('.feature-breadcrumb a').attributes('href')).toBe('/channels')
    expect(dice.get('.feature-breadcrumb a').text()).toContain('返回渠道与群聊')

    await router.push('/games')
    const games = page(ConsoleFeaturePage, { feature: 'games' }, [router])
    expect(games.get('.feature-breadcrumb a').attributes('href')).toBe('/channels')
    await games.get('.feature-breadcrumb a').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/channels')

    const hub = page(WorkspaceHub, { section: 'features' }, [router])
    expect(hub.findAll('a.resource-card').map((link) => ({
      name: link.get('h2').text(),
      path: link.attributes('href')
    }))).toEqual([
      { name: '骰子', path: '/commands' },
      { name: '游戏', path: '/games' }
    ])
  })
  it('keeps the robot list and active system features', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }]
    })
    await router.push('/system')
    const hub = page(WorkspaceHub, { section: 'system' }, [router])
    expect(hub.findAll('a.resource-card').map((link) => link.attributes('href'))).toEqual([
      '/feature-switches', '/risk'
    ])
    expect(hub.get('a[href="/robots"]').text()).toContain('机器人列表')
    expect(hub.find('details.legacy-modules').exists()).toBe(false)
  })
})
