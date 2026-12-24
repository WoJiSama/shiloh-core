import {
  enableAutoUnmount,
  flushPromises,
  mount,
  RouterLinkStub,
  type DOMWrapper
} from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NSelect } from 'naive-ui'
import ShilohDevicePanel from '../components/ShilohDevicePanel.vue'
import devicePanelSource from '../components/ShilohDevicePanel.vue?raw'
import chatPageSource from '../pages/JarvisChatPage.vue?raw'
import { ApiError } from './api'
import type { JarvisDeviceSummary } from './jarvisApi'
import {
  fetchCrossDeviceTasks,
  fetchDeviceUpdates,
  fetchLatestNodeRelease,
  isDeviceOutdated,
  notifyDevice,
  submitCrossDeviceTask,
  triggerDeviceUpdate,
  type CrossDeviceTaskRecord,
  type DeviceUpdateRecord,
  type DeviceUpdateResponse,
  type NodeReleaseManifest
} from './jarvisPhase6bApi'

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.removeItem('shiloh-console-token')
})

const now = Date.UTC(2026, 0, 1)
const release = {
  schema: 1,
  releaseId: 'release-2',
  version: '2.0.0',
  commit: 'release-commit',
  createdAt: now,
  tarballFile: 'shiloh-node.tar.gz',
  sha256: 'a'.repeat(64),
  sizeBytes: 4096,
  files: {}
} satisfies NodeReleaseManifest

const onlineDevice = {
  deviceId: 'nas-home',
  name: '家庭 NAS',
  ownerUserId: 'owner',
  platform: 'nas',
  online: true,
  version: '1.0.0',
  connectedAt: now,
  lastHeartbeatAt: now,
  capabilities: []
} satisfies JarvisDeviceSummary

const offlineDevice = {
  ...onlineDevice,
  deviceId: 'desktop',
  name: '书房电脑',
  platform: 'windows_pc',
  online: false,
  connectedAt: 0,
  lastHeartbeatAt: 0,
  lastSeenAt: now
} satisfies JarvisDeviceSummary

const legacyDevice = {
  deviceId: 'server',
  name: '工作服务器',
  ownerUserId: 'owner',
  platform: 'linux_server',
  version: release.version,
  connectedAt: now,
  lastHeartbeatAt: now,
  capabilities: []
} satisfies JarvisDeviceSummary

const update = {
  updateId: 'update-1',
  ownerUserId: 'owner',
  deviceId: onlineDevice.deviceId,
  fromVersion: onlineDevice.version,
  targetVersion: release.version,
  releaseId: release.releaseId,
  status: 'queued',
  createdAt: now,
  updatedAt: now
} satisfies DeviceUpdateRecord

const taskInput = {
  targetDeviceId: onlineDevice.deviceId,
  title: '检查磁盘',
  instruction: '报告磁盘使用情况'
}
const task = {
  ...taskInput,
  taskId: 'task-1',
  ownerUserId: 'owner',
  sourceDeviceId: 'web-console',
  status: 'completed',
  resultSummary: '<span data-task-result>磁盘状态正常</span>',
  createdAt: now,
  updatedAt: now
} satisfies CrossDeviceTaskRecord

const updateResult = {
  ok: true,
  releaseId: release.releaseId,
  targetVersion: release.version,
  dispatched: [update],
  skipped: [{ deviceId: legacyDevice.deviceId, reason: 'already_up_to_date' }]
} satisfies DeviceUpdateResponse
const taskResult = { ok: true, task }
const notifyInput = {
  title: '希洛控制台',
  message: '测试气泡',
  severity: 'info',
  mood: 'neutral'
} as const
const encodedDeviceId = 'nas/客厅 #1'
const batchInput = { allOutdated: true, confirmed: true }
const apiCases = [
  {
    path: '/api/jarvis/devices/releases/latest',
    method: 'GET',
    request: fetchLatestNodeRelease,
    response: { available: true, release }
  },
  {
    path: '/api/jarvis/devices/update',
    method: 'POST',
    request: () => triggerDeviceUpdate(batchInput),
    body: batchInput,
    response: updateResult
  },
  {
    path: '/api/jarvis/devices/updates?limit=4',
    method: 'GET',
    request: () => fetchDeviceUpdates(4),
    response: { available: true, updates: [update] }
  },
  {
    path: '/api/jarvis/devices/tasks?limit=7',
    method: 'GET',
    request: () => fetchCrossDeviceTasks(7),
    response: { available: true, tasks: [task] }
  },
  {
    path: '/api/jarvis/devices/tasks',
    method: 'POST',
    request: () => submitCrossDeviceTask(taskInput),
    body: taskInput,
    response: taskResult
  },
  {
    path: '/api/jarvis/devices/nas%2F%E5%AE%A2%E5%8E%85%20%231/notify',
    method: 'POST',
    request: () => notifyDevice(encodedDeviceId, notifyInput),
    body: notifyInput,
    response: { ok: true, delivered: true }
  }
]

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

describe('Phase 6B device API', () => {
  it.each(apiCases)(
    'authenticates $method $path and reads its response',
    async ({ path, method, request, response, body }) => {
      localStorage.setItem('shiloh-console-token', 'console-secret')
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(json(response))
      vi.stubGlobal('fetch', fetchMock)

      await expect(request()).resolves.toEqual(response)
      expect(fetchMock).toHaveBeenCalledOnce()
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe(path)
      expect(init).toMatchObject({
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error'
      })
      const headers = new Headers(init?.headers)
      expect(headers.get('x-console-token')).toBe('console-secret')
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.get('content-type')).toBe(body ? 'application/json' : null)
      expect(init?.body).toBe(body ? JSON.stringify(body) : undefined)
    }
  )

  it.each(apiCases)('preserves HTTP error details for $method $path', async ({ request }) => {
    const details = { error: '设备服务不可用', code: 'unavailable' }
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(json(details, 503)))

    const result = request()
    await expect(result).rejects.toBeInstanceOf(ApiError)
    await expect(result).rejects.toMatchObject({ status: 503, message: details.error, details })
  })

  it('uses cookie credentials without a token or an omitted limit', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ available: false, updates: [] }))
      .mockResolvedValueOnce(json({ available: false, tasks: [] }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchDeviceUpdates()).resolves.toEqual({ available: false, updates: [] })
    await expect(fetchCrossDeviceTasks()).resolves.toEqual({ available: false, tasks: [] })
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      '/api/jarvis/devices/updates',
      '/api/jarvis/devices/tasks'
    ])
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.credentials).toBe('same-origin')
      expect(new Headers(init?.headers).has('x-console-token')).toBe(false)
    }
  })

  it('reports unauthorized responses even when the response has no JSON body', async () => {
    const unauthorized = vi.fn()
    window.addEventListener('console:unauthorized', unauthorized)
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 401 }))
    )

    try {
      await expect(fetchLatestNodeRelease()).rejects.toMatchObject({
        status: 401,
        message: '请求失败 (401)'
      })
      expect(unauthorized).toHaveBeenCalledOnce()
    } finally {
      window.removeEventListener('console:unauthorized', unauthorized)
    }
  })

  it('marks any version mismatch when a release is available', () => {
    expect(isDeviceOutdated('1.0.0', release.version)).toBe(true)
    expect(isDeviceOutdated('2.1.0', release.version)).toBe(true)
    expect(isDeviceOutdated('', release.version)).toBe(true)
    expect(isDeviceOutdated(release.version, release.version)).toBe(false)
    expect(isDeviceOutdated('1.0.0', null)).toBe(false)
    expect(isDeviceOutdated('1.0.0')).toBe(false)
    expect(isDeviceOutdated('1.0.0', '')).toBe(false)
  })
})

function mockPanelApi(
  hostedRelease: NodeReleaseManifest | null = release,
  receipt: DeviceUpdateResponse = updateResult
) {
  const updates: DeviceUpdateRecord[] = []
  const tasks: CrossDeviceTaskRecord[] = []
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const { pathname } = new URL(String(input), 'http://localhost')
    switch (`${init?.method} ${pathname}`) {
      case 'GET /api/jarvis/devices/releases/latest':
        return json({ available: true, release: hostedRelease })
      case 'GET /api/jarvis/devices/updates':
        return json({ available: true, updates })
      case 'GET /api/jarvis/devices/tasks':
        return json({ available: true, tasks })
      case 'POST /api/jarvis/devices/update':
        updates.push(...receipt.dispatched)
        return json(receipt)
      case 'POST /api/jarvis/devices/tasks':
        tasks.push(task)
        return json(taskResult)
      case 'POST /api/jarvis/devices/nas-home/notify':
        return json({ ok: true, delivered: true })
      case 'POST /api/jarvis/devices/pair':
        return json({
          ok: true,
          deviceId: 'new-device',
          pairingCode: 'one-time-code',
          expiresAt: now + 60000
        })
      default:
        throw new Error(`Unexpected device request ${init?.method} ${pathname}`)
    }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function mountPanel() {
  return mount(ShilohDevicePanel, {
    props: { devices: [onlineDevice, offlineDevice, legacyDevice] },
    global: { stubs: { teleport: true, RouterLink: RouterLinkStub } }
  })
}

function button(container: Pick<DOMWrapper<Element>, 'findAll'>, label: string) {
  const match = container.findAll('button').find((item) => item.text() === label)
  if (!match) throw new Error(`Missing button ${label}`)
  return match
}

describe('Shiloh device panel', () => {
  it('shows online and offline devices and confirms the batch update before dispatch', async () => {
    const fetchMock = mockPanelApi()
    const panel = mountPanel()
    await flushPromises()

    const [online, offline, legacy] = panel.findAll('.device-card')
    expect(online.text()).toContain('家庭 NAS')
    expect(online.text()).toContain('nas-home')
    expect(online.text()).toContain('在线')
    expect(online.text()).toContain('1.0.0')
    expect(online.text()).toContain('可升级')
    expect(offline.text()).toContain('书房电脑')
    expect(offline.text()).toContain('Windows')
    expect(offline.text()).toContain('离线')
    expect(offline.text()).toContain('可升级')
    expect(button(offline, '发送测试气泡').element.disabled).toBe(true)
    expect(legacy.text()).toContain('在线')
    expect(legacy.text()).not.toContain('可升级')
    expect(panel.get('.release-banner').text()).toContain('2.0.0')

    const batchLabel = '一键更新全部落后设备 (1)'
    await button(panel, batchLabel).trigger('click')
    expect(button(panel, '确认升级').exists()).toBe(true)
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
    await button(panel, '取消').trigger('click')
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
    await button(panel, batchLabel).trigger('click')
    await button(panel, '确认升级').trigger('click')
    await flushPromises()

    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([
      ['/api/jarvis/devices/update', expect.objectContaining({ body: JSON.stringify(batchInput) })]
    ])
    expect(panel.text()).toContain('最近升级记录')
    expect(panel.text()).toContain('已向 1 台设备下发升级请求')
    expect(panel.text()).toContain('1.0.0 → 2.0.0')
    expect(panel.text()).toContain('排队中')
  })

  it('requires a fresh confirmation if the selected device goes offline', async () => {
    const fetchMock = mockPanelApi()
    const panel = mountPanel()
    await flushPromises()

    await button(panel, '一键升级').trigger('click')
    expect(panel.find('[aria-label="确认设备升级"]').exists()).toBe(true)
    await panel.setProps({ devices: [{ ...onlineDevice, online: false }, offlineDevice] })
    expect(panel.find('[aria-label="确认设备升级"]').exists()).toBe(false)
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)

    await panel.setProps({ devices: [onlineDevice, offlineDevice] })
    await button(panel, '一键升级').trigger('click')
    await button(panel, '确认升级').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/jarvis/devices/update',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ deviceIds: [onlineDevice.deviceId], confirmed: true })
      })
    )
  })

  it('shows when no release is hosted and omits upgrade actions', async () => {
    mockPanelApi(null)
    const panel = mountPanel()
    await flushPromises()

    expect(panel.text()).toContain('暂无节点更新包')
    expect(panel.text()).not.toMatch(/可升级|一键升级|一键更新全部落后设备/)
  })

  it('shows when a confirmed upgrade request fails to reach a device', async () => {
    mockPanelApi(release, {
      ...updateResult,
      dispatched: [],
      skipped: [{ deviceId: onlineDevice.deviceId, reason: 'send_failed' }]
    })
    const panel = mountPanel()
    await flushPromises()

    const online = panel.get('.device-card')
    await button(online, '一键升级').trigger('click')
    await button(online, '确认升级').trigger('click')
    await flushPromises()

    expect(online.text()).toContain('暂无设备收到升级请求')
  })

  it('submits a task to an online device and reloads task history with escaped results', async () => {
    const fetchMock = mockPanelApi()
    const panel = mountPanel()
    await flushPromises()

    const form = panel.get('form.task-form')
    expect(panel.findAll('select')).toHaveLength(0)
    expect(button(form, '下发任务').element.disabled).toBe(true)
    expect(panel.text()).toContain('暂无任务记录')

    const target = panel.getComponent(NSelect)
    expect(target.attributes('aria-label')).toBe('目标设备')
    expect(target.props('options')?.map((option) => option.value)).toEqual([
      onlineDevice.deviceId,
      legacyDevice.deviceId
    ])
    target.vm.$emit('update:value', onlineDevice.deviceId)
    await form.get('input[aria-label="任务标题"]').setValue(` ${taskInput.title} `)
    await form.get('textarea[aria-label="任务指令"]').setValue(` ${taskInput.instruction} `)
    expect(button(form, '下发任务').element.disabled).toBe(false)
    await form.trigger('submit')
    await flushPromises()

    const taskCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).startsWith('/api/jarvis/devices/tasks')
    )
    expect(taskCalls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET'])
    expect(taskCalls[1][0]).toBe('/api/jarvis/devices/tasks')
    expect(JSON.parse(String(taskCalls[1][1]?.body))).toEqual(taskInput)
    expect(panel.text()).toContain('已完成')
    expect(panel.text()).toContain(task.resultSummary)
    expect(panel.find('[data-task-result]').exists()).toBe(false)
    expect(form.get<HTMLInputElement>('input[aria-label="任务标题"]').element.value).toBe('')
  })

  it('links device overrides and the inherited default persona to the bindings page', async () => {
    mockPanelApi()
    const panel = mountPanel()
    await panel.setProps({
      devicePersonaLabels: { [onlineDevice.deviceId]: '星彩' },
      defaultPersonaLabel: '希洛'
    })
    const links = panel.findAllComponents(RouterLinkStub)
    expect(links.map((link) => [link.props('to'), link.text()])).toEqual([
      ['/personas', '人设：星彩'],
      ['/personas', '人设：希洛'],
      ['/personas', '人设：希洛']
    ])
  })

  it('sends a test bubble to an online device and emits revocation for an offline device', async () => {
    const fetchMock = mockPanelApi()
    const panel = mountPanel()
    await flushPromises()

    const [online, offline] = panel.findAll('.device-card')
    await button(online, '发送测试气泡').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/jarvis/devices/nas-home/notify',
      expect.objectContaining({ method: 'POST' })
    )
    expect(online.text()).toContain('已发送测试气泡')
    await button(offline, '吊销').trigger('click')
    await flushPromises()
    expect(panel.emitted('revoke')).toBeUndefined()
    expect(panel.text()).toContain('确认吊销设备')
    await button(panel, '取消').trigger('click')
    await flushPromises()
    expect(panel.emitted('revoke')).toBeUndefined()

    await button(offline, '吊销').trigger('click')
    await flushPromises()
    await button(panel, '确认吊销').trigger('click')
    await flushPromises()
    expect(panel.emitted('revoke')).toEqual([[offlineDevice]])
  })

  it('pairs a new device and shows its one-time code', async () => {
    const fetchMock = mockPanelApi()
    const panel = mountPanel()
    await flushPromises()

    await button(panel, '配对新设备').trigger('click')
    const modal = panel.get('.pairing-modal')
    await modal.get('input[placeholder="例如 nas-home"]').setValue('new-device')
    await modal.get('input[placeholder="例如 家庭 NAS"]').setValue('新设备')
    await modal.get('form').trigger('submit')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/jarvis/devices/pair',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ deviceId: 'new-device', name: '新设备', platform: 'linux_server' })
      })
    )
    expect(panel.emitted('paired')).toHaveLength(1)
    const receiptModal = panel.get('.pairing-modal')
    expect(receiptModal.get('code').text()).toBe('one-time-code')
    await button(receiptModal, '复制配对码').trigger('click')
    expect(panel.emitted('copyPairingCode')).toEqual([['one-time-code']])
  })

  it('keeps both device and chat templates free of the raw HTML directive', () => {
    const directive = ['v', 'html'].join('-')
    expect(devicePanelSource).not.toContain(directive)
    expect(chatPageSource).not.toContain(directive)
  })
})
