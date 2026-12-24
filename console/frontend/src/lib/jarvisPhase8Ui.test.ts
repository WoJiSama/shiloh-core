import {
  enableAutoUnmount,
  flushPromises,
  mount,
  RouterLinkStub,
  type DOMWrapper
} from '@vue/test-utils'
import { NMessageProvider, NSelect } from 'naive-ui'
import { h } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import JarvisChatPage from '../pages/JarvisChatPage.vue'
import ShilohMemoryPage from '../pages/ShilohMemoryPage.vue'
import type { JarvisSettingsData, JarvisSettingsSnapshot } from './jarvisPhase5Api'
import {
  consolidateJarvisMemories,
  deleteJarvisMemory,
  fetchJarvisMcpServers,
  fetchJarvisMemories,
  probeJarvisMcpServer,
  runJarvisBriefing,
  updateJarvisMemory,
  type ButlerBriefingReport,
  type ButlerConsolidationRunResult,
  type JarvisMcpServerSetting,
  type JarvisMemoryDto,
  type McpKernelServerStatus
} from './jarvisPhase8Api'

enableAutoUnmount(afterEach)
afterEach(() => vi.unstubAllGlobals())

const memory = {
  id: 'memory/一 #?',
  scopeKey: 'owner/shiloh/default',
  trustDomain: 'owner',
  scopeKind: 'owner',
  scopeId: 'default',
  kind: 'preference',
  subjectId: null,
  content: '<strong>喜欢茉莉花茶</strong>',
  epistemic: 'confirmed',
  portable: false,
  status: 'active',
  confidence: 0.9,
  importance: 0.75,
  tags: ['茶'],
  hasEmbedding: true,
  embeddingModel: 'text-embedding-3-small',
  createdAt: 10,
  updatedAt: 20,
  lastAccessedAt: null,
  expiresAt: null,
  version: 1
} satisfies JarvisMemoryDto
const memoryPath = '/api/jarvis/memories/memory%2F%E4%B8%80%20%23%3F'
const list = {
  memories: [memory],
  embeddingConfigured: true,
  embeddingModel: memory.embeddingModel
}
const result = {
  scopeKey: memory.scopeKey,
  processedMessages: 8,
  summaryUpdated: true,
  newSummaryLength: 34,
  extractedMemories: 2,
  embeddedMemories: 1
} satisfies ButlerConsolidationRunResult
const consolidation = { ok: true, results: [result] } as const
const server = {
  name: 'remote/server +#',
  source: 'host',
  enabled: true,
  state: 'ready',
  trustDomain: 'owner',
  defaultRiskTier: 'L0_READ',
  toolCount: 1,
  toolNames: ['status'],
  lastProbedAt: 30
} satisfies McpKernelServerStatus
const report = {
  kind: 'manual',
  generatedAt: 40,
  title: '管家简报',
  content: '设备在线\n<strong>测试内容</strong>',
  delivered: false,
  suppressedByQuietHours: false,
  stats: {
    upcomingCommitments: 0,
    pendingApprovals: 1,
    onlineDevices: 1,
    offlineDevices: 0,
    recentTasks: 2
  }
} satisfies ButlerBriefingReport
const chatLists: Record<string, object> = {
  '/api/jarvis/sessions/default/messages': { messages: [] },
  '/api/jarvis/sessions/web-123/messages': { messages: [] },
  '/api/jarvis/sessions': { sessions: [{ sessionId: 'web-123', lastSeq: 0, updatedAt: 10 }] },
  '/api/jarvis/approvals': { approvals: [] },
  '/api/jarvis/devices': { devices: [] },
  '/api/jarvis/events': { events: [] }
}

function mockJson(...responses: object[]) {
  const fetchImpl = vi.fn<typeof fetch>()
  for (const data of responses) fetchImpl.mockResolvedValueOnce(Response.json(data))
  vi.stubGlobal('fetch', fetchImpl)
  return fetchImpl
}

function button(wrapper: Pick<DOMWrapper<Element>, 'findAll'>, label: string) {
  const match = wrapper.findAll('button').find((entry) => entry.text() === label)
  if (!match) throw new Error('Missing button ' + label)
  return match
}

describe('Phase 8 API', () => {
  it('encodes all memory filters, forwards the abort signal and omits an empty query string', async () => {
    const fetchImpl = mockJson(list, list)
    const { signal } = new AbortController()

    await expect(
      fetchJarvisMemories(
        {
          q: '茉莉 & 茶',
          kind: 'preference',
          trustDomain: 'public',
          scopeId: '群/1 + 2',
          limit: 25
        },
        { signal }
      )
    ).resolves.toEqual(list)
    await expect(fetchJarvisMemories()).resolves.toEqual(list)

    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      '/api/jarvis/memories?q=%E8%8C%89%E8%8E%89+%26+%E8%8C%B6&kind=preference&trustDomain=public&scopeId=%E7%BE%A4%2F1+%2B+2&limit=25',
      expect.objectContaining({ method: 'GET', signal })
    )
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      '/api/jarvis/memories',
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('updates a memory by encoded ID with a JSON body', async () => {
    const fetchImpl = mockJson({ memory })
    const payload = { content: '喜欢喝茶', tags: ['茶'], importance: 0, kind: 'preference' }

    await expect(updateJarvisMemory(memory.id, payload)).resolves.toEqual({ memory })
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      memoryPath,
      expect.objectContaining({ method: 'PUT', body: JSON.stringify(payload) })
    )
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get('content-type')).toBe(
      'application/json'
    )
  })

  it('deletes a memory by encoded ID without a body', async () => {
    const fetchImpl = mockJson({ ok: true })

    await expect(deleteJarvisMemory(memory.id)).resolves.toEqual({ ok: true })
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      memoryPath,
      expect.objectContaining({ method: 'DELETE' })
    )
    expect(fetchImpl.mock.calls[0][1]?.body).toBeUndefined()
  })

  it('posts consolidation options or an empty JSON object', async () => {
    const fetchImpl = mockJson(consolidation, consolidation)
    const payload = { sessionId: 'web-123', force: true }

    await expect(consolidateJarvisMemories(payload)).resolves.toEqual(consolidation)
    await expect(consolidateJarvisMemories()).resolves.toEqual(consolidation)
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      '/api/jarvis/memories/consolidate',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(payload) })
    )
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      '/api/jarvis/memories/consolidate',
      expect.objectContaining({ method: 'POST', body: '{}' })
    )
  })

  it('gets the MCP server list with the supplied abort signal', async () => {
    const fetchImpl = mockJson({ servers: [server] })
    const { signal } = new AbortController()

    await expect(fetchJarvisMcpServers({ signal })).resolves.toEqual({ servers: [server] })
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      '/api/jarvis/mcp/servers',
      expect.objectContaining({ method: 'GET', signal })
    )
  })

  it('posts a probe by encoded MCP server name', async () => {
    const fetchImpl = mockJson({ server })

    await expect(probeJarvisMcpServer(server.name)).resolves.toEqual({ server })
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      '/api/jarvis/mcp/servers/remote%2Fserver%20%2B%23/probe',
      expect.objectContaining({ method: 'POST' })
    )
    expect(fetchImpl.mock.calls[0][1]?.body).toBeUndefined()
  })

  it('posts briefing delivery options or an empty JSON object', async () => {
    const fetchImpl = mockJson({ report }, { report })
    const payload = { kind: 'manual', deliver: false, force: true } as const

    await expect(runJarvisBriefing(payload)).resolves.toEqual({ report })
    await expect(runJarvisBriefing()).resolves.toEqual({ report })
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      '/api/jarvis/briefing/run',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(payload) })
    )
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      '/api/jarvis/briefing/run',
      expect.objectContaining({ method: 'POST', body: '{}' })
    )
  })
})

const changedSources = import.meta.glob<string>(
  [
    '../components/{JarvisSettingsPanel,JarvisVoiceBar,ShilohDevicePanel,ShilohMemoryPanel}.vue',
    '../pages/{JarvisChatPage,ShilohPersonasPage,ShilohDevicesPage,ShilohMemoryPage,ShilohChannelsPage,ShilohModelsPage,WorkspaceHub,ConsoleFeaturePage}.vue',
    './{jarvisApi,jarvisPhase5Api}.ts'
  ],
  { eager: true, query: '?raw', import: 'default' }
)

it.each(Object.entries(changedSources))(
  'keeps %s free of raw HTML directives and legacy names',
  (_path, source) => {
    expect(source).not.toMatch(/\bv-html\b|bl[-_](?:chat|agent)|贾维斯/iu)
  }
)

it('opens the memory tab and reloads after editing, forgetting or consolidating a memory', async () => {
  let memories: JarvisMemoryDto[] = [memory]
  const fetchImpl = vi.fn<typeof fetch>(async (path, init) => {
    if (path === '/api/jarvis/memories/consolidate') return Response.json(consolidation)
    if (path === memoryPath && init?.method === 'PUT') {
      const updated = { ...memory, ...JSON.parse(String(init.body)) }
      memories = [updated]
      return Response.json({ memory: updated })
    }
    if (path === memoryPath && init?.method === 'DELETE') {
      memories = []
      return Response.json({ ok: true })
    }
    const route = String(path).split('?')[0]
    if (route === '/api/jarvis/memories') return Response.json({ ...list, memories })
    throw new Error(`Unexpected memory request for ${route}`)
  })
  vi.stubGlobal('fetch', fetchImpl)
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/memory', component: ShilohMemoryPage }]
  })
  await router.push('/memory')
  const wrapper = mount(NMessageProvider, {
    props: { duration: 0 },
    slots: { default: () => h(ShilohMemoryPage) },
    global: { plugins: [router], stubs: { teleport: true } }
  })
  await flushPromises()
  expect(wrapper.findAll('.n-tabs-tab').map((tab) => tab.text())).toEqual([
    '长期记忆',
    '主动追踪',
    '周度自省',
    '晚间日记',
    '轻挂念',
    '自动沉淀策略',
    '项目知识库'
  ])
  expect(fetchImpl).toHaveBeenCalledOnce()

  expect(wrapper.get('.memory-text').text()).toBe(memory.content)
  expect(wrapper.get('.memory-text').find('strong').exists()).toBe(false)
  expect(wrapper.get('.memory-card').text()).toContain('本人私域')
  expect(wrapper.get('[aria-label="记忆信任域"]').text()).toContain('本人私域记忆')
  expect(wrapper.text()).toContain('向量混合召回已启用 (text-embedding-3-small)')
  await wrapper.get('input[aria-label="搜索长期记忆"]').setValue('茉莉 & 茶')
  await wrapper.get('form[role="search"]').trigger('submit')
  await flushPromises()
  const filteredPath = '/api/jarvis/memories?q=%E8%8C%89%E8%8E%89+%26+%E8%8C%B6&trustDomain=owner'
  expect(fetchImpl).toHaveBeenCalledWith(filteredPath, expect.objectContaining({ method: 'GET' }))

  await button(wrapper, '编辑').trigger('click')
  await wrapper.get('textarea[aria-label="记忆内容"]').setValue('喜欢绿茶')
  await wrapper.get('input[aria-label="标签（逗号分隔）"]').setValue('茶, 偏好')
  await wrapper.get('input[aria-label="重要度"]').setValue('0.5')
  await wrapper.get('form.memory-editor').trigger('submit')
  await flushPromises()
  expect(fetchImpl).toHaveBeenCalledWith(
    memoryPath,
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ content: '喜欢绿茶', tags: ['茶', '偏好'], importance: 0.5 })
    })
  )
  expect(wrapper.get('.memory-text').text()).toBe('喜欢绿茶')
  expect(wrapper.text()).toContain('重要度 50%')

  await button(wrapper, '遗忘').trigger('click')
  expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
  await button(wrapper, '取消').trigger('click')
  expect(wrapper.find('.memory-card').exists()).toBe(true)
  await button(wrapper, '遗忘').trigger('click')
  await button(wrapper, '确认遗忘').trigger('click')
  await flushPromises()
  expect(fetchImpl).toHaveBeenCalledWith(memoryPath, expect.objectContaining({ method: 'DELETE' }))
  expect(wrapper.text()).toContain('暂无长期记忆')

  await button(wrapper, '整理 Web 默认会话').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('已处理 8 条消息，提取 2 条记忆，摘要已更新')
  expect(fetchImpl).toHaveBeenCalledWith(
    '/api/jarvis/memories/consolidate',
    expect.objectContaining({ method: 'POST', body: '{"sessionId":"default","force":true}' })
  )
  expect(fetchImpl).toHaveBeenLastCalledWith(
    filteredPath,
    expect.objectContaining({ method: 'GET' })
  )

  wrapper.findAllComponents(NSelect)[0]?.vm.$emit('update:value', 'public')
  await flushPromises()
  expect(wrapper.text()).toContain('记忆整理适用于 Web 默认会话')
  expect(wrapper.findAll('button').some((candidate) => candidate.text() === '整理 Web 默认会话')).toBe(false)
  await wrapper.get('input[aria-label="群聊范围标识"]').setValue('group-a')
  await wrapper.findAll('form.memory-search')[1]!.trigger('submit')
  await flushPromises()
  expect(fetchImpl).toHaveBeenLastCalledWith(
    '/api/jarvis/memories?q=%E8%8C%89%E8%8E%89+%26+%E8%8C%B6&trustDomain=public&scopeId=group-a',
    expect.objectContaining({ method: 'GET' })
  )
})

it('saves Phase 8 settings and uses the live MCP and briefing controls', async () => {
  const stdioServer = {
    name: 'local',
    enabled: true,
    transport: 'stdio',
    command: 'node',
    args: ['--path', 'C:\\Program Files\\MCP', '', 'a"b'],
    cwd: 'C:\\tools',
    envNames: ['OPENAI_API_KEY'],
    includeTools: ['status'],
    trustDomain: 'owner',
    defaultRiskTier: 'L0_READ'
  } satisfies JarvisMcpServerSetting
  const snapshot = {
    schema: 1,
    version: 7,
    updatedAt: 100,
    quietHours: { enabled: true, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 },
    voice: { enabled: false, wakeWords: [], requireWakeWord: false, bargeInEnabled: true },
    zones: [],
    pushChannels: [],
    personaExtensions: { mood: true, rhythm: true, lifeInterests: true },
    qqOwnerMemorySync: true,
    mcpServers: [stdioServer]
  } satisfies JarvisSettingsSnapshot
  let probed = false
  const fetchImpl = vi.fn<typeof fetch>(async (path, init) => {
    if (path === '/api/jarvis/settings' && init?.method === 'PUT') {
      const { settings } = JSON.parse(String(init.body))
      return Response.json({ settings: { ...snapshot, ...settings, version: 8 } })
    }
    if (path === '/api/jarvis/settings') return Response.json({ settings: snapshot })
    if (path === '/api/jarvis/mcp/servers') {
      return Response.json({
        servers: [probed ? server : { ...server, state: 'retrying', toolCount: 0 }]
      })
    }
    if (path === '/api/jarvis/briefing/run') return Response.json({ report })
    if (path === '/api/jarvis/mcp/servers/remote%2Fserver%20%2B%23/probe') {
      probed = true
      return Response.json({ server })
    }
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetchImpl)
  const wrapper = mount(JarvisSettingsPanel)
  await flushPromises()

  const idleInput = wrapper.get<HTMLInputElement>('input[aria-label="空闲阈值（分钟）"]')
  expect(idleInput.element.value).toBe('10')
  await idleInput.setValue('12.5')
  await wrapper.get('input[aria-label="晨报小时"]').setValue('0')
  await button(wrapper, '添加 MCP 服务').trigger('click')
  const row = wrapper.get('[aria-label="MCP 服务 2"]')
  await row.get('input[aria-label="服务名称"]').setValue('github')
  await row.get('input[aria-label="服务地址"]').setValue('https://example.test/mcp')
  await row.get('input[aria-label="认证请求头名称"]').setValue('Authorization')
  const tokenEnv = row.get('input[aria-label="认证令牌环境变量名"]')
  await tokenEnv.setValue('TOKEN=value')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.text()).toContain('请填写大写环境变量名')
  expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)

  await tokenEnv.setValue(' MCP_GITHUB_TOKEN ')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  const save = fetchImpl.mock.calls.find(([, init]) => init?.method === 'PUT')
  expect(JSON.parse(String(save?.[1]?.body))).toMatchObject({
    expectedVersion: 7,
    settings: {
      memoryConsolidation: { enabled: true, idleThresholdMs: 750_000 },
      briefing: { enabled: false, morningHour: 0, eveningHour: 21 },
      mcpServers: [
        stdioServer,
        {
          name: 'github',
          enabled: false,
          transport: 'http',
          baseUrl: 'https://example.test/mcp',
          authHeaderName: 'Authorization',
          authTokenEnv: 'MCP_GITHUB_TOKEN',
          trustDomain: 'owner',
          defaultRiskTier: 'L2_CONFIRM_REQUIRED'
        }
      ]
    }
  })
  expect(wrapper.text()).toContain('已保存')

  const status = wrapper.get('.mcp-status')
  expect(status.text()).toContain('重试中')
  await button(status, '探活').trigger('click')
  await flushPromises()
  expect(status.text()).toContain('就绪')
  expect(status.text()).toContain('1 个工具')

  await button(wrapper, '立即生成简报预览').trigger('click')
  await flushPromises()
  expect(fetchImpl).toHaveBeenCalledWith(
    '/api/jarvis/briefing/run',
    expect.objectContaining({
      method: 'POST',
      body: '{"kind":"manual","deliver":false,"force":true}'
    })
  )
  expect(wrapper.get('.briefing-preview strong').text()).toBe(report.title)
  expect(wrapper.get('.briefing-preview pre').text()).toBe(report.content)
  expect(wrapper.get('.briefing-preview pre').find('strong').exists()).toBe(false)
})

it('sends an attachment with the fallback message when the draft is blank', async () => {
  const turn = {
    type: 'turn_complete',
    result: { status: 'completed', replyText: '已查看', pendingApprovals: [] }
  }
  const chatPath = '/api/jarvis/chat/stream'
  const fetchImpl = vi.fn<typeof fetch>(async (request) => {
    const path = String(request).split('?')[0]
    if (path === chatPath) {
      return new Response('data: ' + JSON.stringify(turn) + '\n\n', {
        headers: { 'content-type': 'text/event-stream' }
      })
    }
    return chatLists[path] ? Response.json(chatLists[path]) : new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetchImpl)
  const wrapper = mount(NMessageProvider, {
    props: { duration: 0 },
    slots: { default: () => h(JarvisChatPage) },
    global: { stubs: { RouterLink: RouterLinkStub } }
  })
  await flushPromises()

  await wrapper.get('textarea[aria-label="对话消息"]').setValue('   ')
  expect(button(wrapper, '发送').attributes('disabled')).toBeDefined()
  const attachmentInput = wrapper.get<HTMLInputElement>('input[type="file"]')
  Object.defineProperty(attachmentInput.element, 'files', {
    value: [new File(['hello'], 'note.txt', { type: 'text/plain' })]
  })
  await attachmentInput.trigger('change')
  await vi.waitFor(() => expect(button(wrapper, '发送').attributes('disabled')).toBeUndefined())
  await wrapper.get('form.composer').trigger('submit')

  await vi.waitFor(() => expect(wrapper.text()).toContain('已查看'))
  const send = fetchImpl.mock.calls.find(([path]) => path === chatPath)
  expect(JSON.parse(String(send?.[1]?.body))).toMatchObject({
    sessionId: 'default',
    text: '请查看附件',
    attachments: [{ kind: 'file', name: 'note.txt', mime: 'text/plain', base64: 'aGVsbG8=' }]
  })
})

it('rebases a session persona switch on conflict and clears only that override on reset', async () => {
  const path = '/api/jarvis/settings'
  const originalBindings = {
    defaultPersonaId: 'default',
    devicePersonas: { 'win-pc-main': 'ruanxi' },
    groupPersonas: { '10001': 'ruanxi' },
    sessionPersonas: { 'web-other': 'xingcai' }
  }
  let snapshot: JarvisSettingsSnapshot = {
    schema: 1,
    version: 7,
    updatedAt: 100,
    quietHours: { enabled: true, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 },
    voice: { enabled: false, wakeWords: [], requireWakeWord: false, bargeInEnabled: true },
    zones: [],
    pushChannels: [],
    personaExtensions: { mood: true, rhythm: true, lifeInterests: true },
    personaBindings: originalBindings,
    qqOwnerMemorySync: true
  }
  const writes: { expectedVersion: number; settings: JarvisSettingsData }[] = []
  const fetchImpl = vi.fn<typeof fetch>(async (request, init) => {
    const route = String(request).split('?')[0]
    if (route === path && init?.method === 'PUT') {
      const write = JSON.parse(String(init.body)) as (typeof writes)[number]
      writes.push(write)
      if (writes.length === 1) {
        snapshot = {
          ...snapshot,
          version: 8,
          qqOwnerMemorySync: false,
          personaBindings: { ...originalBindings, sessionPersonas: { 'web-other': 'ruanxi' } }
        }
        return Response.json({ error: 'conflict' }, { status: 409 })
      }
      snapshot = { ...snapshot, ...write.settings, version: write.expectedVersion + 1 }
      return Response.json({ settings: snapshot })
    }
    if (route === path) return Response.json({ settings: snapshot })
    if (route === '/api/jarvis/personas') {
      return Response.json({
        available: true,
        personas: [
          { id: 'default', name: '希洛' },
          { id: 'xingcai', name: '星彩' },
          { id: 'ruanxi', name: '阮溪' }
        ]
      })
    }
    if (route === '/api/jarvis/chat/stream') {
      const frame = {
        type: 'turn_complete',
        result: { status: 'completed', replyText: '你好', pendingApprovals: [] }
      }
      return new Response(`data: ${JSON.stringify(frame)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' }
      })
    }
    return chatLists[route] ? Response.json(chatLists[route]) : new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetchImpl)
  const wrapper = mount(NMessageProvider, {
    props: { duration: 0 },
    attachTo: document.body,
    slots: { default: () => h(JarvisChatPage) },
    global: { stubs: { teleport: true, RouterLink: RouterLinkStub } }
  })
  await flushPromises()
  await wrapper.get('.session-list button[data-session-id="web-123"]').trigger('click')
  await flushPromises()
  const select = wrapper.get('[aria-label="当前会话人设"]')

  async function switchPersona(label: string) {
    await select.get('.n-base-selection').trigger('click')
    await flushPromises()
    const options = select.findAll('.n-base-select-option')
    expect(options.map((option) => option.text())).toEqual([
      '跟随全局默认（希洛）',
      '希洛',
      '星彩',
      '阮溪'
    ])
    await options.find((option) => option.text() === label)!.trigger('click')
    await flushPromises()
  }

  await switchPersona('星彩')
  expect(writes.map((write) => write.expectedVersion)).toEqual([7, 8])
  expect(writes[1].settings).toMatchObject({
    qqOwnerMemorySync: false,
    personaBindings: {
      ...originalBindings,
      sessionPersonas: { 'web-other': 'ruanxi', 'web-123': 'xingcai' }
    }
  })
  expect(select.get('.n-base-selection-label').text()).toContain('星彩')
  expect(wrapper.find('.prompts').exists()).toBe(true)

  await wrapper.get('textarea[aria-label="对话消息"]').setValue('你好')
  await wrapper.get('form.composer').trigger('submit')
  await flushPromises()
  expect(wrapper.get('.timeline-message:not(.user-message) .message-meta strong').text()).toBe(
    '星彩'
  )
  expect(wrapper.find('.prompts').exists()).toBe(false)

  await switchPersona('跟随全局默认（希洛）')
  expect(writes.map((write) => write.expectedVersion)).toEqual([7, 8, 9])
  expect(writes[2].settings.personaBindings).toEqual({
    ...originalBindings,
    sessionPersonas: { 'web-other': 'ruanxi' }
  })
  expect(select.get('.n-base-selection-label').text()).toContain('跟随全局默认（希洛）')
  expect(wrapper.get('.timeline-message:not(.user-message) .message-meta strong').text()).toBe(
    '星彩'
  )
})
