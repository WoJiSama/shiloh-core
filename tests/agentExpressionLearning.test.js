import assert from 'node:assert/strict'
import test from 'node:test'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { createAgentExpressionLearning } = await load('modules/memory/infrastructure/agentExpressionLearning.js')

test('role feedback requires independent groups and authors and revocation invalidates a prepared prompt', async () => {
  const account = { platform: 'qq', namespace: 'global', id: '18001' }
  const binding = (group, personaId = 'original', receiving = account) => ({ source: 'configured', id: group, revision: 'one',
    agentId: 'role', personaId, connectionId: 'qq-main', target: { kind: 'group', id: group, account: receiving } })
  const first = binding('41001'), second = binding('41002'), outsider = binding('41003', 'different'),
    otherAccount = binding('41004', 'original', { ...account, id: '18002' })
  const states = new Map(), revoked = new Set(), bindings = [first, second, outsider, otherAccount]
  let at = Date.now()
  const style = createAgentExpressionLearning({
    store: { async get(key) { return states.get(key) ?? null }, async eval(_script, { keys: [key], arguments: [before, next] }) {
      if ((states.get(key) ?? '') !== before) return 0
      states.set(key, next)
      return 1
    } },
    now: () => at, allowed: () => true, roleSources: () => bindings, bindingCurrent: row => bindings.includes(row),
    async history() { return { messages: [], async isCurrent() { return true } } },
    async feedbackAllowed(_binding, row) { return !revoked.has(row.id) },
  })
  const guard = { signal: new AbortController().signal, isCurrent: () => true, ensureCurrent() {} }
  async function feedback(source, author, id) {
    at++
    assert.equal(await style.feedback(source, { messageId: id, occurredAt: at, sender: { ...account, id: author } }, '答复有些啰嗦', guard), true)
  }
  await feedback(first, '10001', 'a')
  await feedback(second, '10002', 'b')
  await feedback(outsider, '10003', 'c')
  await feedback(otherAccount, '10004', 'd')
  const insufficient = await style.summarizeRole(first, guard.isCurrent, true)
  assert.deepEqual(insufficient.directions, [])
  assert.deepEqual(insufficient.candidates.map(row => row.authors), [2])
  await feedback(second, '10005', 'e')
  await style.tick(bindings, guard.isCurrent)
  const prompt = await style.project(first, guard.isCurrent)
  assert.match(prompt.text, /角色通用语气.*优先简短直说/u)
  assert.doesNotMatch(prompt.text, /答复有些啰嗦|10005/u)
  assert.equal(await prompt.isCurrent(), true)
  revoked.add('e')
  assert.equal(await prompt.isCurrent(), false)
  assert.equal(await style.project(first, guard.isCurrent), undefined)
  assert.equal(await style.clear(first, guard, true), true)
  assert.deepEqual((await style.summarizeRole(first, guard.isCurrent, true)).candidates, [])
})
