import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
import type { WorkflowGraph, WorkflowRun } from '../../../../../core/contracts/workflows.js'
import WorkflowPanel from './WorkflowPanel.vue'
import WorkflowWatch from './WorkflowWatch.vue'
import { createWorkflowWatchOutput } from './panelWatchOutput'

const graph: WorkflowGraph = {
  id: 'flow', title: 'Review', limits: { maxSteps: 20, maxTimeMs: 10000, maxBudget: 10 },
  nodes: [
    { id: 'start', kind: 'trigger', label: 'Start', triggerMode: 'schedule', schedule: '0 11 * * *' },
    { id: 'cli', kind: 'cli', label: 'Codex review', target: {
      tool: 'codex', permission: 'worktree', deviceId: 'device', workspaceId: 'workspace', allowNativeSubagents: true,
    } },
    { id: 'if', kind: 'if', label: 'Check', condition: { kind: 'verdict' } },
  ],
  edges: [{ id: 'edge', from: 'if', to: 'cli', when: 'FAIL' }],
}

afterEach(() => vi.unstubAllGlobals())
const select = (name: string) => '[data-testid="workflow-' + name + '"]'

test('editing CLI permission strips write privileges and updates the graph immutably', async () => {
  const view = mount(WorkflowPanel, { props: { graph, selected: 'cli', running: false, en: true, dark: true } })
  await view.get(select('cli-permission')).setValue('read-only')
  const edited = view.emitted('change')?.[0]?.[0] as WorkflowGraph
  expect(edited.nodes[1]?.target?.permission).toBe('read-only')
  expect(edited.nodes[1]?.target?.allowNativeSubagents).toBeUndefined()
  expect(graph.nodes[1]?.target?.allowNativeSubagents).toBe(true)
  await view.setProps({ graph: edited })
  expect(view.get(select('cli-subagents')).attributes()).toHaveProperty('disabled')
  expect(view.get(select('panel')).classes()).toContain('dark')
  await view.setProps({ graph, selected: 'edge', en: false })
  expect(view.get(select('panel-title')).text()).toBe('连线')
  await view.get(select('edge-branch')).setValue('INCONCLUSIVE')
  expect((view.emitted('change')?.[1]?.[0] as WorkflowGraph).edges[0]?.when).toBe('INCONCLUSIVE')
  await view.get(select('selection-remove')).trigger('click')
  expect(view.emitted('remove')).toHaveLength(1)
})

test('moving a trigger to manual mode clears the previous schedule', async () => {
  const view = mount(WorkflowPanel, { props: { graph, selected: 'start', running: false, en: true, dark: false } })
  await view.get(select('trigger-mode')).setValue('manual')
  expect((view.emitted('change')?.[0]?.[0] as WorkflowGraph).nodes[0]).toEqual({
    id: 'start', kind: 'trigger', label: 'Start', triggerMode: 'manual',
  })
})

test.each(['paused', 'deadline', 'stopped'])('frozen graph offers accounting for an unknown step when %s', async mode => {
  const run: WorkflowRun = {
    id: 'run', graph, workflowId: graph.id, hash: 'sha', grantGeneration: 1, status: mode === 'stopped' ? 'STOPPED' : 'PAUSED', createdMs: 0,
    ...(mode === 'deadline' ? { pauseReason: 'deadline' as const } : {}),
    deadlineMs: 5000, steps: [{ id: 'step', nodeId: 'cli', state: 'UNKNOWN', inputIds: [], output: { changedFiles: ['source.ts'] } }],
    loopCounts: {}, budgetUsed: 1, dispatchedSteps: 1,
  }
  const view = mount(WorkflowPanel, { props: { graph: { ...graph, nodes: [] }, selected: 'cli', running: true, run, en: true, dark: false } })
  expect(view.text()).toContain('source.ts')
  expect(view.find(select('cli-permission')).exists()).toBe(false)
  expect(view.find(select('decision-retry')).exists()).toBe(false)
  expect(view.find(select('decision-stop')).exists()).toBe(mode !== 'stopped')
  await view.get(select('decision-mark_not_executed')).trigger('click')
  await view.get(select('watch-open')).trigger('click')
  expect(view.emitted('decide')).toEqual([[{ action: 'mark_not_executed', stepId: 'step' }]])
  expect(view.emitted('watch')).toEqual([['cli']])
  expect(view.find(select('decision-settle_executed_failure')).exists()).toBe(true)
  await view.setProps({ run: { ...run, steps: [{ ...run.steps[0]!, lateFailure: true }] } })
  expect(view.text()).toContain('A failure receipt arrived late')
  expect(view.find(select('decision-mark_not_executed')).exists()).toBe(false)
  await view.get(select('decision-settle_executed_failure')).trigger('click')
  expect(view.emitted('decide')?.at(-1)).toEqual([{ action: 'settle_executed_failure', stepId: 'step' }])
  await view.setProps({ run: { ...run, steps: [{ ...run.steps[0]!, lateSuccess: true }] } })
  expect(view.find(select('decision-settle_executed_failure')).exists()).toBe(false)
  expect(view.find(select('decision-mark_not_executed')).exists()).toBe(false)
  if (mode === 'paused') {
    expect(view.find(select('decision-settle_late_success')).exists()).toBe(false)
    expect(view.text()).toContain('Stop the run')
  } else {
    await view.get(select('decision-settle_late_success')).trigger('click')
    expect(view.emitted('decide')?.at(-1)).toEqual([{ action: 'settle_late_success', stepId: 'step' }])
  }
})

test('watch buffers discard duplicates and older epochs, report gaps, and enforce bounds', () => {
  const output = createWorkflowWatchOutput()
  const receive = (epoch: number, seq: number, text: string) => output.receive(JSON.stringify({ epoch, seq, text }))
  receive(3, 1, 'first')
  receive(3, 1, 'duplicate')
  receive(2, 9, 'stale')
  receive(3, 4, 'fourth')
  receive(4, 0, 'new epoch')
  expect(output.lines.value.map(line => line.gap ?? line.text)).toEqual(['first', 2, 'fourth', 'new epoch'])
  for (let seq = 1; seq < 200; seq++) receive(4, seq, 'x'.repeat(1024))
  expect(output.lines.value.length).toBeLessThanOrEqual(32)
  output.reset()
  expect(output.lines.value).toEqual([])
})

test('watch uses a same-origin SSE URL and releases stream and output on close', async () => {
  const sources: FakeEventSource[] = []
  class FakeEventSource {
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    close = vi.fn()
    constructor(readonly url: string) { sources.push(this) }
  }
  vi.stubGlobal('EventSource', FakeEventSource)
  const view = mount(WorkflowWatch, { props: { runId: 'run&more', nodeId: 'cli', en: true, dark: false },
    global: { stubs: { teleport: true } } })
  await flushPromises()
  const stream = sources[0]!
  expect(stream.url).toBe('/api/workflows/watch?runId=run%26more&nodeId=cli')
  stream.onopen?.()
  stream.onmessage?.({ data: JSON.stringify({ seq: 1, text: 'live output' }) })
  await flushPromises()
  expect(view.get(select('watch-output')).text()).toBe('live output')
  await view.get(select('watch-close')).trigger('click')
  expect(stream.close).toHaveBeenCalledOnce()
  expect(view.get(select('watch-output')).text()).not.toContain('live output')
  expect(view.emitted('close')).toHaveLength(1)
  view.unmount()
})
