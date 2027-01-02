import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { useUiPreferences } from '../shared-ui'
import TransferPanel from './TransferPanel.vue'

const transport = vi.hoisted(() => ({ api: vi.fn(), downloadTransfer: vi.fn(), copyText: vi.fn() }))
vi.mock('../lib/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/api')>(), api: transport.api, downloadTransfer: transport.downloadTransfer,
}))
vi.mock('../lib/copyText', () => ({ copyText: transport.copyText }))

const preferences = useUiPreferences()
afterEach(() => {
  preferences.setLocale('zh-CN')
  vi.resetAllMocks()
})

it('loads the selected transfer view on demand, publishes and copies text, and clears the view', async () => {
  preferences.setLocale('en-US')
  const entry = { entryId: 'fixture', text: '<b>Clipboard sample</b>', deviceId: 'desktop', sourceApp: 'Notes', createdAt: 10 }
  transport.api.mockResolvedValueOnce({ entries: [entry], more: false })
    .mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ entries: [], more: false })
  transport.copyText.mockResolvedValue(true)
  const wrapper = mount(TransferPanel)
  const button = (label: string) => wrapper.findAll('button').find(item => item.text() === label)!
  try {
    expect(transport.api).not.toHaveBeenCalled()
    expect(wrapper.get('h2').text()).toBe('Device transfers')
    await button('Clipboard').trigger('click')
    await flushPromises()
    expect(button('Clipboard').attributes('aria-pressed')).toBe('true')
    expect(transport.api).toHaveBeenNthCalledWith(1, '/api/transfers/clipboard', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action: 'pull', cursor: 0 }), headers: { 'x-shiloh-transfer': '1' },
      cache: 'no-store', redirect: 'error', signal: expect.any(AbortSignal),
    }))
    expect(wrapper.get('pre').text()).toBe(entry.text)
    expect(wrapper.find('pre b').exists()).toBe(false)
    await button('Copy text').trigger('click')
    await flushPromises()
    expect(transport.copyText).toHaveBeenCalledWith(entry.text)
    expect(wrapper.get('[role="status"]').text()).toBe('Copied to this device.')

    const field = wrapper.get('textarea')
    await field.setValue('Manually shared text')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(JSON.parse(transport.api.mock.calls[1]![1].body)).toEqual({
      action: 'publish', entryId: expect.stringMatching(/^[a-f0-9-]{36}$/iu),
      mode: 'manual', sourceApp: 'Hespera Console', text: 'Manually shared text',
    })
    expect(field.element.value).toBe('')
    expect(transport.api).toHaveBeenCalledTimes(3)
    await field.setValue('Draft to discard')
    await button('Close and clear view').trigger('click')
    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Draft to discard')
    expect(button('Clipboard').attributes('aria-pressed')).toBe('false')
    expect(transport.api).toHaveBeenCalledTimes(3)
  } finally {
    wrapper.unmount()
  }
})
