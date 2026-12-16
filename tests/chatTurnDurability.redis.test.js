import test from "node:test"
import assert from "node:assert/strict"
import { createAgentRedisFixture, redisAvailable } from "./helpers/agentRedis.js"
import { event } from "./helpers/chatTurnDurabilityFixture.js"
import { buildChatTurnKey, createChatTurnDurability } from "./helpers/runtime/chatTurnDurability.js"

test("real Redis recovery processes every key in a scan page and keeps older keys readable", { skip: !redisAvailable }, async t => {
  const { reader } = await createAgentRedisFixture(t, "chat-turn-test")
  const previous = globalThis.redis
  t.after(() => { if (previous === undefined) delete globalThis.redis; else globalThis.redis = previous })
  globalThis.redis = reader
  const durability = createChatTurnDurability({ logger: { info() {}, warn() {}, error() {} } })
  const events = [
    event({ self_id: 81234, message_id: 901, _agentBindingToken: "qq-original-binding" }),
    event({ self_id: 81234, message_id: 902, _agentBindingToken: "qq-original-binding" }),
    event({ message_id: 903 }),
  ]
  for (const input of events) assert.equal(await durability.beginTurn(input), true)
  assert.equal((await durability.claimReply(events[1])).claimed, true)
  const actualKeys = events.map(input => `ytbot:chat_turn:${buildChatTurnKey(input)}`)
  const pages = []
  for await (const page of reader.scanIterator({ MATCH: "ytbot:chat_turn:*" })) pages.push(page)
  assert.ok(pages.some(page => Array.isArray(page) && page.length > 1), "the actual client must exercise multi-key SCAN pages")
  assert.equal(await durability.pendingTurnCount(), 3)
  const recovered = []
  const counts = await durability.recoverPending({ redispatch: async envelope => recovered.push(envelope) })
  assert.deepEqual(counts, { redispatched: 2, stale: 0, replied: 1, invalid: 0 })
  assert.deepEqual(recovered.map(envelope => [envelope.message_id, envelope.agentBindingToken]).sort(), [
    [901, "qq-original-binding"], [903, undefined],
  ])
  assert.deepEqual(await reader.mGet(actualKeys), [null, null, null])
  assert.equal(await durability.pendingTurnCount(), 0)
})
