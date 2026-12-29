import { expect, it } from 'vitest'
import { anchor, curve, layoutGraph, nearestPort, returnCurve, snapGrid } from './canvasGeometry'
import { localizeWorkflowTemplate } from './templateLocale'
import type { WorkflowGraph } from '../../../../../core/contracts/workflows.js'

it('projects drops onto the nearest border and encodes precise attachment offsets', () => {
  const box = { x: 20, y: 40, width: 160, height: 80 }
  const nearest = nearestPort(box, { x: 60, y: 106 })
  expect(nearest).toEqual({ port: { side: 'bottom', offset: 0.25 }, point: { x: 60, y: 120 }, distance: 14 })
  expect(anchor(box, { side: 'right', offset: 0.35 })).toEqual({ x: 180, y: 68 })
  expect(snapGrid(-15)).toBe(-16)
})

it('wraps five sequential steps and translates only known template copy', () => {
  const g: WorkflowGraph = {
    id: 'requirements-review', title: '需求评审与验收', limits: { maxSteps: 10, maxBudget: 10, maxTimeMs: 1000 },
    nodes: [
      { id: 'a', label: '触发起点', kind: 'trigger' },
      { id: 'b', label: 'Custom node', goal: 'Keep this goal', kind: 'agent' },
      { id: 'c', label: '独立评审', kind: 'agent' },
      { id: 'd', label: '条件判断', kind: 'if', condition: { kind: 'verdict', goal: '需求与验收条件已明确，阻断问题均已解决。' } },
      { id: 'e', label: '汇总完成', kind: 'finish' },
    ],
    edges: [['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'e']].map(([from, to]) =>
      ({ id: from + '-' + to, from, to })),
  }
  const laid = layoutGraph(g)
  expect(laid.nodes[4]?.x).toBe(laid.nodes[3]?.x)
  expect(laid.nodes[4]!.y! - laid.nodes[3]!.y!).toBeGreaterThan(116)
  expect(returnCurve({ x: 50, y: 50 }, { x: 10, y: 40 }, 10).midpoint.y).toBeLessThan(40)
  const en = localizeWorkflowTemplate(g, true)
  expect(en.title).toBe('Requirements and acceptance')
  expect(en.nodes[1]).toEqual(g.nodes[1])
  expect(en.nodes[3]?.condition).toEqual({ kind: 'verdict', goal: 'Requirements and acceptance criteria are clear, and all blocking issues are resolved.' })
  expect(localizeWorkflowTemplate(en, false)).toEqual(g)
})

it('keeps a self-loop outside the node and aligns merge nodes after the longer branch', () => {
  const box = { x: 0, y: 0, width: 40, height: 40 }
  const result = curve({ x: 40, y: 20 }, { x: 20, y: 0 }, 'right', 'top', box)
  expect(result.path).toMatch(/^M 40 20 .*Q 70 -30 .*L 20 0$/u)
  const graph: WorkflowGraph = {
    id: 'g', title: 'g', limits: { maxSteps: 20, maxBudget: 20, maxTimeMs: 5000 },
    nodes: ['start', 'branch', 'join', 'done'].map((id, index) =>
      ({ id, label: id, kind: index === 0 ? 'trigger' : index === 3 ? 'finish' : 'agent' })),
    edges: [
      { id: 'direct', from: 'start', to: 'join' },
      { id: 'long', from: 'start', to: 'branch' },
      { id: 'merge', from: 'branch', to: 'join' },
      { id: 'finish', from: 'join', to: 'done' },
    ],
  }
  expect(layoutGraph(graph).nodes.map(node => node.x)).toEqual([48, 336, 624, 912])
})
