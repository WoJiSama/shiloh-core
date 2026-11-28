import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeMessageTextItems } from '../dist/backend/modules/simulation/infrastructure/simulationToolInput.js'

test('message lists accept nested arrays and text segments without dropping a boundary', () => {
  const input = ['a', ['b', 'c']]
  assert.deepEqual(normalizeMessageTextItems(input), ['a', 'b', 'c'])
  assert.deepEqual(input, ['a', ['b', 'c']])
  assert.deepEqual(normalizeMessageTextItems([['a'], ['b', ['c']]]), ['a', 'b', 'c'])
  assert.deepEqual(normalizeMessageTextItems([{ text: 'a' }, { type: 'text', text: 'b' }, { type: 'text', data: { text: 'c' } }]), ['a', 'b', 'c'])
  assert.deepEqual(normalizeMessageTextItems('single'), ['single'])
  assert.deepEqual(normalizeMessageTextItems('"你好"'), ['你好'])
  assert.deepEqual(normalizeMessageTextItems('["a","b"]'), ['a', 'b'])
})

test('items that are not plain text stay in place for schema validation to reject', () => {
  for (const item of [{ type: 'at', qq: '123' }, { type: 'text', text: 7 }, { type: 'text', text: 'a', extra: true }, 42, null]) {
    const input = ['a', item]
    assert.deepEqual(normalizeMessageTextItems(input), input)
  }
  assert.deepEqual(normalizeMessageTextItems([[[[['deep']]]]]), [['deep']])
  assert.equal(normalizeMessageTextItems(7), 7)
  assert.equal(normalizeMessageTextItems(null), null)
})

test('an unchanged list keeps its identity', () => {
  const list = ['a', 'b']
  assert.equal(normalizeMessageTextItems(list), list)
})
