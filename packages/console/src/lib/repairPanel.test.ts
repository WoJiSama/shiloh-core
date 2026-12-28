import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import RepairPanel from '../components/RepairPanel.vue'
import { api } from './api'

vi.mock('./api', () => ({ api: vi.fn() }))
const request = vi.mocked(api)
const plans = [
  {
    id: 'cleanup',
    fullName: 'owner/project',
    gateId: 'quality',
    workspaceId: 'worktree',
    remoteId: 'origin',
    deviceId: 'local-device',
    path: 'notes.md',
    tool: 'final-newline',
    requiredJob: 'checks',
    failureStep: 'format',
    maxRetries: 2,
    budgetUnits: 3,
    timeoutMs: 90000,
    version: 'authorization-v1',
    target: {
      repositoryId: 'repo-id',
      targetRef: 'refs/heads/feature',
      expectedCommitSha: 'head-sha',
      gatePolicyVersion: 'gate-v3'
    }
  }
]
const pending = () => ({
  taskId: 'task-one',
  planId: 'cleanup',
  closed: null,
  approvalId: 'approval-one',
  deadlineMs: Date.now() + 60000,
  version: plans[0]!.version,
  attempts: []
})
function button(wrapper: VueWrapper, label: string) {
  const match = wrapper.findAll('button').find((item) => item.text() === label)
  if (!match) throw new Error('Missing button: ' + label)
  return match
}
function posts() {
  return request.mock.calls
    .filter(([, options]) => options?.method === 'POST')
    .map(([path, options]) => [path, JSON.parse(String(options?.body))])
}

describe('RepairPanel', () => {
  it('requests a configured target and sends the scoped grant only after separate confirmation', async () => {
    const task = pending()
    request.mockImplementation(async (path, options) => {
      if (path === '/api/cli-config') return { status: 'disabled', devices: [] }
      if (options?.method === 'POST') return {}
      return { plans, tasks: posts().length === 1 ? [task] : [] }
    })

    const wrapper = mount(RepairPanel)
    await flushPromises()
    for (const text of [
      '需确认',
      'owner/project',
      'refs/heads/feature',
      'notes.md',
      'local-device',
      'final-newline',
      '可重试 2 次',
      '3 单位',
      '90 秒',
      'gate-v3',
      'authorization-v1'
    ])
      expect(wrapper.text()).toContain(text)

    await button(wrapper, '申请修复').trigger('click')
    await flushPromises()
    expect(posts()).toEqual([
      ['/api/repairs', { action: 'request', id: 'cleanup', version: 'authorization-v1' }]
    ])
    expect(wrapper.text()).toContain('截止')
    expect(button(wrapper, '申请修复').attributes('disabled')).toBeDefined()
    await button(wrapper, '核对并审批').trigger('click')
    expect(posts()).toHaveLength(1)
    expect(wrapper.text()).toContain('确认授权设备 local-device')
    await button(wrapper, '确认批准并允许推送').trigger('click')
    await flushPromises()
    expect(posts()).toHaveLength(2)
    expect(posts()[1]).toEqual([
      '/api/repairs',
      {
        action: 'approve',
        taskId: 'task-one',
        approvalId: 'approval-one',
        version: 'authorization-v1'
      }
    ])
    wrapper.unmount()
  })

  it('disables stale approvals and requires a separate cancellation confirmation', async () => {
    request.mockImplementation(async (path, options) => {
      if (path === '/api/cli-config') throw new Error('private diagnostics error')
      if (options?.method === 'POST') return {}
      return { plans, tasks: [{ ...pending(), version: 'outdated' }] }
    })
    const wrapper = mount(RepairPanel)
    await flushPromises()
    expect(wrapper.text()).toContain('申请的授权版本已变更')
    expect(button(wrapper, '核对并审批').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('无法加载 CLI 版本诊断')
    expect(wrapper.text()).not.toContain('private diagnostics error')
    await button(wrapper, '取消修复任务').trigger('click')
    expect(posts()).toHaveLength(0)
    await button(wrapper, '返回').trigger('click')
    expect(posts()).toHaveLength(0)
    await button(wrapper, '取消修复任务').trigger('click')
    await button(wrapper, '确认取消任务').trigger('click')
    await flushPromises()
    expect(posts()).toEqual([['/api/repairs', { action: 'cancel', taskId: 'task-one' }]])
    wrapper.unmount()
  })

  it('offers read-only reconciliation for unknown outcomes and loads one untrusted text page at a time', async () => {
    const unsafe = '<img src=x onerror=alert(1)>'
    request.mockImplementation(async (path, options) => {
      if (path === '/api/cli-config')
        return {
          status: 'ready',
          source: 'hub-device',
          generation: 2,
          version: 5,
          devices: [
            {
              deviceId: 'other-device',
              state: 'drifted',
              drift: 'local_drift',
              generation: 2,
              version: 4,
              reportedAt: 7
            }
          ]
        }
      if (options?.method === 'POST') {
        const action = JSON.parse(String(options.body))
        if (action.action === 'reconcile') return { status: 'unknown' }
        return action.offset === '0'
          ? { text: unsafe, trust: 'untrusted', nextOffset: 2048 }
          : { text: 'last page', trust: 'untrusted', nextOffset: null }
      }
      return {
        plans,
        tasks: [
          {
            ...pending(),
            closed: 'reconcile',
            approvalId: null,
            attempts: [
              {
                executionId: 'execution',
                attempt: 1,
                status: 'unknown',
                artifactId: 'patch',
                revision: 'sha'
              }
            ]
          }
        ]
      }
    })
    const wrapper = mount(RepairPanel)
    await flushPromises()

    expect(wrapper.text()).toContain('结果未知')
    expect(wrapper.text()).toContain('本地漂移')
    expect(wrapper.text()).toContain('hub-device')
    expect(wrapper.text()).not.toContain('取消修复任务')
    expect(button(wrapper, '申请修复').attributes('disabled')).toBeDefined()
    await button(wrapper, '只读对账').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('只读对账后结果仍然未知')
    await button(wrapper, '查看证据片段').trigger('click')
    await flushPromises()
    expect(wrapper.get('pre').text()).toBe(unsafe)
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.text()).toContain('不可信纯文本')
    await button(wrapper, '下一片段').trigger('click')
    await flushPromises()
    expect(wrapper.get('pre').text()).toBe('last page')
    expect(wrapper.text()).not.toContain('下一片段')

    const evidence = { taskId: 'task-one', executionId: 'execution', artifactId: 'patch' }
    expect(posts()).toEqual([
      ['/api/repairs', { action: 'reconcile', taskId: 'task-one', executionId: 'execution' }],
      ['/api/repairs', { action: 'read', ...evidence, offset: '0' }],
      ['/api/repairs', { action: 'read', ...evidence, offset: '2048' }]
    ])
    expect(request).toHaveBeenCalledWith(
      '/api/cli-config',
      expect.objectContaining({ cache: 'no-store' })
    )
    wrapper.unmount()
  })
})
