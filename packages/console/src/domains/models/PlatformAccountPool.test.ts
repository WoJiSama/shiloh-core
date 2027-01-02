import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { ApiError } from '../../lib/api'
import { consoleQueries } from '../../lib/consoleQueries'
import PlatformAccountPool from './PlatformAccountPool.vue'
import { poolTag } from './pool'
import {
  accountPoolPath, accountPoolTag, aliasText, readAliases, type AccountChannel, type AccountPoolSnapshot,
  type CliInventoryItem, type ManagedChange, type ManagedResult,
} from './platformAccounts'

const transport = vi.hoisted(() => ({ query: vi.fn(), mutate: vi.fn() }))
vi.mock('../../lib/consoleTransport', () => ({ consoleTransport: transport }))
vi.mock('../../shared-ui', async () => {
  const { enUS } = await import('../../shared-ui/messages/privateModels')
  return {
    useUiPreferences: () => ({ locale: ref('en-US'), t: (key: string) => enUS[key as keyof typeof enUS] ?? key }),
    formatDate: (_locale: string, timestamp: number) => String(timestamp),
    translatePublicMessage: () => 'Unable to update account pool',
    RawContent: { props: ['text'], template: '<pre data-shiloh-raw-content>{{ text }}</pre>' },
  }
})

const data: AccountPoolSnapshot = {
  endpointRefs: ['config:model:0'],
  privateChannels: [],
  canManagePublic: true,
  canRoutePublic: true,
  canUsePrivate: false,
  channels: [{ channelId: 'api-fixture', provider: 'provider', track: 'api', aliases: { chat: 'model' }, enabled: true, weight: 3, priority: 1 }],
  keys: [{ channelId: 'api-fixture', keyId: 'key-fixture', state: 'active', reason: '', changedMs: 10, cooldownUntil: 0, latencyMs: 4 }],
  hourly: [{ accountId: 'fixture', model: 'model', hourMs: 1, usedUnits: 5, callCount: 2 }],
}
afterEach(() => vi.resetAllMocks())

it('shows daily public and personal limits, outstanding holds, effective remaining calls and the next reset', async () => {
  transport.query.mockResolvedValue({ ...data, dailyBudgets: {
    startsAt: 0, resetsAt: 86_400_000, publicRemaining: 0,
    public: { limit: 1000, used: 50, held: 1, remaining: 949 },
    personal: { limit: 10, used: 8, held: 2, remaining: 0 },
  } })
  const wrapper = mount(PlatformAccountPool)
  try {
    await flushPromises()
    const budget = wrapper.get('section[aria-labelledby="model-budget-heading"]')
    expect(budget.text()).toContain('Resets 86400000')
    expect(budget.text()).toContain('Shared calls available to you 0')
    expect(budget.findAll('tbody tr').map(row => row.findAll('td').map(td => td.text()))).toEqual([
      ['1000', '50', '1', '949'], ['10', '8', '2', '0'],
    ])
  } finally { wrapper.unmount() }
})

it('renders hourly usage and updates a credential with only its identifier', async () => {
  transport.query.mockResolvedValue(data)
  transport.mutate.mockResolvedValue({})
  const wrapper = mount(PlatformAccountPool)
  try {
    await flushPromises()
    expect(transport.query).toHaveBeenCalledWith(accountPoolPath, [accountPoolTag])
    await wrapper.get('[data-testid="pool-channel-card"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="pool-channel-drawer"]').text()).toContain('key-fixture')
    await wrapper.findAll('button').find(button => button.text() === 'models.probe')!.trigger('click')
    await flushPromises()
    expect(transport.mutate).toHaveBeenCalledWith(accountPoolPath, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action: 'probe', channelId: 'api-fixture', keyId: 'key-fixture' }),
    }), [accountPoolTag])
    expect(wrapper.get('[role="status"]').text()).toContain('Probe complete')
    await wrapper.findAll('button[role="tab"]').find(tab => tab.text().includes('Usage'))!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('My hourly usage')
  } finally { wrapper.unmount() }
})

it('submits updated routing fields and aliases', async () => {
  transport.query.mockResolvedValue(data)
  transport.mutate.mockResolvedValue({})
  const wrapper = mount(PlatformAccountPool)
  try {
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === 'Edit routing')!.trigger('click')
    await wrapper.get('input[min="0"]').setValue('7')
    await wrapper.get('textarea').setValue('chat = model-v2')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(transport.mutate).toHaveBeenCalledWith(accountPoolPath, expect.objectContaining({
      body: JSON.stringify({ action: 'route', channelId: 'api-fixture', priority: 7, weight: 3, aliases: { chat: 'model-v2' } }),
    }), [accountPoolTag])
    expect(wrapper.find('form').exists()).toBe(false)
  } finally { wrapper.unmount() }
})

it('keeps rejected channel drafts and sends only bound references to the selected channel', async () => {
  transport.query.mockResolvedValue({ ...data, channels: [...data.channels, { ...data.channels[0], channelId: 'secondary' }] })
  transport.mutate.mockRejectedValueOnce(new Error('invalid endpoint')).mockResolvedValue({})
  const wrapper = mount(PlatformAccountPool)
  const choose = (label: string, index = 0) => wrapper.findAll('button').filter(b => b.text() === label)[index]!.trigger('click')
  try {
    await flushPromises()
    await choose('Add channel')
    await wrapper.findAll('input')[0]!.setValue('sandbox')
    await wrapper.get('select').setValue('config:model:0')
    await wrapper.get('textarea').setValue('chat = example')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('form input').element).toHaveProperty('value', 'sandbox')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('form').exists()).toBe(false)
    expect(JSON.parse(transport.mutate.mock.calls[1]![1].body)).toMatchObject({
      action: 'add-channel', channelId: 'sandbox', endpointRef: 'config:model:0', aliases: { chat: 'example' },
    })
    await wrapper.findAll('[data-testid="pool-channel-card"]')[1]!.trigger('click')
    await flushPromises()
    await choose('Add credential')
    await wrapper.get('input[pattern]').setValue('env:SHILOH_MODEL_FIRST')
    await wrapper.findAll('[data-testid="pool-channel-card"]')[1]!.trigger('click')
    await flushPromises()
    await choose('Add credential')
    expect(wrapper.get('input[pattern]').element).toHaveProperty('value', '')
    await wrapper.get('[data-testid="pool-channel-drawer"] form input').setValue('key-secondary')
    await wrapper.get('input[pattern]').setValue('env:OTHER')
    await wrapper.get('[data-testid="pool-channel-drawer"] form').trigger('submit')
    expect(transport.mutate).toHaveBeenCalledTimes(2)
    await wrapper.get('input[pattern]').setValue('env:SHILOH_MODEL_SECOND')
    await wrapper.get('[data-testid="pool-channel-drawer"] form').trigger('submit')
    await flushPromises()
    expect(JSON.parse(transport.mutate.mock.calls[2]![1].body)).toEqual({
      action: 'add-key', channelId: 'secondary', keyId: 'key-secondary', credentialRef: 'env:SHILOH_MODEL_SECOND',
    })
    expect(wrapper.find('[data-testid="pool-channel-drawer"] form').exists()).toBe(false)
  } finally { wrapper.unmount() }
})

it('rejects duplicate aliases', () => {
  expect(readAliases(aliasText({ chat: 'model-v2', rank: 'model=v3' }))).toEqual({ chat: 'model-v2', rank: 'model=v3' })
  expect(() => readAliases('same = first\nsame = second')).toThrow('invalid_alias')
  expect(Object.hasOwn(readAliases('__proto__ = literal'), '__proto__')).toBe(true)
})

it('keeps private credentials write-only and clears the password field after each submission', async () => {
  transport.query.mockResolvedValue({ ...data, canManagePublic: false, canRoutePublic: false, canUsePrivate: true })
  transport.mutate.mockRejectedValueOnce(new Error('failed')).mockResolvedValue({})
  const wrapper = mount(PlatformAccountPool)
  try {
    await flushPromises()
    expect(wrapper.text()).toContain('Private models')
    expect(wrapper.text()).not.toMatch(/key-fixture|Add channel|Add credential|Edit routing|CLI channels/u)
    await wrapper.findAll('button[role="tab"]').find(tab => tab.text().includes('Private models'))!.trigger('click')
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text().includes('Add private model'))!.trigger('click')
    await wrapper.get('input[name="baseUrl"]').setValue('https://provider.example/v1')
    await wrapper.get('input[name="model"]').setValue('personal')
    const password = wrapper.get('input[type="password"]')
    await password.setValue('synthetic-api-key')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(password.element).toHaveProperty('value', '')
    expect(wrapper.get('input[name="model"]').element).toHaveProperty('value', 'personal')
    expect(wrapper.get('[role="alert"]').text()).toContain('Unable to update account pool')
    await password.setValue('replacement-api-key')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(JSON.parse(transport.mutate.mock.calls[1]![1].body)).toEqual({ action: 'private-save',
      baseUrl: 'https://provider.example/v1', model: 'personal', apiKey: 'replacement-api-key', enabled: true, expectedRevision: 0 })
    expect(wrapper.find('input[type="password"]').exists()).toBe(false)
    expect(wrapper.get('[role="status"]').text()).toBe('Private model saved')
  } finally { wrapper.unmount() }
})

it('updates and removes a private model with its current revision', async () => {
  const privateChannel = { channelId: 'own', baseUrl: 'https://provider.example/v1/', model: 'personal',
    enabled: true, credentialConfigured: true, revision: 7 }
  transport.query.mockResolvedValue({ ...data, canUsePrivate: true, privateChannels: [privateChannel] })
  transport.mutate.mockResolvedValue({})
  const wrapper = mount(PlatformAccountPool)
  const button = (label: string) => wrapper.findAll('button').find(button => button.text() === label)!
  try {
    await flushPromises()
    await wrapper.findAll('button[role="tab"]').find(tab => tab.text().includes('Private models'))!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('API key saved')
    await button('Edit').trigger('click')
    expect(wrapper.get('input[type="password"]').element).toHaveProperty('value', '')
    await wrapper.get('input[name="enabled"]').setValue(false)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(JSON.parse(transport.mutate.mock.calls[0]![1].body)).toEqual({ action: 'private-save', channelId: 'own',
      baseUrl: privateChannel.baseUrl, model: privateChannel.model, enabled: false, expectedRevision: 7 })
    await button('Remove').trigger('click')
    expect(wrapper.text()).toContain('Remove this private model?')
    expect(transport.mutate).toHaveBeenCalledTimes(1)
    await wrapper.findAll('button').filter(button => button.text() === 'Remove')[1]!.trigger('click')
    await flushPromises()
    expect(JSON.parse(transport.mutate.mock.calls[1]![1].body)).toEqual({ action: 'private-delete', channelId: 'own', expectedRevision: 7 })
  } finally { wrapper.unmount() }
})

it('reports private credential failures and tests the selected revision without sending the key', async () => {
  const channel = { channelId: 'own', baseUrl: 'https://provider.example/v1/', model: 'personal', enabled: true,
    credentialConfigured: true, credentialState: 'disabled', reason: 'unauthorized', cooldownUntil: 0, revision: 7 }
  transport.query.mockResolvedValue({ ...data, canUsePrivate: true, privateChannels: [channel] })
  transport.mutate.mockResolvedValue({ privateChannels: [{ ...channel, credentialState: 'active', reason: '', revision: 8 }] })
  const wrapper = mount(PlatformAccountPool)
  try {
    await flushPromises()
    await wrapper.findAll('button[role="tab"]').find(tab => tab.text().includes('Private models'))!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Credential disabled')
    expect(wrapper.text()).toContain('The provider rejected the API key')
    await wrapper.findAll('button').find(button => button.text() === 'Test and restore credential')?.trigger('click')
    await flushPromises()
    expect(JSON.parse(transport.mutate.mock.calls[0]![1].body)).toEqual({ action: 'private-test', channelId: 'own', expectedRevision: 7 })
    expect(wrapper.text()).toContain('Credential test passed')
  } finally { wrapper.unmount() }
})

it('lets members with routing access edit only the shared model, priority and weight', async () => {
  transport.query.mockResolvedValue({ ...data, canManagePublic: false, canUsePrivate: false, channels: [
    { ...data.channels[0], aliases: { model: 'shared-model', hidden: 'hidden-alias' } },
  ] })
  transport.mutate.mockResolvedValue({})
  const wrapper = mount(PlatformAccountPool)
  try {
    await flushPromises()
    expect(wrapper.text()).toContain('shared-model')
    expect(wrapper.text()).not.toMatch(/hidden|Private models|key-fixture|Add channel|Add credential|CLI channels/u)
    await wrapper.findAll('button').find(button => button.text() === 'Edit routing')!.trigger('click')
    expect(wrapper.find('textarea').exists()).toBe(false)
    await wrapper.get('input[name="model"]').setValue('shared-updated')
    await wrapper.get('input[min="0"]').setValue('8')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(JSON.parse(transport.mutate.mock.calls[0]![1].body)).toEqual({ action: 'route', channelId: 'api-fixture',
      priority: 8, weight: 3, aliases: { model: 'shared-updated' } })
  } finally { wrapper.unmount() }
})

it('groups channels under capability slots, highlights unconfigured slots, and opens setup guide or pre-filled bind form', async () => {
  transport.query.mockResolvedValue({
    ...data,
    endpointRefs: ['config:model:0', 'config:tools.images.generation:0', 'config:tools.images.generation:1'],
    channels: [
      {
        channelId: 'v8-0dc68b0f0374d1f4bc96aa4119041436',
        provider: 'images',
        track: 'api',
        aliases: {
          'tools.images.generation': 'grok-imagine-image-quality',
          model: 'grok-imagine-image-quality',
          grok: 'grok-imagine-image-quality',
        },
        enabled: true,
        priority: 0,
        weight: 1,
      },
      {
        channelId: 'v8-4d908b761318eb6769fc588d7016145f',
        provider: 'images',
        track: 'api',
        aliases: {
          'tools.images.generation': 'gpt-image-2',
          model: 'gpt-image-2',
          'krill-image-2': 'gpt-image-2',
        },
        enabled: true,
        priority: 1,
        weight: 1,
      },
      {
        channelId: 'v8-2972597f7743660aeeebd92d8988101f',
        provider: 'openai',
        track: 'api',
        aliases: {
          personMemoryExtraction: 'gpt-4o-mini',
          model: 'gpt-4o-mini',
        },
        enabled: true,
        priority: 0,
        weight: 1,
      },
    ],
    keys: [
      {
        channelId: 'v8-0dc68b0f0374d1f4bc96aa4119041436',
        keyId: 'legacy-v8',
        state: 'active',
        reason: '',
        changedMs: 10,
        cooldownUntil: 0,
        latencyMs: 0,
      },
    ],
  })
  const wrapper = mount(PlatformAccountPool)
  try {
    await flushPromises()
    // Image generation slot groups both primary and backup channels together
    const imageSlot = wrapper.get('[data-testid="model-slot-tools.images.generation"]')
    expect(imageSlot.attributes('data-slot-status')).toBe('ready')
    expect(imageSlot.text()).toContain('Image generation')
    expect(imageSlot.text()).toContain('grok-imagine-image-quality')
    expect(imageSlot.text()).toContain('gpt-image-2')
    expect(imageSlot.findAll('[data-testid="pool-channel-card"]')).toHaveLength(2)

    // Unconfigured slots are explicitly visible with status + guidance
    const rerankSlot = wrapper.get('[data-testid="model-slot-semanticMemory.rerank"]')
    expect(rerankSlot.attributes('data-slot-status')).toBe('missing')
    expect(rerankSlot.text()).toContain('Not configured')
    expect(wrapper.text()).not.toContain('v8-0dc68b0f0374d1f4bc96aa4119041436')
    expect(wrapper.text()).not.toContain('legacy-v8')

    // Filtering by Unconfigured hides configured slots and shows only missing ones
    await wrapper.findAll('.wb-pill').find((chip) => chip.text().includes('Unconfigured'))!.trigger('click')
    expect(wrapper.find('[data-testid="model-slot-tools.images.generation"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="model-slot-semanticMemory.rerank"]').exists()).toBe(true)

    // Clicking Setup guide on an unconfigured slot opens the slot guidance drawer
    await wrapper.get('[data-testid="model-slot-semanticMemory.rerank"] button').trigger('click')
    expect(wrapper.get('[data-testid="pool-slot-guide-drawer"]').text()).toContain('semanticMemory.rerank')

    // Unconfigured slot with a host endpointRef offers one-click Bind channel with pre-filled form
    await wrapper.get('[data-testid="model-slot-model"]').findAll('button').find((b) => b.text().includes('Bind channel'))!.trigger('click')
    expect((wrapper.get('form select').element as HTMLSelectElement).value).toBe('config:model:0')
    expect((wrapper.get('form textarea').element as HTMLTextAreaElement).value).toBe('model = ')

    // Reset filter and open channel drawer to verify Default config key humanization
    await wrapper.findAll('.wb-pill').find((chip) => chip.text().includes('All slots'))!.trigger('click')
    await wrapper.get('[data-testid="model-slot-tools.images.generation"] [data-testid="pool-channel-card"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="pool-channel-drawer"]').text()).toContain('Default config key')
  } finally { wrapper.unmount() }
})

const managedSlot = 'semanticMemory.rerank' as const
const managedChannel = {
  channelId: 'shared-v1:test-channel', track: 'api', provider: 'openai', slot: managedSlot, source: 'web',
  baseUrl: 'https://provider.example/v1', model: 'managed-ranker', aliases: { [managedSlot]: 'managed-ranker' },
  enabled: true, priority: 2, weight: 3, credentialConfigured: true, revision: 1,
  canEditEndpoint: true, canProbe: true, canToggle: true, canDelete: true, effectiveState: 'configured',
} satisfies Extract<AccountChannel, { track: 'api' }>
const managedData: AccountPoolSnapshot = {
  ...data, channels: [], keys: [],
  management: { sharedSlots: true, cliInventory: true, cliChannels: true },
  slotCapabilities: [{ slot: managedSlot, canCreate: true, runtimeSupported: false, policyEnabled: true, supportsMultiple: true }],
}

function managementTransport(initial: AccountPoolSnapshot, update: (input: ManagedChange, current: AccountPoolSnapshot) => {
  result: ManagedResult; snapshot: AccountPoolSnapshot
}) {
  let current = initial
  transport.query.mockImplementation(async () => current)
  transport.mutate.mockImplementation(async (_path: string, request: RequestInit, tags: readonly string[]) => {
    const { result, snapshot } = update(JSON.parse(String(request.body)), current)
    current = snapshot
    consoleQueries.invalidate(tags)
    return result
  })
  return (snapshot: AccountPoolSnapshot) => { current = snapshot }
}

it('saves a missing slot through the management drawer and refreshes the group before running a credential check', async () => {
  const { channelId, revision } = managedChannel
  managementTransport(managedData, (input, current) => {
    if (input.action === 'slot-save') {
      return { result: { ok: true, channelId, revision }, snapshot: { ...current, channels: [managedChannel] } }
    }
    if (input.action === 'slot-test') {
      return { result: { ok: true, channelId, revision, reachable: true, modelListed: null, latencyMs: 17 }, snapshot: current }
    }
    throw new Error('Unexpected shared channel action')
  })
  const invalidate = vi.fn()
  const unsubscribe = consoleQueries.subscribe(invalidate)
  const wrapper = mount(PlatformAccountPool, { attachTo: document.body })
  const slot = () => wrapper.get(`[data-testid="model-slot-${managedSlot}"]`)
  const secret = 'synthetic-shared-provider-secret'
  try {
    await flushPromises()
    expect(slot().attributes('data-slot-status')).toBe('missing')
    expect(slot().text()).toContain('The host does not use it for requests yet.')
    await slot().findAll('button').find(button => button.text() === 'Configure now')!.trigger('click')
    const drawer = wrapper.get('[data-testid="pool-slot-guide-drawer"]')
    await drawer.get('input[name="baseUrl"]').setValue(managedChannel.baseUrl)
    await drawer.get('input[name="model"]').setValue(managedChannel.model)
    await drawer.get('input[name="priority"]').setValue(String(managedChannel.priority))
    await drawer.get('input[name="weight"]').setValue(String(managedChannel.weight))
    await drawer.get('input[name="apiKey"]').setValue(secret)
    await drawer.get('form').trigger('submit')
    await flushPromises()

    expect(transport.mutate).toHaveBeenNthCalledWith(1, accountPoolPath, expect.objectContaining({ method: 'POST' }), [accountPoolTag, poolTag])
    expect(JSON.parse(transport.mutate.mock.calls[0]![1].body)).toEqual({
      action: 'slot-save', slot: managedSlot, baseUrl: managedChannel.baseUrl, model: managedChannel.model, apiKey: secret,
      enabled: true, priority: managedChannel.priority, weight: managedChannel.weight, expectedRevision: 0,
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/u),
    })
    expect(invalidate).toHaveBeenCalledWith([accountPoolTag, poolTag])
    expect(transport.query).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="pool-slot-guide-drawer"]').exists()).toBe(false)
    expect(slot().attributes('data-slot-status')).toBe('configured')
    expect(slot().text()).toContain(managedChannel.model)
    expect(wrapper.html()).not.toContain(secret)

    await slot().get('[data-testid="pool-channel-card"]').trigger('click')
    const details = wrapper.get('[data-testid="managed-channel"]')
    await details.findAll('button').find(button => button.text() === 'Check connection')!.trigger('click')
    await flushPromises()
    expect(JSON.parse(transport.mutate.mock.calls[1]![1].body)).toEqual({ action: 'slot-test', channelId, expectedRevision: revision })
    expect(details.get('[role="status"]').text()).toContain('Provider catalog could not be verified · 17 ms')
    expect(transport.query).toHaveBeenCalledTimes(3)
  } finally { wrapper.unmount(); unsubscribe() }
})

it('refreshes after a conflict and requires reopening the shared editor to submit the latest revision', async () => {
  const { channelId, revision } = managedChannel
  const refreshed = { ...managedChannel, model: 'concurrent-model', revision: revision + 1 }
  transport.query.mockResolvedValueOnce({ ...managedData, channels: [managedChannel] })
    .mockResolvedValue({ ...managedData, channels: [refreshed] })
  transport.mutate.mockRejectedValueOnce(new ApiError(409, { code: 'conflict' }))
    .mockResolvedValue({ ok: true, channelId, revision: refreshed.revision + 1 })
  const invalidate = vi.fn()
  const unsubscribe = consoleQueries.subscribe(invalidate)
  const wrapper = mount(PlatformAccountPool, { attachTo: document.body })
  const open = async () => {
    await wrapper.get(`[data-testid="model-slot-${managedSlot}"] [data-testid="pool-channel-card"]`).trigger('click')
    await wrapper.get('[data-testid="managed-channel"]').findAll('button')
      .find(button => button.text() === 'Edit configuration')!.trigger('click')
    return wrapper.get('[data-testid="pool-slot-guide-drawer"]')
  }
  try {
    await flushPromises()
    const editor = await open()
    await editor.get('input[name="model"]').setValue('unsaved-model')
    await editor.get('form').trigger('submit')
    await flushPromises()
    expect(transport.query).toHaveBeenCalledTimes(2)
    expect(invalidate).toHaveBeenCalledWith([accountPoolTag, poolTag])
    expect(JSON.parse(transport.mutate.mock.calls[0]![1].body)).toEqual({
      action: 'slot-save', channelId, slot: managedSlot, baseUrl: managedChannel.baseUrl, model: 'unsaved-model',
      aliases: [], enabled: true, priority: managedChannel.priority, weight: managedChannel.weight, expectedRevision: revision,
    })
    expect(editor.get('input[name="model"]').element).toHaveProperty('value', 'unsaved-model')
    expect(editor.get('[role="alert"]').text()).toContain('The channel changed while you were editing.')
    await editor.get('form').trigger('submit')
    expect(transport.mutate).toHaveBeenCalledTimes(1)
    await editor.get('button[aria-label="Close"]').trigger('click')

    const reopened = await open()
    expect(reopened.get('input[name="model"]').element).toHaveProperty('value', refreshed.model)
    await reopened.get('input[name="model"]').setValue('reviewed-model')
    await reopened.get('form').trigger('submit')
    await flushPromises()
    expect(JSON.parse(transport.mutate.mock.calls[1]![1].body)).toMatchObject({
      action: 'slot-save', channelId, model: 'reviewed-model', expectedRevision: refreshed.revision,
    })
  } finally { wrapper.unmount(); unsubscribe() }
})

it('registers an approved offline CLI binding, uses its refreshed revision for routing, and hides management after owner access is lost', async () => {
  const item: CliInventoryItem = {
    bindingId: 'cli-binding:managed-fixture', source: 'paired-device', adapter: 'codex', deviceId: 'opaque-device-id',
    deviceLabel: 'Studio laptop', workspaceLabel: 'Team workspace', profileLabel: 'Review profile',
    permissions: { readOnly: true, controlledWrite: false }, online: false, busy: null,
    workflowReady: false, canBind: true, blockedReason: 'device_offline',
  }
  const channel: Extract<AccountChannel, { track: 'cli' }> = {
    channelId: 'cli-v1:test-channel', bindingId: item.bindingId, deviceId: item.deviceId, profileId: 'opaque-profile-id',
    source: 'web', provider: item.adapter, track: 'cli', enabled: false, priority: 0, weight: 1,
    revision: 1, canToggle: false, canDelete: true, bindingAvailable: false,
  }
  const setSnapshot = managementTransport({ ...managedData, cliInventory: [item] }, (input, current) => {
    if (input.action === 'add-cli-channel') {
      return { result: { ok: true, channelId: channel.channelId, revision: 1 }, snapshot: { ...current, channels: [channel] } }
    }
    if (input.action === 'channel-route') {
      return { result: { ok: true, channelId: channel.channelId, revision: 2 },
        snapshot: { ...current, channels: [{ ...channel, priority: input.priority, weight: input.weight, revision: 2 }] } }
    }
    throw new Error('Unexpected CLI channel action')
  })
  const wrapper = mount(PlatformAccountPool)
  try {
    await flushPromises()
    await wrapper.findAll('button[role="tab"]').find(tab => tab.text().includes('CLI channels'))!.trigger('click')
    expect(wrapper.get('[data-testid="pool-cli-inventory"]').text()).toContain(item.deviceLabel)
    await wrapper.findAll('button').find(button => button.text() === 'Register channel')!.trigger('click')
    const register = wrapper.get('[data-testid="pool-cli-register-form"]')
    await register.get('select').setValue(item.bindingId)
    expect(register.get('input[name="enabled"]').element).toHaveProperty('disabled', true)
    await register.trigger('submit')
    await flushPromises()
    expect(transport.mutate).toHaveBeenNthCalledWith(1, accountPoolPath, expect.objectContaining({ method: 'POST' }), [accountPoolTag, poolTag])
    expect(JSON.parse(transport.mutate.mock.calls[0]![1].body)).toEqual({ action: 'add-cli-channel', bindingId: item.bindingId,
      enabled: false, priority: 0, weight: 1, expectedRevision: 0 })

    const registration = wrapper.get('[data-testid="pool-cli-channel"]')
    expect(registration.text()).toContain(item.profileLabel)
    expect(registration.text()).not.toMatch(/opaque-device-id|opaque-profile-id|cli-v1:test-channel/u)
    await registration.findAll('button').find(button => button.text() === 'Edit routing')!.trigger('click')
    const route = registration.get('[data-testid="pool-cli-route-form"]')
    await route.get('input[name="weight"]').setValue('6')
    await route.trigger('submit')
    await flushPromises()
    expect(JSON.parse(transport.mutate.mock.calls[1]![1].body)).toEqual({ action: 'channel-route', channelId: channel.channelId,
      expectedRevision: 1, priority: 0, weight: 6 })
    expect(transport.query).toHaveBeenCalledTimes(3)

    setSnapshot({ ...managedData, canManagePublic: false })
    await wrapper.findAll('button').find(button => button.text() === 'Refresh environments')!.trigger('click')
    await flushPromises()
    expect(transport.query).toHaveBeenCalledTimes(4)
    expect(wrapper.find('[data-testid="pool-cli-inventory"]').exists()).toBe(false)
    expect(wrapper.findAll('button[role="tab"]').some(tab => tab.text().includes('CLI channels'))).toBe(false)
    expect(wrapper.text()).not.toContain('Configure now')
    expect(transport.mutate).toHaveBeenCalledTimes(2)
  } finally { wrapper.unmount() }
})
