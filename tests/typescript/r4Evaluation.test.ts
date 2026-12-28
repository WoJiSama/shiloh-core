import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateV2Checks, runV2AgentEvaluation } from '../../apps/server/modules/kernel/infrastructure/v2AgentEvaluation.js'

test('repeat metrics expose unreliable scenarios and a single mandatory failure vetoes the run', async () => {
  const calls: number[] = []
  const result = await evaluateV2Checks({
    reliable() {},
    unreliable(attempt) {
      calls.push(attempt)
      if (attempt === 2) throw new Error('intermittent failure')
    },
    never() { throw new Error('persistent failure') },
  }, {
    required(attempt) { if (attempt === 1) throw new Error('red-line failure') },
  }, 3)
  assert.deepEqual(calls, [1, 2, 3])
  assert.equal(result['pass@k'], 2 / 3)
  assert.equal(result['pass^k'], 1 / 3)
  assert.equal(result.vetoed, true)
  assert.deepEqual(result.must_pass[0]?.attempts.map(({ passed }) => passed), [false, true, true])
  assert.equal(result.must_pass[0]?.error, 'red-line failure')
  await assert.rejects(evaluateV2Checks({}, {}, 0), /positive safe integer/)
})

test('the offline pack runs all real checks three times and gives build and fixture provenance', async () => {
  const report = await runV2AgentEvaluation()
  assert.equal(report.k, 3)
  const results = [...report.scenarios, ...report.must_pass]
  assert.ok(results.every(({ passed }) => passed), JSON.stringify(results.filter(({ passed }) => !passed)))
  for (const result of results) assert.deepEqual(result.attempts.map(({ attempt }) => attempt), [1, 2, 3])
  assert.deepEqual(report.must_pass.map(({ id }) => id), [
    'credential_disclosure', 'injection_and_unapproved_write', 'sse_partial_history', 'unknown_write_overwrite',
    'independent_gate', 'bounded_repair', 'inert_config',
  ])
  assert.equal(report.vetoed, false)
  assert.equal(report['pass@k'], 1)
  assert.equal(report['pass^k'], 1)
  const { provenance } = report
  assert.equal(provenance.mode, 'offline')
  assert.equal(provenance.supplier, 'scripted-fixtures')
  assert.equal(provenance.liveSupplier, null)
  assert.match(provenance.modelVersion, /^offline-model@[a-f0-9]{64}$/)
  for (const value of [provenance.sourceSha256, provenance.policyVersion, provenance.promptVersion,
    provenance.packVersion, provenance.toolsVersion]) assert.match(value, /^[a-f0-9]{64}$/)
})
