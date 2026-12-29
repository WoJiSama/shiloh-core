// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import Commander from '../src/Commander.vue'
import { invoke } from '../src/bridge'

vi.mock('../src/bridge', () => ({ invoke: vi.fn(), listen: vi.fn(async () => () => {}) }))

beforeEach(() => {
  vi.mocked(invoke).mockReset()
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return [{ id: 0, name: 'Display', width: 1920, height: 1080 }]
    if (command === 'direct_state') return { peers: [] }
    if (command === 'capture_screen') return { id: 'one-use-preview', png: 'iVBORw0KGgoAAA=' }
    if (command === 'pet_action') return { ok: true, message: 'Accepted' }
    return undefined
  })
})

it('requires a local preview and explicit confirmation before sharing a screenshot', async () => {
  const view = mount(Commander)
  await flushPromises()
  expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'capture_screen')).toBe(false)
  await view.get('select').setValue('0')
  await view.get('form .companion-actions button').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('capture_screen', { display: 0 })
  expect(view.get('figure img').attributes('src')).toBe('data:image/png;base64,iVBORw0KGgoAAA=')
  expect(view.get('button[type=submit]').attributes('disabled')).toBeDefined()
  await view.get('form').trigger('submit')
  expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'pet_action')).toBe(false)
  await view.get('figure input[type=checkbox]').setValue(true)
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'chat', screenshotId: 'one-use-preview' } })
  expect(view.find('figure').exists()).toBe(false)
  view.unmount()
})
