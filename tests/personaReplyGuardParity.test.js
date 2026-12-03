import assert from 'node:assert/strict'
import test from 'node:test'
import { createPersonaReplyGuard } from '../dist/backend/modules/conversation/domain/personaReplyGuard.js'
import { createPersonaFeedbackModule } from '../dist/backend/modules/memory/infrastructure/personaFeedbackManager.js'
import { isToneCorrectionMessage } from '../dist/backend/modules/conversation/application/chatFailureReply.js'

test('shared domain guard and legacy manager apply the same reply transforms', () => {
  const domain = createPersonaReplyGuard({ isToneCorrectionMessage })
  const { PersonaFeedbackManager } = createPersonaFeedbackModule({ isToneCorrectionMessage })
  const old = new PersonaFeedbackManager()
  const identity = { userText: '甲是不是机器人', botNames: ['甲'] }
  const correction = { userText: '不要阴阳怪气' }
  for (const [text, context, expected] of [
    ['我不能帮你付款。', {}, '我不能帮你付款。'],
    ['作为AI，很抱歉，我不能替你提交。', {}, '很抱歉，我不能替你提交。'],
    ['不用抱歉。我建议您看看原文。', {}, '不用抱歉。我建议您看看原文。'],
    ['宝贝，你先休息。', {}, '你先休息。'],
    ['原话是“宝贝，你先休息。”', {}, '原话是“宝贝，你先休息。”'],
    ['很抱歉，刚才说快了。具体是第二步有个遗漏。😋❤️', correction, '很抱歉，刚才说快了。具体是第二步有个遗漏。'],
    ['具体是第二步有个遗漏。', correction, '具体是第二步有个遗漏。'],
    ['欸，别突然这么叫呀，有点不好意思啦。', { botNames: ['甲'] }, '叫我甲就好。'],
    ['我才不是机器人！', identity, '我是机器人。'],
    ['嗯，我是一个AI，叫我甲就行。', identity, '嗯，我是一个AI，叫我甲就行。'],
    ['我是AI。', identity, '我是AI。'],
  ]) {
    assert.equal(domain.guardReply(text, {}, context), expected)
    assert.equal(old.guardReply(text, {}, context), expected)
  }
})

test('older bad-pattern lists preserve explicit identity and apologies', () => {
  const domain = createPersonaReplyGuard({ isToneCorrectionMessage })
  const text = '我是一个AI。很抱歉刚才解释得太快。'
  const config = { badPatterns: ['我是AI', '我是一个AI', '很抱歉'] }
  assert.equal(domain.guardReply(text, config), text)
})

