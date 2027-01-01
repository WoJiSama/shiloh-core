import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, expect, it, vi } from 'vitest'
import { authState } from '../lib/api'
import { consoleQueries } from '../lib/consoleQueries'
import { useUiPreferences } from '../shared-ui'
import Devices from './devices/index.vue'
import Plugins from './plugins/index.vue'
import Projects from './workspace/ProjectsPage.vue'

function grant(...capabilities: string[]) {
  authState.value = { hasUser: true, username: 'Member', tokenWorks: false,
    identity: { tenantId: 'tenant', userId: 'member', sessionEpoch: 'test', role: 'member',
      capabilities, policyRevision: 1, grantGeneration: 1 } }
  useUiPreferences().setLocale('en-US')
}

async function openPage(component: typeof Devices | typeof Plugins | typeof Projects) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/:pathMatch(.*)*', component: { template: '<div />' } },
  ] })
  await router.push('/')
  return mount(component, { global: { plugins: [router] } })
}

function stubApi(resources: Record<string, unknown>) {
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    return Response.json(init?.method === 'POST' ? { deviceIds: ['mine'] } : resources[path] ?? {})
  })
  vi.stubGlobal('fetch', request)
  return request
}

afterEach(() => {
  authState.value = null
  consoleQueries.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useUiPreferences().setLocale('zh-CN')
})

it('pairs and enables the pet only for personal Desktop records, including workflow nodes without Hub self', async () => {
  grant('personal.devices')
  const nodes = ['mine', 'shared', 'host'].map(deviceId => ({ deviceId, name: deviceId, transport: 'workflow', platform: 'linux' }))
  const fetch = stubApi({
    '/api/device-nodes': { nodes },
    '/api/enrollment': { managedBy: 'platform', endpoint: 'https://hub.example', devices: nodes.map(node => ({
      ...node, status: 'approved', kind: node.deviceId === 'host' ? 'HostAgent' : 'Desktop', configurationManaged: node.deviceId === 'shared',
    })) },
    '/api/platform/pet': { deviceIds: [] },
  })
  const page = await openPage(Devices)
  try {
    await flushPromises()
    expect(page.text()).toContain('Personal device')
    expect(page.text()).toContain('Host-configured device')
    expect(page.text()).toContain('https://hub.example')
    expect(page.find('[data-testid="device-host-toggle"]').exists()).toBe(false)
    expect(page.findAll('[data-testid="device-pet-toggle"]')).toHaveLength(1)
    await page.get('[data-testid="device-pet-toggle"]').trigger('click')
    expect(fetch).toHaveBeenCalledWith('/api/platform/pet', expect.objectContaining({ method: 'POST', body: JSON.stringify({ deviceId: 'mine', enabled: true }) }))
  } finally { page.unmount() }
})

it('starts a manageable host node and enables an installed plugin with host.manage', async () => {
  grant('host.manage')
  vi.stubGlobal('isSecureContext', true)
  const fetch = stubApi({
    '/api/device-nodes': { nodes: [], controls: [{ deviceId: 'hub', enabled: false }] },
    '/api/enrollment': { devices: [] },
    '/api/plugins': { plugins: [{ id: 'inspection', version: '1', kind: 'pack', enabled: false, capabilities: [] }], packs: [] },
  })
  const devices = await openPage(Devices)
  const plugins = await openPage(Plugins)
  try {
    await flushPromises()
    expect(devices.find('a[href="/devices/access"]').exists()).toBe(false)
    await devices.get('[data-testid="device-host-toggle"]').trigger('click')
    expect(fetch).toHaveBeenCalledWith('/api/device-nodes/action', expect.objectContaining({ method: 'POST', body: JSON.stringify({ action: 'start', deviceId: 'hub' }) }))
    expect(plugins.get('[data-testid="plugin-enable-toggle"]').text()).toBe('Enable plugin')
    await plugins.get('[data-testid="plugin-enable-toggle"]').trigger('click')
    expect(fetch).toHaveBeenCalledWith('/api/platform/plugins', expect.objectContaining({ method: 'POST', body: JSON.stringify({ id: 'inspection', enabled: true }) }))
  } finally { devices.unmount(); plugins.unmount() }
})

it('clones a registered repository directly when only host.workspace is granted', async () => {
  grant('host.workspace')
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  const fetch = stubApi({ '/api/projects': { repositories: [{ repositoryId: 'repo', remote: 'https://git.example/repo',
    basis: 'a'.repeat(40), status: 'registered', location: '/restricted/source' }], slots: [], workspaces: [] } })
  const page = await openPage(Projects)
  try {
    await flushPromises()
    expect(page.text()).not.toContain('/restricted/source')
    expect(page.find('[data-testid="project-bind"]').exists()).toBe(false)
    expect(page.find('[data-testid="project-scan"]').exists()).toBe(false)
    await page.get('[data-testid="project-clone"]').trigger('click')
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { action: 'cloneRepository', repositoryId: 'repo', confirmed: true },
    ])
  } finally { page.unmount() }
})

it('inspects an abnormal worktree and requires explicit confirmation before retiring it', async () => {
  grant('host.workspace')
  const slot = { slotId: 'slot-test', projectId: 'example', runId: 'run-1', status: 'quarantined',
    repositories: [{ repositoryId: 'api', branch: 'shiloh/run/run-1' }] }
  const fetch = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json({ workspaces: [{ projectId: 'example', repositoryIds: ['api'] }], repositories: [], slots: [slot] })
    const body = JSON.parse(String(init.body))
    if (body.action === 'inspectSlotRecovery') return Response.json({ ...slot, revision: 1, issues: [],
      repositories: [{ repositoryId: 'api', changes: ['?? notes.txt'], changeCount: 1 }, { repositoryId: 'web', issue: 'checkoutMissing' }],
      files: [], fileCount: 0, dirty: true, canReconcile: false, canArchive: true,
    })
    if (body.action === 'applySlotRecovery') return Response.json({ status: 'archived' })
    return Response.json({ proposals: [] })
  })
  vi.stubGlobal('fetch', fetch)
  const page = await openPage(Projects)
  try {
    await flushPromises()
    expect(page.text()).toContain('Quarantined')
    await page.findAll('button').find(button => button.text() === 'Inspect worktree')!.trigger('click')
    await flushPromises()
    const dialog = page.get('dialog')
    expect(dialog.text()).toContain('?? notes.txt')
    expect(dialog.text()).toContain('The checkout directory or Git metadata is missing.')
    expect(dialog.text()).not.toContain('Verify and return to service')
    await dialog.get('input[value="archive"]').setValue()
    await dialog.get('form').trigger('submit')
    expect(fetch.mock.calls.some(([, init]) => String(init?.body ?? '').includes('applySlotRecovery'))).toBe(false)
    await dialog.get('input[type="checkbox"]').setValue(true)
    await dialog.get('form').trigger('submit')
    await flushPromises()
    expect(fetch).toHaveBeenCalledWith('/api/projects', expect.objectContaining({ method: 'POST', body: JSON.stringify({
      action: 'applySlotRecovery', slotId: slot.slotId, revision: 1, decision: 'archive', confirmed: true,
    }) }))
  } finally { page.unmount() }
})
