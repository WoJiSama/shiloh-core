import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter, RouterLink } from 'vue-router'
import { NButton, NDrawer, NInput } from 'naive-ui'
import RobotScene from '../components/RobotScene.vue'
import WorkspaceRobots from '../pages/WorkspaceRobots.vue'
import WorkspaceRobot from '../pages/WorkspaceRobot.vue'
import WorkspaceOverview from '../pages/WorkspaceOverview.vue'
import WorkspaceConnections from '../pages/WorkspaceConnections.vue'
import WorkspaceHub from '../pages/WorkspaceHub.vue'
import WorkspaceShell from '../components/WorkspaceShell.vue'
import WorkspaceQqLogin from '../components/WorkspaceQqLogin.vue'
import StandaloneProfiles from '../components/StandaloneProfiles.vue'
import StandalonePersonaConfig from '../components/StandalonePersonaConfig.vue'
import TrusteeshipPage from '../pages/TrusteeshipPage.vue'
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
      'simulation.group-read',
      'simulation.group-write',
      'profiles.read',
      'profiles.delete',
      'profiles.delete-field',
      'commitments.cancel',
      'delegated.delete'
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
const result = (row = scene(), extra = {}) => ({
  scopeKey: row.scopeKey,
  bindingToken: row.bindingToken,
  active: true,
  running: false,
  unreadCount: 0,
  character: { paused: false, memories: [], goals: [], receipts: [] },
  ...extra
})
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
  expect(overview.get('a.n-button').attributes('href')).toBe('/shiloh')
  expect(overview.findAll('.workspace-metric').map((card) => [
    card.attributes('href'), card.get('strong').text()
  ])).toEqual([
    ['/devices', '1'],
    ['/channels', '2'],
    ['/shiloh', '1'],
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
  it('keeps complete displayed selectors on reads and character writes', async () => {
    const row = scene()
    vi.mocked(api).mockImplementation(async (_path, options) =>
      options?.method === 'POST' ? { ok: true } : result()
    )
    const wrapper = page(RobotScene, { conversation: row, section: 'actions' })
    await flushPromises()
    const read = vi.mocked(api).mock.calls[0]!
    const query = new URL(read[0], 'http://console').searchParams
    expect(query.get('scopeKey')).toBe(row.scopeKey)
    expect(query.get('bindingToken')).toBe(row.bindingToken)
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '暂停此会话行动')!
      .trigger('click')
    await flushPromises()
    const mutation = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!
    expect(JSON.parse(String(mutation[1]!.body))).toEqual({
      scopeKey: row.scopeKey,
      bindingToken: row.bindingToken,
      action: 'character',
      operation: 'pause'
    })
  })
  it('keeps a write disabled when only another account in the same group is authorized', async () => {
    workspace.data.value!.capabilities.find(
      (item) => item.operation === 'simulation.group-write'
    )!.authorizedScopes = [scene('bob', '19002222').scopeKey]
    vi.mocked(api).mockResolvedValue(result())
    const wrapper = page(RobotScene, { conversation: scene(), section: 'actions' })
    await flushPromises()
    const button = wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '暂停此会话行动')!
    expect(button.props('disabled')).toBe(true)
    await button.trigger('click')
    await flushPromises()
    expect(
      vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
    ).toHaveLength(0)
  })
  it('shows the actual epistemic label, evidence references and goal association', async () => {
    vi.mocked(api).mockResolvedValue(
      result(scene(), {
        character: {
          paused: false,
          memories: [
            {
              id: 'm1',
              content: '暂时判断',
              kind: 'opinion',
              epistemic: 'inferred',
              evidenceRefs: ['message:source-1'],
              createdAt: 1
            }
          ],
          goals: [],
          receipts: [
            {
              id: 'r1',
              toolName: 'tool',
              status: 'unknown',
              summary: '等待核实',
              at: 1,
              goalId: 'goal-1'
            }
          ]
        }
      })
    )
    const wrapper = page(RobotScene, { conversation: scene(), section: 'self' })
    await flushPromises()
    expect(wrapper.text()).toContain('暂时判断')
    expect(wrapper.text()).toContain('message:source-1')
    await wrapper.setProps({ section: 'actions' })
    await flushPromises()
    expect(wrapper.text()).toContain('结果未知')
    expect(wrapper.text()).toContain('goal-1')
  })
  it('discards a late scene response after the complete displayed conversation changes', async () => {
    workspace.data
      .value!.capabilities.find((item) => item.operation === 'simulation.group-read')!
      .authorizedScopes!.push(scene('alice', '19003333').scopeKey)
    let resolve!: (value: any) => void
    vi.mocked(api)
      .mockImplementationOnce(() => new Promise((finish) => (resolve = finish)))
      .mockResolvedValue(
        result(scene('alice', '19003333'), {
          character: {
            paused: false,
            memories: [{ id: 'fresh', content: 'new context', kind: 'interest', createdAt: 1 }],
            goals: [],
            receipts: []
          }
        })
      )
    const wrapper = page(RobotScene, { conversation: scene(), section: 'self' })
    await wrapper.setProps({ conversation: scene('alice', '19003333') })
    await flushPromises()
    resolve(
      result(scene(), {
        character: {
          paused: false,
          memories: [
            { id: 'old', content: 'stale private context', kind: 'interest', createdAt: 1 }
          ],
          goals: [],
          receipts: []
        }
      })
    )
    await flushPromises()
    expect(wrapper.text()).toContain('new context')
    expect(wrapper.text()).not.toContain('stale private context')
  })
  it('shows unavailable errors rather than an empty scene and never calls simulation for private scenes', async () => {
    vi.mocked(api).mockRejectedValue(Object.assign(new Error('实际读取不可用'), { status: 503 }))
    const failed = page(RobotScene, { conversation: scene(), section: 'self' })
    await flushPromises()
    expect(failed.text()).toContain('实际读取不可用')
    expect(failed.text()).not.toContain('没有可见的自我记录')
    vi.mocked(api).mockClear()
    const privateView = page(RobotScene, {
      conversation: scene('alice', '19001111', 'private'),
      section: 'self'
    })
    await flushPromises()
    expect(privateView.text()).toContain('尚未提供')
    expect(api).not.toHaveBeenCalled()
  })
  it('locks an uncertain mutation without automatically retrying it', async () => {
    vi.mocked(api).mockImplementation(async (_path, options) => {
      if (options?.method === 'POST') throw new Error('lost response')
      return result()
    })
    const wrapper = page(RobotScene, { conversation: scene(), section: 'actions' })
    await flushPromises()
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '暂停此会话行动')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('操作结果待核对')
    expect(
      vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
    ).toHaveLength(1)
  })
  it('pauses scene refresh while a write is pending and retains an unknown result', async () => {
    let reject!: (cause: Error) => void
    vi.mocked(api).mockImplementation(async (_path, options) =>
      options?.method === 'POST' ? new Promise((_, fail) => (reject = fail)) : result()
    )
    const wrapper = page(RobotScene, { conversation: scene(), section: 'actions' })
    await flushPromises()
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '暂停此会话行动')!
      .trigger('click')
    await flushPromises()
    const refresh = wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '重新读取')!
    expect(refresh.props('disabled')).toBe(true)
    refresh.vm.$emit('click')
    workspace.data.value = data()
    await flushPromises()
    workspace.error.value = 'workspace refresh failed'
    await flushPromises()
    workspace.error.value = ''
    await flushPromises()
    expect(api).toHaveBeenCalledTimes(2)
    reject(new Error('lost write response'))
    await flushPromises()
    expect(wrapper.text()).toContain('操作结果待核对')
    expect(api).toHaveBeenCalledTimes(2)
  })
  it('keeps opened editors mounted and inert after retirement so drafts survive', async () => {
    const wrapper = page(CapabilityGate, { operation: 'profiles.read' })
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
    vi.mocked(api).mockResolvedValue(result())
    await flushPromises()
    expect(wrapper.findAll('.robot-scene')).toHaveLength(1)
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
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/robots/:id/:tab', component: WorkspaceRobot }] })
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
  it('restores scoped memory and trusteeship panels from URLs and clears panels on tab changes', async () => {
    const row = scene()
    workspace.data.value!.capabilities.push({
      operation: 'trusteeship.read',
      scope: 'global',
      effect: 'read',
      status: 'available',
      reason: ''
    })
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === '/api/person-profiles') return { profiles: [profile(row)] }
      if (path === '/api/trusteeship/overview') return trusteeship()
      return result(row)
    })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/robots/:id/:tab', component: { template: '<div />' } },
        { path: '/:pathMatch(.*)*', component: { template: '<div />' } }
      ]
    })
    const location = robotLocation(workspace.data.value!.agents[0]!, 'self', row)
    await router.push({ ...location, query: { ...location.query, panel: 'person-profiles' } })
    await router.isReady()
    let wrapper = page(WorkspaceRobot, {}, [router])
    await flushPromises()
    expect(wrapper.findComponent(StandaloneProfiles).props('conversationScopes')).toEqual([row])
    expect(wrapper.findAll('h1')).toHaveLength(1)
    await wrapper
      .findAllComponents(RouterLink)
      .find((link) => link.text() === '查看全部会话')!
      .trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ panel: 'person-profiles' })
    expect(wrapper.findComponent(StandaloneProfiles).exists()).toBe(true)
    await router.push({ ...location, query: { ...location.query, panel: 'person-profiles' } })
    await flushPromises()
    await wrapper
      .findAllComponents(RouterLink)
      .find((link) => link.text() === '行动')!
      .trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual(location.query)
    expect(wrapper.findAllComponents(NButton).some((button) => button.text() === '收起')).toBe(
      false
    )
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '托付与承诺')!
      .trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ ...location.query, panel: 'trusteeship' })
    wrapper.unmount()
    wrapper = page(WorkspaceRobot, {}, [router])
    await flushPromises()
    expect(wrapper.findComponent(TrusteeshipPage).props('conversationScopes')).toEqual([row])
    expect(wrapper.findAll('h1')).toHaveLength(1)
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '收起')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.findComponent(TrusteeshipPage).exists()).toBe(false)
    expect(router.currentRoute.value.query).toEqual(location.query)
  })
  it.each(['conversations', 'self', 'actions'])(
    'links %s status to full management with the displayed binding and robot return path',
    async (tab) => {
      vi.mocked(api).mockResolvedValue(result())
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: '/robots/:id/:tab', component: { template: '<div />' } },
          { path: '/:pathMatch(.*)*', component: { template: '<div />' } }
        ]
      })
      const location = robotLocation(workspace.data.value!.agents[0]!, tab, scene())
      await router.push(location)
      await router.isReady()
      const wrapper = page(WorkspaceRobot, {}, [router])
      await flushPromises()
      const manage = wrapper
        .findAllComponents(RouterLink)
        .find((link) => link.text() === '管理此会话 →')!
      expect(manage.props('to')).toEqual({
        path: '/simulation',
        query: { agentId: 'alice', returnTab: tab, ...location.query }
      })
      const privateView = page(RobotScene, {
        conversation: scene('alice', '19001111', 'private'),
        section: 'conversations',
        manageTo: '/simulation'
      })
      expect(privateView.text()).not.toContain('管理此会话')
    }
  )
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
  it('keeps compatibility modules in a collapsed section below active system features', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }]
    })
    await router.push('/system')
    const hub = page(WorkspaceHub, { section: 'system' }, [router])
    expect(hub.findAll('a.resource-card').map((link) => link.attributes('href'))).toEqual([
      '/feature-switches', '/risk'
    ])
    const legacy = hub.get('details.legacy-modules')
    expect(legacy.get('summary').text()).toBe('遗留模块（已停用/兼容入口）')
    expect((legacy.element as HTMLDetailsElement).open).toBe(false)
    expect(legacy.findAll('a').map((link) => link.attributes('href'))).toEqual([
      '/robots', '/simulation', '/person-profiles', '/trusteeship', '/life', '/style', '/semantic'
    ])
    expect(hub.get('.page-stack').element.lastElementChild).toBe(legacy.element)
  })
  it('follows flat navigation, applies the chat layout and finds active and legacy modules', async () => {
    const snapshot = data()
    vi.mocked(api).mockResolvedValue(snapshot)
    vi.stubGlobal('__CONSOLE_BUILD__', { revision: 'test', at: '2026-11-18T00:00:00Z' })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/shiloh', component: { template: '<div />' }, meta: { flush: true } },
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
      '/', '/shiloh', '/personas', '/devices', '/memory', '/channels', '/models', '/runtime', '/system'
    ])
    expect(nav.findAll('button')).toHaveLength(0)
    expect(shell.get('.brand').text()).toContain('Shiloh Hub')
    expect(shell.get('.brand small').text()).toBe('全局控制中枢')
    expect(document.title).toContain('Shiloh Hub · 全局控制中枢')
    expect(current()).toBe('运行观测')

    await nav.get('a[href="/shiloh"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/shiloh')
    expect(nav.get('a[href="/shiloh"]').attributes('aria-current')).toBe('page')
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

    await router.push('/robots/alice/self?connection=19001111&panel=person-profiles')
    await flushPromises()
    expect(current()).toBe('系统设置')
    expect(shell.get('.breadcrumbs').text()).toContain('人物记忆')
    const legacy = await search('托付')
    expect(legacy.textContent).toContain('托付与承诺')
    legacy.querySelector('button')!.click()
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/robots/alice/actions')
    expect(router.currentRoute.value.query).toEqual({
      connection: '19001111',
      panel: 'trusteeship'
    })
    expect(current()).toBe('系统设置')
    expect(shell.get('.breadcrumbs').text()).toContain('托付与承诺')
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
function profile(row = scene(), text = '喜欢天文') {
  return {
    scopeKey: row.scopeKey,
    bindingToken: row.bindingToken,
    userId: 'person-1',
    identity: { botId: 'owner', personaId: 'shared' },
    sourceScene: { kind: 'group', id: 'source-scene' },
    entries: [
      {
        id: 'entry-1',
        category: 'interest',
        text,
        evidenceKind: 'self',
        source: {
          scene: { kind: 'group', id: 'source-scene' },
          authorId: 'person-1',
          messageId: 'message-1',
          at: 1,
          excerpt: '我喜欢天文'
        }
      }
    ]
  }
}
function sameGroupSources() {
  const main = scene('alice', '19001111'),
    extra = scene('alice', '19002222'),
    snapshot = data()
  main.binding.connectionId = 'main'
  extra.binding.connectionId = 'extra'
  snapshot.agents[0]!.conversations = [main, extra]
  snapshot.agents[1]!.conversations = []
  snapshot.connections[0]!.id = 'main'
  snapshot.connections[1]!.id = 'extra'
  snapshot.capabilities.forEach((item) => (item.authorizedScopes = [main.scopeKey, extra.scopeKey]))
  workspace.data.value = snapshot
  return [main, extra] as const
}
function expectExtraSource(content: string) {
  expect(content).toContain('连接 extra')
  expect(content).toContain('账号 qq / global / 19002222')
  expect(content).toContain('群聊 33001111')
  expect(content).not.toContain('连接 main')
  expect(content).not.toContain('19001111')
}
describe('destructive confirmation source identity', () => {
  it.each(['删除此条', '清空当前来源记录'])(
    'names the exact connection and account when confirming profile %s in a shared group',
    async (action) => {
      const [main, extra] = sameGroupSources()
      vi.mocked(api).mockResolvedValue({ profiles: [profile(main), profile(extra)] })
      const wrapper = page(StandaloneProfiles)
      await flushPromises()
      const selected = wrapper
        .findAll('section.panel')
        .find((row) => row.text().includes('19002222'))!
      expect(selected.text()).toContain('19002222')
      await wrapper
        .findAllComponents(NButton)
        .filter((button) => button.text() === action)[1]!
        .trigger('click')
      const confirmation = warning.mock.calls[0]![0]
      expectExtraSource(confirmation.content)
      await confirmation.onPositiveClick()
      const mutation = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!
      expect(JSON.parse(String(mutation[1]!.body))).toMatchObject({
        userId: 'person-1',
        scopeKey: extra.scopeKey,
        bindingToken: extra.bindingToken
      })
    }
  )
  it.each(['取消', '删除'])(
    'names the exact connection and account when confirming trusteeship %s in a shared group',
    async (action) => {
      const sources = sameGroupSources(),
        overview = trusteeship(),
        base = overview.commitments[0]!
      const payload = {
        ...overview,
        commitments: sources.map((source) => ({
          ...base,
          ...source,
          groupId: source.scopeKey,
          id: source.binding.connectionId + '-task',
          account: source.binding.target.account,
          conversation: source.binding.target
        })),
        delegated: sources.map((source) => ({
          ...source,
          groupId: source.scopeKey,
          entries: [
            {
              id: source.binding.connectionId + '-note',
              owner: 'person-1',
              ownerName: '用户',
              content: '同一条托付',
              dueAt: 0,
              status: 'active',
              createdAt: 1
            }
          ]
        }))
      }
      vi.mocked(api).mockResolvedValue(payload)
      const wrapper = page(TrusteeshipPage)
      await flushPromises()
      await wrapper
        .findAllComponents(NButton)
        .filter((button) => button.text() === action)[1]!
        .trigger('click')
      const confirmation = warning.mock.calls[0]![0]
      expectExtraSource(confirmation.content)
      await confirmation.onPositiveClick()
      const mutation = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!
      expect(JSON.parse(String(mutation[1]!.body))).toMatchObject({
        id: action === '取消' ? 'extra-task' : 'extra-note',
        scopeKey: sources[1].scopeKey,
        bindingToken: sources[1].bindingToken
      })
    }
  )
  it.each(['self', 'actions'] as const)(
    'names the exact connection and account when confirming scene %s controls in a shared group',
    async (section) => {
      const [, extra] = sameGroupSources()
      vi.mocked(api).mockResolvedValue(
        result(extra, {
          character: {
            paused: false,
            memories: [{ id: 'm1', content: '同群记忆', kind: 'interest', createdAt: 1 }],
            goals: [{ id: 'g1', title: '同群目标', status: 'active', nextStep: '继续' }],
            receipts: []
          }
        })
      )
      const wrapper = page(RobotScene, { conversation: extra, section })
      await flushPromises()
      await wrapper
        .findAllComponents(NButton)
        .find((button) => button.text() === (section === 'self' ? '删除' : '停止目标'))!
        .trigger('click')
      const confirmation = warning.mock.calls[0]![0]
      expectExtraSource(confirmation.content)
      await confirmation.onPositiveClick()
      const mutation = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!
      expect(JSON.parse(String(mutation[1]!.body))).toMatchObject({
        scopeKey: extra.scopeKey,
        bindingToken: extra.bindingToken,
        operation: section === 'self' ? 'delete-memory' : 'cancel-goal'
      })
    }
  )
})
describe('actual source-scoped person memory', () => {
  it('continues unfinished whole-person cleanup with the original request after its profile row is gone', async () => {
    const selected = scene(), receipt = { operationId: 'operation-retry', requestId: 'original-request', kind: 'person-profile',
      subject: { userId: 'user-1' }, phase: 'unknown', usage: 'blocked', cleanup: 'unknown',
      cleanupPlan: { version: 1, sourceCommitted: true, owners: [{ owner: 'local-emoji', state: 'unknown' }] },
      impacts: [{ kind: 'partition', id: 'local-emoji-attributed-sources', partition: 'local-emoji:partition', state: 'unknown' }] }
    let deleted = false, continued = false
    const finished = { ...receipt, phase: 'completed', cleanup: 'unsupported',
      cleanupPlan: { ...receipt.cleanupPlan, owners: [{ owner: 'local-emoji', state: 'completed' }] },
      impacts: [{ ...receipt.impacts[0], state: 'completed' }] }
    vi.mocked(api).mockImplementation(async (path, options) => {
      if (options?.method === 'POST') {
        if (deleted) { continued = true; return finished }
        deleted = true; return receipt
      }
      if (path.startsWith('/api/forgetting/')) return continued ? finished : receipt
      return { profiles: deleted ? [] : [profile()] }
    })
    const wrapper = page(StandaloneProfiles, { conversationScopes: [selected] })
    await flushPromises()
    await wrapper.findAllComponents(NButton).find(button => button.text() === '清空当前来源记录')!.trigger('click')
    await warning.mock.calls[0]![0].onPositiveClick()
    await flushPromises()
    expect(wrapper.text()).not.toContain('清空当前来源记录')
    await wrapper.findAllComponents(NButton).find(button => button.text() === '继续未完成清理')!.trigger('click')
    await flushPromises()
    const request = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')[1]!
    expect(request[0]).toBe('/api/person-profiles/delete')
    expect(JSON.parse(String(request[1]!.body))).toEqual({ userId: 'user-1', requestId: 'original-request',
      scopeKey: selected.scopeKey, bindingToken: selected.bindingToken })
    expect(wrapper.text()).toContain('本地表情（已登记来源） · 已处理')
    expect(wrapper.text()).not.toContain('继续未完成清理')
  })
  it('reads the durable forget receipt using the deleted entry exact scope and shows its impact', async () => {
    const selected = scene(), receipt = { operationId: 'operation-1', phase: 'completed', usage: 'blocked', cleanup: 'unsupported',
      impacts: [{ kind: 'person-memory-entry', id: 'entry-1', partition: 'person-memory', state: 'completed' },
        { kind: 'partition', id: 'local-emoji-attributed-sources', partition: 'local-emoji:partition', state: 'completed' },
        { kind: 'partition', id: 'local-emoji-unattributed', partition: 'local-emoji:partition', state: 'unsupported' },
        { kind: 'partition', id: 'semantic-memory-sources', partition: 'semantic-memory:partition', state: 'completed' },
        { kind: 'partition', id: 'semantic-memory-vectors', partition: 'semantic-memory:partition', state: 'unknown' },
        { kind: 'partition', id: 'conversation-memory-records', partition: 'conversation-memory:partition', state: 'completed' },
        { kind: 'partition', id: 'conversation-memory-summaries', partition: 'conversation-memory:partition', state: 'unknown' },
        { kind: 'partition', id: 'conversation-memory-episodes', partition: 'conversation-memory:partition', state: 'completed' }] }
    let deleted = false
    vi.mocked(api).mockImplementation(async (path, options) => {
      if (options?.method === 'POST') { deleted = true; return receipt }
      if (path.startsWith('/api/forgetting/')) return receipt
      return { profiles: deleted ? [] : [profile()] }
    })
    const wrapper = page(StandaloneProfiles, { conversationScopes: [selected] })
    await flushPromises()
    await wrapper.findAllComponents(NButton).find(button => button.text() === '删除此条')!.trigger('click')
    await warning.mock.calls[0]![0].onPositiveClick()
    await flushPromises()
    const path = vi.mocked(api).mock.calls.find(([path]) => path.startsWith('/api/forgetting/'))![0]
    const query = new URL(path, 'http://localhost').searchParams
    expect(query.get('scopeKey')).toBe(selected.scopeKey)
    expect(query.get('bindingToken')).toBe(selected.bindingToken)
    expect(wrapper.text()).toContain('已停止使用')
    expect(wrapper.text()).toContain('人物记忆 entry-1')
    expect(wrapper.text()).toContain('本地表情（已登记来源） · 已处理')
    expect(wrapper.text()).toContain('历史表情（缺少原始来源） · 未提供清理证明')
    expect(wrapper.text()).toContain('语义原文库 · 已处理')
    expect(wrapper.text()).toContain('语义向量库 · 处理结果待核对')
    expect(wrapper.text()).not.toContain('semantic-memory-sources')
    expect(wrapper.text()).not.toContain('semantic-memory-vectors')
    expect(wrapper.text()).toContain('滚动对话原文 · 已处理')
    expect(wrapper.text()).toContain('近期会话摘要 · 处理结果待核对')
    expect(wrapper.text()).toContain('历史情节 · 已处理')
    expect(wrapper.text()).not.toContain('conversation-memory-records')
    expect(wrapper.text()).not.toContain('conversation-memory-summaries')
    expect(wrapper.text()).not.toContain('conversation-memory-episodes')
    expect(wrapper.text()).toContain('当前范围未提供清理证明')
    expect(wrapper.text()).not.toContain('local-emoji-attributed-sources')
    await wrapper.setProps({ conversationScopes: [] })
    await flushPromises()
    expect(wrapper.text()).not.toContain('operation-1')
  })
  it('shows a role forget receipt on the current robot scene and clears it after switching bindings', async () => {
    const selected = scene(), receipt = { operationId: 'operation-role', phase: 'unknown', usage: 'blocked', cleanup: 'unsupported',
      impacts: [{ kind: 'character-memory', id: 'm1', partition: 'character', state: 'completed' }] }
    vi.mocked(api).mockImplementation(async (path, options) => {
      if (options?.method === 'POST' || path.startsWith('/api/forgetting/')) return receipt
      return result(selected, { character: { paused: false, memories: [{ id: 'm1', content: '一条记忆', kind: 'interest', createdAt: 1 }], goals: [], receipts: [] } })
    })
    const wrapper = page(RobotScene, { conversation: selected, section: 'self' })
    await flushPromises()
    await wrapper.findAllComponents(NButton).find(button => button.text() === '删除')!.trigger('click')
    await warning.mock.calls[0]![0].onPositiveClick()
    await flushPromises()
    const payload = JSON.parse(String(vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')![1]!.body))
    expect(payload.requestId).toMatch(/^[0-9a-f-]{36}$/u)
    expect(wrapper.text()).toContain('当前范围未提供清理证明')
    expect(wrapper.text()).toContain('角色记忆 m1')
    await wrapper.setProps({ conversation: scene('bob', '19002222') })
    await flushPromises()
    expect(wrapper.text()).not.toContain('operation-role')
  })
  it.each(['删除此条', '清空当前来源记录'])(
    'explains an invalidated profile %s confirmation after refreshing the same source',
    async (action) => {
      vi.mocked(api).mockResolvedValue({ profiles: [profile()] })
      const wrapper = page(StandaloneProfiles)
      await flushPromises()
      await wrapper
        .findAllComponents(NButton)
        .find((button) => button.text() === action)!
        .trigger('click')
      const confirm = warning.mock.calls[0]![0].onPositiveClick
      await wrapper
        .findAllComponents(NButton)
        .find((button) => button.text() === '重新读取')!
        .trigger('click')
      await flushPromises()
      await confirm()
      expect(notice).toHaveBeenCalledWith('列表已更新，请核对当前来源后重新操作。')
      expect(
        vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
      ).toHaveLength(0)
      expect(api).toHaveBeenCalledTimes(2)
    }
  )
  it('shows actual entries and their sources, excludes foreign ownership, and deletes by exact entry ID', async () => {
    vi.mocked(api).mockResolvedValue({
      profiles: [profile(), profile(scene('bob', '19002222'), 'foreign record')]
    })
    const wrapper = page(StandaloneProfiles, { conversationScopes: [scene()] })
    await flushPromises()
    expect(wrapper.text()).toContain('喜欢天文')
    expect(wrapper.text()).toContain('source-scene')
    expect(wrapper.text()).toContain('entry-1')
    expect(wrapper.text()).not.toContain('foreign record')
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '删除此条')!
      .trigger('click')
    await flushPromises()
    expect(warning.mock.calls[0]![0].content).toContain('其他来源会话的记录不在本次删除范围内')
    await warning.mock.calls[0]![0].onPositiveClick()
    await flushPromises()
    const mutation = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!
    const payload = JSON.parse(String(mutation[1]!.body))
    expect(payload).toMatchObject({
      userId: 'person-1',
      scopeKey: scene().scopeKey,
      bindingToken: scene().bindingToken,
      field: 'entries',
      value: 'entry-1'
    })
    expect(payload.requestId).toMatch(/^[0-9a-f-]{36}$/u)
  })
  it('revokes displayed profile entries and pending confirmations when the exact source is removed', async () => {
    vi.mocked(api).mockResolvedValue({ profiles: [profile()] })
    const wrapper = page(StandaloneProfiles, { conversationScopes: [scene()] })
    await flushPromises()
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '删除此条')!
      .trigger('click')
    await flushPromises()
    const confirm = warning.mock.calls[0]![0].onPositiveClick
    expect(wrapper.text()).toContain('喜欢天文')
    await wrapper.setProps({ conversationScopes: [] })
    await flushPromises()
    expect(wrapper.text()).not.toContain('喜欢天文')
    await confirm()
    await flushPromises()
    expect(
      vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
    ).toHaveLength(0)
  })
  it('shows 503 as a failure and sends no delete when the read is unavailable', async () => {
    vi.mocked(api).mockRejectedValue(Object.assign(new Error('人物存储暂不可用'), { status: 503 }))
    const wrapper = page(StandaloneProfiles)
    await flushPromises()
    expect(wrapper.text()).toContain('人物存储暂不可用')
    expect(wrapper.text()).not.toContain('没有人物记忆')
    expect(
      vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
    ).toHaveLength(0)
  })
  it('pauses profile refresh during deletion and locks its unknown outcome', async () => {
    let reject!: (cause: Error) => void
    vi.mocked(api).mockImplementation(async (_path, options) =>
      options?.method === 'POST'
        ? new Promise((_, fail) => (reject = fail))
        : { profiles: [profile()] }
    )
    const wrapper = page(StandaloneProfiles)
    await flushPromises()
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '删除此条')!
      .trigger('click')
    const pending = warning.mock.calls[0]![0].onPositiveClick()
    await flushPromises()
    const refresh = wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '重新读取')!
    expect(refresh.props('disabled')).toBe(true)
    refresh.vm.$emit('click')
    await flushPromises()
    expect(api).toHaveBeenCalledTimes(2)
    reject(new Error('lost delete response'))
    await pending
    await flushPromises()
    expect(wrapper.text()).toContain('删除结果待核对')
    expect(api).toHaveBeenCalledTimes(2)
  })
  it('clears profile records and old confirmations when a new process is accepted', async () => {
    vi.mocked(api).mockResolvedValueOnce({ profiles: [profile()] })
    const wrapper = page(StandaloneProfiles)
    await flushPromises()
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '删除此条')!
      .trigger('click')
    const confirm = warning.mock.calls[0]![0].onPositiveClick
    vi.mocked(api).mockImplementation(() => new Promise(() => {}))
    consoleRestart.process({
      processEpoch: 'p2',
      loadedRevision: 'r2',
      storedRevision: 'r2',
      phase: 'active',
      requiresRestart: false
    })
    await flushPromises()
    expect(wrapper.text()).not.toContain('喜欢天文')
    await confirm()
    expect(
      vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
    ).toHaveLength(0)
    expect(api).toHaveBeenCalledTimes(2)
  })
})

function trusteeship() {
  return {
    commitments: [
      {
        ...scene(),
        groupId: '33001111',
        id: 'task-1',
        creatorId: 'person-1',
        creatorName: '用户',
        intent: '提醒',
        schedule: '一次',
        deliver: 'agent',
        nextRunAt: 0,
        expiryAt: 0,
        status: 'active',
        lastResult: '',
        retryCount: 0
      }
    ],
    delegated: [],
    failures: [],
    config: {
      maxActivePerGroup: 1,
      maxPerCreator: 1,
      defaultExpiryDays: 1,
      maxPerGroupDelegated: 1,
      maxPerOwnerDelegated: 1
    }
  }
}
describe('source-scoped trusteeship confirmation', () => {
  it.each(['取消', '删除'])(
    'explains an invalidated trusteeship %s confirmation after the automatic refresh',
    async (action) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      vi.mocked(api).mockResolvedValue({
        ...trusteeship(),
        delegated: [
          {
            ...scene(),
            groupId: scene().scopeKey,
            entries: [
              {
                id: 'note-1',
                owner: 'person-1',
                ownerName: '用户',
                content: '提醒',
                dueAt: 0,
                status: 'active',
                createdAt: 1
              }
            ]
          }
        ]
      })
      const wrapper = page(TrusteeshipPage)
      await flushPromises()
      await wrapper
        .findAllComponents(NButton)
        .find((button) => button.text() === action)!
        .trigger('click')
      const confirm = warning.mock.calls[0]![0].onPositiveClick
      await vi.advanceTimersByTimeAsync(30000)
      await flushPromises()
      await confirm()
      expect(notice).toHaveBeenCalledWith('列表已更新，请核对当前来源后重新操作。')
      expect(
        vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
      ).toHaveLength(0)
      expect(api).toHaveBeenCalledTimes(2)
    }
  )
  it('does not confirm a stale action after the source page has unmounted', async () => {
    vi.mocked(api).mockResolvedValue(trusteeship())
    const wrapper = page(TrusteeshipPage, { conversationScopes: [scene()] })
    await flushPromises()
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '取消')!
      .trigger('click')
    await flushPromises()
    const confirm = warning.mock.calls[0]![0].onPositiveClick
    wrapper.unmount()
    await confirm()
    await flushPromises()
    expect(
      vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
    ).toHaveLength(0)
    expect(notice).not.toHaveBeenCalled()
  })
  it.each(['removed source', 'new process'])(
    'revokes old rows and confirmation after %s',
    async (change) => {
      vi.mocked(api).mockResolvedValueOnce(trusteeship())
      const wrapper = page(TrusteeshipPage)
      await flushPromises()
      await wrapper
        .findAllComponents(NButton)
        .find((button) => button.text() === '取消')!
        .trigger('click')
      const confirm = warning.mock.calls[0]![0].onPositiveClick
      vi.mocked(api).mockImplementation(() => new Promise(() => {}))
      if (change === 'removed source') {
        const next = data()
        next.agents[0]!.conversations = []
        workspace.data.value = next
      } else
        consoleRestart.process({
          processEpoch: 'p2',
          loadedRevision: 'r2',
          storedRevision: 'r2',
          phase: 'active',
          requiresRestart: false
        })
      await flushPromises()
      expect(wrapper.text()).not.toContain('提醒')
      await confirm()
      await flushPromises()
      expect(
        vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
      ).toHaveLength(0)
      expect(api).toHaveBeenCalledTimes(2)
    }
  )
  it('pauses both timer and manual refresh during a pending cancellation', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let reject!: (cause: Error) => void
    vi.mocked(api).mockImplementation(async (_path, options) =>
      options?.method === 'POST' ? new Promise((_, fail) => (reject = fail)) : trusteeship()
    )
    const wrapper = page(TrusteeshipPage)
    await flushPromises()
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '取消')!
      .trigger('click')
    const pending = warning.mock.calls[0]![0].onPositiveClick()
    await flushPromises()
    const refresh = wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '重新读取')!
    expect(refresh.props('disabled')).toBe(true)
    refresh.vm.$emit('click')
    await vi.advanceTimersByTimeAsync(30000)
    expect(api).toHaveBeenCalledTimes(2)
    reject(new Error('lost cancellation response'))
    await pending
    await flushPromises()
    expect(wrapper.text()).toContain('操作结果待核对')
    const cancel = wrapper.findAllComponents(NButton).find((button) => button.text() === '取消')!
    expect(cancel.props('disabled')).toBe(true)
    await cancel.trigger('click')
    expect(
      vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')
    ).toHaveLength(1)
  })
})
