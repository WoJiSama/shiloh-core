// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke, listen } from './bridge'
import App from './App.vue'

vi.mock('./bridge', () => ({ hasNative: true, invoke: vi.fn(), listen: vi.fn() }))

const events = new Map<string, (data: unknown) => void>()
const stop = vi.fn()
beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  events.clear()
  vi.mocked(invoke).mockResolvedValue({ phase: 'unenrolled', connected: false })
  vi.mocked(listen).mockImplementation(async (name, callback) => {
    events.set(name, callback as (data: unknown) => void)
    return stop
  })
})

describe('desktop UI', () => {
  it('shows the first-confirm code from native state, including leading zeros', async () => {
    const view = mount(App)
    await flushPromises()
    expect(view.text()).toContain('shiloh://')
    events.get('desktop-state')?.({ phase: 'pending', connected: false, verificationCode: '023456' })
    await view.vm.$nextTick()
    expect(view.get('.verification').text()).toBe('023456')
    events.get('desktop-state')?.({ phase: 'approved', connected: true, verificationCode: '023456' })
    await view.vm.$nextTick()
    expect(view.find('.verification').exists()).toBe(false)
    expect(view.text()).toContain('已连接')
    view.unmount()
    expect(stop).toHaveBeenCalledTimes(3)
  })

  it('collects and copies clipboard entries with origin only after opt in', async () => {
    const view = mount(App)
    await flushPromises()
    events.get('clipboard-changed')?.(null)
    expect(invoke).not.toHaveBeenCalledWith('read_clipboard')
    expect(invoke).not.toHaveBeenCalledWith('set_clipboard_monitoring', { enabled: true })
    vi.mocked(invoke).mockResolvedValue({ text: '本机文本', sourceApp: '编辑器', originId: 'original-origin' })
    await view.get('input[type=checkbox]').setValue(true)
    events.get('clipboard-changed')?.(null)
    await flushPromises()
    expect(view.get('.entry').text()).toBe('本机文本')
    await view.get('.entry-meta button').trigger('click')
    expect(invoke).toHaveBeenCalledWith('write_clipboard', { text: '本机文本', originId: 'original-origin' })
    await view.get('input[type=checkbox]').setValue(false)
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('set_clipboard_monitoring', { enabled: false })
    expect(localStorage.getItem('shiloh.desktop.shelf')).toBe('[]')
    view.unmount()
  })

  it('restores opted-in monitoring and disables it on unmount', async () => {
    localStorage.setItem('shiloh.desktop.collect', 'on')
    const view = mount(App)
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('set_clipboard_monitoring', { enabled: true })
    view.unmount()
    await flushPromises()
    expect(invoke).toHaveBeenLastCalledWith('set_clipboard_monitoring', { enabled: false })
  })

  it('passes the invitation file through IPC and displays a generic native enrollment failure', async () => {
    const view = mount(App)
    await flushPromises()
    const input = view.get('input[type=file]')
    const bundle = '{"version":2,"secret":"test-fixture"}'
    Object.defineProperty(input.element, 'files', {
      value: [new File([bundle], 'invitation.json', { type: 'application/json' })],
    })
    await input.trigger('change')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('enroll', { bundle })
    events.get('desktop-enrollment-error')?.('test-fixture')
    await view.vm.$nextTick()
    expect(view.get('.notice').text()).toContain('???????')
    expect(view.text()).not.toContain('test-fixture')
    view.unmount()
  })

  it('shows a startup enrollment failure from native state after an early event', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ phase: 'error', connected: false, lastError: 'native failure' })
    const view = mount(App)
    await flushPromises()
    expect(view.get('.notice').text()).toContain('???????')
    expect(view.text()).not.toContain('native failure')
    events.get('desktop-state')?.({ phase: 'pending', connected: false, verificationCode: '054321' })
    await view.vm.$nextTick()
    expect(view.find('.notice').exists()).toBe(false)
    expect(view.get('.verification').text()).toBe('054321')
    view.unmount()
  })

  it('opts into conversions and calls screenshot capture only from its button', async () => {
    const view = mount(App)
    await flushPromises()
    expect(invoke).not.toHaveBeenCalledWith('capture_screen')
    vi.mocked(invoke).mockResolvedValue('iVBORw0KGgoAAA=')
    await view.get('.screenshot-head button').trigger('click')
    await flushPromises()
    expect(view.get('.screenshot img').attributes('src')).toBe('data:image/png;base64,iVBORw0KGgoAAA=')
    await view.get('nav button:nth-child(2)').trigger('click')
    expect(view.find('textarea').exists()).toBe(false)
    await view.get('input[type=checkbox]').setValue(true)
    await view.get('textarea').setValue('{"hello":true}')
    await view.get('form').trigger('submit')
    expect((view.get('textarea[readonly]').element as HTMLTextAreaElement).value).toContain('"hello": true')
    view.unmount()
  })
})
