import test from 'node:test'
import assert from 'node:assert/strict'

test('编译后的仿真运行时可查询空档案并停止', async () => {
  const { createSimulationRuntime } = await import('../dist/backend/modules/simulation/infrastructure/simulationRuntime.js')
  const kv = new Map()
  const runtime = createSimulationRuntime({
    redis: { async get(k){ return kv.has(k) ? kv.get(k) : null }, async set(k,v){ kv.set(k,v); return 'OK' }, async del(){ return 0 } },
    logger: { info(){}, warn(){}, error(){} },
    getSection: () => ({ enabled: true, allGroups: false, groups: ['10086'] }),
    getExecutionConfig: () => ({}), getSelf: () => ({ id: '3094088525', name: '希洛' }),
    YTapi: async () => { throw new Error('不应触达') }, sendGroupMessage: async () => ({ ok: true }),
    getPersona: () => ({ persona: {}, systemContent: '' }),
    now: () => 1770000000000, random: () => 0.5,
  })
  try {
    assert.deepEqual(await runtime.listPersonProfiles(), [])
  } finally {
    runtime.stop()
    await runtime.drain()
  }
})
