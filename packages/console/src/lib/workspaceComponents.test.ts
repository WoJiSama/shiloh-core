import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter, RouterLink } from 'vue-router'
import { NButton, NDrawer, NInput } from 'naive-ui'
import WorkspaceRobots from '../pages/WorkspaceRobots.vue'
import WorkspaceRobot from '../pages/WorkspaceRobot.vue'
import WorkspaceOverview from '../pages/WorkspaceOverview.vue'
import WorkspaceConnections from '../pages/WorkspaceConnections.vue'
import WorkspaceHub from '../pages/WorkspaceHub.vue'
import WorkspaceShell from '../components/WorkspaceShell.vue'
import WorkspaceQqLogin from '../components/WorkspaceQqLogin.vue'
import StandalonePersonaConfig from '../components/StandalonePersonaConfig.vue'
import ConsoleFeaturePage from '../pages/ConsoleFeaturePage.vue'
import EmbeddedPage from '../pages/EmbeddedPage.vue'
import CapabilityGate from '../components/CapabilityGate.vue'
import { workspace } from './workspace'
import { consoleRestart } from './consoleRestart'
import { api, authState, clearToken } from './api'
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

it('makes an offline QQ sign-in visible on the overview and updates when OneBot connects', async () => {
  vi.stubGlobal('fetch', undefined)
  const { snapshot, selected, path } = offlineQqLogin()
  let state = 'login-required'
  vi.mocked(api).mockImplementation(async (route, options) => {
    if (route === '/api/workspace') return { ...snapshot, connections: snapshot.connections.map(
      connection => connection === selected ? { ...connection, state: 'connected' } : connection) }
    if (route.startsWith('/api/jarvis/')) throw new Error('接口不可用')
    expect(route).toBe(path)
    if (options?.method === 'POST') state = 'awaiting-scan'
    return { accountId: selected.account.id, state, ...(state === 'awaiting-scan'
      ? { qrImage: 'data:image/png;base64,aGVsbG8=', remainingMs: 100_000 } : {}) }
  })
  const wrapper = mount(WorkspaceOverview, { attachTo: document.body, global: { stubs: {
    RouterLink: { template: '<a><slot /></a>' }, teleport: true,
  } } })
  wrappers.push(wrapper)
  expect(wrapper.text()).toContain('QQ 连接已断开')
  const scan = wrapper.findAll('button').find(button => button.text() === '扫码登录')
  expect(scan).toBeDefined()
  vi.useFakeTimers()
  try {
    await scan!.trigger('click')
    await flushPromises()
    expect(wrapper.get('img[alt="QQ 登录二维码"]').attributes('src')).toMatch(/^data:image\/png;base64,/)
    const requests = vi.mocked(api).mock.calls.filter(([route, options]) => route === path && options?.method === 'POST')
    expect(requests.map(([, options]) => options?.body)).toEqual(['{}'])
    state = 'awaiting-confirmation'
    await vi.advanceTimersByTimeAsync(3000)
    await flushPromises()
    expect(wrapper.find('img[alt="QQ 登录二维码"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('重新扫码')
    state = 'connected'
    await vi.advanceTimersByTimeAsync(3000)
    await flushPromises()
    expect(workspace.data.value?.connections[0]?.state).toBe('connected')
    expect(wrapper.text()).not.toContain('QQ 连接已断开')
  } finally { vi.useRealTimers() }
})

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

it('shows live devices, L2 approvals, vector index status and the resolved persona matrix', async () => {
  const snapshot = data()
  snapshot.connections[0]!.state = 'connected'
  workspace.data.value = snapshot
  const fetchSummary = vi.fn(async (path: string) => {
    const responses: Record<string, unknown> = {
      '/api/jarvis/approvals': {
        approvals: [
          { id: 'a1', title: '确认跨设备任务', status: 'awaiting_approval', riskTier: 'L2_CONFIRM_REQUIRED' },
          { id: 'a2', title: '已处理任务', status: 'executed', riskTier: 'L2_CONFIRM_REQUIRED' },
          { id: 'a3', title: '需核实的任务', status: 'unknown', riskTier: 'L2_CONFIRM_REQUIRED' }
        ]
      },
      '/api/jarvis/settings': {
        settings: { version: 4, personaBindings: {
          defaultPersonaId: 'default',
          devicePersonas: { laptop: 'work' },
          groupPersonas: { '33001111': 'work' }
        } }
      },
      '/api/jarvis/personas': {
        available: true, personas: [{ id: 'default', name: '默认档案' }, { id: 'work', name: '工作档案' }]
      }
    }
    return new Response(JSON.stringify(responses[path]), { status: Object.hasOwn(responses, path) ? 200 : 404 })
  })
  vi.stubGlobal('fetch', fetchSummary)
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/jarvis/devices') return {
      available: true,
      devices: [
        { deviceId: 'laptop', name: '办公电脑', platform: 'windows_pc', version: '2.4.0', online: true, capabilities: [{}, {}] },
        { deviceId: 'phone', name: '手机', platform: 'android', version: '2.3.0', online: false, capabilities: [] }
      ]
    }
    expect(path).toBe('/api/jarvis/memories?limit=200')
    return { memories: [{ id: 'm1' }], total: 1, embeddingConfigured: true }
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }]
  })
  await router.push('/')
  const overview = page(WorkspaceOverview, {}, [router])
  await flushPromises()
  expect(overview.get('h1').text()).toBe('全局态势总览')
  expect(overview.get('time').attributes('datetime')).toBe('1970-01-01T00:00:00.001Z')
  expect(overview.get('a.n-button').attributes('href')).toBe('/workspace/chat')
  expect(overview.findAll('.workspace-metric').map((card) => [
    card.attributes('href'), card.get('strong').text()
  ])).toEqual([
    ['/devices', '1'],
    ['/channels', '2'],
    ['/workspace/chat', '1'],
    ['/shiloh?panel=verification', '1'],
    ['/memory', '1']
  ])
  expect(overview.get('.matrix-preview').text()).toContain('默认档案')
  expect(overview.get('.matrix-preview').text()).toContain('办公电脑')
  expect(overview.get('.matrix-preview').text()).toContain('工作档案')
  expect(overview.get('.matrix-preview').text()).toContain('33001111')
  expect(overview.get('a[href="/memory"]').text()).toContain('向量索引已启用')
  expect(overview.text()).toContain('windows_pc · 2.4.0 · 2 项能力')
  expect(overview.findAll('.status-dot[data-state="online"]')).toHaveLength(1)
  expect(overview.findAll('.status-dot[data-state="offline"]')).toHaveLength(1)
  expect(overview.text()).toContain('确认跨设备任务')
  expect(overview.text()).not.toContain('已处理任务')
  expect(overview.text()).toContain('控制中枢设置版本 4')
})

it('keeps workspace data visible when Jarvis summary requests fail', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })))
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/jarvis/devices') return { available: false, devices: [] }
    throw new TypeError('network unavailable')
  })
  const overview = page(WorkspaceOverview)
  await flushPromises()
  expect(overview.findAll('.workspace-metric strong').map((value) => value.text())).toEqual([
    '—', '2', '—', '—', '—'
  ])
  expect(overview.text()).toContain('暂时无法读取人设绑定')
  expect(overview.text()).toContain('暂时无法读取设备状态')
  expect(overview.text()).toContain('暂时无法读取审批状态')
  expect(overview.text()).toContain('已加载')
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
  it('distinguishes same-name people and preserves connection identity on the overview', async () => {
    vi.stubGlobal('fetch', undefined)
    const snapshot = data()
    snapshot.agents.forEach((agent) => (agent.name = '本地联调角色'))
    snapshot.connections.forEach((connection) => (connection.name = '同名连接'))
    workspace.data.value = snapshot
    const labels = ['本地联调角色（本人标识 · alice）', '本地联调角色（本人标识 · bob）']
    const cards = page(WorkspaceRobots)
    expect(cards.findAll('h2').map((heading) => heading.text())).toEqual(labels)
    const overview = page(WorkspaceOverview)
    expect(overview.text()).toContain('同名连接（19001111）')
    expect(overview.text()).toContain('同名连接（19002222）')
    cards.unmount()
    overview.unmount()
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
    vi.stubGlobal('__CONSOLE_BUILD__', { revision: 'test', at: '2026-11-18T00:00:00Z' })
    vi.mocked(api).mockResolvedValue(snapshot)
    const shell = mount(WorkspaceShell, {
      props: { appearance: 'light' },
      attachTo: document.body,
      global: {
        plugins: [router],
        stubs: { RouterView: true }
      }
    })
    wrappers.push(shell)
    await flushPromises()
    expect(shell.find('.breadcrumbs').text()).toContain(labels[0])
    await shell.find('.search-trigger').trigger('click')
    await flushPromises()
    const search = document.body.querySelector('.search-results')
    labels.forEach((label) => expect(search?.textContent).toContain(label))
    expect(document.title).toContain(labels[0])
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
  it('follows flat navigation, applies the chat layout and finds active modules and excludes retired pages', async () => {
    const snapshot = data()
    vi.mocked(api).mockResolvedValue(snapshot)
    vi.stubGlobal('__CONSOLE_BUILD__', { revision: 'test', at: '2026-11-18T00:00:00Z' })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/workspace/chat', component: { template: '<div />' }, meta: { flush: true } },
        { path: '/robots/:id/:tab?', component: { template: '<div />' } },
        { path: '/:pathMatch(.*)*', component: { template: '<div />' } }
      ]
    })
    await router.push('/observe/details')
    await router.isReady()
    const shell = mount(WorkspaceShell, {
      props: { appearance: 'light' },
      attachTo: document.body,
      global: { plugins: [router], stubs: { RouterView: true } }
    })
    wrappers.push(shell)
    await flushPromises()
    const nav = shell.get('nav[aria-label="主导航"]')
    const current = () => nav.get('a.active').text()
    expect(nav.findAll('h2').map((heading) => heading.text())).toEqual(['核心中枢', '渠道与运维'])
    expect(nav.findAll('a').map((link) => link.attributes('href'))).toEqual([
      '/', '/workspace/chat', '/personas', '/devices', '/tasks', '/memory', '/channels', '/models', '/plugins', '/runtime', '/system'
    ])
    expect(nav.findAll('button')).toHaveLength(0)
    expect(shell.get('.brand').text()).toContain('Shiloh Hub')
    expect(shell.get('.brand small').text()).toBe('全局控制中枢')
    expect(document.title).toContain('Shiloh Hub · 全局控制中枢')
    expect(current()).toBe('运行观测')

    await nav.get('a[href="/workspace/chat"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/workspace/chat')
    expect(nav.get('a[href="/workspace/chat"]').attributes('aria-current')).toBe('page')
    expect(shell.get('main').classes()).toContain('workspace-content--flush')
    consoleRestart.state.phase = 'saving'
    await flushPromises()
    expect(shell.find('.config-restart-banner').exists()).toBe(false)
    consoleRestart.state.phase = 'restart-required'
    await flushPromises()
    expect(shell.get('.workspace-topbar + .config-restart-banner').text()).toContain('需重启服务后生效')
    expect(shell.findAll('.config-restart-banner')).toHaveLength(1)
    expect(shell.find('.config-restart-banner + main').exists()).toBe(true)
    consoleRestart.state.phase = 'active'

    await router.push('/commands')
    await flushPromises()
    expect(shell.get('main').classes()).not.toContain('workspace-content--flush')
    expect(current()).toBe('渠道与群聊')
    expect(shell.get('.breadcrumbs').text()).toContain('骰子')

    await router.push('/ai/')
    await flushPromises()
    expect(current()).toBe('模型与工具')
    expect(shell.get('.breadcrumbs').text()).toContain('模型资源')
    const search = async (query: string) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))
      await flushPromises()
      shell
        .findAllComponents(NInput)
        .find((input) => input.props('placeholder') === '模块、名字、连接或完整会话标识')!
        .vm.$emit('update:value', query)
      await flushPromises()
      return document.querySelector('.search-results')!
    }
    const usage = await search('费用')
    expect(usage.textContent).toContain('模型用量')
    usage.querySelector('button')!.click()
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tokens')
    expect(current()).toBe('运行观测')
    expect(shell.get('.breadcrumbs').text()).toContain('模型用量')

    const retired = await search('/trusteeship')
    expect(retired.textContent).toContain('没有匹配结果')
    const knowledge = await search('项目知识库')
    knowledge.querySelector('button')!.click()
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/project-knowledge')
    expect(current()).toBe('记忆与知识')

    const journal = await search('晚间日记')
    journal.querySelector('button')!.click()
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/memory')
    expect(router.currentRoute.value.query).toEqual({ tab: 'journal' })
    expect(current()).toBe('记忆与知识')

    const details = page(EmbeddedPage, {}, [router])
    expect(details.find('iframe').exists()).toBe(false)
    expect(details.text()).toContain('尚未提供完整运行明细')
  })
  it('dismisses the mobile menu when the already open page is selected', async () => {
    vi.mocked(api).mockResolvedValue(data())
    vi.stubGlobal('__CONSOLE_BUILD__', { revision: 'test', at: '2026-11-18T00:00:00Z' })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/channels', component: { template: '<div />' } },
        { path: '/:pathMatch(.*)*', component: { template: '<div />' } }
      ]
    })
    await router.push('/channels')
    const shell = mount(WorkspaceShell, {
      props: { appearance: 'light' },
      attachTo: document.body,
      global: { plugins: [router] }
    })
    wrappers.push(shell)
    await shell.get('[aria-label="打开导航"]').trigger('click')
    await flushPromises()
    expect(shell.getComponent(NDrawer).props('show')).toBe(true)
    expect(document.body.textContent).toContain('Shiloh Hub')
    const link = document.querySelector<HTMLAnchorElement>(
      'nav[aria-label="移动主导航"] a[href="/channels"]'
    )!
    link.click()
    await flushPromises()
    expect(shell.getComponent(NDrawer).props('show')).toBe(false)
    expect(router.currentRoute.value.path).toBe('/channels')
  })
  it('logs out and clears workspace after changing password', async () => {
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === '/api/auth/password') return { ok: true }
      return data()
    })
    vi.mocked(clearToken).mockClear()
    authState.value = { username: 'admin', hasUser: true, tokenWorks: false } as any
    vi.stubGlobal('__CONSOLE_BUILD__', { revision: 'test', at: '2026-11-18T00:00:00Z' })
    try {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }]
      })
      await router.push('/')
      const shell = mount(WorkspaceShell, {
        props: { appearance: 'light' },
        attachTo: document.body,
        global: { plugins: [router] }
      })
      wrappers.push(shell)
      await flushPromises()
      await shell.get('[aria-label="修改密码"]').trigger('click')
      await flushPromises()
      const passwordInputs = shell
        .findAllComponents(NInput)
        .filter((input) => input.props('type') === 'password')
      expect(passwordInputs).toHaveLength(2)
      passwordInputs[0]!.vm.$emit('update:value', 'old-secret-1')
      passwordInputs[1]!.vm.$emit('update:value', 'new-secret-2')
      await flushPromises()
      const form = document.querySelector<HTMLFormElement>('form.page-stack')!
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flushPromises()
      expect(api).toHaveBeenCalledWith(
        '/api/auth/password',
        expect.objectContaining({ method: 'POST' })
      )
      expect(clearToken).toHaveBeenCalledTimes(1)
      expect(workspace.data.value).toBeNull()
      expect(shell.emitted('logout')).toHaveLength(1)
    } finally {
      authState.value = null
    }
  })
})
