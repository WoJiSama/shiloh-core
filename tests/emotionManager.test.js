import assert from 'node:assert/strict'
import test from 'node:test'
import { createEmotionManagerClass } from '../dist/backend/modules/memory/application/emotionManager.js'

function fixture() {
  const data = new Map()
  const EmotionManager = createEmotionManagerClass({
    store: { get: async key => data.get(key) ?? null, set: async (key, value) => data.set(key, value) },
    logger: { debug() {}, error: message => assert.fail(message) },
  })
  return new EmotionManager()
}

test('ordinary Chinese words do not trigger praise or scolding', () => {
  const manager = fixture()
  const messages = [
    '麻烦帮我查一下', '这样安排不烦', '吃什么菜', '介绍一下菜品', '我们去点菜', '今晚做菜',
    '一起吃菜吧', '想买青菜和白菜', '牛肉面', '牛奶和牛排', '这是真牛肉', '今天打棒球',
    '帮我买棒冰', '请强调这一点', '加强训练强度', '他有点傻笑', '给我找滚筒的尺寸',
    '让小球滚吧', '这两个丑闻有什么关系',
  ]
  for (const text of messages) {
    assert.equal(manager.analyzeMessage(text), 'conversation', text)
    assert.equal(manager.analyzeMessage(text, true), 'mentioned', text)
  }
  assert.equal(manager.analyzeMessage(''), null)
})

test('recognizes praise and insults in context and gives insults priority', () => {
  const manager = fixture()
  for (const text of ['谢谢你帮忙', '你真棒！', '太牛了', '你好强啊', '好厉害！']) {
    assert.equal(manager.analyzeMessage(text), 'praised', text)
  }
  for (const text of ['你真棒，滚吧', '你也太菜了', '你真烦', '笨蛋', '你真蠢啊', '你真傻', '你好丑', '给我滚！']) {
    assert.equal(manager.analyzeMessage(text, true), 'scolded', text)
  }
})

test('stored low mood or energy only affects casual tone and keeps the user request first', async () => {
  const manager = fixture()
  for (const { mood, energy, tone } of [
    { mood: 0.1, energy: 0.7, tone: /日常闲聊时语气可以平和/ },
    { mood: 0.3, energy: 0.7, tone: /日常闲聊时语气可以平和/ },
    { mood: 0.6, energy: 0.1, tone: /日常闲聊时表达可以简洁/ },
    { mood: 0.6, energy: 0.3, tone: /日常闲聊时表达可以简洁/ },
  ]) {
    await manager.saveEmotion('group', { mood, energy, lastUpdate: 0, recentEvents: [] }, 'bot')
    const prompt = await manager.getEmotionPromptForGroup('group', 'bot')
    assert.match(prompt, tone)
    assert.match(prompt, /有帮助、准确.*充分回应用户的实际请求/)
    assert.doesNotMatch(prompt, /敷衍|冷淡|尽快结束对话/)
  }
  assert.equal(await manager.getEmotionPromptForGroup('other-group', 'bot'), '')
})
