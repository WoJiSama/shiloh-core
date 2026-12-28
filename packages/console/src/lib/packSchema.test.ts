import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import PackSchemaForm from '../components/PackSchemaForm.vue'
import PluginsPage from '../pages/PluginsPage.vue'
import { api } from './api'

vi.mock('./api', () => ({ api: vi.fn() }))
vi.mock('./workspace', () => ({
  capability: () => ({ status: 'available' })
}))

const schema = {
  title: '诊断面板',
  fields: [
    { key: 'name', component: 'text', label: '名称', required: true },
    { key: 'notes', component: 'textarea', label: '备注' },
    { key: 'limit', component: 'number', label: '限制' },
    { key: 'region', component: 'select', label: '区域', options: ['华北', '华南'] },
    { key: 'details', component: 'toggle', label: '详细信息' }
  ]
}

describe('Pack schema form', () => {
  it('renders and submits registered controls as typed values', async () => {
    const view = mount(PackSchemaForm, { props: { schema } })
    const text = view.get('input[type=text]')
    expect(view.get(`label[for="${text.attributes('id')}"]`).text()).toContain('名称')
    expect(text.attributes()).toHaveProperty('required')
    await text.setValue('运行测试')
    await view.get('textarea').setValue('测试备注')
    await view.get('input[type=number]').setValue('1.5')
    await view.get('select').setValue('华南')
    await view.get('input[type=checkbox]').setValue(true)
    await view.get('form').trigger('submit')
    expect(view.emitted('submit')).toEqual([
      [{ name: '运行测试', notes: '测试备注', limit: 1.5, region: '华南', details: true }]
    ])
    view.unmount()
  })

  it('validates required whitespace and omits optional empty values', async () => {
    const view = mount(PackSchemaForm, { props: { schema } })
    await view.get('input[type=text]').setValue('   ')
    await view.get('form').trigger('submit')
    expect(view.emitted()).not.toHaveProperty('submit')
    expect(view.text()).toContain('请填写「名称」')
    await view.get('input[type=text]').setValue('运行测试')
    await view.get('form').trigger('submit')
    expect(view.emitted('submit')).toEqual([[{ name: '运行测试', details: false }]])
    view.unmount()
  })

  it.each([
    ['component', { ...schema, fields: [{ component: 'script', key: 'x', label: '脚本' }] }],
    ['attributes', { ...schema, fields: [{ ...schema.fields[0], onclick: 'alert(1)' }] }],
    ['external URL', { ...schema, url: 'https://example.invalid' }],
    ['prototype key', { ...schema, fields: [{ ...schema.fields[0], key: '__proto__' }] }],
    ['duplicate keys', { ...schema, fields: [schema.fields[0], schema.fields[0]] }],
    ['non-string options', { ...schema, fields: [{ ...schema.fields[3], options: [1] }] }]
  ])('rejects unsupported schema %s', (_description, unsafeSchema) => {
    const view = mount(PackSchemaForm, { props: { schema: unsafeSchema } })
    expect(view.text()).toContain('表单不可用')
    expect(view.find('form').exists()).toBe(false)
    view.unmount()
  })

  it('displays markup, URLs and expressions from the schema as text', () => {
    const markup = '<img src=x onerror=alert(1)>'
    const view = mount(PackSchemaForm, {
      props: {
        schema: {
          title: markup,
          fields: [
            {
              component: 'select',
              label: '{{ alert(1) }}',
              key: 'safe',
              options: ['javascript:alert(1)']
            }
          ]
        }
      }
    })
    expect(view.text()).toContain(markup)
    expect(view.text()).toContain('{{ alert(1) }}')
    expect(view.text()).toContain('javascript:alert(1)')
    expect(view.find('img, a, script').exists()).toBe(false)
    view.unmount()
  })
})

it('loads the inventory and submits the selected Pack through the console API', async () => {
  vi.mocked(api)
    .mockResolvedValueOnce({
      plugins: [
        {
          id: 'diagnostics',
          version: '1.0.0',
          kind: 'core',
          phase: 'ready',
          capabilities: ['check', 'diagnostics.L2_CONFIRM_REQUIRED']
        }
      ],
      packs: [
        { id: 'basic', capabilityId: 'check', schema: { title: '基础检查', fields: [] } },
        { id: 'basic', capabilityId: 'detail', schema: { title: '详细检查', fields: [] } }
      ]
    })
    .mockResolvedValueOnce({
      taskId: 'task-1',
      executionId: 'exec-1',
      status: 'succeeded',
      output: '<script>unsafe</script>'
    })

  const view = mount(PluginsPage)
  await flushPromises()
  expect(api).toHaveBeenNthCalledWith(1, '/api/plugins', { signal: expect.any(AbortSignal) })
  expect(view.text()).toContain('diagnostics')
  expect(view.text()).toContain('需要确认')
  expect(view.text()).not.toContain('L2_CONFIRM_REQUIRED')
  expect(view.text()).toContain('基础检查')
  await view.get('#plugin-pack-id').setValue('detail')
  expect(view.text()).toContain('详细检查')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(api).toHaveBeenNthCalledWith(2, '/api/plugins/invoke', {
    method: 'POST',
    body: JSON.stringify({ packId: 'basic', capabilityId: 'detail', input: {} })
  })
  expect(view.text()).toContain('task-1')
  expect(view.text()).toContain('exec-1')
  expect(view.text()).toContain('<script>unsafe</script>')
  expect(view.find('script').exists()).toBe(false)
  view.unmount()
})
