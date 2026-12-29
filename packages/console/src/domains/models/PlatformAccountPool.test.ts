import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import PlatformAccountPool from './PlatformAccountPool.vue'
import { accountPoolPath, accountPoolTag, aliasText, readAliases, type AccountPoolSnapshot } from './platformAccounts'

const transport = vi.hoisted(() => ({ query: vi.fn(), mutate: vi.fn() }))
vi.mock('../../lib/consoleTransport', () => ({ consoleTransport: transport }))
vi.mock('../../shared-ui', () => ({
  useUiPreferences: () => ({ locale: ref('en-US'), t: (key: string) => key }),
  formatDate: (_locale: string, timestamp: number) => String(timestamp),
  translatePublicMessage: () => 'Unable to load account pool',
}))

const data: AccountPoolSnapshot = {
  endpointRefs: ['config:model:0'],
  channels: [{ channelId: 'api-fixture', provider: 'provider', track: 'api', aliases: { chat: 'model' }, enabled: true, weight: 3, priority: 1 }],
  keys: [{ channelId: 'api-fixture', keyId: 'key-fixture', state: 'active', reason: '', changedMs: 10, cooldownUntil: 0, latencyMs: 4 }],
  hourly: [{ accountId: 'fixture', model: 'model', hourMs: 1, usedUnits: 5, callCount: 2 }],
}
afterEach(() => vi.resetAllMocks())

it('renders hourly usage and updates a credential with only its identifier', async () => {
  transport.query.mockResolvedValue(data)
  transport.mutate.mockResolvedValue({})
  const wrapper = mount(PlatformAccountPool)
  try {
    await flushPromises()
    expect(transport.query).toHaveBeenCalledWith(accountPoolPath, [accountPoolTag])
    expect(wrapper.text()).toContain('Hourly usage')
    expect(wrapper.text()).toContain('key-fixture')
    await wrapper.findAll('button').find(button => button.text() === 'models.probe')!.trigger('click')
    await flushPromises()
    expect(transport.mutate).toHaveBeenCalledWith(accountPoolPath, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action: 'probe', channelId: 'api-fixture', keyId: 'key-fixture' }),
    }), [accountPoolTag])
    expect(wrapper.get('[role="status"]').text()).toContain('Probe complete')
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
    await choose('Add credential')
    await wrapper.get('input[pattern]').setValue('env:SHILOH_MODEL_FIRST')
    await choose('Add credential')
    expect(wrapper.get('input[pattern]').element).toHaveProperty('value', '')
    await wrapper.get('input').setValue('key-secondary')
    await wrapper.get('input[pattern]').setValue('env:OTHER')
    await wrapper.get('form').trigger('submit')
    expect(transport.mutate).toHaveBeenCalledTimes(2)
    await wrapper.get('input[pattern]').setValue('env:SHILOH_MODEL_SECOND')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(JSON.parse(transport.mutate.mock.calls[2]![1].body)).toEqual({
      action: 'add-key', channelId: 'secondary', keyId: 'key-secondary', credentialRef: 'env:SHILOH_MODEL_SECOND',
    })
    expect(wrapper.find('form').exists()).toBe(false)
  } finally { wrapper.unmount() }
})

it('rejects duplicate aliases', () => {
  expect(readAliases(aliasText({ chat: 'model-v2', rank: 'model=v3' }))).toEqual({ chat: 'model-v2', rank: 'model=v3' })
  expect(() => readAliases('same = first\nsame = second')).toThrow('invalid_alias')
  expect(Object.hasOwn(readAliases('__proto__ = literal'), '__proto__')).toBe(true)
})
