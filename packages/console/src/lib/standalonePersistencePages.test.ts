import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { NButton, NInput, NInputNumber, NSelect, NSwitch, NTabs } from 'naive-ui'
import SchemaPage from '../pages/SchemaPage.vue'
import App from '../App.vue'
import AiPage from '../pages/AiPage.vue'
import PersonaPage from '../pages/PersonaPage.vue'
import SchemaField from '../components/SchemaField.vue'
import SaveBar from '../components/SaveBar.vue'
import { api } from './api'
import { consoleRestart } from './consoleRestart'
import { createWorkspaceStore, workspace } from './workspace'
import { clone, type SchemaView } from './schemaState'

vi.mock('naive-ui', async () => ({
  ...(await vi.importActual<typeof import('naive-ui')>('naive-ui')),
  useMessage: () => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }),
  useDialog: () => ({ warning: vi.fn() })
}))
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
const workspaceView = (processEpoch = 'p1') => ({
  mode: 'standalone',
  version: 1,
  observedAt: 1,
  revision: 'r1',
  agents: [],
  connections: [],
  capabilities: [],
  cognition: { status: 'planned' },
  configState: {
    processEpoch,
    loadedRevision: 'r1',
    storedRevision: 'r1',
    requiresRestart: false,
    phase: 'active'
  }
})
const common = { mode: 'standalone' as const, processEpoch: 'p1', configRevision: 'r1' }
const schema: SchemaView = {
  ...common,
  key: 'dice',
  title: '骰子',
  revision: 'dice-r1',
  groups: [
    {
      label: '掷骰设置',
      fields: [
        { field: 'dice.enabled', label: '启用骰子', component: 'Switch', value: false },
        { field: 'dice.maxRounds', label: '最大轮数', component: 'InputNumber', value: 3 }
      ]
    }
  ]
}
const library = {
  ...common,
  revision: 'library-r1',
  defaultPersona: { name: '默认' },
  personas: [{ id: 'alice', name: 'Alice', identity: 'old' }]
}
const ai = {
  ...common,
  definitions: [{ configKey: 'model', title: '对话模型' }],
  sections: {
    model: [
      {
        baseUrl: 'https://model.example/v1',
        name: 'old-model',
        apiKeyEnv: 'MODEL_KEY',
        apiKeyConfigured: true
      }
    ]
  },
  revisions: { model: 'model-r1' }
}
const assignments = {
  ...common,
  revision: 'bindings-r1',
  personas: [
    { id: 'default', name: '默认' },
    { id: 'alice', name: 'Alice' }
  ],
  agents: [
    {
      agentId: 'agent-a',
      personaId: 'default',
      targets: [
        {
          connectionId: 'qq-main',
          scopeKey: 'full-scope',
          bindingToken: 'binding-r1',
          target: {
            account: { platform: 'qq', namespace: 'global', id: '123456' },
            kind: 'group',
            id: '999999'
          }
        }
      ]
    }
  ]
}
const commit = (view: unknown, requiresRestart = true) => ({
  changed: requiresRestart ? 1 : 0,
  requiresRestart,
  committedRevision: 'r2',
  processEpoch: 'p1',
  view
})
const mounted: VueWrapper[] = []
beforeEach(() => {
  workspace.reset()
  Object.assign(consoleRestart.state, {
    standalone: false,
    phase: 'active',
    processEpoch: '',
    committedRevision: '',
    generation: 0,
    reloadGeneration: 0
  })
})
afterEach(() => {
  mounted.splice(0).forEach((wrapper) => wrapper.unmount())
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})
const page = (component: any, props = {}) => {
  const wrapper = mount(component, {
    props,
    attachTo: document.body,
    global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } }
  })
  mounted.push(wrapper)
  return wrapper
}
describe('standalone persistence page requests', () => {
  it('rechecks the generation at the workspace acceptance point after the loader settles', async () => {
    let finish!: (value: unknown) => void
    consoleRestart.process(workspaceView('p1').configState)
    const accepted = vi.fn((value) => consoleRestart.process(value.configState))
    const store = createWorkspaceStore(
      () => new Promise((resolve) => (finish = resolve)),
      accepted,
      () => consoleRestart.state.generation
    )
    const pending = store.load()
    finish(workspaceView('p1'))
    consoleRestart.process(workspaceView('p2').configState)
    consoleRestart.failed(consoleRestart.begin(), new Error('lost save response'))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(accepted).not.toHaveBeenCalled()
    expect(store.data.value).toBeNull()
    expect(consoleRestart.state.processEpoch).toBe('p2')
    expect(consoleRestart.state.phase).toBe('uncertain')
  })
  it('rejects a sole old workspace read when a new epoch and unknown save have already been accepted', async () => {
    let finishOld!: (value: Response) => void
    consoleRestart.process(workspaceView('p1').configState)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, options?: RequestInit): Promise<Response> => {
        if (path === '/api/workspace') return new Promise((resolve) => (finishOld = resolve))
        if (path === '/api/config-state') return response(workspaceView('p2').configState)
        if (path === '/api/config/dice' && options?.method === 'PUT')
          throw new TypeError('lost save response')
        throw new Error('unexpected request: ' + path)
      })
    )
    const oldRead = workspace.load()
    const rejected = expect(oldRead).rejects.toMatchObject({ name: 'AbortError' })
    await flushPromises()
    await api('/api/config-state')
    await expect(api('/api/config/dice', { method: 'PUT', body: '{}' })).rejects.toThrow(
      'lost save response'
    )
    finishOld(response(workspaceView('p1')))
    await rejected
    expect(consoleRestart.state.processEpoch).toBe('p2')
    expect(consoleRestart.state.phase).toBe('uncertain')
    await expect(api('/api/config/dice', { method: 'PUT', body: '{}' })).rejects.toMatchObject({
      name: 'AbortError'
    })
  })
  it('ignores an out-of-order workspace and old config-state after an unknown save in a newer process', async () => {
    let oldWorkspace!: (value: Response) => void,
      newWorkspace!: (value: Response) => void,
      oldState!: (value: Response) => void
    let reads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, options?: RequestInit): Promise<Response> => {
        if (path === '/api/workspace')
          return new Promise((resolve) => {
            if (++reads === 1) oldWorkspace = resolve
            else newWorkspace = resolve
          })
        if (path === '/api/config-state') return new Promise((resolve) => (oldState = resolve))
        if (path === '/api/config/dice' && options?.method === 'PUT')
          throw new TypeError('lost save response')
        throw new Error('unexpected request: ' + path)
      })
    )
    const earlier = workspace.load(),
      later = workspace.load()
    await flushPromises()
    newWorkspace(response(workspaceView('p2')))
    await later
    expect(consoleRestart.state.processEpoch).toBe('p2')
    const lateState = api('/api/config-state')
    const stateRejection = expect(lateState).rejects.toMatchObject({ name: 'AbortError' })
    await flushPromises()
    await expect(api('/api/config/dice', { method: 'PUT', body: '{}' })).rejects.toThrow(
      'lost save response'
    )
    expect(consoleRestart.state.phase).toBe('uncertain')
    oldWorkspace(response(workspaceView('p1')))
    oldState(response(workspaceView('p1').configState))
    await earlier
    await stateRejection
    expect(workspace.data.value!.configState.processEpoch).toBe('p2')
    expect(consoleRestart.state.processEpoch).toBe('p2')
    expect(consoleRestart.state.phase).toBe('uncertain')
    await expect(api('/api/config/dice', { method: 'PUT', body: '{}' })).rejects.toMatchObject({
      name: 'AbortError'
    })
  })
  it('probes status before showing the shell and freezes a retired process after page reload', async () => {
    const fetcher = vi.fn(async (path: string) =>
      response(
        path === '/api/auth/state'
          ? { username: 'admin', tokenWorks: false, hasUser: true }
          : {
              mode: 'standalone',
              version: 1,
              observedAt: 1,
              revision: 'r2',
              agents: [],
              connections: [],
              capabilities: [],
              cognition: { status: 'planned' },
              configState: {
                processEpoch: 'p1',
                loadedRevision: 'r1',
                storedRevision: 'r2',
                requiresRestart: true,
                phase: 'restart-required'
              }
            }
      )
    )
    vi.stubGlobal('fetch', fetcher)
    const wrapper = mount(App, { global: { stubs: { AppShell: true, AuthPage: true } } })
    mounted.push(wrapper)
    await flushPromises()
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual(['/api/auth/state', '/api/workspace'])
    expect(consoleRestart.state.phase).toBe('restart-required')
    expect(wrapper.find('.config-restart-banner').exists()).toBe(false)
    expect(wrapper.find('app-shell-stub').attributes()).not.toHaveProperty('inert')
    await expect(api('/api/config/dice', { method: 'PUT', body: '{}' })).rejects.toMatchObject({
      name: 'AbortError'
    })
  })
  it('keeps the legacy shell usable when the status endpoint returns 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) =>
        path === '/api/auth/state'
          ? response({ username: 'admin', tokenWorks: false, hasUser: true })
          : response({ error: 'not_found' }, 404)
      )
    )
    const wrapper = mount(App, { global: { stubs: { AppShell: true, AuthPage: true } } })
    mounted.push(wrapper)
    await flushPromises()
    expect(consoleRestart.state.standalone).toBe(false)
    expect(consoleRestart.blocked.value).toBe(false)
    expect(wrapper.find('app-shell-stub').attributes()).not.toHaveProperty('inert')
  })
  it('freezes configuration reads rejected by a retired standalone epoch', async () => {
    consoleRestart.process({
      processEpoch: 'p1',
      loadedRevision: 'r1',
      storedRevision: 'r1',
      requiresRestart: false,
      phase: 'active'
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response({ error: 'conflict' }, 409))
    )
    await expect(api('/api/config/dice')).rejects.toMatchObject({ status: 409 })
    expect(consoleRestart.state.phase).toBe('restart-required')
  })
  it('uses the committed schema view, freezes globally and discards a late old read without another GET', async () => {
    let finishSave!: (value: Response) => void, finishRead!: (value: Response) => void
    const fetcher = vi.fn(async (path: string, options?: RequestInit): Promise<Response> => {
      if (path === '/api/config/dice' && options?.method === 'PUT')
        return new Promise((resolve) => {
          finishSave = resolve
        })
      if (path === '/api/config/persona')
        return new Promise((resolve) => {
          finishRead = resolve
        })
      return response(schema)
    })
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(SchemaPage, { kind: 'dice' })
    await flushPromises()
    const oldRead = api('/api/config/persona')
    const readRejected = expect(oldRead).rejects.toMatchObject({ name: 'AbortError' })
    wrapper.findAllComponents(SchemaField)[0].vm.$emit('update:modelValue', true)
    await flushPromises()
    wrapper.findComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(consoleRestart.state.phase).toBe('saving')
    await expect(api('/api/person-profiles/delete', { method: 'POST' })).rejects.toMatchObject({
      name: 'AbortError'
    })
    const next = clone(schema)
    next.revision = 'dice-r2'
    next.groups[0].fields[0].value = true
    finishSave(response(commit(next)))
    await flushPromises()
    expect(consoleRestart.state.phase).toBe('restart-required')
    expect(wrapper.findComponent(SaveBar).props('dirty')).toBe(0)
    expect(wrapper.findComponent(SaveBar).props('disabled')).toBe(true)
    expect(fetcher.mock.calls.filter(([path]) => path === '/api/config/dice')).toHaveLength(2)
    finishRead(response({ ...schema, key: 'persona' }))
    await readRejected
  })
  it('keeps a draft and blocks retries after an unknown committed outcome', async () => {
    const fetcher = vi.fn(async (_path: string, options?: RequestInit) =>
      options?.method === 'PUT'
        ? response({ error: 'commit_outcome_unknown' }, 500)
        : response(schema)
    )
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(SchemaPage, { kind: 'dice' })
    await flushPromises()
    wrapper.findAllComponents(SchemaField)[0].vm.$emit('update:modelValue', true)
    await flushPromises()
    wrapper.findComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(consoleRestart.state.phase).toBe('uncertain')
    expect(wrapper.findComponent(SaveBar).props('dirty')).toBe(1)
    expect(wrapper.text()).toContain('保存结果待核对')
    wrapper.findComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it('renders a single environment-reference model and sends no raw key or legacy provider fields', async () => {
    const fetcher = vi.fn(async (_path: string, options?: RequestInit) => {
      if (options?.method === 'PUT') {
        const next = clone(ai)
        next.sections.model[0].name = 'new-model'
        return response(commit(next))
      }
      return response(ai)
    })
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(AiPage)
    await flushPromises()
    expect(fetcher).toHaveBeenCalledOnce()
    expect(wrapper.findAll('input[type="password"]')).toHaveLength(0)
    expect(wrapper.text()).not.toContain('优先级')
    expect(wrapper.text()).not.toContain('测试当前草稿')
    const name = wrapper
      .findAllComponents(NInput)
      .find((input) => input.props('inputProps')?.id === 'standalone-model-name')!
    name.vm.$emit('update:value', 'new-model')
    await flushPromises()
    wrapper.findComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({
      configKey: 'model',
      providers: [
        { baseUrl: 'https://model.example/v1', name: 'new-model', apiKeyEnv: 'MODEL_KEY' }
      ],
      revision: 'model-r1'
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('重启服务后生效')
  })
  it('accepts a direct key and changed URL after a 429 on the old model, then clears the secret', async () => {
    const view = { ...ai, capabilities: { requiresRestart: false }, definitions: [{ ...ai.definitions[0], capabilities: { maxProviders: 8, credentialMode: 'env-or-stored', probe: true } }] }
    const savedRow = { name: 'new-model', baseUrl: 'https://new.example/', apiKeyEnv: '', apiKeyConfigured: true, keyStored: true }
    const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/ai/probe') return response({ results: [{ name: 'old-model', detail: 'HTTP 429', ok: false, ms: 50 }] })
      if (options?.method === 'PUT') return response({ ...commit({ ...view, configRevision: 'r2', revisions: { model: 'model-r2' }, sections: { model: [savedRow] } }),
        requiresRestart: false, appliedLive: true })
      return response(view)
    })
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(AiPage)
    await flushPromises()
    const input = (id: string) => wrapper.get('input#' + id)
    expect(input('model-key-0').attributes('type')).toBe('password')
    await wrapper.findAllComponents(NButton).find(button => button.text().includes('测试已启用'))!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('已启用渠道 1 · old-model · HTTP 429')
    await input('standalone-model-name').setValue(savedRow.name)
    await input('model-key-0').setValue('fixture-previous-key')
    await input('model-url-0').setValue('https://new.example')
    expect((input('model-key-0').element as HTMLInputElement).value).toBe('')
    expect(wrapper.html()).not.toContain('fixture-previous-key')
    expect(wrapper.getComponent(SaveBar).props('disabled')).toBe(true)
    await input('model-key-0').setValue('fixture-model-secret')
    expect(wrapper.text()).not.toContain('HTTP 429')
    expect(wrapper.getComponent(SaveBar).props('disabled')).toBe(false)
    wrapper.getComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({
      configKey: 'model', revision: 'model-r1',
      providers: [{ name: savedRow.name, baseUrl: 'https://new.example', apiKey: 'fixture-model-secret' }]
    })
    expect((input('model-key-0').element as HTMLInputElement).value).toBe('')
    expect(wrapper.html()).not.toContain('fixture-model-secret')
    expect(consoleRestart.state.phase).toBe('active')
    expect(wrapper.text()).not.toContain('重启')
    expect(wrapper.text()).toContain('已保存，新请求将使用新配置')
    await input('standalone-model-name').setValue('second-edit')
    wrapper.getComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
      revision: 'model-r2', providers: [{ name: 'second-edit', keepKey: 0 }]
    })
  })
  it('retains saved key references when adding, weighting and removing channels', async () => {
    const existing = { ...ai.sections.model[0], apiKeyEnv: '', keyStored: true }
    const view = { ...ai, definitions: [{ ...ai.definitions[0], capabilities: { maxProviders: 8, credentialMode: 'env-or-stored' } }],
      sections: { model: [ai.sections.model[0], { ...existing, name: 'stored' }] } }
    const fetcher = vi.fn(async (_path: string, options?: RequestInit) => options?.method === 'PUT' ? response(commit(view)) : response(view))
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(AiPage)
    await flushPromises()
    const click = (text: string) => wrapper.findAllComponents(NButton).find(button => button.text() === text)!.trigger('click')
    await click('移除')
    await click('添加渠道')
    expect(wrapper.getComponent(SaveBar).props('disabled')).toBe(true)
    wrapper.findAllComponents(NInputNumber)[0].vm.$emit('update:value', 3)
    await wrapper.get('input#model-1').setValue('second')
    await wrapper.get('input#model-url-1').setValue('https://other.example')
    await wrapper.get('input#model-key-1').setValue('fixture-other-key')
    expect(wrapper.text()).toContain('75%')
    expect(wrapper.getComponent(SaveBar).props('disabled')).toBe(false)
    wrapper.getComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body)).providers).toEqual([
      { baseUrl: existing.baseUrl, name: 'stored', keepKey: 1, weight: 3 },
      { baseUrl: 'https://other.example', name: 'second', apiKey: 'fixture-other-key' }
    ])
    await wrapper.get('input#model-url-1').setValue('https://changed.example')
    expect(wrapper.getComponent(SaveBar).props('disabled')).toBe(true)
    await wrapper.get('input#model-url-1').setValue(existing.baseUrl)
    expect(wrapper.getComponent(SaveBar).props('disabled')).toBe(true)
  })
  it('creates a vector service with explicit consent and preserves the search draft', async () => {
    const view = {
      ...ai,
      definitions: [
        { configKey: 'tools.search', title: '联网搜索', capabilities: {
          credentialMode: 'env-or-stored', maxProviders: 1,
          parameter: { key: 'webSearch', initial: 'auto', options: ['auto', 'on', 'off'] }
        } },
        { configKey: 'vector-service', title: '向量检索', capabilities: {
          credentialMode: 'env-or-stored', maxProviders: 1, endpoint: { suffix: '/embeddings', maxLength: 2048 },
          parameter: { key: 'enabled', initial: false }
        } }
      ],
      sections: { 'tools.search': [], 'vector-service': [] },
      revisions: { 'tools.search': 'a', 'vector-service': 'b' }
    }
    const fetcher = vi.fn(async (_path: string, options?: RequestInit) =>
      options?.method === 'PUT' ? response({ view, appliedLive: true }) : response(view))
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(AiPage)
    await flushPromises()
    const click = (label: string) => wrapper.findAllComponents(NButton).find(b => b.text() === label)!.trigger('click')
    await click('配置联网搜索')
    await wrapper.get('input#standalone-model-name').setValue('search-draft')
    const tabs = wrapper.getComponent(NTabs)
    tabs.vm.$emit('update:value', 'vector-service')
    await flushPromises()
    await click('配置向量检索')
    expect(wrapper.find('#weight-0').exists()).toBe(false)
    expect(wrapper.getComponent(NSwitch).props('value')).toBe(false)
    wrapper.getComponent(NSwitch).vm.$emit('update:value', true)
    await wrapper.get('input#standalone-model-name').setValue('vectors')
    await wrapper.get('input#model-key-0').setValue('fixture-key')
    await wrapper.get('input#model-url-0').setValue('https://example.org/v1')
    expect(wrapper.getComponent(SaveBar).props('disabled')).toBe(true)
    await wrapper.get('input#model-url-0').setValue('https://example.org/v1/embeddings')
    expect(wrapper.getComponent(SaveBar).props('disabled')).toBe(true)
    expect((wrapper.get('input#model-key-0').element as HTMLInputElement).value).toBe('')
    await wrapper.get('input#model-key-0').setValue('fixture-key')
    expect(wrapper.getComponent(SaveBar).props('disabled')).toBe(false)
    wrapper.getComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({
      configKey: 'vector-service', revision: 'b',
      providers: [{ name: 'vectors', apiKey: 'fixture-key', baseUrl: 'https://example.org/v1/embeddings', enabled: true }]
    })
    tabs.vm.$emit('update:value', 'tools.search')
    await flushPromises()
    expect((wrapper.get('input#standalone-model-name').element as HTMLInputElement).value).toBe('search-draft')
  })
  it('shows task-specific advice on every Core model slot, including inherited development', async () => {
    const slots = [
      ['model', '主对话', '群聊和私聊回复', '强模型'],
      ['developmentModel', '开发', '自建文字工具', '擅长编程的强模型'],
      ['vision', '图片理解', '画面和文字', '轻量或中档视觉模型'],
      ['personMemoryExtraction', '个人记忆提取', '唤醒预判', '中档文本模型'],
      ['midtermSummary', '对话摘要', '压缩成摘要', '轻量模型（弱模型）'],
      ['groupMemoryExtraction', '群记忆提取', '群内共识', '中档文本模型'],
      ['textTriggerModel', '主动发言判断', '继续旁听', '低延迟的轻量模型（弱模型）']
    ] as const
    const view = {
      ...ai,
      definitions: slots.map(([configKey, title]) => ({
        configKey,
        title,
        ...(configKey === 'developmentModel' ? { fallbackConfigKey: 'model' } : {})
      })),
      sections: Object.fromEntries(
        slots.map(([key]) => [key, key === 'developmentModel' ? [] : ai.sections.model])
      ),
      revisions: Object.fromEntries(slots.map(([key]) => [key, 'r1']))
    }
    const fetcher = vi.fn(async () => response(view))
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(AiPage)
    await flushPromises()
    const tabs = wrapper.getComponent(NTabs)
    for (const [key, , purpose, tier] of slots) {
      tabs.vm.$emit('update:value', key)
      await flushPromises()
      const guidance = wrapper.get('#standalone-model-guidance')
      expect(guidance.text()).toContain(purpose)
      expect(guidance.get('strong').text()).toBe('建议选择 ' + tier)
      if (key === 'developmentModel') {
        expect(wrapper.text()).toContain('沿用主对话')
      } else {
        expect(wrapper.get('input#standalone-model-name').attributes('aria-describedby'))
          .toBe('standalone-model-guidance')
      }
      expect(wrapper.getComponent(SaveBar).props('dirty')).toBe(0)
    }
    expect(fetcher).toHaveBeenCalledOnce()
  })
  it('preserves another model slot draft and reloads only after a true new process', async () => {
    const initial = clone(ai)
    initial.definitions.push({ configKey: 'vision', title: '视觉模型' })
    Object.assign(initial.sections, {
      vision: [{ ...initial.sections.model[0], name: 'vision-old' }]
    })
    Object.assign(initial.revisions, { vision: 'vision-r1' })
    const after = clone(initial)
    after.sections.model[0].name = 'model-saved'
    let stateEpoch = 'p1',
      reads = 0
    const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
      if (path === '/api/config-state')
        return response({
          processEpoch: stateEpoch,
          loadedRevision: 'r2',
          storedRevision: 'r2',
          requiresRestart: false,
          phase: 'active'
        })
      if (options?.method === 'PUT') return response(commit(after))
      reads++
      return response(
        reads === 1 ? initial : { ...after, processEpoch: 'p2', configRevision: 'r2' }
      )
    })
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(AiPage)
    await flushPromises()
    const tabs = wrapper.findComponent(NTabs)
    tabs.vm.$emit('update:value', 'vision')
    await flushPromises()
    const modelInput = () =>
      wrapper
        .findAllComponents(NInput)
        .find((input) => input.props('inputProps')?.id === 'standalone-model-name')!
    modelInput().vm.$emit('update:value', 'vision-draft')
    tabs.vm.$emit('update:value', 'model')
    await flushPromises()
    modelInput().vm.$emit('update:value', 'model-saved')
    await flushPromises()
    wrapper.findComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(reads).toBe(1)
    await api('/api/config-state')
    await flushPromises()
    expect(reads).toBe(1)
    expect(consoleRestart.blocked.value).toBe(true)
    stateEpoch = 'p2'
    await api('/api/config-state')
    await flushPromises()
    expect(reads).toBe(2)
    expect(consoleRestart.blocked.value).toBe(false)
    tabs.vm.$emit('update:value', 'vision')
    await flushPromises()
    expect(modelInput().props('value')).toBe('vision-draft')
    expect(wrapper.findComponent(SaveBar).props('dirty')).toBe(1)
  })
  it.each([false, true])('shows the effective development model and saves its routing choice (configured=%s)', async configured => {
    const model = ai.sections.model[0]
    const initial = {
      ...ai,
      definitions: [...ai.definitions, { configKey: 'developmentModel', title: '开发', fallbackConfigKey: 'model' }],
      sections: { ...ai.sections, developmentModel: configured ? [{ ...model, name: 'code-model' }] : [] },
      revisions: { ...ai.revisions, developmentModel: 'dev-r1' },
    }
    const fetcher = vi.fn(async (_path: string, options?: RequestInit) =>
      options?.method === 'PUT' ? response(commit(initial)) : response(initial)
    )
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(AiPage)
    await flushPromises()
    wrapper.findComponent(NTabs).vm.$emit('update:value', 'developmentModel')
    await flushPromises()
    expect(wrapper.text()).toContain(configured ? 'code-model' : 'old-model')
    const action = configured ? '改用主对话' : '配置开发模型'
    await wrapper.findAllComponents(NButton).find(button => button.text() === action)!.trigger('click')
    if (!configured) {
      const field = wrapper.findAllComponents(NInput).find(input => input.props('inputProps')?.id === 'standalone-model-name')!
      expect(field.props('value')).toBe('old-model')
      field.vm.$emit('update:value', 'code-model')
    }
    await flushPromises()
    wrapper.findComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    const save = fetcher.mock.calls.find(([path, options]) => path === '/api/ai/config' && options?.method === 'PUT')
    expect(JSON.parse(String(save?.[1]?.body))).toMatchObject({
      configKey: 'developmentModel', revision: 'dev-r1',
      providers: configured ? [] : [{ baseUrl: model.baseUrl, apiKeyEnv: model.apiKeyEnv, name: 'code-model' }],
    })
  })
  it('saves templates alone without legacy accounts or binding payloads', async () => {
    const fetcher = vi.fn(async (_path: string, options?: RequestInit) => {
      if (options?.method === 'PUT') {
        const next = clone(library)
        next.personas[0].name = 'Alice II'
        delete (next.personas[0] as Record<string, unknown>).identity
        return response(commit(next))
      }
      return response(library)
    })
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(PersonaPage)
    await flushPromises()
    expect(fetcher).toHaveBeenCalledOnce()
    const name = wrapper
      .findAllComponents(NInput)
      .find((input) => input.attributes('id') === 'template-name')!
    name.vm.$emit('update:value', 'Alice II')
    await wrapper
      .findAllComponents(NButton)
      .find((button) => button.text() === '恢复继承')!
      .trigger('click')
    await flushPromises()
    wrapper.findComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({
      revision: 'library-r1',
      personas: [{ id: 'alice', name: 'Alice II' }]
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it('shows complete target ownership and saves only explicit existing agent assignments', async () => {
    const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
      if (options?.method === 'PUT') {
        const next = clone(assignments)
        next.agents[0].personaId = 'alice'
        return response(commit(next))
      }
      return response(path === '/api/persona/assignments' ? assignments : library)
    })
    vi.stubGlobal('fetch', fetcher)
    const wrapper = page(PersonaPage)
    await flushPromises()
    wrapper.findComponent(NTabs).vm.$emit('update:value', 'assignments')
    await flushPromises()
    expect(wrapper.text()).toContain('qq / global / 123456')
    expect(wrapper.text()).toContain('群聊 999999')
    const selector = wrapper
      .findAllComponents(NSelect)
      .find((item) => item.attributes('aria-label') === '机器人 人设')!
    selector.vm.$emit('update:value', 'alice')
    await flushPromises()
    wrapper.findComponent(SaveBar).vm.$emit('save')
    await flushPromises()
    expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toEqual({
      revision: 'bindings-r1',
      agents: [{ agentId: 'agent-a', personaId: 'alice' }]
    })
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
      '/api/persona/library',
      '/api/persona/assignments',
      '/api/persona/assignments'
    ])
  })
})
