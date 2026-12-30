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

it('appends multi-turn chat history and allows clearing it', async () => {
  let turn = 0
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return []
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      turn += 1
      const text = (args?.command as { message?: string })?.message ?? ''
      return { ok: true, message: `Reply ${turn}: ${text}` }
    }
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  expect(view.find('[data-testid="chat-history"]').exists()).toBe(false)

  await view.get('textarea').setValue('First question')
  await view.get('form').trigger('submit')
  await flushPromises()
  await view.get('textarea').setValue('Second question')
  await view.get('textarea').trigger('keydown', { key: 'Enter', ctrlKey: true })
  await flushPromises()

  const feed = view.get('[data-testid="chat-history"]')
  expect(feed.findAll('.commander-msg')).toHaveLength(4)
  expect(feed.text()).toContain('First question')
  expect(feed.text()).toContain('Reply 1: First question')
  expect(feed.text()).toContain('Second question')
  expect(feed.text()).toContain('Reply 2: Second question')

  await view.get('[data-testid="clear-chat"]').trigger('click')
  expect(view.find('[data-testid="chat-history"]').exists()).toBe(false)
  view.unmount()
})

it('auto-fetches saved workflows when opening the workflow tab and populates the dropdown', async () => {
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return []
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      const cmd = args?.command as { action?: string; target?: string }
      if (cmd?.action === 'workflow' && !cmd.target) {
        return { ok: true, message: 'Daily brief · wf-daily\nCode review · wf-review' }
      }
      if (cmd?.action === 'workflow' && cmd.target) {
        return { ok: true, message: `Started ${cmd.target}` }
      }
    }
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'pet_action')).toBe(false)

  await view.get('.commander-tabs button:nth-child(4)').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'workflow' } })

  const select = view.get('[data-testid="workflow-select"]')
  const options = select.findAll('option').map(option => ({ value: option.attributes('value'), text: option.text() }))
  expect(options.slice(1)).toEqual([
    { value: 'wf-daily', text: 'Daily brief (wf-daily)' },
    { value: 'wf-review', text: 'Code review (wf-review)' },
  ])

  await select.setValue('wf-review')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'workflow', target: 'wf-review' } })
  expect(view.get('.commander-reply').text()).toContain('Started wf-review')
  view.unmount()
})
