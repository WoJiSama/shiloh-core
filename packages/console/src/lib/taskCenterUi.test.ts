import { enableAutoUnmount, flushPromises, mount, type DOMWrapper } from '@vue/test-utils'
import { NDialogProvider } from 'naive-ui'
import { h } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import TaskSessionCard from '../components/TaskSessionCard.vue'
import TaskCenterPage from '../pages/TaskCenterPage.vue'
import { getSessionKey, type CenterTask, type TaskSession } from './taskCenterApi'

enableAutoUnmount(afterEach)
afterEach(() => vi.unstubAllGlobals())

const session = {
  workspaceId: 'workspace',
  deviceId: 'laptop',
  profileId: 'work',
  provider: 'codex',
  sessionId: 'session-42',
  archived: false,
  briefing: false,
  content: true,
  count: 1,
  updatedAt: 15,
  summary: '<b>Session summary</b>'
} satisfies TaskSession

const task = {
  taskId: 'task',
  deviceId: session.deviceId,
  workspaceId: session.workspaceId,
  tenantId: 'tenant',
  ownerUserId: 'owner',
  agentId: 'agent',
  principalId: 'principal',
  subject: 'immutable operation',
  correlationId: 'corr',
  parentTaskId: null,
  parentExecutionId: null,
  commitmentId: null,
  policyVersion: '1',
  deadlineMs: 10000,
  budgetUnits: 2,
  maxAttempts: 2,
  remainingBudget: 1,
  cancelledAt: null,
  createdAt: 10,
  status: 'unknown',
  runs: []
} satisfies CenterTask

function button(wrapper: Pick<DOMWrapper<Element>, 'findAll'>, label: string) {
  const match = wrapper.findAll('button').find((entry) => entry.text() === label)
  if (!match) throw new Error('Missing button ' + label)
  return match
}

it('renders execution evidence and refreshes after a read-only reconciliation request', async () => {
  const run = {
    ...task,
    executionId: 'run-1',
    approvalId: 'approval',
    attempt: 1,
    leaseGeneration: 1,
    artifactId: null,
    queuedAt: 11,
    startedAt: 12,
    finishedAt: 13,
    status: 'unknown',
    receipts: [
      {
        tenantId: task.tenantId,
        ownerUserId: task.ownerUserId,
        deviceId: task.deviceId,
        executionId: 'run-1',
        leaseGeneration: 1,
        status: 'unknown',
        evidenceSha256: 'abc123',
        artifactId: null,
        source: 'device',
        verifiedBy: null,
        receivedAt: 14
      }
    ]
  } satisfies CenterTask['runs'][number]
  const snapshot = {
    tasks: [{ ...task, runs: [run] }],
    sessions: [session],
    selfDeviceId: 'laptop'
  }
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ...snapshot, tasks: [] }))
  vi.stubGlobal('fetch', fetchImpl)
  const page = mount(NDialogProvider, {
    slots: { default: () => h(TaskCenterPage) }
  })

  await flushPromises()
  expect(page.text()).toContain('设备回执')
  expect(page.text()).toContain('abc123')
  expect(page.findAll('button').some((entry) => entry.text() === '申请重试')).toBe(false)
  await button(page, '只读核验').trigger('click')
  await flushPromises()
  expect(fetchImpl.mock.calls.map(([path]) => path)).toEqual([
    '/api/task-center',
    '/api/task-center/action',
    '/api/task-center'
  ])
  expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({
    action: 'reconcile',
    taskId: 'task',
    executionId: 'run-1'
  })
  expect(page.text()).toContain('暂无符合条件的任务')
})

it('renders authorized content as text and clears it when revoking access', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json({
      messages: [
        { role: 'assistant', summary: '', blocks: [{ type: 'text', text: '<b>payload</b>' }] }
      ]
    })
  )
  vi.stubGlobal('fetch', fetchImpl)
  const card = mount(TaskSessionCard, {
    props: { session, selfDeviceId: 'laptop', busy: false }
  })
  await button(card, '读取详细内容').trigger('click')
  await flushPromises()
  expect(fetchImpl.mock.calls[0]?.[0]).toBe('/api/task-center/read')
  expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
    key: getSessionKey(session)
  })
  expect(card.text()).toContain('<b>payload</b>')
  expect(card.find('b').exists()).toBe(false)
  await button(card, '撤销授权').trigger('click')
  expect(card.text()).not.toContain('<b>payload</b>')
  expect(card.emitted('action')?.[0]).toEqual([{ action: 'revoke', key: getSessionKey(session) }])
})

it('enables resume only for verified local Codex with an active model grant', async () => {
  const card = mount(TaskSessionCard, {
    props: { session, selfDeviceId: 'laptop', busy: false }
  })
  const verified = { ...session, nativeVerified: true, modelGrantedUntil: Date.now() + 3600000 }
  expect(card.find('textarea').exists()).toBe(false)
  await card.setProps({ session: { ...verified, modelGrantedUntil: Date.now() - 1000 } })
  expect(card.find('textarea').exists()).toBe(false)
  await card.setProps({ session: { ...verified, deviceId: 'remote' } })
  expect(card.find('textarea').exists()).toBe(false)
  await card.setProps({ session: verified })
  expect(button(card, '提交续接申请').attributes('disabled')).toBeDefined()
  await card.get('textarea').setValue('continue safely')
  await card.get('form').trigger('submit')
  expect(card.emitted('action')?.[0]).toEqual([
    {
      action: 'submit',
      key: getSessionKey(session),
      capability: 'cli.resume',
      prompt: 'continue safely'
    }
  ])
  expect(button(card, '保存授权').attributes('disabled')).toBeDefined()
  await card.setProps({ session: { ...verified, provider: 'ide' } })
  expect(card.find('textarea').exists()).toBe(false)
})

it('discovers local sessions with an unparameterized action and leaves archived tasks visible', async () => {
  const snapshot = {
    tasks: [task, { ...task, taskId: 'running-task', status: 'running' }],
    sessions: [{ ...session, archived: true }],
    selfDeviceId: 'laptop'
  }
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json(snapshot))
  vi.stubGlobal('fetch', fetchImpl)
  const page = mount(NDialogProvider, { slots: { default: () => h(TaskCenterPage) } })
  await flushPromises()
  expect(page.text()).toContain('running-task')
  await page
    .findAll('.n-tabs-tab')
    .find((tab) => tab.text() === '会话中心')!
    .trigger('click')
  await flushPromises()
  expect(page.text()).not.toContain(session.sessionId)
  await button(page, '发现本机会话').trigger('click')
  await flushPromises()
  expect(fetchImpl.mock.calls.map(([path]) => path)).toEqual([
    '/api/task-center',
    '/api/task-center/action',
    '/api/task-center'
  ])
  expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({ action: 'discover' })
  await page
    .findAll('.n-tabs-tab')
    .find((tab) => tab.text() === '任务中心')!
    .trigger('click')
  await flushPromises()
  expect(page.text()).toContain('running-task')
  expect(page.text()).toContain('结果未知')
})

it('requires explicit external model confirmation before opening the approval dialog', async () => {
  const pending = {
    ...task,
    status: 'pending',
    approvalId: 'approval-1',
    reason: '任务理由',
    job: {
      capability: 'cli.resume',
      profileId: 'work',
      sessionId: 'session-42',
      modelEgress: true,
      prompt: 'continue'
    }
  }
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json({
      tasks: [pending],
      sessions: [{ ...session, nativeVerified: true, modelGrantedUntil: Date.now() + 3600000 }],
      selfDeviceId: 'laptop'
    })
  )
  vi.stubGlobal('fetch', fetchImpl)
  const page = mount(NDialogProvider, { slots: { default: () => h(TaskCenterPage) } })
  await flushPromises()
  expect(page.text()).toContain('任务理由')
  expect(page.text()).toContain('策略版本 1')
  expect(button(page, '批准').attributes('disabled')).toBeDefined()
  await page.get('input[type=checkbox]').setValue(true)
  expect(button(page, '批准').attributes('disabled')).toBeUndefined()
  await button(page, '批准').trigger('click')
  await flushPromises()
  expect(document.body.textContent).toContain('批准执行')
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})
