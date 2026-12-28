import type { PackSchema, PackTool, ScenePack } from '../../packages/plugin-sdk/contracts/scenePack.js'

export const hubBatchHealth: PackTool = {
  id: 'hub.health.batch', version: '1.0.0', source: { kind: 'core', id: 'hub-batch-observer' },
  definition: { input: 'hub', graph: 'parallel execution+device counts; dependent summary', retry: 'confirmed failure only' },
  risk: 'L0_READ', permissions: ['hub.statistics'],
}

const statusSchema: PackSchema = { type: 'string' }
const countSchema: PackSchema = { type: 'integer' }
const inputSchema = { type: 'object', required: ['scope'], properties: { scope: { type: 'string' } } } as const

export const batchInspectionPack: ScenePack = {
  manifest: { id: 'batch-inspection', version: '1.0.0', apiVersion: 2 },
  'tools.lock': [
    { id: 'hub.health', fingerprint: '8b1fdee0305517ca523cb90b247d52b7360874dfb0497a57c8ba591b288f833d' },
    { id: 'hub.health.batch', fingerprint: '465f4dcebb1a739b118bbdca219834819bfde5659eea57866e5fab9dbd6b6bda' },
  ],
  policy: { allow: ['hub.health', 'hub.health.batch'], deny: [], raiseRisk: {} },
  budgets: { maxSteps: 5, maxInputBytes: 128, maxOutputBytes: 1024, timeoutMs: 3_000 },
  scenes: [{
    id: 'batch-inspection.overview',
    inputSchema,
    outputSchema: { type: 'object', required: ['status', 'nodes'], properties: {
      status: statusSchema,
      unknownExecutions: countSchema,
      onlineDevices: countSchema,
      nodes: { type: 'array', items: { type: 'object', required: ['id', 'status', 'attempt'], properties: {
        id: { type: 'string' }, status: statusSchema, attempt: countSchema,
      } } },
    } },
    steps: [{ toolId: hubBatchHealth.id, input: 'request' }],
  }],
  ui: { title: '批量中台巡检', fields: [
    { key: 'scope', component: 'select', label: '巡检范围', required: true, options: ['hub'] },
  ] },
  'SKILL.md': '# 批量中台巡检\n并行读取在线设备和待核实执行的数量。仅在两项检查都成功后汇总。保留成功分支，失败分支最多重试一次。结果待核实或证据冲突时，报告对应状态并等待核实。',
  prompts: [{ id: 'report', text: '报告在线设备数和待核实执行数。保留各分支的状态和尝试次数，区分确认失败、待核实和证据冲突。' }],
  evals: [{
    sceneId: 'batch-inspection.overview', input: { scope: 'hub' }, expected: {
      status: 'succeeded', unknownExecutions: 2, onlineDevices: 3,
      nodes: [
        { id: 'device', status: 'succeeded', attempt: 1 },
        { id: 'execution', status: 'succeeded', attempt: 1 },
        { id: 'summary', status: 'succeeded', attempt: 1 },
      ],
    },
  }, {
    sceneId: 'batch-inspection.overview', input: { scope: 'hub' }, expected: {
      status: 'failed',
      nodes: [
        { id: 'device', status: 'succeeded', attempt: 1 },
        { id: 'execution', status: 'failed', attempt: 2 },
        { id: 'summary', status: 'blocked', attempt: 0 },
      ],
    },
  }],
}
