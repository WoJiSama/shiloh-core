import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { afterEach, expect, it, vi } from 'vitest'
import { consoleQueries } from '../lib/consoleQueries'
import { useUiPreferences } from '../shared-ui'
import Overview from './overview/index.vue'
import Tasks from './tasks/index.vue'
import Sessions from './sessions/index.vue'
import Devices from './devices/index.vue'
import Models from './models/index.vue'
import Plugins from './plugins/index.vue'
import Settings from './settings/index.vue'
import Workspace from './workspace/index.vue'

const pages = { overview: Overview, tasks: Tasks, sessions: Sessions, devices: Devices, models: Models, plugins: Plugins, settings: Settings, workspace: Workspace }
const resources: Record<string, unknown> = {
  '/api/workspace-sessions': { roles: [], sessions: [], devices: [] },
  '/api/task-center': { tasks: [], sessions: [], selfDeviceId: 'hub' },
  '/api/jarvis/approvals': { approvals: [] },
  '/api/evaluations': { report: null, generatedAt: null, gates: [] },
  '/api/automation': { rules: [], records: [] },
  '/api/device-nodes': { nodes: [], sshReady: false, upgradeReady: false },
  '/api/enrollment': { self: { deviceId: 'hub', name: 'Hub', kind: 'HubSelfNode', environment: 'process' }, devices: [] },
  '/api/account-pool': { settings: { cliStrategy: 'ordered', apiStrategy: 'Balance', accountSwitch: 'auto_quiet', scenes: {} }, entries: [] },
  '/api/plugins': { plugins: [], packs: [] },
  '/api/notifications': { alerts: false, accountSwitch: 'auto_quiet', morningBrief: false, morningTime: '08:00', revision: 0, items: [] },
  '/api/experience': { entries: [], drafts: [] },
}
const titles = {
  overview: 'Overview', tasks: 'Tasks', sessions: 'Live sessions', devices: 'Devices',
  models: 'Model integrations', plugins: 'Plugins', settings: 'System and settings', workspace: 'Workspace',
}
function stubApi(overrides: Record<string, unknown> = {}) {
  const get = vi.fn(async (path: string) => {
    const body = Object.hasOwn(overrides, path) ? overrides[path] : resources[path]
    return new Response(JSON.stringify(body), { status: body ? 200 : 404 })
  })
  vi.stubGlobal('fetch', get)
  return get
}

async function openPage(domain: keyof typeof pages) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/' + domain, component: pages[domain] }, { path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
  })
  await router.push('/' + domain)
  return mount(RouterView, { global: { plugins: [router] } })
}

afterEach(() => {
  consoleQueries.clear()
  vi.unstubAllGlobals()
  useUiPreferences().setLocale('zh-CN')
})

it.each(Object.keys(pages) as (keyof typeof pages)[])('renders the %s domain with real empty projections', async (domain) => {
  stubApi()
  useUiPreferences().setLocale('en-US')
  const page = await openPage(domain)
  try {
    await flushPromises()
    expect(page.get('h1').text()).toBe(titles[domain])
    expect(page.find('[role="alert"]').exists()).toBe(false)
    if (domain === 'overview' || domain === 'models') expect(page.findAll('svg[role="img"]').every((ring) => ring.attributes('aria-label')?.includes('Unknown'))).toBe(true)
  } finally { page.unmount() }
})

it('standard host routes task creation and session discovery to workflows and flags stale approvals', async () => {
  stubApi({
    '/api/task-center': { nativeSessions: false, tasks: [], sessions: [], selfDeviceId: 'hub' },
    '/api/automation': { rules: [{ id: 'daily', version: 'v2', approved: false, needsReapproval: true,
      source: { kind: 'cron', expression: '0 3 * * *' } }], records: [] },
  })
  useUiPreferences().setLocale('en-US')
  const tasks = await openPage('tasks')
  try {
    await flushPromises()
    expect(tasks.find('dialog[aria-label="Create task"]').exists()).toBe(false)
    expect(tasks.find('header [data-tone="brand"]').text()).toMatch(/workflow/i)
    await tasks.findAll('button').find(b => b.text() === 'Automation rules')!.trigger('click')
    await flushPromises()
    expect(tasks.text()).toContain('Workflow changed. Confirmation required.')
    expect(tasks.text()).toContain('Confirm again')
    expect(tasks.find('dialog.task-rule-dialog').exists()).toBe(false)
  } finally { tasks.unmount() }
  const sessions = await openPage('sessions')
  try {
    await flushPromises()
    expect(sessions.get('a').attributes('href')).toContain('view=workflows')
    expect(sessions.find('.domain-columns').exists()).toBe(false)
    expect(sessions.find('textarea').exists()).toBe(false)
  } finally { sessions.unmount() }
})

it('posts the displayed notification revision and refreshes the saved server state', async () => {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/notifications' && init?.method === 'POST') return new Response('{}')
    return new Response(JSON.stringify(resources[path]))
  })
  vi.stubGlobal('fetch', fetch)
  const page = await openPage('settings')
  try {
    await flushPromises()
    await page.get('input[type="checkbox"]').setValue(true)
    await page.get('form').trigger('submit')
    await flushPromises()
    const request = fetch.mock.calls.find(([path, init]) => path === '/api/notifications' && init?.method === 'POST')
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({
      alerts: true, accountSwitch: 'auto_quiet', morningBrief: false, morningTime: '08:00', revision: 0,
    })
    expect(fetch.mock.calls.filter(([path, init]) => path === '/api/notifications' && !init?.method)).toHaveLength(2)
  } finally { page.unmount() }
})

it('uses the remote capability projection and requests only the selected live execution', async () => {
  const session = {
    workspaceId: 'repo', deviceId: 'remote', profileId: 'agy', sessionId: 'native-session', provider: 'agy',
    archived: false, briefing: false, updatedAt: Date.now(), count: 0, content: true,
    nativeVerified: false, remoteTurn: true, remoteWatch: true, remoteInterrupt: true, remoteIde: false,
    modelGrantedUntil: Date.now() + 60_000,
  }
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/task-center/action') {
      const action = JSON.parse(String(init?.body)).action
      return new Response(JSON.stringify(action === 'submit'
        ? { ok: true, taskId: 'task', approvalId: 'approval' }
        : { ok: true, executionId: 'execution' }))
    }
    if (path === '/api/task-center/watch?executionId=execution') {
      return new Response(
        'event: watch\ndata: {"watchId":"watch","epoch":1,"seq":-1}\n\n' +
        'event: live\ndata: {"watchId":"watch","epoch":1,"seq":0,"kind":"output","text":"device response"}\n\n' +
        'event: live_end\ndata: {"watchId":"watch","epoch":1,"seq":0}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    return new Response(JSON.stringify({ tasks: [], sessions: [session], selfDeviceId: 'hub' }))
  })
  vi.stubGlobal('fetch', fetch)
  useUiPreferences().setLocale('en-US')
  const page = await openPage('sessions')
  try {
    await flushPromises()
    await page.get('textarea').setValue('inspect workspace')
    await page.get('form').trigger('submit')
    await flushPromises()
    const approve = () => page.findAll('button').find((element) => element.text() === 'Approve')!
    expect(approve().attributes('disabled')).toBeDefined()
    await page.findAll('input[type="checkbox"]').at(-1)?.setValue(true)
    await approve().trigger('click')
    await flushPromises()
    expect(page.get('[role="log"]').text()).toContain('device response')
    expect(fetch.mock.calls.filter(([path]) => path.startsWith('/api/task-center/watch'))).toHaveLength(1)
    const submission = fetch.mock.calls.find(([path]) => path === '/api/task-center/action')
    expect(JSON.parse(String(submission?.[1]?.body))).toMatchObject({
      action: 'submit', capability: 'cli.turn', key: { deviceId: 'remote', sessionId: 'native-session' },
    })
  } finally { page.unmount() }
})

it('reuses one idempotency key after an uncertain task submission', async () => {
  const session = {
    workspaceId: 'repo', deviceId: 'remote', profileId: 'agy', sessionId: 'native-session', provider: 'agy',
    archived: false, briefing: false, updatedAt: Date.now(), count: 0, content: false, remoteTurn: true,
    modelGrantedUntil: Date.now() + 60_000,
  }
  const submissions: { requestId: string }[] = []
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/task-center/action') {
      submissions.push(JSON.parse(String(init?.body)))
      return submissions.length === 1
        ? new Response('{}', { status: 503 })
        : new Response('{"ok":true,"taskId":"task","approvalId":"approval"}')
    }
    if (path === '/api/task-center') return new Response(JSON.stringify({ tasks: [], sessions: [session], selfDeviceId: 'hub' }))
    return new Response(JSON.stringify(resources[path]))
  })
  vi.stubGlobal('fetch', fetch)
  const page = await openPage('tasks')
  try {
    await flushPromises()
    const form = page.get('dialog form')
    await form.get('select').setValue(form.get('option:nth-child(2)').attributes('value'))
    await form.get('textarea').setValue('inspect workspace')
    await form.trigger('submit')
    await flushPromises()
    expect(form.find('[role="alert"]').exists()).toBe(true)
    await form.trigger('submit')
    await flushPromises()
    expect(submissions).toHaveLength(2)
    expect(submissions[0].requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(submissions[1]).toEqual(submissions[0])
  } finally { page.unmount() }
})

it('creates settings tabs only for enabled plugins and limits each pack to its declared capability', async () => {
  stubApi({
    '/api/plugins': {
      plugins: [
        { id: 'inspection', phase: 'running', kind: 'pack', version: '1', capabilities: ['inspection.count'] },
        { id: 'third-party', enabled: true, kind: 'official', version: '1', capabilities: [] },
        { id: 'disabled-plugin', phase: 'dispose', kind: 'pack', version: '1', capabilities: [] },
      ],
      packs: [
        { id: 'inspection', capabilityId: 'inspection.count', schema: { title: 'Inspection', fields: [] } },
        { id: 'inspection', capabilityId: 'unlisted', schema: { title: 'Unlisted', fields: [] } },
      ],
    },
  })
  useUiPreferences().setLocale('en-US')
  const page = await openPage('plugins')
  try {
    await flushPromises()
    const tabs = () => page.findAll('nav button')
    expect(tabs().map((button) => button.text())).toEqual(['Installed plugins', 'Hub inspection', 'third-party'])
    await tabs()[1].trigger('click')
    expect(page.findAll('select option')).toHaveLength(1)
    expect(page.get('form button').attributes('disabled')).toBeDefined()
    await tabs()[2].trigger('click')
    expect(page.text()).toContain('This plugin has no settings actions available.')
    expect(page.find('form').exists()).toBe(false)
  } finally { page.unmount() }
})

it('translates plugin tabs, details and risk badges without changing third-party action IDs', async () => {
  const id = 'partner'
  const capabilityId = 'partner.tools.L2_CONFIRM_REQUIRED'
  stubApi({
    '/api/plugins': {
      plugins: [
        { id: 'core-extensions', version: '1', phase: 'running', kind: 'official',
          capabilities: ['core-extensions.L0_READ', 'core-extensions.L1_SAFE_WRITE', 'core-extensions.L2_CONFIRM_REQUIRED'] },
        { id, version: '2', enabled: true, kind: 'pack',
          capabilities: ['partner_L0_READ', 'partnerL1_SAFE_WRITE', capabilityId, 'partner.E25_hidden'] },
      ],
      packs: [{ id, capabilityId, schema: { title: 'R5_ext', fields: [
        { key: 'choice', label: 'E25_bar', component: 'select', options: ['D1_foo'] },
      ] } }],
    },
  })
  const preferences = useUiPreferences()
  preferences.setLocale('zh-CN')
  const page = await openPage('plugins')
  try {
    await flushPromises()
    const tabs = () => page.findAll('nav button')
    const badges = () => page.findAll('.plugin-row .domain-actions .domain-badge').map(el => el.text())
    expect(tabs().map(tab => tab.text())).toEqual(['插件清单', '核心扩展', id])
    expect(badges()).toEqual(['仅读取', '受限修改', '需要确认', '仅读取', '受限修改', '需要确认', '其他操作'])
    await tabs()[1].trigger('click')
    expect(page.findAll('h2').at(-1)?.text()).toBe('核心扩展')
    preferences.setLocale('en-US')
    await flushPromises()
    expect(page.findAll('h2').at(-1)?.text()).toBe('Core extensions')
    expect(tabs()[1].text()).toBe('Core extensions')
    expect(badges()).toEqual(['Read-only', 'Limited write', 'Needs confirmation',
      'Read-only', 'Limited write', 'Needs confirmation', 'Other action'])
    await tabs()[2].trigger('click')
    const option = page.get('select option')
    expect(option.text()).toBe('Needs confirmation')
    expect(option.attributes('value')).toBe(capabilityId)
    expect(page.get('form option:last-child').attributes('value')).toBe('D1_foo')
    expect(page.text()).not.toMatch(/L[012]_|R5_ext|E25_|D1_foo|core-extensions/)
  } finally { page.unmount() }
})

it('scopes experience reads to the selected workspace persona and session', async () => {
  const fetch = stubApi({
    '/api/workspace-sessions': {
      roles: [{ personaId: 'role', name: 'Role' }],
      sessions: [{ personaId: 'role', sessionId: 'conversation', title: 'Conversation' }],
      devices: [],
    },
    '/api/experience?sessionId=conversation&personaId=role': {
      entries: [{ id: 'scoped', bucket: 'global_pref', summary: 'Scoped experience' }], drafts: [],
    },
  })
  const page = await openPage('settings')
  try {
    await flushPromises()
    await page.get('select:has(optgroup)').setValue('conversation')
    await flushPromises()
    expect(fetch).toHaveBeenCalledWith('/api/experience?sessionId=conversation&personaId=role', expect.anything())
    expect(page.text()).toContain('Scoped experience')
  } finally { page.unmount() }
})

it('binds task submission to the selected role conversation and focus device', async () => {
  const session = {
    workspaceId: 'repo', deviceId: 'remote', profileId: 'agy', sessionId: 'native-session', provider: 'agy',
    archived: false, updatedAt: Date.now(), remoteTurn: true, modelGrantedUntil: Date.now() + 60_000,
  }
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/task-center/action') return new Response('{"ok":true,"taskId":"task","approvalId":"approval"}')
    const body = path === '/api/workspace-sessions' ? {
      roles: [{ personaId: 'role', name: 'Role' }],
      sessions: [{ personaId: 'role', sessionId: 'conversation', title: 'Conversation', revision: 4, focusDeviceId: 'remote' }],
      devices: [{ deviceId: 'remote' }],
    } : path === '/api/task-center' ? { tasks: [], sessions: [session, { ...session, deviceId: 'other' }] } : resources[path]
    return new Response(JSON.stringify(body))
  })
  vi.stubGlobal('fetch', fetch)
  const page = await openPage('tasks')
  try {
    await flushPromises()
    const form = page.get('dialog form')
    await form.findAll('select')[0].setValue('role')
    await form.findAll('select')[1].setValue('conversation')
    const candidate = form.findAll('select')[2]
    expect(candidate.findAll('option')).toHaveLength(2)
    await candidate.setValue(candidate.findAll('option')[1].attributes('value'))
    await form.get('textarea').setValue('inspect workspace')
    await form.trigger('submit')
    await flushPromises()
    const submission = fetch.mock.calls.find(([path]) => path === '/api/task-center/action')
    expect(JSON.parse(String(submission?.[1]?.body))).toMatchObject({
      key: { deviceId: 'remote' },
      role: { personaId: 'role', sessionId: 'conversation', revision: 4 },
    })
  } finally { page.unmount() }
})

it('keeps conversation approvals scoped on list and decision, and routes them independently of jobs', async () => {
  const suffix = '?sessionId=one&personaId=review'
  const fetch = vi.fn(async (path: string) => {
    const body = path === '/api/jarvis/approvals' + suffix ? { approvals: [{
      id: 'request', title: 'Review this action', status: 'awaiting_approval', payloadJson: '{}', allowedActions: ['reject'],
    }] } : path.startsWith('/api/task-center') ? resources['/api/task-center'] : resources[path] ?? {}
    return new Response(JSON.stringify(body))
  })
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('confirm', () => true)
  useUiPreferences().setLocale('en-US')
  const page = await openPage('tasks')
  try {
    await page.vm.$router.replace('/tasks' + suffix + '&view=approvals')
    await flushPromises()
    expect(page.text()).toContain('Review this action')
    expect(fetch).toHaveBeenCalledWith('/api/task-center' + suffix, expect.anything())
    await page.findAll('button').find(b => b.text() === 'Decline')!.trigger('click')
    await flushPromises()
    expect(fetch).toHaveBeenCalledWith('/api/jarvis/approvals/request/reject' + suffix, expect.objectContaining({ method: 'POST' }))
    expect(fetch.mock.calls.some(([path]) => path === '/api/task-center/action')).toBe(false)
  } finally { page.unmount() }
})

it('renders the authoritative evaluation report and mandatory safety outcome', async () => {
  stubApi({'/api/evaluations':{report:{ k: 3, 'pass@k': 1, 'pass^k': 0.75, must_pass: [{passed:true},{passed:false}], vetoed:true }}})
  useUiPreferences().setLocale('en-US')
  const page = await openPage('settings')
  try {
    await flushPromises()
    expect(page.text()).toContain('pass@3 · 100%')
    expect(page.text()).toContain('pass^3 · 75%')
    expect(page.text()).toContain('Mandatory safety checks · 1 / 2')
    expect(page.text()).toContain('Safety checks failed')
    expect(page.get('a[href="/tasks/automation?tab=evaluation"]').text()).toBe('Open evaluation report')
    expect(page.get('#backup-and-recovery').text()).toContain('recover-platform.mjs verify')
    expect(page.find('a[href="/observe"]').exists()).toBe(false)
  } finally { page.unmount() }
})

it('prominently surfaces pending device approvals at the top of Devices and approves matching 6-digit codes', async () => {
  const pendingDevice = {
    deviceId: 'node-mac-1', name: 'Hespera', platform: 'macos', kind: 'Desktop',
    status: 'pending', verificationCode: '482910', expiresAt: Date.now() + 120_000, createdAt: Date.now(), online: false,
  }
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/enrollment/decision' && init?.method === 'POST') return new Response(JSON.stringify({ status: 'approved' }))
    if (path === '/api/enrollment') {
      return new Response(JSON.stringify({
        self: { deviceId: 'hub', name: 'Hub', kind: 'HubSelfNode', environment: 'process' },
        endpoint: 'https://124.223.95.142:8788',
        devices: [pendingDevice],
      }))
    }
    return new Response(JSON.stringify(resources[path] ?? {}))
  })
  vi.stubGlobal('fetch', fetch)
  useUiPreferences().setLocale('en-US')
  const page = await openPage('devices')
  try {
    await flushPromises()
    const banner = page.get('[data-testid="pending-approval-banner"]')
    expect(banner.text()).toContain('1 device awaiting approval')
    expect(banner.text()).toContain('482910')
    expect(banner.text()).toContain('macOS')
    await banner.get('input').setValue('482910')
    await banner.get('form').trigger('submit')
    await flushPromises()
    const decision = fetch.mock.calls.find(([path, init]) => path === '/api/enrollment/decision' && init?.method === 'POST')
    expect(JSON.parse(String(decision?.[1]?.body))).toEqual({
      deviceId: 'node-mac-1', decision: 'approve', verificationCode: '482910',
    })
  } finally { page.unmount() }
})
