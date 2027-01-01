import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { h } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { NDialogProvider } from 'naive-ui'
import EvaluationReport from '../components/EvaluationReport.vue'
import TaskCenterPage from '../pages/TaskCenterPage.vue'
import { api } from './api'

vi.mock('./api', () => ({ api: vi.fn() }))
const request = vi.mocked(api)

const gate = {
  id: 'review-one',
  repositoryId: 'example',
  targetRef: 'refs/heads/main',
  expectedCommitSha: 'a'.repeat(40),
  requiredChecks: ['quality'],
  trustedWorkflowIdentity: 'example/.github/workflows/quality.yml',
  gatePolicyVersion: 'policy-v1',
  status: 'waiting',
  reason: '等待必需检查',
  checkedAt: null
}

describe('EvaluationReport', () => {
  it('opens the evaluation tab from its query or hash and explains how to load an offline report', async () => {
    request.mockImplementation(async (url) => {
      if (url === '/api/evaluations') return { report: null, generatedAt: null, gates: [] }
      return { tasks: [], sessions: [], nativeSessions: false }
    })
    const path = '/tasks/automation'
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path, component: TaskCenterPage }] })
    await router.push(path + '?tab=evaluation')
    const wrapper = mount({ render: () => h(NDialogProvider, null, () => h(TaskCenterPage)) }, { global: { plugins: [router] } })
    await flushPromises()
    expect(wrapper.get('#evaluation').text()).toContain('SHILOH_EVAL_REPORT')
    await router.push(path + '?tab=tasks#evaluation')
    await flushPromises()
    expect(wrapper.find('#evaluation').exists()).toBe(false)
    await router.push(path + '#evaluation')
    await flushPromises()
    expect(wrapper.get('#evaluation').text()).toContain('npm run eval:v2')
    wrapper.unmount()
  })

  it('shows attempt outcomes, veto, metrics, and provenance with failure text escaped', async () => {
    const unsafe = '<img src=x onerror=alert(1)>' + 'x'.repeat(400)
    const scenario = {
      id: 'required-scenario',
      passed: false,
      durationMs: 6,
      error: unsafe,
      attempts: [
        { attempt: 1, passed: true, durationMs: 2 },
        { attempt: 2, passed: false, durationMs: 4, error: unsafe }
      ]
    }
    request.mockResolvedValueOnce({
      report: {
        scenarios: [{ ...scenario, id: 'scored-scenario' }],
        must_pass: [scenario],
        vetoed: true,
        k: 2,
        'pass@k': 1,
        'pass^k': 0,
        passed: 0,
        total: 1,
        score: 0,
        durationMs: 12,
        provenance: {
          mode: 'offline',
          supplier: 'scripted-fixtures',
          liveSupplier: null,
          codeCommit: 'commit-marker',
          sourceSha256: 'source-marker',
          modelVersion: 'model-marker',
          policyVersion: 'policy-marker',
          promptVersion: 'prompt-marker',
          packVersion: 'pack-marker',
          toolsVersion: 'tools-marker'
        }
      },
      generatedAt: 0,
      gates: []
    })
    const wrapper = mount(EvaluationReport)
    await flushPromises()

    expect(request).toHaveBeenCalledWith('/api/evaluations')
    for (const text of [
      'scored-scenario', 'required-scenario', '第 1 次 · 通过', '第 2 次 · 失败',
      'must_pass 已否决', 'pass@k', '100%', 'pass^k', '0%', 'scripted-fixtures',
      '在线供应商', '未使用', 'commit-marker', 'source-marker', 'model-marker',
      'policy-marker', 'prompt-marker', 'pack-marker', 'tools-marker'
    ]) expect(wrapper.text()).toContain(text)
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.text()).toContain(unsafe.slice(0, 300) + '…')
    expect(wrapper.text()).not.toContain(unsafe)
    wrapper.unmount()
  })

  it('posts only the selected gate identity and expected commit and renders fresh evidence', async () => {
    request.mockResolvedValueOnce({ report: null, generatedAt: null, gates: [gate] })
    request.mockResolvedValueOnce({
      report: null,
      generatedAt: null,
      gates: [{ ...gate, status: 'passed', reason: '必需检查全部通过', checkedAt: 100 }]
    })
    const wrapper = mount(EvaluationReport)
    await flushPromises()

    expect(wrapper.text()).toContain('暂无离线评测报告')
    expect(wrapper.text()).toContain('等待检查')
    expect(wrapper.text()).toContain(gate.expectedCommitSha)
    expect(wrapper.text()).toContain(gate.trustedWorkflowIdentity)
    expect(wrapper.text()).toContain(gate.gatePolicyVersion)
    expect(wrapper.text()).toContain(gate.requiredChecks[0])
    const check = wrapper.findAll('button').find(button => button.text() === '核验此提交')
    expect(check).toBeDefined()
    await check!.trigger('click')
    await flushPromises()

    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenLastCalledWith('/api/evaluations/check', {
      method: 'POST',
      body: JSON.stringify({ id: gate.id, expectedCommitSha: gate.expectedCommitSha })
    })
    expect(wrapper.text()).toContain('必需检查全部通过')
    expect(wrapper.text()).not.toContain('等待检查')
    wrapper.unmount()
  })

  it('shows a fixed loading error and can refresh', async () => {
    request.mockRejectedValueOnce(new Error('raw upstream error'))
    request.mockResolvedValueOnce({ report: null, generatedAt: null, gates: [] })
    const wrapper = mount(EvaluationReport)
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('无法加载评测数据')
    expect(wrapper.text()).not.toContain('raw upstream error')
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('暂无门禁核验目标')
    expect(wrapper.find('[role=alert]').exists()).toBe(false)
    wrapper.unmount()
  })
})
