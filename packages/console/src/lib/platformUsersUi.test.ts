import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRouter, createWebHashHistory } from 'vue-router'
import MemberManagement from '../components/MemberManagement.vue'
import AuthPage from '../pages/AuthPage.vue'
import { useUiPreferences } from '../shared-ui/preferences'
import { authState } from './api'
import { workspace } from './workspace'
import { memberInviteLink, type PlatformUserDirectory } from './platformUsers'

const inviteCode = 'a'.repeat(43)
const password = 'fixture-password'
const directoryPath = '/api/platform/users'

beforeEach(() => {
  useUiPreferences().setLocale('en-US')
  window.history.replaceState(null, '', '/')
})
afterEach(() => {
  vi.unstubAllGlobals()
  authState.value = null
  workspace.reset()
  useUiPreferences().setLocale('zh-CN')
})
enableAutoUnmount(afterEach)

it('retains a setup ticket during local corrections and clears it when the request finishes', async () => {
  const router = createRouter({ history: createWebHashHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  let complete!: (response: Response) => void
  const fetch = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(resolve => { complete = resolve }))
  vi.stubGlobal('fetch', fetch)
  const page = mount(AuthPage, { props: { setup: true, setupTicketRequired: true }, global: { plugins: [router] } })
  await router.isReady()
  const [username, first, repeat, ticket] = page.findAll('input')
  await username.setValue('owner')
  await first.setValue(password)
  await repeat.setValue('typo')
  await ticket.setValue(inviteCode)
  await page.get('form').trigger('submit')
  expect(fetch).not.toHaveBeenCalled()
  expect((ticket.element as HTMLInputElement).value).toBe(inviteCode)
  await repeat.setValue(password)
  await page.get('form').trigger('submit')
  await flushPromises()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('x-shiloh-setup-ticket')).toBe(inviteCode)
  expect((ticket.element as HTMLInputElement).value).toBe(inviteCode)
  complete(Response.json({ code: 'forbidden' }, { status: 403 }))
  await flushPromises()
  expect((ticket.element as HTMLInputElement).value).toBe('')
  expect(page.get('[role=alert]').text()).toContain('Enter a valid one-time setup ticket.')
})

function directoryFixture(deleteConflict?: 'user_has_tasks' | 'user_is_submitter' | 'user_has_unresolved_work') {
  const directory: PlatformUserDirectory = { tenantId: 'tenant', devices: ['desktop-a'], users: [
    { userId: 'owner', username: 'owner', role: 'owner', disabled: false, revision: 8, capabilities: [], deviceAcl: {} },
    { userId: 'member', username: 'member', role: 'member', disabled: false, revision: 2,
      capabilities: ['host.workspace'], deviceAcl: { 'desktop-a': ['read'] } },
  ] }
  const requests = vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== directoryPath) throw new Error('Unexpected request')
    if (init?.method !== 'POST') return Response.json(directory)
    const body = JSON.parse(String(init.body))
    if (body.action === 'invite') return Response.json({ code: inviteCode, expiresMs: Date.now() + 86_400_000 })
    if (body.action === 'create') {
      directory.users.push({ userId: 'new', username: body.username, role: 'member', disabled: false,
        revision: 1, capabilities: [], deviceAcl: {} })
      return Response.json({ userId: 'new' })
    }
    const user = directory.users.find(item => item.userId === body.userId)
    if (!user || body.expectedRevision !== user.revision) return Response.json({ code: 'conflict' }, { status: 409 })
    if (body.action === 'delete') {
      if (deleteConflict) return Response.json({ code: deleteConflict }, { status: 409 })
      directory.users = directory.users.filter(item => item !== user)
      return Response.json({ ok: true })
    }
    user.revision++
    if (body.action === 'update') {
      const { role, disabled, capabilities, deviceAcl } = body
      Object.assign(user, { role, disabled, capabilities, deviceAcl })
    }
    return Response.json({ ok: true })
  })
  vi.stubGlobal('fetch', requests)
  const wrapper = mount(MemberManagement)
  const click = (label: string) => {
    const button = wrapper.findAll('button').find(item => item.text() === label)
    if (!button) throw new Error('Missing button ' + label)
    return button.trigger('click')
  }
  const posts = () => requests.mock.calls.filter(([, init]) => init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init?.body)))
  return { wrapper, directory, requests, click, posts }
}

describe('member management', () => {
  it('issues a one-time invite and copies a fragment-only link', async () => {
    const { wrapper, click, posts } = directoryFixture()
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    await flushPromises()
    await click('Invite member')
    await flushPromises()
    expect(posts()).toEqual([{ action: 'invite' }])
    const code = wrapper.get('input[readonly]').element as HTMLInputElement
    expect(code.value).toBe(inviteCode)
    await click('Copy link')
    await flushPromises()
    const [value] = copy.mock.calls[0]
    expect(new URL(value).search).toBe('')
    expect(new URL(value).hash).toBe('#/?invite=' + inviteCode)
    await click('Close')
    expect(wrapper.find('input[readonly]').exists()).toBe(false)
    expect(Object.values(localStorage)).not.toContain(inviteCode)
    expect(Object.values(sessionStorage)).not.toContain(inviteCode)
  })

  it('creates accounts, changes roles and permissions, and resets passwords against the current revision', async () => {
    const { wrapper, click, posts } = directoryFixture()
    await flushPromises()
    await click('Create account')
    const create = wrapper.get('form')
    const [name, first, second] = create.findAll('input')
    await name.setValue('new.user')
    await first.setValue(password)
    await second.setValue(password)
    await create.trigger('submit')
    await flushPromises()
    expect(posts().at(-1)).toEqual({ action: 'create', username: 'new.user', password })
    expect(wrapper.text()).toContain('new.user')

    await wrapper.get('button[aria-label="Permissions for member"]').trigger('click')
    const edit = wrapper.get('form')
    await edit.get('select').setValue('owner')
    await edit.get('input[type="checkbox"]:not([value])').setValue(true)
    await edit.get('input[value="host.workspace_scan"]').setValue(true)
    await edit.get('input[value="execute"]').setValue(true)
    await edit.trigger('submit')
    await flushPromises()
    expect(posts().at(-1)).toEqual({ action: 'update', userId: 'member', expectedRevision: 2,
      role: 'owner', disabled: true, capabilities: ['host.workspace', 'host.workspace_scan'],
      deviceAcl: { 'desktop-a': ['read', 'execute'] } })
    expect(wrapper.text()).toContain('Disabled')

    await wrapper.get('button[aria-label="Reset password for member"]').trigger('click')
    const reset = wrapper.get('form')
    for (const field of reset.findAll('input')) await field.setValue(password)
    await reset.trigger('submit')
    await flushPromises()
    expect(posts().at(-1)).toEqual({ action: 'reset', userId: 'member', expectedRevision: 3, password })
    expect(wrapper.emitted('changed')).toHaveLength(3)
    expect(wrapper.find('input[type="password"]').exists()).toBe(false)
  })

  it('keeps the last active administrator and reloads after a conflicting edit', async () => {
    const { wrapper, directory, requests } = directoryFixture()
    await flushPromises()
    await wrapper.get('button[aria-label="Permissions for owner"]').trigger('click')
    const edit = wrapper.get('form')
    expect((edit.get('select').element as HTMLSelectElement).disabled).toBe(true)
    expect((edit.get('input[type="checkbox"]:not([value])').element as HTMLInputElement).disabled).toBe(true)
    await edit.get('input[value="host.workspace"]').setValue(true)
    directory.users[0].revision++
    await edit.trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('This account changed.')
    expect(wrapper.find('form').exists()).toBe(false)
    expect(requests.mock.calls.filter(([, init]) => init?.method !== 'POST')).toHaveLength(2)
    expect(wrapper.emitted('changed')).toBeUndefined()
  })
})

describe('invitation registration', () => {
  it('takes an invitation from the fragment and submits it in the registration body only', async () => {
    const link = memberInviteLink(inviteCode)
    window.history.replaceState(null, '', link)
    const router = createRouter({ history: createWebHashHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
    const requests = vi.fn(async () => Response.json({ username: 'invitee' }))
    vi.stubGlobal('fetch', requests)
    const wrapper = mount(AuthPage, { global: { plugins: [router] } })
    await router.isReady()
    await flushPromises()
    expect(wrapper.text()).toContain('Accept an invitation')
    expect(location.href).not.toContain(inviteCode)
    const [code, username, first, second] = wrapper.findAll('input')
    expect((code.element as HTMLInputElement).value).toBe(inviteCode)
    await username.setValue('invitee')
    await first.setValue(password)
    await second.setValue(password)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(requests).toHaveBeenCalledExactlyOnceWith('/api/auth/register', expect.objectContaining({
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      body: JSON.stringify({ username: 'invitee', password, code: inviteCode }),
    }))
    expect(wrapper.emitted('registered')).toEqual([[]])
    expect(wrapper.emitted('authenticated')).toBeUndefined()
    expect((code.element as HTMLInputElement).value).toBe('')
  })

  it('accepts a manually entered invitation in Chinese', async () => {
    useUiPreferences().setLocale('zh-CN')
    const router = createRouter({ history: createWebHashHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
    const fetch = vi.fn(async () => Response.json({ code: 'forbidden' }, { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    const wrapper = mount(AuthPage, { global: { plugins: [router] } })
    await router.isReady()
    await wrapper.findAll('button').find(button => button.text() === '接受邀请')!.trigger('click')
    const [code, username, first, second] = wrapper.findAll('input')
    await code.setValue(inviteCode)
    await username.setValue('invitee')
    await first.setValue(password)
    await second.setValue(password)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('此邀请不可用')
    expect(wrapper.emitted('registered')).toBeUndefined()
  })
})

describe('business administration', () => {
  const rolePath = '/api/platform/roles'
  const clientPath = '/api/platform/external-clients'
  const users = [{ userId: 'delegate', username: 'Delegate', revision: 2, disabled: false, roleIds: [] }]

  function capabilities(...operations: string[]) {
    workspace.data.value = { capabilities: operations.map(operation =>
      ({ operation, status: 'available', scope: 'global', effect: 'read', reason: 'authorized' })) } as NonNullable<typeof workspace.data.value>
  }

  it('lets a delegated role manager list, create and assign roles without loading account administration', async () => {
    authState.value = { hasUser: true, username: 'delegate', tokenWorks: false,
      identity: { tenantId: 'test', userId: 'delegate', sessionEpoch: 'one', role: 'member',
        capabilities: [], taskPermissions: ['roles.manage', 'tasks.submit'], policyRevision: 2, grantGeneration: 2 } }
    capabilities('platform.roles.read')
    const roles = [{ roleId: 'builtin:admin', name: 'admin', permissions: ['*'], builtIn: true, revision: 1 }]
    const requests = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(rolePath)
      if (init?.method !== 'POST') return Response.json({ roles, users })
      const body = JSON.parse(String(init.body))
      if (body.action === 'assign') return Response.json({ ok: true })
      const role = { roleId: 'role-submit', name: body.name, permissions: body.permissions, builtIn: false, revision: 1 }
      roles.push(role)
      return Response.json({ role })
    })
    vi.stubGlobal('fetch', requests)
    const wrapper = mount(MemberManagement)
    await flushPromises()
    expect(wrapper.text()).not.toContain('Create account')
    expect(wrapper.text()).not.toContain('External clients')
    await wrapper.findAll('button').find(item => item.text() === 'Create task role')!.trigger('click')
    const create = wrapper.findAll('form')[0]
    await create.get('input:not([type="checkbox"])').setValue('Submitters')
    expect(create.get<HTMLInputElement>('input[value="*"]').element.disabled).toBe(true)
    await create.get('input[value="tasks.submit"]').setValue(true)
    await create.trigger('submit')
    await flushPromises()
    const assign = wrapper.get('form')
    await assign.get('select').setValue('delegate')
    await assign.get('input[value="role-submit"]').setValue(true)
    await assign.trigger('submit')
    await flushPromises()
    expect(requests.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body))))
      .toEqual([{ action: 'create', name: 'Submitters', permissions: ['tasks.submit'] },
        { action: 'assign', userId: 'delegate', expectedRevision: 2, roleIds: ['role-submit'] }])
  })

  it('copies an issued client key and removes it when the user leaves the client view', async () => {
    capabilities('platform.clients.read')
    const key = 'client-fixture.' + 'a'.repeat(43)
    const clients: unknown[] = []
    const requests = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === directoryPath) return Response.json({ tenantId: 'tenant', devices: [], users: [] })
      expect(url).toBe(clientPath)
      if (init?.method !== 'POST') return Response.json({ clients, users })
      const body = JSON.parse(String(init.body))
      const client = { ...body, clientId: 'client-fixture', disabled: false, revision: 1 }
      clients.push(client)
      return Response.json({ client, secret: key })
    })
    vi.stubGlobal('fetch', requests)
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    const wrapper = mount(MemberManagement)
    const click = (label: string) => wrapper.findAll('button').find(item => item.text() === label)!.trigger('click')
    await flushPromises()
    await click('External clients')
    await flushPromises()
    await click('Create client')
    const form = wrapper.get('form')
    await form.get('input:not([type="checkbox"])').setValue('Partner')
    await form.get('select').setValue('delegate')
    await form.get('textarea').setValue('baseline-a\nbaseline-b\nbaseline-a')
    await form.trigger('submit')
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>('input[readonly]').element.value).toBe(key)
    await click('Copy key')
    expect(copy).toHaveBeenCalledWith(key)
    expect(requests.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body))))
      .toEqual([{ action: 'create', name: 'Partner', defaultSubmitterUserId: 'delegate',
        permissions: ['tasks.submit'], baselineIds: ['baseline-a', 'baseline-b'] }])
    await click('Accounts')
    await click('External clients')
    await flushPromises()
    expect(wrapper.find('input[readonly]').exists()).toBe(false)
    expect(Object.values(localStorage)).not.toContain(key)
    expect(Object.values(sessionStorage)).not.toContain(key)
  })

  it.each([
    ['user_has_tasks', 'This member submitted tasks'],
    ['user_is_submitter', 'Remove or change this member as the default submitter'],
    ['user_has_unresolved_work', 'Resolve their workflows, executions, write locks, or reminders'],
  ] as const)('shows the actionable account deletion response for %s', async (code, message) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { wrapper, posts } = directoryFixture(code)
    await flushPromises()
    expect(wrapper.find('button[aria-label="Delete account for owner"]').exists()).toBe(false)
    await wrapper.get('button[aria-label="Delete account for member"]').trigger('click')
    await flushPromises()
    expect(posts()).toEqual([{ action: 'delete', userId: 'member', expectedRevision: 2 }])
    expect(wrapper.get('[role="alert"]').text()).toContain(message)
  })
})
