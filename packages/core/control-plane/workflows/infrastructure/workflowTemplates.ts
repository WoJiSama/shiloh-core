import type { WorkflowEdge, WorkflowGraph, WorkflowNode, WorkflowTarget } from '../../../contracts/workflows.js'

type TemplateTarget = Pick<WorkflowTarget, 'deviceId' | 'workspaceId'>

const limits = { maxSteps: 32, maxBudget: 16, maxTimeMs: 60 * 60_000 }
const finish: WorkflowNode = { id: 'done', kind: 'finish', label: '汇总完成', x: 960, y: 60 }
const trigger = (mode: NonNullable<WorkflowNode['triggerMode']> = 'manual', schedule?: string): WorkflowNode =>
  ({ id: 'start', kind: 'trigger', label: '触发起点', x: 0, y: 60, triggerMode: mode, ...(schedule ? { schedule } : {}) })
const edge = (from: string, to: string, when?: WorkflowEdge['when']): WorkflowEdge =>
  ({ id: [from, to, when].filter(Boolean).join('-'), from, to, ...(when ? { when } : {}) })
const check = (condition: NonNullable<WorkflowNode['condition']>, loopLimit: number, x: number): WorkflowNode =>
  ({ id: 'check', kind: 'if', label: '条件判断', condition, loopLimit, x, y: 60 })

export function workflowTemplates(target: TemplateTarget = { deviceId: 'select-device', workspaceId: 'select-workspace' }): WorkflowGraph[] {
  const cli = (id: string, label: string, goal: string, x: number, tool: WorkflowTarget['tool'] = 'codex',
    permission: WorkflowTarget['permission'] = 'read-only', extra: Partial<WorkflowTarget> = {}): WorkflowNode =>
    ({ id, kind: 'cli', label, goal, x, y: 60, target: { ...target, tool, permission, ...extra } })
  return [
    {
      id: 'requirements-review', title: '需求评审与验收', limits: { ...limits },
      nodes: [
        trigger(), cli('draft', '需求定稿', '查阅上游材料，整理需求和验收任务书。', 180, 'agy'),
        cli('review', '独立评审', '核对任务书，提供有证据的评审结论并补充下一轮修订任务书。', 420),
        check({ kind: 'verdict', goal: '需求与验收条件已明确，阻断问题均已解决。' }, 3, 680),
        cli('implement', '开发', '按已通过的需求任务书实施。', 880, 'codex', 'worktree',
          { continueSession: true, allowNativeSubagents: true }),
        cli('verify', '验收', '根据任务书独立验收并记录验证结果。', 1140, 'agy'),
        { ...finish, x: 1400 },
      ],
      edges: [edge('start', 'draft'), edge('draft', 'review'), edge('review', 'check'),
        edge('check', 'draft', 'FAIL'), edge('check', 'implement', 'PASS'), edge('implement', 'verify'), edge('verify', 'done')],
    },
    {
      id: 'nightly-ci', title: '凌晨检查 CI 并修复', limits: { ...limits },
      nodes: [
        trigger('schedule', '0 3 * * *'), cli('inspect', '检查 CI', '核对配置仓库最新 CI 结果并提交状态证据。', 200),
        check({ kind: 'ci-green' }, 3, 480),
        cli('repair', '修复失败项', '根据 CI 诊断，在任务工作树中修复失败项。', 690, 'codex', 'worktree'),
        finish,
      ],
      edges: [edge('start', 'inspect'), edge('inspect', 'check'), edge('check', 'repair', 'FAIL'),
        edge('repair', 'inspect'), edge('check', 'done', 'PASS')],
    },
    {
      id: 'dual-review', title: '双模型写作与评审', limits: { ...limits },
      nodes: [
        trigger(), cli('write', '起草与修订', '根据上游任务书起草，按评审意见修订。', 200, 'deepseekHarness', 'worktree'),
        cli('review', '独立评审', '根据验收标准提供明确结论和修订任务书。', 470),
        check({ kind: 'verdict', goal: '通过任务书中声明的验收条件。' }, 2, 740), finish,
      ],
      edges: [edge('start', 'write'), edge('write', 'review'), edge('review', 'check'),
        edge('check', 'write', 'FAIL'), edge('check', 'done', 'PASS')],
    },
    {
      id: 'idle-checkup', title: '空闲配额只读体检', limits: { maxSteps: 4, maxBudget: 1, maxTimeMs: 10 * 60_000 },
      nodes: [trigger('idle-quota'), cli('checkup', '只读体检', '检查近期故障和测试结果，概述需关注的问题。', 270), { ...finish, x: 580 }],
      edges: [edge('start', 'checkup'), edge('checkup', 'done')],
    },
  ]
}
