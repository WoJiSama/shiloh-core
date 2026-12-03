import test from 'node:test'
import assert from 'node:assert/strict'
import { ForgetGroupKnowledgeTool } from '../dist/backend/modules/knowledge/infrastructure/ForgetGroupKnowledgeTool.js'
import { extractGroupKnowledgeForgetTarget, isExplicitGroupKnowledgeForgetRequest } from '../dist/backend/modules/knowledge/domain/groupKnowledgeForgetPolicy.js'

test('extracts a natural group-knowledge forget request without accepting ordinary forgetfulness', () => {
  assert.equal(isExplicitGroupKnowledgeForgetRequest('希洛，忘掉我的旧群梗'), true)
  assert.equal(extractGroupKnowledgeForgetTarget('希洛，忘掉我的旧群梗'), '我的旧群梗')
  assert.equal(extractGroupKnowledgeForgetTarget('把我之前教你的地图删掉'), '地图')
  assert.equal(isExplicitGroupKnowledgeForgetRequest('我忘记带钥匙了'), false)
})

test('forgets through MemoryManager only for an explicit current-group request', async () => {
  const calls = []
  const tool = new ForgetGroupKnowledgeTool()
  const event = {
    group_id: 'g', user_id: '9', msg: '希洛，忘掉我的旧群梗',
    memoryManager: {
      async forgetGroupKnowledge(input) {
        calls.push(input)
        return { deleted: true, entry: { kind: 'member_definition', subject: '旧群梗', targets: [{ displayName: '小明' }] } }
      }
    }
  }
  assert.match(await tool.execute({ memory: '我的旧群梗' }, event), /已经忘掉.*旧群梗.*小明/)
  assert.deepEqual(calls, [{ groupId: 'g', requesterQQ: '9', requesterIsGroupManager: false, query: '我的旧群梗' }])
})

test('does not call deletion for a non-destructive sentence', async () => {
  let called = false
  const tool = new ForgetGroupKnowledgeTool()
  const result = await tool.execute({ memory: '旧群梗' }, {
    group_id: 'g', user_id: '9', msg: '我忘记旧群梗是什么意思了',
    memoryManager: { async forgetGroupKnowledge() { called = true } }
  })
  assert.match(result, /没有明确要求删除/)
  assert.equal(called, false)
})
