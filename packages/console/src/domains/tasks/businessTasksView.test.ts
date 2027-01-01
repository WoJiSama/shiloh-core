import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { BusinessTask } from '../../../../core/contracts/businessTasks.js'
import type { WorkflowGraph } from '../../../../core/contracts/workflows.js'
import { api, ApiError } from '../../lib/api'
import { confirmAction } from '../../lib/confirmDialog'
import { useUiPreferences } from '../../shared-ui'
import BusinessTaskSubmission from './BusinessTaskSubmission.vue'
import BusinessTasksView from './BusinessTasksView.vue'
import BusinessTaskWorkflow from './BusinessTaskWorkflow.vue'

vi.mock('../../lib/api', async (original) => ({
  ...await original<typeof import('../../lib/api')>(),
  api: vi.fn(),
}))
vi.mock('../../lib/confirmDialog', () => ({ confirmAction: vi.fn() }))
enableAutoUnmount(afterEach)
beforeEach(() => {
  vi.mocked(api).mockReset()
  vi.mocked(confirmAction).mockResolvedValue(true)
  useUiPreferences().setLocale('en-US')
})
afterEach(() => useUiPreferences().setLocale('zh-CN'))

const workflow: WorkflowGraph = {
  id: 'workflow', title: 'Task workflow', limits: { maxSteps: 10, maxBudget: 10, maxTimeMs: 1000 },
  nodes: [{ id: 'start', kind: 'trigger', label: 'Start' }, { id: 'finish', kind: 'finish', label: 'Finish' }],
  edges: [{ id: 'next', from: 'start', to: 'finish' }],
}
const task: BusinessTask = {
  taskId: 'task1', submitterUserId: 'user1', title: 'Review invoice', status: 'WAITING', version: 4,
  createdMs: 1, updatedMs: 2, workflowRevision: 1, description: '', subject_ref: { invoice: 42 }, packId: null,
  sourceKind: 'console', baselineOwnerUserId: null, baselineWorkflowId: null, baselineWorkflowRev: 0,
  workflowGraph: workflow, attachments: [],
  run: { runId: 'run1', attempt: 1, status: 'WAITING_APPROVAL', version: 4, lastEventSeq: 4, createdMs: 1, updatedMs: 2, cancelRequested: false },
  lanePointers: {
    runId: 'run1', workflowRevision: 1, attempt: 1, steps: 0, traversedEdgeIds: [], loopCounts: {},
    lanes: [{ laneId: null, completedNodeIds: [], active: [{ nodeId: 'start', state: 'approval' }] }],
  },
}

test('retries an unconfirmed submission with the original UUID and exact body', async () => {
  vi.mocked(api).mockRejectedValueOnce(new TypeError('connection closed')).mockResolvedValueOnce({ task })
  const view = mount(BusinessTaskSubmission)
  await view.get('button').trigger('click')
  await view.get('input').setValue('Review invoice')
  await view.findAll('input')[1]!.setValue('billing')
  const fields = view.findAll('textarea')
  await fields[1]!.setValue('[]')
  await view.get('form').trigger('submit')
  expect(api).not.toHaveBeenCalled()
  await fields[1]!.setValue('{"invoice":42}')
  await fields[2]!.setValue('[{"name":"invoice.pdf"}]')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(view.text()).toContain('The submission result is unconfirmed.')
  expect(view.get('fieldset').attributes('disabled')).toBeDefined()
  await view.get('form').trigger('submit')
  await flushPromises()
  const [initial, retry] = vi.mocked(api).mock.calls
  expect(initial?.[0]).toBe('/api/tasks')
  expect(initial?.[1]?.headers).toEqual({ 'Idempotency-Key': expect.stringMatching(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u) })
  expect(JSON.parse(String(initial?.[1]?.body))).toMatchObject({ packId: 'billing', subject_ref: { invoice: 42 }, attachments: [{ name: 'invoice.pdf' }] })
  expect(retry).toEqual(initial)
  expect(view.emitted('created')).toEqual([[task]])
})

test('opens a deep link, paginates, loads revisions, and approves the displayed task version', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/tasks', component: BusinessTasksView }] })
  vi.mocked(api).mockImplementation(async (path) => {
    switch (path) {
      case '/api/tasks?limit=25': return { tasks: [task], nextCursor: 'cursor', permissions: ['tasks.read.own', 'tasks.approve'] }
      case '/api/tasks?limit=25&cursor=cursor': return { tasks: [{ ...task, taskId: 'task2', title: 'Second task' }], nextCursor: null, permissions: ['tasks.read.own', 'tasks.approve'] }
      case '/api/tasks/task1': return { task }
      case '/api/tasks/task1/revisions': return { revisions: [{ revision: 1, createdMs: 1, graph: workflow }], nextBefore: null }
      case '/api/tasks/task1/transition': return { task: { ...task, status: 'RUNNING', version: 5, run: { ...task.run, status: 'RUNNING' } } }
      default: throw new Error(path)
    }
  })
  await router.push('/tasks?view=business&businessTaskId=task1')
  const view = mount(BusinessTasksView, { props: { canList: true, canSubmit: false }, global: { plugins: [router], stubs: { WorkflowCanvas: true } } })
  const button = (label: string) => view.findAll('button').find(item => item.text() === label)!
  await flushPromises()
  expect(view.text()).toContain('Awaiting approval')
  expect(button('Submit a business task')).toBeUndefined()
  await button('Load more').trigger('click')
  await flushPromises()
  expect(view.text()).toContain('Second task')
  await button('Workflow revision history').trigger('click')
  await flushPromises()
  expect(view.text()).toContain('Revision 1')
  await button('Approve').trigger('click')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/api/tasks/task1/transition', expect.objectContaining({
    method: 'POST', body: '{"action":"approve","expectedVersion":4}',
  }))
})

test('rejects changes to an active step and submits an editable step with the base revision', async () => {
  const view = mount(BusinessTaskWorkflow, {
    props: { task, editable: true, busy: false }, global: { stubs: { WorkflowCanvas: true } },
  })
  await view.get('button').trigger('click')
  const input = view.get('textarea')
  await input.setValue(JSON.stringify({ ...workflow, nodes: workflow.nodes.map(node => ({ ...node, label: 'changed' })) }))
  await view.get('form').trigger('submit')
  expect(view.text()).toContain('The edit changes a locked part of the workflow.')
  expect(view.emitted('save')).toBeUndefined()
  const replacement = { ...workflow, nodes: workflow.nodes.map(node => node.id === 'finish' ? { ...node, label: 'Changed finish' } : node) }
  await input.setValue(JSON.stringify(replacement))
  await view.get('form').trigger('submit')
  expect(view.emitted('save')).toEqual([[replacement, 1]])
})

test('a frozen approval exposes cancellation and failure and hides progress actions', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/tasks', component: BusinessTasksView }] })
  const frozen = { ...task, run: { ...task.run, cancelRequested: true } }
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/tasks?limit=25') return { tasks: [frozen], nextCursor: null, permissions: ['*'] }
    if (path === '/api/tasks/task1') return { task: frozen }
    if (path === '/api/tasks/task1/transition') return { task: { ...frozen, status: 'FAILED', version: 5,
      run: { ...frozen.run, status: 'FAILED' } } }
    throw new Error(path)
  })
  await router.push('/tasks?view=business&businessTaskId=task1')
  const view = mount(BusinessTasksView, { props: { canList: true, canSubmit: false }, global: { plugins: [router], stubs: { WorkflowCanvas: true } } })
  await flushPromises()
  expect(view.text()).toContain('This run is frozen.')
  const labels = view.findAll('button').map(button => button.text())
  expect(labels).toContain('Cancel task')
  expect(labels).not.toContain('Approve')
  expect(labels).not.toContain('Resume')
  expect(labels).not.toContain('Edit task workflow')
  await view.findAll('button').find(button => button.text() === 'Mark failed')!.trigger('click')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/api/tasks/task1/transition', expect.objectContaining({
    method: 'POST', body: '{"action":"transition","status":"FAILED","expectedVersion":4}',
  }))
})

test('retains edits when the server rejects a stale workflow revision', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/tasks', component: BusinessTasksView }] })
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/tasks?limit=25') return { tasks: [task], nextCursor: null, permissions: ['tasks.read.own', 'tasks.edit_workflow'] }
    if (path === '/api/tasks/task1') return { task }
    if (path === '/api/tasks/task1/workflow') throw new ApiError(409, { code: 'conflict' })
    throw new Error(path)
  })
  await router.push('/tasks?view=business&businessTaskId=task1')
  const view = mount(BusinessTasksView, { props: { canList: true, canSubmit: false }, global: { plugins: [router], stubs: { WorkflowCanvas: true } } })
  await flushPromises()
  await view.findAll('button').find(item => item.text() === 'Edit task workflow')!.trigger('click')
  const draft = JSON.stringify({ ...workflow, title: 'My edit' })
  await view.get('textarea').setValue(draft)
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/api/tasks/task1/workflow', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ workflowGraph: JSON.parse(draft), expectedWorkflowRevision: 1 }),
  }))
  expect(view.find('[role="alert"]').exists()).toBe(true)
  expect(view.get('textarea').element.value).toBe(draft)
})

test('submit-only access shows a receipt without reading the task list or details', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/tasks', component: BusinessTasksView }] })
  await router.push('/tasks?view=business&businessTaskId=task1')
  vi.mocked(api).mockResolvedValue({ task })
  const view = mount(BusinessTasksView, { props: { canList: false, canSubmit: true }, global: { plugins: [router] } })
  expect(api).not.toHaveBeenCalled()
  await view.get('button').trigger('click')
  await view.get('input').setValue(task.title)
  await view.findAll('textarea')[1]!.setValue('{}')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(view.text()).toContain('Task submitted. Task ID task1')
  expect(view.find('.business-layout').exists()).toBe(false)
  expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['/api/tasks'])
})
