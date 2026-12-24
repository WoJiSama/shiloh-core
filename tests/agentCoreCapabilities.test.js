import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgentCoreCapabilities } from '../dist/backend/modules/tools/infrastructure/agentCoreCapabilities.js'

const seed = { id: 'shiloh', name: '希洛', identity: '对自己的工程感兴趣。' }
const start = Date.UTC(2026, 10, 22, 8)
const proof = { messageId: '870010001', authorId: '984220099', at: start }
const source = { key: 'fixture-source', revision: 'v1', message: proof }
const turn = (origin, isCurrent = () => true) => ({
  agentId: seed.id, ...(origin ? { origin } : {}), signal: new AbortController().signal, isCurrent,
})

test('a capability added once is discovered and guarded on every Core scope', async () => {
  const capabilities = createAgentCoreCapabilities(() => true)
  const input = { type: 'object', properties: {}, required: [], additionalProperties: false }
  let live = true
  capabilities.register([{
    name: 'sample.action', description: '样例工作', parameters: input, mutates: true,
    available: () => live, async execute() { return { status: 'succeeded', content: 'done' } },
  }])
  for (const scope of [turn(), turn(source), turn({ ...source, key: 'fixture-friend' })]) {
    assert.deepEqual(capabilities.list(scope).map(item => item.name), ['sample.action'])
    assert.equal((await capabilities.call('sample.action', {}, scope)).status, 'succeeded')
  }
  const tool = capabilities.tool(turn(source))
  live = false
  assert.equal((await tool.execute({ action: 'call', name: 'sample.action' }, turn(source))).status, 'failed')
})
