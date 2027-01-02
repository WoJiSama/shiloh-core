import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useUiPreferences } from '../../shared-ui'
import CliChannelPanel from './CliChannelPanel.vue'
import SharedSlotDrawer from './SharedSlotDrawer.vue'
import { modelSlotCatalog, type AccountChannel, type CliInventoryItem, type ManagedChange, type ManagedResult } from './platformAccounts'

const { setLocale } = useUiPreferences()
const spec = modelSlotCatalog.find(slot => slot.id === 'semanticMemory.rerank')!
const capability = { slot: spec.id, canCreate: true, runtimeSupported: false, policyEnabled: false, supportsMultiple: false }
const secret = 'synthetic-key-that-must-not-be-rendered'
const result: ManagedResult = { ok: true, channelId: 'test', revision: 1 }
const channel: Extract<AccountChannel, { track: 'api' }> = {
  track: 'api', channelId: 'shared-fixture', provider: 'openai', source: 'web', baseUrl: 'https://provider.example/v1',
  model: 'ranker', aliases: { model: 'ranker', [spec.id]: 'ranker', ranker: 'ranker', secondary: 'ranker' },
  credentialConfigured: true, enabled: true, canEditEndpoint: true, priority: 2, weight: 3, revision: 7,
}

beforeEach(() => setLocale('en-US'))
afterEach(() => setLocale('zh-CN'))

it('configures an unsupported runtime slot without rendering the password or retrying an uncertain write', async () => {
  const submit = vi.fn<(input: ManagedChange) => Promise<ManagedResult>>()
    .mockRejectedValueOnce({ status: 503, details: { error: secret } })
    .mockResolvedValueOnce(result)
  const wrapper = mount(SharedSlotDrawer, { attachTo: document.body, props: { spec, capability, title: 'Memory rerank', submit } })
  try {
    const drawer = wrapper.get('dialog')
    const password = wrapper.get<HTMLInputElement>('input[type="password"]')
    expect(drawer.element.open).toBe(true)
    expect(wrapper.text()).toContain('Live requests require a server that supports this capability.')
    expect(wrapper.get('[data-shiloh-raw-content]').text()).toContain('SHILOH_MODEL_RERANK')
    expect(wrapper.get('[data-shiloh-raw-content]').element.closest('details')?.open).toBe(false)
    await wrapper.get('input[name="baseUrl"]').setValue('https://provider.example/v1')
    await wrapper.get('input[name="model"]').setValue('ranker')
    await wrapper.get('textarea[name="aliases"]').setValue('first\nsecond')
    await password.setValue(secret)
    expect(wrapper.html()).not.toContain(secret)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit.mock.calls[0]?.[0]).toEqual({
      action: 'slot-save', slot: spec.id, baseUrl: 'https://provider.example/v1', model: 'ranker', apiKey: secret,
      enabled: true, priority: 0, weight: 1, expectedRevision: 0, aliases: ['first', 'second'],
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/iu),
    })
    expect(password.element.value).toBe('')
    expect(wrapper.get('[role="alert"]').text()).toContain('Refresh the pool')
    expect(wrapper.html()).not.toContain(secret)
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(wrapper.get('button[type="submit"]').text()).toBe('Retry this save')

    await password.setValue(secret)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(submit.mock.calls[1]?.[0]).toEqual(submit.mock.calls[0]?.[0])
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(password.element.value).toBe('')
  } finally {
    wrapper.unmount()
  }
})

it('requires a new key after changing an endpoint and preserves aliases and the opening revision', async () => {
  const submit = vi.fn<(input: ManagedChange) => Promise<ManagedResult>>().mockRejectedValue({ status: 409, details: { error: secret } })
  const wrapper = mount(SharedSlotDrawer, {
    attachTo: document.body, props: { spec, title: 'Memory rerank', capability: { ...capability, canCreate: false }, channel, submit },
  })
  try {
    const password = wrapper.get<HTMLInputElement>('input[type="password"]')
    expect(password.element.required).toBe(false)
    expect(wrapper.get('textarea').element).toHaveProperty('value', 'ranker\nsecondary')
    await wrapper.get('input[name="baseUrl"]').setValue('http://localhost:8788/v1')
    expect(password.element.required).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(submit).not.toHaveBeenCalled()
    await wrapper.get('input[name="baseUrl"]').setValue(`${channel.baseUrl}/rerank`)
    expect(password.element.required).toBe(false)
    await wrapper.setProps({ channel: { ...channel, revision: 8 } })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(submit).toHaveBeenCalledWith({
      action: 'slot-save', channelId: channel.channelId, slot: spec.id, baseUrl: `${channel.baseUrl}/rerank`, model: 'ranker',
      enabled: true, priority: 2, weight: 3, aliases: ['ranker', 'secondary'], expectedRevision: 7,
    })
    expect(wrapper.get('[role="alert"]').text()).toContain('The channel changed')
    expect(wrapper.get('button[type="submit"]').element).toHaveProperty('disabled', true)
    await wrapper.get('dialog').trigger('cancel')
    expect(wrapper.emitted('close')).toHaveLength(1)
  } finally {
    wrapper.unmount()
  }
})

const ready: CliInventoryItem = {
  bindingId: 'opaque-a', source: 'host', adapter: 'agy', deviceId: 'raw-host-id', deviceLabel: 'Host',
  workspaceLabel: 'Workspace', profileLabel: 'agy', version: 'agy v1.2.3', permissions: { readOnly: true, controlledWrite: false },
  online: true, busy: false, workflowReady: null, canBind: true,
}
const offline: CliInventoryItem = {
  ...ready, bindingId: 'opaque-b', source: 'paired-device', adapter: 'codex', deviceId: 'raw-device-id', deviceLabel: 'Study laptop',
  profileLabel: 'Review', online: false, workflowReady: false, blockedReason: 'device_offline',
}
const cliChannel: Extract<AccountChannel, { track: 'cli' }> = {
  track: 'cli', channelId: 'raw-channel-id', provider: 'agy', source: 'web', deviceId: 'raw-host-id', profileId: 'raw-profile-id',
  bindingId: ready.bindingId, revision: 3, canToggle: true, canDelete: true, bindingAvailable: false,
  priority: 0, weight: 1, enabled: true,
}

it('uses only approved CLI binding choices and registers an offline profile disabled', async () => {
  const submit = vi.fn<(input: ManagedChange) => Promise<ManagedResult>>().mockResolvedValue(result)
  const wrapper = mount(CliChannelPanel, { props: { inventory: [ready, offline, { ...offline, bindingId: 'blocked', canBind: false,
    profileLabel: 'Pending', blockedReason: 'profile_not_approved' }], channels: [cliChannel], submit } })
  try {
    expect(wrapper.get('[data-testid="pool-cli-inventory"]').text()).toContain('Workflow readiness unknown')
    expect(wrapper.get('[data-testid="pool-cli-inventory"]').text()).toContain('Antigravity v1.2.3')
    expect(wrapper.text()).not.toMatch(/raw-channel-id|raw-device-id|raw-profile-id|workflow_unavailable/u)
    await wrapper.findAll('button').find(button => button.text() === 'Register channel')!.trigger('click')
    const form = wrapper.get('[data-testid="pool-cli-register-form"]')
    expect(form.findAll('option').map(option => option.element.value)).toEqual(['', offline.bindingId])
    await form.get('select').setValue(offline.bindingId)
    expect(form.get('input[name="enabled"]').element).toHaveProperty('disabled', true)
    expect(form.get('input[name="enabled"]').element).toHaveProperty('checked', false)
    await form.get('input[name="priority"]').setValue('8')
    await form.get('input[name="weight"]').setValue('2')
    await form.trigger('submit')
    await flushPromises()
    expect(submit).toHaveBeenCalledWith({ action: 'add-cli-channel', bindingId: offline.bindingId, enabled: false,
      priority: 8, weight: 2, expectedRevision: 0 })
    expect(wrapper.get('[role="status"]').text()).toBe('CLI channel updated')
    expect(wrapper.emitted('refresh')).toBeUndefined()
  } finally {
    wrapper.unmount()
  }
})

it('edits, disables, explicitly confirms removal, and hands off legacy CLI routing', async () => {
  const submit = vi.fn<(input: ManagedChange) => Promise<ManagedResult>>().mockResolvedValue(result)
  const legacy = { ...cliChannel, channelId: 'legacy', source: 'reference' as const, revision: undefined }
  const wrapper = mount(CliChannelPanel, { props: { inventory: [ready], channels: [cliChannel, legacy], submit } })
  try {
    const [managedCard, legacyCard] = wrapper.findAll('[data-testid="pool-cli-channel"]')
    const button = (label: string) => managedCard!.findAll('button').find(button => button.text() === label)!
    await legacyCard!.get('button').trigger('click')
    expect(wrapper.emitted('legacyRoute')).toEqual([[legacy]])
    await button('Edit routing').trigger('click')
    const route = managedCard!.get('[data-testid="pool-cli-route-form"]')
    await route.get('input[name="weight"]').setValue('9')
    await route.trigger('submit')
    await flushPromises()
    expect(submit).toHaveBeenNthCalledWith(1, { action: 'channel-route', channelId: cliChannel.channelId, expectedRevision: 3, priority: 0, weight: 9 })
    await button('Disable').trigger('click')
    await flushPromises()
    expect(submit).toHaveBeenNthCalledWith(2, { action: 'toggle-channel', channelId: cliChannel.channelId, expectedRevision: 3, enabled: false })
    await button('Remove').trigger('click')
    expect(submit).toHaveBeenCalledTimes(2)
    await managedCard!.get('[data-testid="pool-cli-remove-confirmation"] button[data-tone="err"]').trigger('click')
    await flushPromises()
    expect(submit).toHaveBeenNthCalledWith(3, { action: 'remove-cli-channel', channelId: cliChannel.channelId, expectedRevision: 3 })
  } finally {
    wrapper.unmount()
  }
})

it('opens a localized CLI setup guide when host configuration is missing', async () => {
  setLocale('zh-CN')
  const wrapper = mount(CliChannelPanel, { attachTo: document.body, props: { inventory: [], channels: [], cliHostStatus: 'host_config_missing', submit: vi.fn() } })
  try {
    expect(wrapper.text()).toContain('宿主机尚未配置 CLI 环境。')
    await wrapper.findAll('button').find(button => button.text() === '配置指引')!.trigger('click')
    const guide = wrapper.get('dialog')
    expect(guide.element.open).toBe(true)
    expect(guide.text()).toContain('在设备页完成配对')
    await guide.get('button[aria-label="关闭"]').trigger('click')
    expect(guide.element.open).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('waits for a CLI refresh after an uncertain channel mutation', async () => {
  const submit = vi.fn<(input: ManagedChange) => Promise<ManagedResult>>().mockRejectedValue({ status: 503 })
  const wrapper = mount(CliChannelPanel, { props: { inventory: [ready], channels: [cliChannel], submit } })
  const button = (label: string) => wrapper.findAll('button').find(item => item.text() === label)!
  try {
    await button('Disable').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('Refresh the list')
    expect(button('Disable').element.disabled).toBe(true)
    expect(button('Remove').element.disabled).toBe(true)
    expect(submit).toHaveBeenCalledTimes(1)
    await button('Refresh environments').trigger('click')
    expect(wrapper.emitted('refresh')).toHaveLength(1)
    expect(button('Disable').element.disabled).toBe(false)
  } finally {
    wrapper.unmount()
  }
})
