import type { PackTool, ScenePack } from '../../packages/plugin-sdk/contracts/scenePack.js'

export const hubHealth: PackTool = {
  id: 'hub.health', version: '1.0.0', source: { kind: 'core', id: 'hub-observer' },
  definition: { view: 'execution|device', result: 'count' },
  risk: 'L0_READ', permissions: ['hub.statistics'],
}

/** Kept separate from hubHealth so a definition change cannot approve its own lock. */
export const inspectionPack: ScenePack = {
  manifest: { id: 'inspection', version: '1.0.0', apiVersion: 2 },
  'tools.lock': [{ id: 'hub.health', fingerprint: '8b1fdee0305517ca523cb90b247d52b7360874dfb0497a57c8ba591b288f833d' }],
  policy: { allow: ['hub.health'], deny: [], raiseRisk: {} },
  budgets: { maxSteps: 1, maxInputBytes: 128, maxOutputBytes: 256, timeoutMs: 3_000 },
  scenes: [{
    id: 'inspection.count',
    inputSchema: { type: 'object', required: ['view'], properties: { view: { type: 'string' } } },
    outputSchema: { type: 'object', required: ['metric', 'count'], properties: { metric: { type: 'string' }, count: { type: 'integer' } } },
    steps: [{ toolId: 'hub.health', input: 'request' }],
  }],
  ui: { title: '中台巡检', fields: [
    { key: 'view', component: 'select', label: '统计指标', required: true, options: ['execution', 'device'] },
  ] },
}
