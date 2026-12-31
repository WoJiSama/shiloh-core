import { enableAutoUnmount, flushPromises, mount, type DOMWrapper } from '@vue/test-utils'
import { NAutoComplete, NInputNumber, NSelect } from 'naive-ui'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import ShilohDevicePanel from '../components/ShilohDevicePanel.vue'
import ShilohGroupGovernancePanel from '../components/ShilohGroupGovernancePanel.vue'
import ShilohTurnTracesPanel from '../components/ShilohTurnTracesPanel.vue'
import ShilohVibeSamplesPanel from '../components/ShilohVibeSamplesPanel.vue'
import ShilohChannelsPage from '../pages/ShilohChannelsPage.vue'
import ShilohMemoryPage from '../pages/ShilohMemoryPage.vue'
import ShilohPersonasPage from '../pages/ShilohPersonasPage.vue'
import type { JarvisSettingsSnapshot } from './preferencesApi'
import {
  fetchJarvisGovernanceStatus,
  type GroupGovernanceAuditEvent,
  type GroupGovernanceRule
} from './governanceApi'
import { fetchJarvisVibeSamples } from './vibeSamplesApi'
import { workspace } from './workspace'
import { parseWorkspace } from './workspaceModel'

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.removeItem('shiloh-console-token')
  workspace.reset()
})

const rule = {
  groupId: '33001111',
  enabled: true,
  dryRun: true,
  joinVerificationEnabled: true,
  joinTimeoutSeconds: 180,
  burstEnabled: true,
  burstMaxMessages: 6,
  burstWindowSeconds: 10,
  adGuardEnabled: true,
  adKeywords: ['带,逗号的关键词'],
  actionMode: 'warn',
  muteDurationSeconds: 600
} satisfies GroupGovernanceRule
const baseSettings = {
  quietHours: { enabled: true, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 },
  voice: { enabled: false, wakeWords: ['希洛'], requireWakeWord: true, bargeInEnabled: true },
  pushChannels: [],
  qqOwnerMemorySync: false
} satisfies Omit<JarvisSettingsSnapshot, 'schema' | 'version' | 'updatedAt'>
const phase9Settings = {
  groupGovernance: { enabled: true, rules: [rule] }
} satisfies Partial<JarvisSettingsSnapshot>

const governancePath = '/api/jarvis/governance/status'
const settingsPath = '/api/jarvis/settings'

function mockFetch(handler: (path: string, init?: RequestInit) => Response) {
  const fetchImpl = vi.fn<typeof fetch>(async (path, init) => handler(String(path), init))
  vi.stubGlobal('fetch', fetchImpl)
  return fetchImpl
}

function replySettings(
  settings: Omit<JarvisSettingsSnapshot, 'schema' | 'version' | 'updatedAt'> = baseSettings,
  version = 3
) {
  return Response.json({ settings: { ...settings, schema: 1, version, updatedAt: 800 } })
}

function button(wrapper: Pick<DOMWrapper<Element>, 'findAll'>, label: string) {
  const match = wrapper.findAll('button').find((entry) => entry.text() === label)
  if (!match) throw new Error('Missing button ' + label)
  return match
}

describe('Phase 9 API', () => {
  it('sends GET requests with signals and a console token', async () => {
    localStorage.setItem('shiloh-console-token', 'phase9-token')
    vi.resetModules()
    const client = await import('./governanceApi')
    const lists: Record<string, object> = {
      [governancePath]: { available: true, enabled: false, groups: [], events: [] }
    }
    const fetchImpl = mockFetch((path) => {
      expect(lists[path]).toBeDefined()
      return Response.json(lists[path])
    })
    const { signal } = new AbortController()
    await expect(client.fetchJarvisGovernanceStatus({ signal })).resolves.toEqual(
      lists[governancePath]
    )

    expect(fetchImpl.mock.calls.map(([path]) => path)).toEqual(Object.keys(lists))
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error'
      })
      expect(init?.signal).toBe(signal)
      expect(new Headers(init?.headers).get('x-console-token')).toBe('phase9-token')
    }
  })

  it('falls back to the HTTP status for non-JSON failures', async () => {
    mockFetch(() => new Response('unavailable', { status: 503 }))
    await expect(fetchJarvisGovernanceStatus()).rejects.toMatchObject({
      status: 503,
      message: '请求失败 (503)',
      details: {}
    })
  })
})

it('renders live governance and the newest 20 audit entries, then refreshes after saving rules', async () => {
  const account = { platform: 'qq', namespace: 'global', id: '1' }
  workspace.data.value = parseWorkspace({
    mode: 'standalone',
    version: 1,
    observedAt: 10,
    revision: 'r1',
    agents: [
      {
        id: 'owner',
        name: '希洛',
        personaId: 'default',
        personaName: '默认',
        conversations: [
          {
            scopeKey: JSON.stringify([
              'owner',
              account.platform,
              account.namespace,
              account.id,
              'group',
              rule.groupId
            ]),
            bindingToken: 'group-token',
            name: '晚间读书',
            binding: {
              source: 'configured',
              id: 'group-binding',
              revision: 'r1',
              agentId: 'owner',
              personaId: 'default',
              connectionId: 'qq',
              target: { kind: 'group', id: rule.groupId, account }
            }
          }
        ]
      }
    ],
    connections: [
      { id: 'qq', account, state: 'connected', conversationCount: 1, capabilities: [] }
    ],
    capabilities: [],
    cognition: { status: 'planned' },
    configState: {
      processEpoch: 'p1',
      loadedRevision: 'r1',
      storedRevision: 'r1',
      requiresRestart: false,
      phase: 'active'
    }
  })
  const events: GroupGovernanceAuditEvent[] = Array.from({ length: 22 }, (_, index) => ({
    id: `event-${index}`,
    groupId: rule.groupId,
    userId: `user-${index}`,
    trigger: index === 21 ? 'ad_guard' : 'burst_flood',
    outcome: index === 21 ? 'dry_run' : 'warned',
    detail: index === 21 ? '<strong>仅记录匹配结果</strong>' : `处置记录 ${index}`,
    dryRun: index === 21,
    occurredAt: 1000 + index * 1000
  }))
  let settings: Omit<JarvisSettingsSnapshot, 'schema' | 'version' | 'updatedAt'> = {
    ...baseSettings,
    ...phase9Settings,
    groupGovernance: { enabled: false, rules: [] }
  }
  const fetchImpl = mockFetch((path, init) => {
    if (path === settingsPath && init?.method === 'PUT') {
      const update = JSON.parse(String(init.body))
      expect(update.expectedVersion).toBe(3)
      settings = update.settings
      return replySettings(settings, 4)
    }
    if (path === settingsPath) return replySettings(settings)
    if (path === governancePath) {
      return Response.json({
        available: true,
        enabled: settings.groupGovernance?.enabled,
        groups: settings.groupGovernance?.rules.map((item) => ({
          ...item,
          pendingVerifications: 2,
          recentTriggerCount: 9
        })),
        events
      })
    }
    throw new Error(`Unexpected governance request ${path}`)
  })
  const wrapper = mount(ShilohGroupGovernancePanel, {
    attachTo: document.body,
    global: { stubs: { teleport: true } }
  })
  await flushPromises()
  expect(wrapper.get('.governance-status').text()).toContain('未启用')
  const audit = wrapper.findAll('.governance-event')
  expect(audit).toHaveLength(20)
  expect(audit[0]!.text()).toContain('广告拦截')
  expect(audit[0]!.text()).toContain('安全演练')
  expect(audit[0]!.text()).toContain('仅记录')
  expect(audit[0]!.text()).toContain('群 33001111 · 用户 user-21')
  expect(audit[0]!.get('time').attributes('datetime')).toBe(new Date(22000).toISOString())
  expect(audit[0]!.get('.governance-audit-detail').text()).toBe(events[21]!.detail)
  expect(audit[0]!.get('.governance-audit-detail').find('strong').exists()).toBe(false)
  expect(audit[19]!.text()).toContain('用户 user-2')
  await wrapper.get('[role="switch"][aria-label="启用事件驱动群治理"]').trigger('click')
  const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
  await button(wrapper, '新增群治理规则').trigger('click')
  await button(wrapper, '新增群治理规则').trigger('click')
  await button(wrapper.get('[aria-label="群治理规则 2"]'), '删除规则').trigger('click')
  await flushPromises()
  expect(confirmSpy).toHaveBeenCalled()
  expect(wrapper.find('[aria-label="群治理规则 2"]').exists()).toBe(false)

  const editor = wrapper.get('[aria-label="群治理规则 1"]')
  expect(wrapper.getComponent(NAutoComplete).props('options')).toContainEqual({
    value: rule.groupId,
    label: rule.groupId,
    displayLabel: '晚间读书（33001111）'
  })
  await editor.get('input[aria-label="群号"]').setValue(rule.groupId)
  expect(editor.get('[role="switch"][aria-label="安全演练模式"]').attributes('aria-checked')).toBe(
    'true'
  )
  for (const label of ['入群验证', '刷屏防护', '广告拦截']) {
    await editor.get(`[role="switch"][aria-label="${label}"]`).trigger('click')
  }
  await editor.get('textarea[aria-label="广告关键词（每行一个）"]').setValue(' 推广\n优惠券 ')
  const action = editor.getComponent(NSelect)
  expect(action.props('options')?.map((option) => option.value)).toEqual(['warn', 'mute', 'kick'])
  action.vm.$emit('update:value', 'mute')
  await nextTick()
  await wrapper.get('form.jarvis-settings').trigger('submit')
  await flushPromises()

  expect(settings.groupGovernance).toEqual({
    enabled: true,
    rules: [{ ...rule, actionMode: 'mute', adKeywords: ['推广', '优惠券'] }]
  })
  expect(wrapper.get('.governance-status').text()).toContain('已启用')
  const group = wrapper.get('.governance-group')
  for (const label of ['33001111', '安全演练', '入群验证', '刷屏防护', '广告拦截']) {
    expect(group.text()).toContain(label)
  }
  expect(group.findAll('dd').map((number) => number.text())).toEqual(['2', '9'])
  expect(wrapper.find('select').exists()).toBe(false)
  expect(fetchImpl.mock.calls.filter(([path]) => path === governancePath)).toHaveLength(2)
  await button(wrapper, '加载更多（剩余 2 条）').trigger('click')
  await flushPromises()
  expect(wrapper.findAll('.governance-event')).toHaveLength(22)
  await button(wrapper, '刷新').trigger('click')
  await flushPromises()
  expect(fetchImpl.mock.calls.filter(([path]) => path === governancePath)).toHaveLength(3)
})

describe('Phase 9 settings', () => {
  it('preserves all live Phase 9 settings when a runtime setting is saved', async () => {
    const settings = { ...baseSettings, ...phase9Settings }
    const fetchImpl = mockFetch((path, init) => {
      expect(path).toBe(settingsPath)
      return init?.method === 'PUT'
        ? replySettings(JSON.parse(String(init.body)).settings, 4)
        : replySettings(settings)
    })
    const wrapper = mount(JarvisSettingsPanel, { props: { section: 'runtime' } })
    await flushPromises()
    await wrapper.get('[role="switch"][aria-label="启用安静时段"]').trigger('click')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const [, init] = fetchImpl.mock.calls.find(([, options]) => options?.method === 'PUT')!
    expect(JSON.parse(String(init?.body))).toEqual({
      expectedVersion: 3,
      settings: { ...settings, doNotDisturb: false, quietHours: { ...settings.quietHours, enabled: false } }
    })
    expect(wrapper.text()).toContain('已保存')
  })

  it.each([
    {
      section: 'governance',
      path: 'groupGovernance',
      label: '启用事件驱动群治理',
      value: { enabled: true, rules: [] }
    }
  ] as const)(
    'adds only the mounted $section section to an older snapshot',
    async ({ section, path, label, value }) => {
      const fetchImpl = mockFetch((route, init) => {
        expect(route).toBe(settingsPath)
        return init?.method === 'PUT'
          ? replySettings(JSON.parse(String(init.body)).settings, 4)
          : replySettings()
      })
      const wrapper = mount(JarvisSettingsPanel, { props: { section } })
      await flushPromises()
      await wrapper.get(`[role="switch"][aria-label="${label}"]`).trigger('click')
      await wrapper.get('form').trigger('submit')
      await flushPromises()

      const [, init] = fetchImpl.mock.calls.find(([, options]) => options?.method === 'PUT')!
      expect(JSON.parse(String(init?.body))).toEqual({
        expectedVersion: 3,
        settings: { ...baseSettings, [path]: value }
      })
    }
  )
})

it('uses deep-link tabs and keeps other query parameters when the user switches tabs', async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/memory', component: ShilohMemoryPage },
      { path: '/personas', component: ShilohPersonasPage },
      { path: '/channels', component: ShilohChannelsPage },
      { path: '/:pathMatch(.*)*', component: { template: '<div />' } }
    ]
  })
  await router.push('/memory')
  const wrapper = mount(ShilohMemoryPage, {
    global: {
      plugins: [router],
      stubs: { ShilohMemoryPanel: true }
    }
  })
  expect(wrapper.get('h1').text()).toBe('长期记忆')
  expect(wrapper.find('.n-tabs-tab').exists()).toBe(false)

  await router.push('/channels?tab=governance')
  const channels = mount(ShilohChannelsPage, {
    global: {
      plugins: [router],
      stubs: { HostReadiness: true, JarvisSettingsPanel: true, ShilohGroupGovernancePanel: true }
    }
  })
  expect(channels.get('.n-tabs-tab--active').text()).toBe('事件驱动群治理')
  await channels.get('.n-tabs-tab[data-name="qq-kernel"]').trigger('click')
  await flushPromises()
  expect(router.currentRoute.value.query.tab).toBe('qq-kernel')
  await router.push('/channels')
  expect(channels.get('.n-tabs-tab--active').text()).toBe('连接与群功能')

  await router.push('/personas?tab=vibe')
  const personas = mount(ShilohPersonasPage, {
    global: { plugins: [router], stubs: { ShilohVibeSamplesPanel: true } }
  })
  expect(personas.get('.n-tabs-tab--active').text()).toBe('口吻样例')
})

it('requires explicit confirmation before sending a device revoke event', async () => {
  mockFetch(() => Response.json({ error: 'unavailable' }, { status: 503 }))
  const device = {
    deviceId: 'desktop',
    name: '书房电脑',
    ownerUserId: 'owner',
    platform: 'windows_pc',
    version: '1.0.0',
    connectedAt: 0,
    lastHeartbeatAt: 0,
    online: false,
    capabilities: []
  } as const
  const wrapper = mount(ShilohDevicePanel, {
    props: { devices: [device] },
    global: { stubs: { teleport: true } }
  })
  await flushPromises()
  await button(wrapper, '吊销').trigger('click')
  expect(wrapper.emitted('revoke')).toBeUndefined()
  expect(wrapper.get('[role="dialog"]').text()).toContain('书房电脑')
  await button(wrapper, '取消').trigger('click')
  expect(wrapper.emitted('revoke')).toBeUndefined()
  await button(wrapper, '吊销').trigger('click')
  await button(wrapper, '确认吊销').trigger('click')
  expect(wrapper.emitted('revoke')).toEqual([[device]])
})

const phase9Sources = import.meta.glob<string>(
  [
    '../components/{JarvisSettingsPanel,ShilohGroupGovernancePanel,ShilohVibeSamplesPanel,ShilohTurnTracesPanel}.vue',
    '../pages/{ShilohMemoryPage,ShilohChannelsPage,AuthPage}.vue',
    './{governance,vibeSamples,turnTraces}Api.ts'
  ],
  { eager: true, query: '?raw', import: 'default' }
)

it('keeps the all section focused on boundaries and blocks an invalid quiet interval', async () => {
  const fetchImpl = mockFetch((path, init) => {
    if (path !== settingsPath) return Response.json({}, { status: 404 })
    return init?.method === 'PUT'
      ? replySettings(JSON.parse(String(init.body)).settings, 4)
      : replySettings()
  })
  const wrapper = mount(JarvisSettingsPanel)
  await flushPromises()
  const endHour = wrapper
    .findAllComponents(NInputNumber)
    .find((input) => input.props('inputProps')?.['aria-label'] === '结束小时')!
  expect(endHour.props('max')).toBe(23)
  await endHour.setValue(24, 'value')
  expect(wrapper.text()).toContain('须为 0 到 23 的整数')
  await endHour.setValue(23, 'value')
  expect(wrapper.text()).toContain('安静时段的起始和结束时间需要不同')
  await wrapper.get('form').trigger('submit')
  expect(fetchImpl.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false)
  await endHour.setValue(7, 'value')
  const labels = wrapper.findAll('[role="switch"]').map((toggle) => toggle.attributes('aria-label'))
  for (const removed of ['启用目标主动追踪', '启用周度管家自省', '自动生成晚间日记', '情绪底色', '启用每日自动简报推送']) {
    expect(labels).not.toContain(removed)
  }
  await wrapper.get('[role="switch"][aria-label="免打扰"]').trigger('click')
  await wrapper.get('[role="switch"][aria-label="自动整理会话记忆"]').trigger('click')
  const idle = wrapper.findAllComponents(NInputNumber)
    .find(item => item.props('inputProps')?.['aria-label'] === '整理前空闲时间（分钟）')!
  await idle.setValue(15, 'value')
  await wrapper.get('[role="switch"][aria-label="启用事件驱动群治理"]').trigger('click')
  await wrapper.get('form').trigger('submit')
  await flushPromises()

  const save = fetchImpl.mock.calls.find(([, options]) => options?.method === 'PUT')![1]
  expect(JSON.parse(String(save?.body)).settings).toMatchObject({
    doNotDisturb: true,
    memoryConsolidation: { enabled: false, idleThresholdMs: 900000 },
    groupGovernance: { enabled: true }
  })
})

it('adds, disables and confirms deletion of a vibe sample, and encodes list filters and delete IDs', async () => {
  let saved: Record<string, unknown> | undefined
  const fetchImpl = mockFetch((_path, init) => {
    if (init?.method === 'POST') {
      saved = {
          id: 'sample/1',
          agentId: 'shiloh',
          personaId: 'default',
          scopeKind: 'any',
          note: '',
          sourceMessageId: 'source/1',
          enabled: true,
          createdAt: 100,
          ...JSON.parse(String(init.body))
      }
      return Response.json({ ok: true, sample: saved })
    }
    if (init?.method === 'DELETE') {
      saved = undefined
      return Response.json({ ok: true })
    }
    return Response.json({ samples: saved ? [saved] : [] })
  })
  const wrapper = mount(ShilohVibeSamplesPanel, { global: { stubs: { teleport: true } } })
  await flushPromises()
  await wrapper.get('textarea[aria-label="偏好的说法"]').setValue('今天辛苦了')
  await wrapper.get('textarea[aria-label="需要避免的说法"]').setValue('收到指令')
  await wrapper.get('input[aria-label="场景标签"]').setValue('群聊')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  const toggle = wrapper.get('[role="switch"]')
  expect(toggle.attributes('aria-checked')).toBe('true')
  await toggle.trigger('click')
  await flushPromises()
  expect(toggle.attributes('aria-checked')).toBe('false')
  const update = JSON.parse(String(fetchImpl.mock.lastCall?.[1]?.body))
  expect(update).toMatchObject({
    id: 'sample/1',
    enabled: false,
    scenarioTag: '群聊',
    badExample: '收到指令'
  })
  expect(update).not.toHaveProperty('sourceMessageId')
  expect(update).not.toHaveProperty('agentId')
  expect(update).not.toHaveProperty('createdAt')
  await fetchJarvisVibeSamples({ personaId: 'persona#1', enabledOnly: false })
  expect(fetchImpl).toHaveBeenLastCalledWith(
    '/api/jarvis/vibe-samples?personaId=persona%231&enabledOnly=false',
    expect.objectContaining({ method: 'GET' })
  )
  await button(wrapper, '删除').trigger('click')
  expect(fetchImpl.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false)
  await button(wrapper, '确认删除').trigger('click')
  await flushPromises()
  expect(fetchImpl).toHaveBeenLastCalledWith(
    '/api/jarvis/vibe-samples/sample%2F1',
    expect.objectContaining({ method: 'DELETE' })
  )
  expect(wrapper.text()).toContain('暂无口吻样例')
})

it('shows turn latency, cache and tool statistics alongside recent trace rows', async () => {
  const fetchImpl = mockFetch(() =>
    Response.json({
      available: true,
      stats: {
        totalTurns: 3,
        avgDurationMs: 200,
        p50DurationMs: 150,
        p95DurationMs: 300,
        totalInputTokens: 200,
        cacheHitRatio: 0.5,
        topFailedTools: [{ name: 'ping', count: 2 }]
      },
      traces: [
        {
          turnId: 'turn-1',
          status: 'failed',
          platform: 'qq',
          mode: 'public_addressed',
          startedAt: 100,
          rounds: 2,
          toolCallsExecuted: 1,
          toolCalls: [{ name: 'ping' }],
          recalledMemories: [
            { id: 'memory-one', rrfScore: 0.02, vectorScore: 0.93, bm25Score: 0.9, injected: true, truncated: true },
            { id: '[内容包含敏感凭据，已拦截]', injected: false }
          ],
          activePersonaExtensions: ['mood'],
          suppressedPersonaExtensions: ['rhythm'],
          durationMs: 300
        }
      ]
    })
  )
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/memory', component: ShilohMemoryPage },
    { path: '/personas', component: ShilohPersonasPage },
    { path: '/channels', component: ShilohChannelsPage }
  ] })
  await router.push('/memory')
  const wrapper = mount(ShilohTurnTracesPanel, { global: { plugins: [router] } })
  await flushPromises()
  expect(fetchImpl).toHaveBeenCalledWith(
    '/api/jarvis/traces?limit=30&sinceHours=24',
    expect.objectContaining({ method: 'GET' })
  )
  expect(wrapper.text()).toContain('50%')
  expect(wrapper.text()).toContain('ping · 2 次')
  expect(wrapper.get('tbody').text()).toContain('群聊点名')
  expect(wrapper.get('tbody').text()).toContain('300 ms')
  await wrapper.get('tbody button').trigger('click')
  expect(wrapper.text()).toContain('已注入（已精简）')
  expect(wrapper.text()).toContain('未注入')
  expect(wrapper.text()).toContain('0.9300')
  expect(wrapper.text()).toContain('mood')
  expect(wrapper.text()).toContain('rhythm')
  expect(wrapper.findAll('tbody a').map(a => a.attributes('href'))).toEqual(['/memory?id=memory-one'])
  expect(wrapper.text()).toContain('调整口吻样例')
  expect(wrapper.text()).toContain('查看群治理')
})

it('warns before sending a test push with unsaved changes and surfaces extension load errors', async () => {
  const fetchImpl = mockFetch((path) => {
    if (path === settingsPath) return replySettings({ ...baseSettings, qqKernel: {
      enabled: true, ownerPrivateEnabled: true, groupChatEnabled: true,
      defaultGroupParticipation: 'lightweight_natural', groupCooldownMs: 45000,
      wakeAliases: ['Hespera'], defaultGroupExtensions: [], groupPolicies: []
    } })
    if (path === '/api/jarvis/extensions') return new Response('boom', { status: 502 })
    return Response.json({ receipts: [] })
  })
  const wrapper = mount(JarvisSettingsPanel, { props: { section: 'all' } })
  await flushPromises()
  expect(wrapper.text()).toContain('加载扩展包失败')
  await wrapper.get('[role="switch"][aria-label="免打扰"]').trigger('click')
  await button(wrapper, '发送测试推送').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('请先保存配置后再发送测试推送')
  expect(fetchImpl.mock.calls.some(([path]) => path === '/api/jarvis/mobile/push/test')).toBe(false)
})

it.each(Object.entries(phase9Sources))(
  'keeps %s free of raw HTML, native selects and legacy labels',
  (_path, source) => {
    expect(source).not.toMatch(/\bv-html\b|<select\b|bl[-_](?:chat|agent)|贾维斯|机器人控制台/iu)
  }
)
