import test from 'node:test'
import assert from 'node:assert/strict'
import { replyRenderingFixture } from './helpers/replyRenderingFixture.js'

test('punctuation splitting preserves CQ codes containing punctuation', () => {
  const { api, host } = replyRenderingFixture()
  const intro = '前言很长一段。'
  const cq = '[CQ:image,file=https://example.invalid/picture?width=123;mode=fit]'
  const outro = '尾声接在后面。'
  assert.deepEqual(api.splitLongMessageByPunctuation(host, intro + cq + outro, 10, 3), [intro, cq + outro])
})

test('tool replies remove history prefixes and format markdown links while retaining the full text', () => {
  const { api, host } = replyRenderingFixture()
  const clean = text => api.processToolSpecificMessage(host, text, 'fixtureTool')
  assert.equal(
    clean('[2026-06-23 19:00:43] 小明(qq号: 123456)[群身份: member]: 在群里说: 看一下[图片]\\n[资料](https://example.invalid/docs)\n她在群里说: 明天见'),
    '看一下\n资料\n- https://example.invalid/docs\n她在群里说: 明天见'
  )
  assert.equal(
    clean('[06-23 19:00:43] 多字昵称：我们继续\n[群身份: admin]：在群里说：完整回复\n說：第二行'),
    '我们继续\n完整回复\n第二行'
  )
  assert.equal(clean('![图片](https://example.invalid/image.png)'), '图片\n- https://example.invalid/image.png')
})
