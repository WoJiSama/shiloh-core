import assert from 'node:assert/strict'
import test from 'node:test'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { executeAgentDiceScript: runScript, executeAgentDiceScriptSync: runScriptSync,
  executeDarwinAgentDiceScriptDiagnostic: executeAgentDiceScript, executeDarwinAgentDiceScriptDiagnosticSync: executeAgentDiceScriptSync,
  toAgentDiceScriptJson, captureAgentDiceScriptRunner, validateAgentDiceScriptRunner, AGENT_DICE_SCRIPT_LIMITS } = await load('modules/dice/infrastructure/agentDiceScriptProcess.js')
const at = 1_800_000_000_000
const input = changes => ({ source: 'var output = null;', operation: 'execute', kind: 'js', at, randomValues: [], expression: 'output', ...changes })
const privateError = 'DO-NOT-EXPOSE-SCRIPT-ERROR-087496'

test('the production entry point defaults to unavailable even on Darwin, with no implicit diagnostic fallback', async () => {
  await assert.rejects(runScript(input()), /骰子脚本隔离环境不可用/u)
  assert.throws(() => runScriptSync(input()), /骰子脚本隔离环境不可用/u)
  await assert.rejects(runScript(input(), { runner: executeAgentDiceScript }), /骰子脚本隔离环境不可用/u)
  assert.throws(() => runScriptSync(input(), { runner: executeAgentDiceScriptSync }), /骰子脚本隔离环境不可用/u)
})

function contractDouble(changes = {}) {
  return { definitionId: 'unit-test-contract-double', limits: { ...AGENT_DICE_SCRIPT_LIMITS },
    isolation: { execution: 'separate-process', filesystem: 'deny', network: 'deny', subprocess: 'deny', totalMemory: 'os-hard-total-process',
      evidence: 'Contract wiring fixture only; this double never executes supplied scripts and is not isolation evidence.' },
    execute: async () => ({ value: { called: 'async' }, consumedRandom: 0 }), executeSync: () => ({ value: { called: 'sync' }, consumedRandom: 0 }), ...changes }
}

test('host runner contract shape, immutable capture and closed JSON results are enforced independently of OS attestation', async () => {
  let calls = 0, getters = 0, traps = 0
  const original = contractDouble({ execute: async request => { calls++; assert.equal(Object.isFrozen(request), true); return { value: { called: 'captured' }, consumedRandom: 1 } } })
  const captured = captureAgentDiceScriptRunner(original)
  original.definitionId = 'changed'; original.limits.totalMemoryBytes = 1; original.isolation.evidence = 'changed'; original.execute = async () => { throw Error('changed') }
  assert.equal(captured.definitionId, 'unit-test-contract-double'); assert.equal(captured.limits.totalMemoryBytes, AGENT_DICE_SCRIPT_LIMITS.totalMemoryBytes)
  assert.equal(captured.isolation.evidence.startsWith('Contract wiring fixture'), true)
  assert.equal(Object.isFrozen(captured), true); assert.equal(Object.isFrozen(captured.limits), true); assert.equal(Object.isFrozen(captured.isolation), true)
  assert.deepEqual(await runScript(input({ randomValues: [0.25] }), { runner: captured }), { value: { called: 'captured' }, consumedRandom: 1 })
  assert.deepEqual(runScriptSync(input(), { runner: captured }), { value: { called: 'sync' }, consumedRandom: 0 })
  assert.equal(calls, 1)
  for (const invalid of [
    contractDouble({ definitionId: '' }), contractDouble({ execute: undefined }), contractDouble({ executeSync: undefined }),
    contractDouble({ limits: { ...AGENT_DICE_SCRIPT_LIMITS, totalMemoryBytes: AGENT_DICE_SCRIPT_LIMITS.totalMemoryBytes + 1 } }),
    contractDouble({ isolation: { ...captured.isolation, totalMemory: 'v8-old-space-only' } }),
    contractDouble({ isolation: { ...captured.isolation, evidence: '' } }),
    { ...contractDouble(), get isolation() { getters++; return captured.isolation } },
    new Proxy(contractDouble(), { ownKeys() { traps++; return [] } }),
  ]) {
    assert.throws(() => validateAgentDiceScriptRunner(invalid), /骰子脚本隔离环境不可用/u)
    await assert.rejects(runScript(input(), { runner: invalid }), /骰子脚本隔离环境不可用/u)
  }
  for (const result of [{ value: 1, consumedRandom: 1 }, { value: 1, consumedRandom: -1 }, { value: 1, consumedRandom: 0, extra: true },
    { get value() { getters++; return 1 }, consumedRandom: 0 }, new Proxy({ value: 1, consumedRandom: 0 }, { ownKeys() { traps++; return [] } })]) {
    const runner = contractDouble({ execute: async () => result, executeSync: () => result })
    await assert.rejects(runScript(input(), { runner }), /骰子脚本执行未确认/u)
    assert.throws(() => runScriptSync(input(), { runner }), /骰子脚本执行未确认/u)
  }
  const failed = contractDouble({ execute: async () => { throw Error(privateError) }, executeSync: () => { throw Error(privateError) } })
  await assert.rejects(runScript(input(), { runner: failed }), error => error.message === '骰子脚本执行未确认')
  assert.throws(() => runScriptSync(input(), { runner: failed }), error => error.message === '骰子脚本执行未确认')
  assert.equal(getters, 0); assert.equal(traps, 0)
})

test('host JSON conversion bounds shared expansion and never invokes caller getters, Proxy or toJSON hooks', () => {
  let getters = 0, traps = 0, serializations = 0
  const accessor = { get value() { getters++; return 1 } }, proxy = new Proxy({ value: 1 }, { ownKeys() { traps++; return ['value'] } })
  const hook = { toJSON() { serializations++; return {} } }
  let shared = { value: 1 }
  for (let depth = 0; depth < 28; depth++) shared = { left: shared, right: shared }
  for (const value of [accessor, proxy, hook, shared, { text: 'x'.repeat(1024 * 1024) }]) assert.throws(() => toAgentDiceScriptJson(value), /骰子脚本执行未确认/u)
  assert.equal(getters, 0); assert.equal(traps, 0); assert.equal(serializations, 0)
  const value = toAgentDiceScriptJson({ text: 'closed-json', nested: [1, true, null] })
  assert.deepEqual(value, { text: 'closed-json', nested: [1, true, null] })
  assert.equal(Object.isFrozen(value), true); assert.equal(Object.isFrozen(value.nested), true)
})

test('public script validation permits 128KiB sources while preserving the complete 1MiB input budget', async () => {
  let calls=0
  const runner=contractDouble({execute:async()=>{calls++;return {value:true,consumedRandom:0}}})
  assert.equal((await runScript(input({source:'x'.repeat(128*1024)}),{runner})).value,true)
  await assert.rejects(runScript(input({source:'x'.repeat(128*1024+1)}),{runner}))
  await assert.rejects(runScript(input({source:'x'.repeat(128*1024),input:{text:'x'.repeat(1024*1024)}}),{runner}))
  assert.equal(calls,1,'oversized requests are rejected before a runner is called')
})

test('an unverified platform fails closed rather than executing in an unprotected VM', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    for (const platform of ['linux', 'win32']) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
      await assert.rejects(executeAgentDiceScript(input()), /骰子脚本隔离环境不可用/u)
      assert.throws(() => executeAgentDiceScriptSync(input()), /骰子脚本隔离环境不可用/u)
    }
  } finally { Object.defineProperty(process, 'platform', descriptor) }
})
