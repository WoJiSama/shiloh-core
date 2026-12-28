import assert from 'node:assert/strict'
import test from 'node:test'

import {
  EXTENDED_MOOD_TAGS,
  MOOD_TAG_PROMPT_HINT,
  createStreamingMoodTagFilter,
  extractMoodTags,
  isExtendedMoodTag,
  mapMoodTagToAxesDelta,
} from '../../packages/plugin-sdk/modules/persona/domain/moodTagParser.js'

test('EXTENDED_MOOD_TAGS and isExtendedMoodTag recognize all valid tags case-insensitively', () => {
  assert.deepEqual(EXTENDED_MOOD_TAGS, [
    'idle',
    'happy',
    'amused',
    'curious',
    'cozy',
    'sleepy',
    'focused',
    'thinking',
    'alert',
  ])
  for (const tag of EXTENDED_MOOD_TAGS) {
    assert.equal(isExtendedMoodTag(tag), true)
    assert.equal(isExtendedMoodTag(` ${tag.toUpperCase()} `), true)
  }
  assert.equal(isExtendedMoodTag('excited'), false)
  assert.equal(isExtendedMoodTag(''), false)
  assert.equal(isExtendedMoodTag('happy!'), false)
})

test('extractMoodTags strips trailing and inline mood tags with clean whitespace handling', () => {
  assert.deepEqual(extractMoodTags('好呀 [[mood:happy]]'), {
    cleanText: '好呀',
    mood: 'happy',
    strippedCount: 1,
  })
  assert.deepEqual(extractMoodTags('哈哈，这梗我懂\n[[mood:amused]]'), {
    cleanText: '哈哈，这梗我懂',
    mood: 'amused',
    strippedCount: 1,
  })
  assert.deepEqual(extractMoodTags('第一段\n\n第二段\n\n[[ mood: CURIOUS ]]\n'), {
    cleanText: '第一段\n\n第二段',
    mood: 'curious',
    strippedCount: 1,
  })
  assert.deepEqual(extractMoodTags('第一行\n[[mood:cozy]]\n第二行'), {
    cleanText: '第一行\n第二行',
    mood: 'cozy',
    strippedCount: 1,
  })
  assert.deepEqual(extractMoodTags('你好 [[mood:happy]] 世界'), {
    cleanText: '你好 世界',
    mood: 'happy',
    strippedCount: 1,
  })
  assert.deepEqual(extractMoodTags('你好 [[mood:happy]]，晚安'), {
    cleanText: '你好，晚安',
    mood: 'happy',
    strippedCount: 1,
  })
  assert.deepEqual(extractMoodTags('[[mood:sleepy]]'), {
    cleanText: '',
    mood: 'sleepy',
    strippedCount: 1,
  })
})

test('extractMoodTags preserves intentional internal newlines and untouched text when no tags exist', () => {
  const plain = '第一行\n\n第二行\n'
  const res = extractMoodTags(plain)
  assert.equal(res.cleanText, plain)
  assert.equal(res.strippedCount, 0)
  assert.equal('mood' in res, false)

  const withTrailingTag = '第一行\n\n\n第二行 [[mood:focused]]'
  assert.deepEqual(extractMoodTags(withTrailingTag), {
    cleanText: '第一行\n\n\n第二行',
    mood: 'focused',
    strippedCount: 1,
  })
})

test('extractMoodTags uses the last valid tag when multiple tags appear', () => {
  assert.deepEqual(extractMoodTags('先是好奇 [[mood:curious]]，后来觉得挺好笑 [[mood:amused]]'), {
    cleanText: '先是好奇，后来觉得挺好笑',
    mood: 'amused',
    strippedCount: 2,
  })
  assert.deepEqual(extractMoodTags('你好 [[mood:happy]] [[mood:cozy]]'), {
    cleanText: '你好',
    mood: 'cozy',
    strippedCount: 2,
  })
})

test('extractMoodTags strips unknown mood pseudo-tags without leaking them and leaves normal brackets intact', () => {
  const unknownOnly = extractMoodTags('好的 [[mood:unknownword]]')
  assert.equal(unknownOnly.cleanText, '好的')
  assert.equal(unknownOnly.strippedCount, 1)
  assert.equal('mood' in unknownOnly, false)

  const validThenUnknown = extractMoodTags('挺有意思 [[mood:curious]] [[mood:made_up-tag]]')
  assert.deepEqual(validThenUnknown, {
    cleanText: '挺有意思',
    mood: 'curious',
    strippedCount: 2,
  })

  const normalBrackets = '参考 [引用] 与 [[wiki]] 以及 [[not-a-mood]] 和 [[mood:]] 和 [[mood:two words]]'
  assert.deepEqual(extractMoodTags(normalBrackets), {
    cleanText: normalBrackets,
    strippedCount: 0,
  })

  const tooLong = '[[mood:abcdefghijklmnopqrstuvwxyz]]'
  assert.deepEqual(extractMoodTags(tooLong), {
    cleanText: tooLong,
    strippedCount: 0,
  })
})

test('extractMoodTags preserves literal mood tags inside fenced and inline code blocks', () => {
  const inline = '示例写法是 `[[mood:happy]]`，不会触发'
  assert.deepEqual(extractMoodTags(inline), {
    cleanText: inline,
    strippedCount: 0,
  })

  const doubleBacktick = '双反引号 `` `[[mood:happy]]` `` 保留原样'
  assert.deepEqual(extractMoodTags(doubleBacktick), {
    cleanText: doubleBacktick,
    strippedCount: 0,
  })

  const fencedBacktick = '看代码：\n```txt\n[[mood:happy]]\n```\n好耶 [[mood:amused]]'
  assert.deepEqual(extractMoodTags(fencedBacktick), {
    cleanText: '看代码：\n```txt\n[[mood:happy]]\n```\n好耶',
    mood: 'amused',
    strippedCount: 1,
  })

  const fencedTilde = '~~~markdown\n[[mood:alert]]\n~~~'
  assert.deepEqual(extractMoodTags(fencedTilde), {
    cleanText: fencedTilde,
    strippedCount: 0,
  })

  const unmatchedTick = '这里有个未闭合的 ` 符号 [[mood:happy]]'
  assert.deepEqual(extractMoodTags(unmatchedTick), {
    cleanText: '这里有个未闭合的 ` 符号',
    mood: 'happy',
    strippedCount: 1,
  })
})

test('createStreamingMoodTagFilter never leaks partial tags across every possible split index', () => {
  const tag = '[[mood:amused]]'
  const prefix = '哈哈 '
  const suffix = ' 晚安'
  const full = prefix + tag + suffix

  for (let split = 0; split <= tag.length; split += 1) {
    const filter = createStreamingMoodTagFilter()
    const chunk1 = prefix + tag.slice(0, split)
    const chunk2 = tag.slice(split) + suffix

    const out1 = filter.push(chunk1)
    assert.equal(out1.includes('['), false, `split=${split} leaked '[' in chunk1: ${JSON.stringify(out1)}`)
    const out2 = filter.push(chunk2)
    const flushed = filter.flush()

    assert.equal(out1 + out2 + flushed.text, prefix + suffix, `split=${split} mismatch`)
    assert.equal(flushed.mood, 'amused', `split=${split} missing mood`)
  }

  // Character-by-character streaming
  const charFilter = createStreamingMoodTagFilter()
  let combined = ''
  for (const ch of full) {
    const piece = charFilter.push(ch)
    assert.equal(piece.includes('['), false, `char stream leaked '[': ${JSON.stringify(piece)}`)
    combined += piece
  }
  const final = charFilter.flush()
  assert.equal(combined + final.text, prefix + suffix)
  assert.equal(final.mood, 'amused')
})

test('createStreamingMoodTagFilter emits normal brackets immediately and handles adjacent brackets', () => {
  const filter = createStreamingMoodTagFilter()
  assert.equal(filter.push('参考 [引用]'), '参考 [引用]')
  assert.equal(filter.push(' 和 [[wiki]]'), ' 和 [[wiki]]')
  assert.equal(filter.push(' 以及 [[not-a-mood]]'), ' 以及 [[not-a-mood]]')
  const flushed = filter.flush()
  assert.equal(flushed.text, '')
  assert.equal('mood' in flushed, false)

  // Nested/adjacent opening bracket immediately preceding a real tag
  const nestedFilter = createStreamingMoodTagFilter()
  const out = nestedFilter.push('前导 [[[mood:curious]]')
  const end = nestedFilter.flush()
  assert.equal(out + end.text, '前导 [')
  assert.equal(end.mood, 'curious')
})

test('createStreamingMoodTagFilter handles multiple tags, unknown tags, and incomplete tags at EOF', () => {
  const multi = createStreamingMoodTagFilter()
  const out = multi.push('A [[mood:happy]] B [[mood:cozy]] C [[mood:unknownword]]')
  const flushed = multi.flush()
  assert.equal(out + flushed.text, 'A  B  C ')
  assert.equal(flushed.mood, 'cozy')

  const eofPartial = createStreamingMoodTagFilter()
  assert.equal(eofPartial.push('结尾 [[mo'), '结尾 ')
  const eofFlush = eofPartial.flush()
  assert.equal(eofFlush.text, '[[mo')
  assert.equal('mood' in eofFlush, false)
})

test('createStreamingMoodTagFilter preserves mood tags inside fenced and inline code blocks across chunks', () => {
  const fenced = createStreamingMoodTagFilter()
  let fencedOut = ''
  fencedOut += fenced.push('示例：\n``')
  fencedOut += fenced.push('`txt\n[[mood:hap')
  fencedOut += fenced.push('py]]\n``')
  fencedOut += fenced.push('`\n好耶 [[mood:am')
  fencedOut += fenced.push('used]]')
  const fencedEnd = fenced.flush()

  assert.equal(fencedOut + fencedEnd.text, '示例：\n```txt\n[[mood:happy]]\n```\n好耶 ')
  assert.equal(fencedEnd.mood, 'amused')

  const tilde = createStreamingMoodTagFilter()
  let tildeOut = ''
  tildeOut += tilde.push('~~~\n[[mood:alert]]\n')
  tildeOut += tilde.push('~~~')
  const tildeEnd = tilde.flush()
  assert.equal(tildeOut + tildeEnd.text, '~~~\n[[mood:alert]]\n~~~')
  assert.equal('mood' in tildeEnd, false)

  const inline = createStreamingMoodTagFilter()
  let inlineOut = ''
  inlineOut += inline.push('写法 `[[mo')
  inlineOut += inline.push('od:happy]]` 不会触发 [[mood:curious]]')
  const inlineEnd = inline.flush()
  assert.equal(inlineOut + inlineEnd.text, '写法 `[[mood:happy]]` 不会触发 ')
  assert.equal(inlineEnd.mood, 'curious')

  // Multi-paragraph backtick fenced block containing a blank line before a literal tag
  const multiParaFence = createStreamingMoodTagFilter()
  let mpOut = ''
  mpOut += multiParaFence.push('```txt\n第一段\n\n')
  mpOut += multiParaFence.push('[[mood:happy]]\n```\n外面 ')
  mpOut += multiParaFence.push('[[mood:cozy]]')
  const mpEnd = multiParaFence.flush()
  assert.equal(mpOut + mpEnd.text, '```txt\n第一段\n\n[[mood:happy]]\n```\n外面 ')
  assert.equal(mpEnd.mood, 'cozy')

  // Single-line triple-backtick inline code must not open a fenced block
  const tripleInline = createStreamingMoodTagFilter()
  const tiOut = tripleInline.push('```[[mood:happy]]```\n后续 [[mood:focused]]')
  const tiEnd = tripleInline.flush()
  assert.equal(tiOut + tiEnd.text, '```[[mood:happy]]```\n后续 ')
  assert.equal(tiEnd.mood, 'focused')
})

test('createStreamingMoodTagFilter keeps unclosed backtick in previous paragraph from masking later tag', () => {
  const filter = createStreamingMoodTagFilter()
  const out = filter.push('这里少了个 ` 反引号\n\n下一段正常 [[mood:happy]]')
  const end = filter.flush()
  assert.equal(out + end.text, '这里少了个 ` 反引号\n\n下一段正常 ')
  assert.equal(end.mood, 'happy')
})

test('createStreamingMoodTagFilter caps holdback at <= 40 characters for overlong candidates', () => {
  const filter = createStreamingMoodTagFilter()
  const overlong = '[[mood:' + 'a'.repeat(50)
  const emitted = filter.push(overlong)
  assert.ok(overlong.length - emitted.length <= 40, `holdback exceeded 40 chars: ${overlong.length - emitted.length}`)
  const end = filter.flush()
  assert.equal(emitted + end.text, overlong)
  assert.equal('mood' in end, false)
})

test('mapMoodTagToAxesDelta returns gentle fresh deltas matching mood axes', () => {
  assert.deepEqual(mapMoodTagToAxesDelta('happy'), { joy: 0.25 })
  assert.deepEqual(mapMoodTagToAxesDelta('amused'), { joy: 0.22 })
  assert.deepEqual(mapMoodTagToAxesDelta('cozy'), { joy: 0.12 })
  assert.deepEqual(mapMoodTagToAxesDelta('curious'), { joy: 0.1 })
  assert.deepEqual(mapMoodTagToAxesDelta('alert'), { fear: 0.15 })
  assert.deepEqual(mapMoodTagToAxesDelta('sleepy'), {})
  assert.deepEqual(mapMoodTagToAxesDelta('focused'), {})
  assert.deepEqual(mapMoodTagToAxesDelta('thinking'), {})
  assert.deepEqual(mapMoodTagToAxesDelta('idle'), {})

  const copy = mapMoodTagToAxesDelta('happy')
  copy.joy = 99
  assert.deepEqual(mapMoodTagToAxesDelta('happy'), { joy: 0.25 })
})

test('MOOD_TAG_PROMPT_HINT is a concise single-line Chinese instruction', () => {
  assert.equal(MOOD_TAG_PROMPT_HINT.includes('\n'), false)
  assert.match(MOOD_TAG_PROMPT_HINT, /\[\[mood:amused\|happy\|curious\|cozy\|sleepy\|focused\|idle\]\]/)
  assert.match(MOOD_TAG_PROMPT_HINT, /隐藏/)
  assert.match(MOOD_TAG_PROMPT_HINT, /代码块/)
})
