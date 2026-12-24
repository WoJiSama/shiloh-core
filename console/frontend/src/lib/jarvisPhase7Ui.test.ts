import { enableAutoUnmount, flushPromises, mount, type DOMWrapper } from '@vue/test-utils'
import { NAutoComplete } from 'naive-ui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import settingsPanelSource from '../components/JarvisSettingsPanel.vue?raw'
import { hasUnsavedChanges } from '../composables/useUnsavedGuard'
import { ApiError } from './api'
import {
  fetchMountedExtensions,
  type CapabilityExtensionManifest,
  type JarvisSettingsSnapshot,
  type QqKernelSettings
} from './jarvisPhase5Api'
import apiSource from './jarvisPhase5Api.ts?raw'
import testSource from './jarvisPhase7Ui.test.ts?raw'

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.removeItem('shiloh-console-token')
})

const extensions = [
  {
    id: 'qq-media-relay',
    name: 'QQ Media Relay',
    version: '1.0.0',
    category: 'media',
    description: 'Media previews for QQ groups',
    defaultRiskTier: 'L0_READ'
  },
  {
    id: 'qq-dice',
    name: 'QQ Dice',
    version: '1.0.0',
    category: 'dice',
    description: 'Dice rolls for QQ groups',
    defaultRiskTier: 'L1_SAFE_WRITE'
  },
  {
    id: 'qq-games',
    name: 'QQ Games',
    version: '1.0.0',
    category: 'games',
    description: 'Games for QQ groups',
    defaultRiskTier: 'L1_SAFE_WRITE'
  }
] satisfies CapabilityExtensionManifest[]
const catalog = { available: true, extensions }
const existingSettings = {
  quietHours: { enabled: false, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 },
  voice: { enabled: false, wakeWords: [], requireWakeWord: false, bargeInEnabled: true },
  personaExtensions: { mood: false, rhythm: true, lifeInterests: true },
  qqOwnerMemorySync: false,
  zones: [],
  pushChannels: []
}
const legacySettings = {
  ...existingSettings,
  schema: 1,
  version: 7,
  updatedAt: 100
} satisfies JarvisSettingsSnapshot
const qqKernel = {
  enabled: true,
  ownerPrivateEnabled: false,
  groupChatEnabled: true,
  retireLegacyPersonaLoop: true,
  defaultGroupParticipation: 'addressed_only',
  groupCooldownMs: 15500,
  wakeAliases: ['希洛', 'shiloh'],
  defaultGroupExtensions: ['qq-media-relay', 'qq-dice', 'unmounted-pack'],
  groupPolicies: [
    {
      groupId: '10001',
      enabled: false,
      participationMode: 'addressed_only',
      cooldownMs: 6250,
      enabledExtensions: ['unmounted-pack'],
      disabledExtensions: ['qq-games']
    }
  ]
} satisfies QqKernelSettings
const settingsSnapshot = { ...legacySettings, qqKernel }
const personaBindings = {
  defaultPersonaId: 'default',
  devicePersonas: { 'prod-shiloh-hub': 'xingcai' },
  groupPersonas: { '10001': 'ruanxi' },
  sessionPersonas: { 'web-123': 'xingcai' }
}

function mockSettings(
  snapshot: JarvisSettingsSnapshot,
  getCatalog: () => Response | Promise<Response> = () => Response.json(catalog)
) {
  const fetchImpl = vi.fn<typeof fetch>(async (path, init) => {
    if (path === '/api/jarvis/extensions' && init?.method === 'GET') return getCatalog()
    if (path === '/api/jarvis/devices') {
      return Response.json({ devices: [{ deviceId: 'win-pc-main', name: '主力电脑' }] })
    }
    if (path === '/api/jarvis/personas') {
      return Response.json({
        available: true,
        personas: [
          { id: 'default', name: '希洛' },
          { id: 'xingcai', name: '星彩' },
          { id: 'ruanxi', name: '阮溪' }
        ]
      })
    }
    if (path === '/api/jarvis/mcp/servers') return Response.json({ servers: [] })
    if (path === '/api/jarvis/settings' && init?.method === 'GET') {
      return Response.json({ settings: snapshot })
    }
    if (path === '/api/jarvis/settings' && init?.method === 'PUT') {
      const { settings, expectedVersion } = JSON.parse(String(init.body))
      return Response.json({
        settings: { ...settings, schema: 1, version: expectedVersion + 1, updatedAt: 200 }
      })
    }
    throw new Error(`Unexpected request for ${String(path)}`)
  })
  vi.stubGlobal('fetch', fetchImpl)
  return fetchImpl
}

function savedPayload(fetchImpl: ReturnType<typeof mockSettings>) {
  const saves = fetchImpl.mock.calls.filter(
    ([path, init]) => path === '/api/jarvis/settings' && init?.method === 'PUT'
  )
  expect(saves).toHaveLength(1)
  return JSON.parse(String(saves[0][1]?.body))
}

function button(wrapper: Pick<DOMWrapper<Element>, 'findAll'>, label: string) {
  const match = wrapper.findAll('button').find((entry) => entry.text() === label)
  if (!match) throw new Error(`Missing button ${label}`)
  return match
}

async function selectOption(
  wrapper: Pick<DOMWrapper<Element>, 'get'>,
  label: string,
  text: string
) {
  const select = wrapper.get(`[aria-label="${label}"]`)
  await select.get('.n-base-selection').trigger('click')
  await flushPromises()
  const option = select.findAll('.n-base-select-option').find((entry) => entry.text() === text)
  if (!option) throw new Error(`Missing option ${text} for ${label}`)
  await option.trigger('click')
}

describe('fetchMountedExtensions', () => {
  it('loads the catalog with console auth and parses the manifests', async () => {
    localStorage.setItem('shiloh-console-token', 'test-token')
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(catalog))
    vi.stubGlobal('fetch', fetchImpl)

    await expect(fetchMountedExtensions()).resolves.toEqual(catalog)
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      '/api/jarvis/extensions',
      expect.objectContaining({
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error'
      })
    )
    const headers = new Headers(fetchImpl.mock.calls[0][1]?.headers)
    expect(headers.get('x-console-token')).toBe('test-token')
    expect(headers.get('accept')).toBe('application/json')
  })

  it('reports HTTP errors through the console API error type', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ error: 'not_found' }, { status: 404 }))

    const result = fetchMountedExtensions({ fetchImpl })
    await expect(result).rejects.toBeInstanceOf(ApiError)
    await expect(result).rejects.toMatchObject({ status: 404, message: 'not_found' })
  })

  it('rejects a response with a malformed extension list', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ available: true, extensions: [null] }))

    await expect(fetchMountedExtensions({ fetchImpl })).rejects.toThrow('扩展包接口返回格式无效')
  })
})

describe('QQ kernel settings', () => {
  it('renders the routing controls and saves the exact edited QQ kernel and group overrides', async () => {
    const fetchImpl = mockSettings(settingsSnapshot)
    const wrapper = mount(JarvisSettingsPanel, {
      attachTo: document.body,
      global: { stubs: { teleport: true } }
    })
    await flushPromises()

    const section = wrapper.get('section[aria-labelledby="qq-kernel-title"]')
    const switches = section.findAll('[role="switch"]')
    expect(
      switches
        .slice(0, 4)
        .map((entry) => [entry.attributes('aria-label'), entry.attributes('aria-checked')])
    ).toEqual([
      ['启用 QQ 渠道 AgentKernel 接管', 'true'],
      ['QQ 本人私聊管家（共享记忆 / 控设备 / QQ 内审批）', 'false'],
      ['QQ 群聊安全隔离接入（public 域）', 'true'],
      ['彻底退役旧拟人硬编码循环', 'true']
    ])
    const checkboxes = section.findAll('[role="checkbox"]')
    expect(
      checkboxes.map((box) => [box.attributes('aria-label'), box.attributes('aria-checked')])
    ).toEqual([
      ['QQ Media Relay', 'true'],
      ['QQ Dice', 'true'],
      ['QQ Games', 'false']
    ])
    expect(section.findAll('.qq-extension-list .n-tag').map((tag) => tag.text())).toEqual([
      'L0_READ',
      'L1_SAFE_WRITE',
      'L1_SAFE_WRITE'
    ])

    await section.get('[role="switch"][aria-label="彻底退役旧拟人硬编码循环"]').trigger('click')
    await selectOption(section, '默认群聊参与模式', '轻度自然参与（带冷却防刷屏）')
    expect(section.text()).toContain(
      '@ 机器人、引用回复、句首叫名字或延续刚进行的对话均立即响应，不受冷却影响；名字在句中或句尾时会结合近期对话判断（如「咬咬希洛」）。防刷屏冷却与每小时上限仅限制无人点名时的主动插话，连续插话无人接茬时会自动收紧节奏并优先用表情表态。'
    )
    const cooldown = section.get<HTMLInputElement>('input[aria-label="主动插话防刷屏冷却（秒）"]')
    expect(cooldown.element.value).toBe('15.5')
    await cooldown.setValue('22.75')
    await section.get('input[aria-label="唤醒别名（逗号分隔）"]').setValue('希洛， shiloh, 小希 , ')
    await button(section, '全部停用').trigger('click')
    expect(checkboxes.every((box) => box.attributes('aria-checked') === 'false')).toBe(true)
    await button(section, '全部启用').trigger('click')
    expect(checkboxes.every((box) => box.attributes('aria-checked') === 'true')).toBe(true)
    await section.get('[role="checkbox"][aria-label="QQ Dice"]').trigger('click')

    await button(section, '新增群策略').trigger('click')
    const group = section.get('[role="group"][aria-label="群策略 2"]')
    await group.get('input[aria-label="群号"]').setValue(' 123456789 ')
    await selectOption(group, '群参与模式', '仅 @ / 回复 / 唤醒词触发（推荐）')
    await selectOption(group, '为本群启用的扩展', 'QQ Dice')
    await selectOption(group, '为本群停用的扩展', 'QQ Games')
    await button(section, '新增群策略').trigger('click')
    await button(section.get('[role="group"][aria-label="群策略 3"]'), '删除群策略').trigger(
      'click'
    )

    await button(wrapper, '保存设置').trigger('click')
    await flushPromises()

    expect(savedPayload(fetchImpl)).toEqual({
      expectedVersion: legacySettings.version,
      settings: {
        ...existingSettings,
        qqKernel: {
          ...qqKernel,
          retireLegacyPersonaLoop: false,
          defaultGroupParticipation: 'lightweight_natural',
          groupCooldownMs: 22750,
          wakeAliases: ['希洛', 'shiloh', '小希'],
          defaultGroupExtensions: ['unmounted-pack', 'qq-media-relay', 'qq-games'],
          groupPolicies: [
            ...qqKernel.groupPolicies,
            {
              groupId: '123456789',
              enabled: true,
              participationMode: 'addressed_only',
              enabledExtensions: ['qq-dice'],
              disabledExtensions: ['qq-games']
            }
          ]
        }
      }
    })
    expect(wrapper.text()).toContain('已保存')
  })

  it('renders and saves settings while the catalog loads and falls back to an empty list on 404', async () => {
    let respond!: (response: Response) => void
    const catalogResponse = new Promise<Response>((resolve) => {
      respond = resolve
    })
    const fetchImpl = mockSettings(settingsSnapshot, () => catalogResponse)
    const wrapper = mount(JarvisSettingsPanel)
    await flushPromises()

    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/jarvis/extensions',
      expect.objectContaining({ method: 'GET' })
    )
    expect(wrapper.get('input[aria-label="起始小时"]').element).toHaveProperty('value', '23')
    expect(button(wrapper, '保存设置').attributes('disabled')).toBeUndefined()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(savedPayload(fetchImpl).settings.qqKernel).toEqual(qqKernel)

    respond(new Response(null, { status: 404 }))
    await flushPromises()
    expect(wrapper.findAll('[role="checkbox"]')).toHaveLength(0)
    expect(wrapper.text()).toContain('暂无可用的扩展包')
    expect(wrapper.text()).toContain('已保存')
  })

  it('starts with QQ defaults on a legacy snapshot and saves them after a QQ edit', async () => {
    const fetchImpl = mockSettings(legacySettings)
    const wrapper = mount(JarvisSettingsPanel)
    await flushPromises()

    expect(fetchImpl.mock.calls.some(([path]) => path === '/api/jarvis/extensions')).toBe(false)
    await button(wrapper, '加载扩展包').trigger('click')
    await flushPromises()
    expect(
      wrapper.get('[role="checkbox"][aria-label="QQ Media Relay"]').attributes('aria-checked')
    ).toBe('true')
    expect(wrapper.get('[role="checkbox"][aria-label="QQ Games"]').attributes('aria-checked')).toBe(
      'false'
    )
    await wrapper.get('[role="switch"][aria-label="彻底退役旧拟人硬编码循环"]').trigger('click')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(savedPayload(fetchImpl).settings.qqKernel).toEqual({
      enabled: true,
      ownerPrivateEnabled: true,
      groupChatEnabled: true,
      retireLegacyPersonaLoop: false,
      defaultGroupParticipation: 'addressed_only',
      groupCooldownMs: 45000,
      wakeAliases: ['希洛', 'shiloh'],
      defaultGroupExtensions: ['qq-media-relay', 'qq-dice'],
      groupPolicies: []
    })
  })
})

it.each([
  ['personas', ['persona-bindings-title']],
  ['qq', ['qq-kernel-title']],
  ['memory', ['journal-settings-title', 'memory-consolidation-title']],
  ['mcp', ['mcp-settings-title']],
  [
    'runtime',
    [
      'quiet-hours-title',
      'persona-title',
      'briefing-settings-title',
      'voice-settings-title',
      'zones-title',
      'push-channels-title'
    ]
  ],
  ['all', null]
] as const)('preserves session bindings when saving section %s', async (section, blockIds) => {
  const fetchImpl = mockSettings({ ...settingsSnapshot, personaBindings })
  const wrapper = mount(JarvisSettingsPanel, { props: { section } })
  await flushPromises()

  if (blockIds) {
    expect(
      wrapper.findAll('.settings-section').map((block) => block.attributes('aria-labelledby'))
    ).toEqual(blockIds)
  } else {
    expect(wrapper.findAll('.settings-section')).toHaveLength(14)
  }
  await wrapper.get('form').trigger('submit')
  await flushPromises()

  expect(savedPayload(fetchImpl)).toEqual({
    expectedVersion: legacySettings.version,
    settings: { ...existingSettings, personaBindings, qqKernel }
  })
})

it('shares one read and serializes saves across mounted settings panels without dropping draft edits', async () => {
  let snapshot = legacySettings as JarvisSettingsSnapshot
  const fetchImpl = vi.fn<typeof fetch>(async (path, init) => {
    expect(path).toBe('/api/jarvis/settings')
    if (init?.method === 'GET') return Response.json({ settings: snapshot })
    const { expectedVersion, settings } = JSON.parse(String(init?.body))
    if (expectedVersion !== snapshot.version) {
      return Response.json({ error: 'version_conflict' }, { status: 409 })
    }
    snapshot = { ...settings, schema: 1, version: expectedVersion + 1, updatedAt: 200 }
    return Response.json({ settings: snapshot })
  })
  vi.stubGlobal('fetch', fetchImpl)
  const runtime = mount(JarvisSettingsPanel, { props: { section: 'runtime' } })
  const memory = mount(JarvisSettingsPanel, { props: { section: 'memory' } })
  const sibling = mount(JarvisSettingsPanel, { props: { section: 'memory' } })
  await flushPromises()
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(hasUnsavedChanges()).toBe(false)

  const culture = '[role="switch"][aria-label="群文化与名场面感知"]'
  const journal = '[role="switch"][aria-label="自动生成晚间日记"]'
  expect(runtime.get(culture).attributes('aria-checked')).toBe('true')
  await runtime.get(culture).trigger('click')
  await memory.get(journal).trigger('click')
  expect(hasUnsavedChanges()).toBe(true)
  await Promise.all([runtime.get('form').trigger('submit'), memory.get('form').trigger('submit')])
  await flushPromises()

  const saves = fetchImpl.mock.calls.filter(([, options]) => options?.method === 'PUT')
  expect(saves.map(([, options]) => JSON.parse(String(options?.body)).expectedVersion)).toEqual([7, 8])
  expect(snapshot.personaExtensions.groupCulture).toBe(false)
  expect(snapshot.journal?.enabled).toBe(true)
  expect(sibling.get(journal).attributes('aria-checked')).toBe('true')
  expect(sibling.get(culture).attributes('aria-checked')).toBe('false')
  expect(hasUnsavedChanges()).toBe(false)
})

it('edits a session binding and suggests paired device IDs while accepting a custom ID', async () => {
  const fetchImpl = mockSettings({ ...settingsSnapshot, personaBindings })
  const wrapper = mount(JarvisSettingsPanel, {
    attachTo: document.body,
    props: { section: 'personas' },
    global: { stubs: { teleport: true } }
  })
  await flushPromises()

  expect(wrapper.get<HTMLInputElement>('input[aria-label="会话 ID 1"]').element.value).toBe(
    'web-123'
  )
  const sessionId = 'web-' + 'a'.repeat(124)
  await button(wrapper, '添加会话绑定').trigger('click')
  await wrapper.get('input[aria-label="会话 ID 2"]').setValue(sessionId)
  await selectOption(wrapper, '会话绑定人设 2', '阮溪 (ruanxi)')
  await wrapper.get('button[aria-label="移除Web 会话绑定 1"]').trigger('click')

  await button(wrapper, '添加设备绑定').trigger('click')
  const device = wrapper.findAllComponents(NAutoComplete)[1]
  expect(device.props('options')).toContainEqual({
    value: 'win-pc-main',
    label: 'win-pc-main',
    displayLabel: '主力电脑（win-pc-main）'
  })
  await device.get('input').setValue('win-pc-main')
  await button(wrapper, '添加设备绑定').trigger('click')
  await wrapper.get('input[aria-label="设备 ID 3"]').setValue('custom-node')

  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(savedPayload(fetchImpl).settings.personaBindings).toEqual({
    ...personaBindings,
    devicePersonas: {
      ...personaBindings.devicePersonas,
      'win-pc-main': 'default',
      'custom-node': 'default'
    },
    sessionPersonas: { [sessionId]: 'ruanxi' }
  })
})

it('keeps edits when switching categories in the runtime form', async () => {
  const fetchImpl = mockSettings({ ...settingsSnapshot, personaBindings })
  const wrapper = mount(JarvisSettingsPanel, {
    props: { section: 'runtime', layout: 'categorized' }
  })
  await flushPromises()

  await wrapper.get('input[aria-label="起始小时"]').setValue('22')
  await button(wrapper, '语音与唤醒').trigger('click')
  expect(wrapper.find('#quiet-hours-title').exists()).toBe(false)
  expect(wrapper.find('#voice-settings-title').exists()).toBe(true)
  await wrapper.get('[role="switch"][aria-label="启用打断"]').trigger('click')

  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(savedPayload(fetchImpl).settings).toMatchObject({
    personaBindings,
    quietHours: { sleepFrom: 22 },
    voice: { bargeInEnabled: false }
  })
})

it('keeps the edited frontend sources free of raw HTML directives', () => {
  const directive = ['v', 'html'].join('-')
  for (const source of [apiSource, settingsPanelSource, testSource]) {
    expect(source).not.toContain(directive)
  }
})
