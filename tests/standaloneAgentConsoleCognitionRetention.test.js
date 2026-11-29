import assert from 'node:assert/strict'
import test from 'node:test'
import { parseDocument } from 'yaml'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { standalonePolicyView, updateStandalonePolicy } = await load('bootstrap/standaloneAgentConsolePolicies.js')
const field = 'cognition.retentionDays'

test('the console offers a bounded cognition retention and creates the required switch alongside it', () => {
  const empty = parseDocument('{}')
  const setting = standalonePolicyView(empty, 'memory').fields.find(item => item.field === field)
  assert.deepEqual([setting.component, setting.value, setting.componentProps], ['InputNumber', 7, { min: 1, max: 30, step: 1 }])
  assert.equal(updateStandalonePolicy(empty, 'memory', { [field]: 14 }), 1)
  // The section is valid only with its explicit switch, so a lone retention edit writes both.
  assert.deepEqual(empty.toJS(), { cognition: { enabled: false, retentionDays: 14 } })
  const enabled = parseDocument('cognition:\n  enabled: true\nhistory:\n  enabled: true\n')
  assert.equal(updateStandalonePolicy(enabled, 'memory', { [field]: 14 }), 1)
  assert.deepEqual(enabled.toJS(), { cognition: { enabled: true, retentionDays: 14 }, history: { enabled: true } })
  assert.equal(standalonePolicyView(enabled, 'memory').fields.find(item => item.field === field).value, 14)
  assert.equal(updateStandalonePolicy(enabled, 'memory', { [field]: 14 }), 0)
  for (const value of [0, 31, 1.5, '7', null]) {
    assert.throws(() => updateStandalonePolicy(enabled, 'memory', { [field]: value }), error => error.code === 'invalid_request')
  }
  assert.deepEqual(enabled.toJS(), { cognition: { enabled: true, retentionDays: 14 }, history: { enabled: true } })
})
