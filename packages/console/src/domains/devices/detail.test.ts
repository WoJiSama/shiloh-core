import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, expect, it, vi } from 'vitest'
import ConfirmDialogHost from '../../components/ConfirmDialogHost.vue'
import { authState } from '../../lib/api'
import { consoleQueries } from '../../lib/consoleQueries'
import { useUiPreferences } from '../../shared-ui'
import type { CliInventoryItem } from '../models/platformAccounts'
import Devices from './index.vue'

const deviceId = 'partner-dev-1'
const paired = { deviceId, name: 'Work laptop', platform: 'linux', transport: 'desktop-tauri', status: 'online',
  online: true, workflowReady: true, fingerprint: 'SHA256:fixture', connectedAt: 1700000000000 }
const staticDevice = { ...paired, deviceId: 'shared-runner', name: 'Shared runner', transport: 'workflow' }
const profile: CliInventoryItem = { bindingId: 'binding-fixture', source: 'paired-device', adapter: 'codex', deviceId,
  deviceLabel: paired.name, workspaceLabel: 'Demo workspace', profileLabel: 'Local review', version: '1.0',
  permissions: { readOnly: true, controlledWrite: false }, online: true, busy: false, workflowReady: true, canBind: true }

function login(role: 'owner' | 'member', capabilities: string[]) {
  authState.value = { hasUser: true, username: role, tokenWorks: false, identity: {
    tenantId: 'tenant', userId: role, sessionEpoch: 'devices-test', role, capabilities, policyRevision: 1, grantGeneration: 1,
  } }
}

async function mountPage() {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/:pathMatch(.*)*', component: { template: '<div />' } },
  ] })
  await router.push('/devices')
  return { page: mount(Devices, { attachTo: document.body, global: { plugins: [router] } }), router }
}

function apiFixture() {
  let nodes = [paired, staticDevice]
  let enrolled = true
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/device-nodes') return Response.json({ nodes, sshReady: false, upgradeReady: false })
    if (url === '/api/enrollment') return Response.json({ managedBy: 'platform', devices: [
      { ...paired, online: nodes[0]?.online ?? false, kind: 'Desktop', status: enrolled ? 'approved' : 'revoked', expiresAt: null },
      { ...staticDevice, kind: 'HostAgent', status: 'approved', configurationManaged: true, expiresAt: null },
    ] })
    if (url === '/api/platform/pet') return Response.json({ deviceIds: init?.method === 'POST' ? [] : [deviceId] })
    if (url === '/api/platform/accounts') return Response.json({ cliInventory: [profile,
      { ...profile, deviceId: staticDevice.deviceId, bindingId: 'other-profile', profileLabel: 'Different device' },
    ] })
    if (url === '/api/enrollment/decision') {
      enrolled = false
      nodes = nodes.filter(node => node.deviceId !== deviceId)
      return Response.json({ status: 'revoked' })
    }
    return new Response('{}', { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  return { fetch, disconnect: () => { nodes = [{ ...paired, status: 'offline', online: false }, staticDevice] } }
}

function drawer() {
  const element = document.body.querySelector<HTMLElement>('[data-testid="device-detail-drawer"]')
  expect(element).not.toBeNull()
  return element!
}

function press(target: EventTarget, key: string, shiftKey = false) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
}

afterEach(() => {
  authState.value = null
  consoleQueries.clear()
  vi.unstubAllGlobals()
  useUiPreferences().setLocale('zh-CN')
})

it('shows the selected device and matching owner CLI inventory, refreshes it, and restores focus', async () => {
  login('owner', ['personal.devices'])
  useUiPreferences().setLocale('en-US')
  const api = apiFixture()
  const { page } = await mountPage()
  try {
    await flushPromises()
    const card = page.get(`[data-device-id="${deviceId}"]`)
    const trigger = card.get('[data-testid="device-open-details"]')
    expect(trigger.attributes('aria-haspopup')).toBe('dialog')
    expect(api.fetch.mock.calls.some(([url]) => url === '/api/platform/accounts')).toBe(false)
    await trigger.trigger('click')
    await flushPromises()
    const details = drawer()
    const closeButton = details.querySelector<HTMLButtonElement>('[data-testid="close-device-detail"]')!
    const revokeButton = details.querySelector<HTMLButtonElement>('[data-testid="device-detail-revoke"]')!
    expect(document.activeElement).toBe(closeButton)
    expect(details.textContent).toContain('Work laptop')
    expect(details.textContent).toContain('SHA256:fixture')
    expect(details.textContent).toContain('Desktop companionEnabled')
    expect(details.textContent).toContain('Local review')
    expect(details.textContent).not.toContain('Different device')
    expect(details.querySelector('a')?.getAttribute('href')).toBe('/devices/access')
    press(closeButton, 'Tab', true)
    expect(document.activeElement).toBe(revokeButton)
    press(revokeButton, 'Tab')
    expect(document.activeElement).toBe(closeButton)

    api.disconnect()
    Array.from(details.querySelectorAll('button')).find(button => button.textContent?.includes('Refresh'))!.click()
    await flushPromises()
    expect(drawer()).toBe(details)
    expect(details.textContent).toContain('Offline')
    expect(api.fetch.mock.calls.filter(([url]) => url === '/api/platform/accounts')).toHaveLength(2)
    press(closeButton, 'Escape')
    await flushPromises()
    expect(document.body.querySelector('[data-testid="device-detail-drawer"]')).toBeNull()
    expect(document.activeElement).toBe(trigger.element)

    await card.get('[data-testid="device-pet-toggle"]').trigger('click')
    await flushPromises()
    expect(api.fetch.mock.calls.some(([url, init]) => url === '/api/platform/pet' && init?.method === 'POST')).toBe(true)
    expect(document.body.querySelector('[data-testid="device-detail-drawer"]')).toBeNull()
  } finally { page.unmount() }
})

it('omits owner inventory and transfer or revocation actions for a read-only member', async () => {
  login('member', [])
  const { fetch } = apiFixture()
  const { page } = await mountPage()
  try {
    await flushPromises()
    await page.get(`[data-device-id="${deviceId}"] [data-testid="device-open-details"]`).trigger('click')
    await flushPromises()
    const details = drawer()
    expect(details.textContent).toContain('设备 ID')
    expect(details.textContent).toContain('主机指纹')
    expect(details.textContent).not.toContain('CLI 环境')
    expect(details.querySelector('a[href="/devices/access"]')).toBeNull()
    expect(details.querySelector('[data-testid="device-detail-revoke"]')).toBeNull()
    expect(fetch.mock.calls.some(([url]) => url === '/api/platform/accounts')).toBe(false)
  } finally { page.unmount() }
})

it('keeps the drawer usable after cancellation and confirms only revocable personal devices', async () => {
  login('owner', ['personal.devices'])
  const { fetch } = apiFixture()
  const { page, router } = await mountPage()
  const confirmHost = mount(ConfirmDialogHost, { attachTo: document.body })
  try {
    await flushPromises()
    await page.get(`[data-device-id="${deviceId}"] [data-testid="device-open-details"]`).trigger('click')
    await flushPromises()
    const details = drawer()
    const revoke = details.querySelector<HTMLButtonElement>('[data-testid="device-detail-revoke"]')!
    revoke.focus()
    revoke.click()
    await flushPromises()
    const cancel = document.body.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!
    expect(document.activeElement).toBe(cancel)
    press(cancel, 'Escape')
    await flushPromises()
    expect(document.activeElement).toBe(revoke)
    expect(fetch.mock.calls.some(([url]) => url === '/api/enrollment/decision')).toBe(false)

    revoke.click()
    await flushPromises()
    document.body.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!.click()
    await flushPromises()
    const post = fetch.mock.calls.find(([url]) => url === '/api/enrollment/decision')
    expect(post?.[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ deviceId, decision: 'revoke' }) })
    expect(document.body.querySelector('[data-testid="device-detail-drawer"]')).toBeNull()
    await page.get('[data-device-id="shared-runner"] [data-testid="device-open-details"]').trigger('click')
    await flushPromises()
    expect(drawer().querySelector('[data-testid="device-detail-revoke"]')).toBeNull()
    expect(drawer().querySelector('a[href="/devices/access"]')).toBeNull()
    expect(router.currentRoute.value.path).toBe('/devices')
  } finally {
    confirmHost.unmount()
    page.unmount()
  }
})
