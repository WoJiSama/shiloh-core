import type { WorkflowGraph, WorkflowNode } from '../../../../../core/contracts/workflows.js'

const titles: Readonly<Record<string, readonly [string, string]>> = {
  'requirements-review': ['需求评审与验收', 'Requirements and acceptance'],
  'nightly-ci': ['凌晨检查 CI 并修复', 'Overnight CI checks and repairs'],
  'dual-review': ['双模型写作与评审', 'Two-model drafting and review'],
  'idle-checkup': ['空闲配额只读体检', 'Read-only check during idle quota'],
}

const pairs = [
  ['触发起点', 'Trigger'],
  ['条件判断', 'Condition'],
  ['汇总完成', 'Finish'],
  ['需求定稿', 'Finalize requirements'],
  ['查阅上游材料，整理需求和验收任务书。', 'Review the source material and prepare a task book with requirements and acceptance criteria.'],
  ['独立评审', 'Independent review'],
  ['核对任务书，提供有证据的评审结论并补充下一轮修订任务书。', 'Check the task book, support your findings with evidence, and prepare the next revision brief.'],
  ['需求与验收条件已明确，阻断问题均已解决。', 'Requirements and acceptance criteria are clear, and all blocking issues are resolved.'],
  ['开发', 'Implement'],
  ['按已通过的需求任务书实施。', 'Implement the approved task book.'],
  ['验收', 'Verify'],
  ['根据任务书独立验收并记录验证结果。', 'Verify the work independently against the task book and record the results.'],
  ['检查 CI', 'Check CI'],
  ['核对配置仓库最新 CI 结果并提交状态证据。', 'Check the repository’s latest CI result and report the evidence.'],
  ['修复失败项', 'Repair failures'],
  ['根据 CI 诊断，在任务工作树中修复失败项。', 'Use the CI diagnostics to repair failures in the task worktree.'],
  ['起草与修订', 'Draft and revise'],
  ['根据上游任务书起草，按评审意见修订。', 'Draft from the task book and revise in response to the review.'],
  ['根据验收标准提供明确结论和修订任务书。', 'Give a clear verdict against the acceptance criteria and prepare a revision brief.'],
  ['通过任务书中声明的验收条件。', 'The work meets the task book’s acceptance criteria.'],
  ['只读体检', 'Read-only checkup'],
  ['检查近期故障和测试结果，概述需关注的问题。', 'Review recent failures and test results, then summarize items that need attention.'],
] as const

const english = new Map<string, string>(pairs)
const chinese = new Map<string, string>(pairs.map(([zh, en]) => [en, zh]))

/** Apply only to the built-in template before it becomes an editable draft, or to a transient display copy. */
export function localizeWorkflowTemplate(graph: WorkflowGraph, en: boolean): WorkflowGraph {
  const title = Object.hasOwn(titles, graph.id) ? titles[graph.id] : undefined
  if (!title) return graph
  const terms = en ? english : chinese
  const localized = (text: string) => terms.get(text) ?? text
  function nodeText(node: WorkflowNode): WorkflowNode {
    return { ...node, label: localized(node.label), ...(node.goal === undefined ? {} : { goal: localized(node.goal) }),
      ...(node.condition?.kind === 'verdict' && node.condition.goal !== undefined ? {
        condition: { ...node.condition, goal: localized(node.condition.goal) },
      } : {}) }
  }
  return { ...graph, title: graph.title === title[0] || graph.title === title[1] ? title[en ? 1 : 0] : graph.title,
    nodes: graph.nodes.map(nodeText) }
}
