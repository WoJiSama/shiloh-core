import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { consoleQueries } from '../../lib/consoleQueries'
import { useUiPreferences } from '../../shared-ui'
import Devices from './index.vue'

async function mountDevices() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
  })
  await router.push('/devices')
  return mount(Devices, { global: { plugins: [router] } })
}

afterEach(() => {
  consoleQueries.clear()
  vi.unstubAllGlobals()
  useUiPreferences().setLocale('zh-CN')
})

describe('Devices domain pet toggle and 1-click approval', () => {
  it('shows the pet toggle and desktop metric count for platform-mode workflow Desktop nodes', async () => {
    let petDeviceIds: string[] = []
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/device-nodes') {
        return new Response(JSON.stringify({
          sshReady: false,
          upgradeReady: false,
          nodes: [
            {
              deviceId: 'node-desktop-1',
              name: 'MacBook Pro',
              transport: 'workflow',
              platform: 'macos',
              online: true,
              workflowReady: true,
              busy: false,
              capabilities: [],
              status: 'online',
            },
            {
              deviceId: 'node-host-1',
              name: 'Linux Worker',
              transport: 'workflow',
              platform: 'linux',
              online: true,
              workflowReady: true,
              busy: false,
              capabilities: [],
              status: 'online',
            },
          ],
        }))
      }
      if (path === '/api/enrollment') {
        return new Response(JSON.stringify({
          managedBy: 'platform',
          self: { deviceId: 'hub', name: 'Hub', kind: 'HubSelfNode', environment: 'process' },
          endpoint: 'https://hub.example.com',
          devices: [
            {
              deviceId: 'node-desktop-1',
              name: 'MacBook Pro',
              platform: 'macos',
              kind: 'Desktop',
              status: 'approved',
              expiresAt: Date.now() + 60_000,
              createdAt: Date.now(),
              online: true,
            },
            {
              deviceId: 'node-host-1',
              name: 'Linux Worker',
              platform: 'linux',
              kind: 'HostAgent',
              status: 'approved',
              expiresAt: Date.now() + 60_000,
              createdAt: Date.now(),
              online: true,
            },
          ],
        }))
      }
      if (path === '/api/platform/pet') {
        if (init?.method === 'POST') {
          const payload = JSON.parse(String(init.body)) as { deviceId: string; enabled: boolean }
          petDeviceIds = payload.enabled ? [payload.deviceId] : []
        }
        return new Response(JSON.stringify({ deviceIds: petDeviceIds }))
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)
    useUiPreferences().setLocale('en-US')
    const page = await mountDevices()
    try {
      await flushPromises()
      const totals = page.findAll('.device-total').map((el) => el.text())
      expect(totals).toEqual(['1', '1', '0'])

      const toggles = page.findAll('[data-testid="device-pet-toggle"]')
      expect(toggles).toHaveLength(1)
      expect(toggles[0].attributes('aria-pressed')).toBe('false')
      expect(toggles[0].text()).toBe('Enable desktop companion on this device')

      await toggles[0].trigger('click')
      await flushPromises()

      const petPost = fetch.mock.calls.find(([path, init]) => path === '/api/platform/pet' && init?.method === 'POST')
      expect(JSON.parse(String(petPost?.[1]?.body))).toEqual({ deviceId: 'node-desktop-1', enabled: true })
      expect(page.get('[data-testid="device-pet-toggle"]').attributes('aria-pressed')).toBe('true')
      expect(page.get('[data-testid="device-pet-toggle"]').text()).toBe('Disable desktop companion on this device')
    } finally {
      page.unmount()
    }
  })

  it('keeps showing the pet toggle for desktop-tauri nodes even without enrollment metadata', async () => {
    const fetch = vi.fn(async (path: string) => {
      if (path === '/api/device-nodes') {
        return new Response(JSON.stringify({
          sshReady: false,
          upgradeReady: false,
          nodes: [
            {
              deviceId: 'node-legacy-1',
              name: 'Win Desktop',
              transport: 'desktop-tauri',
              platform: 'windows',
              online: true,
              capabilities: [],
              status: 'online',
            },
          ],
        }))
      }
      if (path === '/api/enrollment') {
        return new Response(JSON.stringify({
          self: { deviceId: 'hub', name: 'Hub', kind: 'HubSelfNode', environment: 'process' },
          devices: [],
        }))
      }
      if (path === '/api/platform/pet') {
        return new Response(JSON.stringify({ deviceIds: ['node-legacy-1'] }))
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)
    const page = await mountDevices()
    try {
      await flushPromises()
      const toggle = page.get('[data-testid="device-pet-toggle"]')
      expect(toggle.attributes('aria-pressed')).toBe('true')
    } finally {
      page.unmount()
    }
  })

  it('automatically enables desktop companion pet after approving a Desktop device when checked', async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = []
    const pendingDevice = {
      deviceId: 'node-mac-1',
      name: 'Shiloh Desktop',
      platform: 'macos',
      kind: 'Desktop',
      status: 'pending',
      verificationCode: '482910',
      expiresAt: Date.now() + 120_000,
      createdAt: Date.now(),
      online: false,
    }
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ path, method, body })
      if (path === '/api/enrollment/decision' && method === 'POST') {
        return new Response(JSON.stringify({ status: 'approved' }))
      }
      if (path === '/api/platform/pet') {
        return new Response(JSON.stringify({ deviceIds: method === 'POST' ? ['node-mac-1'] : [] }))
      }
      if (path === '/api/enrollment') {
        return new Response(JSON.stringify({
          managedBy: 'platform',
          self: { deviceId: 'hub', name: 'Hub', kind: 'HubSelfNode', environment: 'process' },
          endpoint: 'https://hub.example.com',
          devices: [pendingDevice],
        }))
      }
      if (path === '/api/device-nodes') {
        return new Response(JSON.stringify({ nodes: [], sshReady: false, upgradeReady: false }))
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)
    useUiPreferences().setLocale('en-US')
    const page = await mountDevices()
    try {
      await flushPromises()
      const banner = page.get('[data-testid="pending-approval-banner"]')
      const bannerCheckbox = banner.get('[data-testid="enable-pet-on-approve"]')
      const listCheckbox = page.get('[data-testid="enrollment-enable-pet-on-approve"]')
      expect((bannerCheckbox.element as HTMLInputElement).checked).toBe(true)
      expect((listCheckbox.element as HTMLInputElement).checked).toBe(true)
      expect(banner.text()).toContain('Also enable desktop companion controls')

      await banner.get('input.device-code-input').setValue('482910')
      await banner.get('form').trigger('submit')
      await flushPromises()

      const postCalls = calls.filter((call) => call.method === 'POST')
      expect(postCalls).toEqual([
        {
          path: '/api/enrollment/decision',
          method: 'POST',
          body: { deviceId: 'node-mac-1', decision: 'approve', verificationCode: '482910' },
        },
        {
          path: '/api/platform/pet',
          method: 'POST',
          body: { deviceId: 'node-mac-1', enabled: true },
        },
      ])
      expect(page.get('[role="status"]').text()).toContain('Approved "Shiloh Desktop"')
    } finally {
      page.unmount()
    }
  })

  it('skips /api/platform/pet when the user unchecks enablePetOnApprove before approving', async () => {
    const postPaths: string[] = []
    const pendingDevice = {
      deviceId: 'node-mac-2',
      name: 'Work Mac',
      platform: 'macos',
      kind: 'Desktop',
      status: 'pending',
      verificationCode: '123456',
      expiresAt: Date.now() + 120_000,
      createdAt: Date.now(),
      online: false,
    }
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') postPaths.push(path)
      if (path === '/api/enrollment/decision' && init?.method === 'POST') {
        return new Response(JSON.stringify({ status: 'approved' }))
      }
      if (path === '/api/platform/pet') {
        return new Response(JSON.stringify({ deviceIds: [] }))
      }
      if (path === '/api/enrollment') {
        return new Response(JSON.stringify({
          self: { deviceId: 'hub', name: 'Hub', kind: 'HubSelfNode', environment: 'process' },
          endpoint: 'https://hub.example.com',
          devices: [pendingDevice],
        }))
      }
      if (path === '/api/device-nodes') {
        return new Response(JSON.stringify({ nodes: [], sshReady: false, upgradeReady: false }))
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)
    const page = await mountDevices()
    try {
      await flushPromises()
      const banner = page.get('[data-testid="pending-approval-banner"]')
      await banner.get('[data-testid="enable-pet-on-approve"]').setValue(false)
      expect((page.get('[data-testid="enrollment-enable-pet-on-approve"]').element as HTMLInputElement).checked).toBe(false)

      await banner.get('input.device-code-input').setValue('123456')
      await banner.get('form').trigger('submit')
      await flushPromises()

      expect(postPaths).toEqual(['/api/enrollment/decision'])
    } finally {
      page.unmount()
    }
  })

  it('keeps approval successful even if /api/platform/pet is unavailable in legacy mode', async () => {
    const pendingDevice = {
      deviceId: 'node-win-1',
      name: 'Legacy Desktop',
      platform: 'windows',
      kind: 'Desktop',
      status: 'pending',
      verificationCode: '777888',
      expiresAt: Date.now() + 120_000,
      createdAt: Date.now(),
      online: false,
    }
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/enrollment/decision' && init?.method === 'POST') {
        return new Response(JSON.stringify({ status: 'approved' }))
      }
      if (path === '/api/platform/pet') {
        return new Response('{}', { status: 404 })
      }
      if (path === '/api/enrollment') {
        return new Response(JSON.stringify({
          self: { deviceId: 'hub', name: 'Hub', kind: 'HubSelfNode', environment: 'process' },
          endpoint: 'https://hub.example.com',
          devices: [pendingDevice],
        }))
      }
      if (path === '/api/device-nodes') {
        return new Response(JSON.stringify({ nodes: [], sshReady: false, upgradeReady: false }))
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)
    useUiPreferences().setLocale('en-US')
    const page = await mountDevices()
    try {
      await flushPromises()
      const banner = page.get('[data-testid="pending-approval-banner"]')
      await banner.get('input.device-code-input').setValue('777888')
      await banner.get('form').trigger('submit')
      await flushPromises()

      expect(page.find('[role="alert"]').exists()).toBe(false)
      expect(page.get('[role="status"]').text()).toContain('Approved "Legacy Desktop"')
    } finally {
      page.unmount()
    }
  })

  it('does not show pet checkbox or call /api/platform/pet for HostAgent enrollment approvals', async () => {
    const postPaths: string[] = []
    const pendingHost = {
      deviceId: 'node-host-pending',
      name: 'Ubuntu Server',
      platform: 'linux',
      kind: 'HostAgent',
      status: 'pending',
      verificationCode: '654321',
      expiresAt: Date.now() + 120_000,
      createdAt: Date.now(),
      online: false,
    }
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') postPaths.push(path)
      if (path === '/api/enrollment/decision' && init?.method === 'POST') {
        return new Response(JSON.stringify({ status: 'approved' }))
      }
      if (path === '/api/platform/pet') {
        return new Response(JSON.stringify({ deviceIds: [] }))
      }
      if (path === '/api/enrollment') {
        return new Response(JSON.stringify({
          self: { deviceId: 'hub', name: 'Hub', kind: 'HubSelfNode', environment: 'process' },
          endpoint: 'https://hub.example.com',
          devices: [pendingHost],
        }))
      }
      if (path === '/api/device-nodes') {
        return new Response(JSON.stringify({ nodes: [], sshReady: false, upgradeReady: false }))
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)
    const page = await mountDevices()
    try {
      await flushPromises()
      expect(page.find('[data-testid="enable-pet-on-approve"]').exists()).toBe(false)
      expect(page.find('[data-testid="enrollment-enable-pet-on-approve"]').exists()).toBe(false)

      const banner = page.get('[data-testid="pending-approval-banner"]')
      await banner.get('input.device-code-input').setValue('654321')
      await banner.get('form').trigger('submit')
      await flushPromises()

      expect(postPaths).toEqual(['/api/enrollment/decision'])
    } finally {
      page.unmount()
    }
  })
})
