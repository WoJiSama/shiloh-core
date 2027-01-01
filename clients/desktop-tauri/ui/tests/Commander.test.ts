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
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'chat', screenshotId: 'one-use-preview', requestId: expect.any(String) } })
  expect(view.find('figure').exists()).toBe(false)
  view.unmount()
})

it('stops the local chat wait and reuses its request ID when retrieving the reply', async () => {
  let rejectChat!: (reason: string) => void
  const ids: string[] = []
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return []
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      ids.push((args?.command as { requestId: string }).requestId)
      if (ids.length === 1) return new Promise((_resolve, reject) => { rejectChat = reject })
      return { ok: true, message: 'Retrieved chat', truncated: true }
    }
    if (command === 'pet_cancel_action') rejectChat('pet-cancelled')
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  await view.get('textarea').setValue('Long task')
  await view.get('form').trigger('submit')
  expect(view.find('[data-testid="chat-thinking"]').exists()).toBe(true)
  await view.get('[data-testid="chat-cancel-wait"]').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_cancel_action', { requestId: ids[0] })
  expect(view.get('textarea').element.value).toBe('Long task')
  expect(view.find('[data-testid="chat-thinking"]').exists()).toBe(false)
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(ids).toEqual([ids[0], ids[0]])
  expect(view.get('[data-testid="chat-history"]').text()).toContain('Retrieved chat')
  expect(view.get('article.assistant').text()).toMatch(/仅显示其中一部分|shortened/u)
  view.unmount()
})

it.each([
  ['timeout', /模型请求超时|model request timed out/u],
  ['turn_unknown', /可能已经处理|may have processed/u],
] as const)('keeps the same ID for a repeated request after a %s response', async (errorCode, feedback) => {
  const ids: string[] = []
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return []
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      ids.push((args?.command as { requestId: string }).requestId)
      return { ok: false, errorCode, message: '' }
    }
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  await view.get('textarea').setValue('Check this request')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(view.text()).toMatch(feedback)
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(ids).toEqual([expect.any(String), ids[0]])
  await view.get('textarea').setValue('A different request')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(ids[2]).not.toBe(ids[0])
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

it('renders progress summary metric cards instead of raw JSON and shows thinking state during chat', async () => {
  let resolveChat: ((value: { ok: boolean; message: string }) => void) | undefined
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'pet_status') {
      return { enabled: true, signal: { revision: 4, state: 'working', reason: 'quiet', runId: 'run-4', title: 'Deploying build' } }
    }
    if (command === 'capture_displays') return []
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      const cmd = args?.command as { action?: string; revision?: number }
      if (cmd?.action === 'status' && cmd.revision === undefined) {
        return { ok: true, message: '{"active":2,"pending":1,"online":3}' }
      }
      if (cmd?.action === 'status' && cmd.revision === 4) {
        return { ok: true, message: 'Step 2 of 4 running' }
      }
      if (cmd?.action === 'chat') {
        return new Promise(resolve => { resolveChat = resolve })
      }
    }
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  expect(view.get('.commander-window').attributes('data-theme')).toMatch(/^(light|dark)$/)
  expect(view.get('[data-testid="commander-status"]').classes()).toContain('online')

  await view.get('textarea').setValue('Check cluster health')
  const submitPromise = view.get('form').trigger('submit')
  await view.vm.$nextTick()
  expect(view.find('[data-testid="chat-thinking"]').exists()).toBe(true)
  resolveChat?.({ ok: true, message: 'All nodes healthy' })
  await submitPromise
  await flushPromises()
  expect(view.find('[data-testid="chat-thinking"]').exists()).toBe(false)

  await view.get('.commander-tabs button:nth-child(2)').trigger('click')
  await flushPromises()
  await view.get('.companion-primary').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'status' } })

  const summary = view.get('[data-testid="progress-summary"]')
  const values = summary.findAll('.progress-metric-value').map(el => el.text())
  expect(values).toEqual(['2', '1', '3'])
  expect(view.find('.commander-reply').exists()).toBe(false)
  expect(view.text()).not.toContain('"active"')

  await view.findAll('.companion-actions button')[1]!.trigger('click')
  await flushPromises()
  expect(view.get('.commander-reply').text()).toContain('Step 2 of 4 running')
  view.unmount()
})

it('keeps the screenshot preview and confirmation checked when sending fails, and clears them on retry success', async () => {
  localStorage.setItem('shiloh.desktop.skin', 'pet')
  let attempts = 0
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return [{ id: 0, name: 'Display', width: 1920, height: 1080 }]
    if (command === 'direct_state') return { peers: [] }
    if (command === 'capture_screen') return { id: 'retry-preview', png: 'iVBORw0KGgoAAA=' }
    if (command === 'pet_action') {
      attempts += 1
      return attempts === 1 ? { ok: false, message: 'Temporary error' } : { ok: true, message: 'Sent ok' }
    }
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  expect(view.get('.commander-window').attributes('data-accent')).toBe('violet')

  await view.get('form .companion-actions button').trigger('click')
  await flushPromises()
  await view.get('figure input[type=checkbox]').setValue(true)
  await view.get('form').trigger('submit')
  await flushPromises()

  expect(view.find('figure').exists()).toBe(true)
  expect((view.get('figure input[type=checkbox]').element as HTMLInputElement).checked).toBe(true)
  expect(view.get('.commander-reply').text()).toBeTruthy()

  await view.get('form').trigger('submit')
  await flushPromises()
  expect(view.find('figure').exists()).toBe(false)
  localStorage.clear()
  view.unmount()
})

it('shows an actionable empty state on the devices tab when no peers are discovered and lets users refresh', async () => {
  const view = mount(Commander)
  await flushPromises()
  await view.get('.commander-tabs button:nth-child(3)').trigger('click')
  await flushPromises()

  const empty = view.get('[data-testid="devices-empty"]')
  expect(empty.text()).toContain('Hespera')
  vi.mocked(invoke).mockClear()
  await view.get('[data-testid="refresh-devices"]').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('direct_state')
  view.unmount()
})
