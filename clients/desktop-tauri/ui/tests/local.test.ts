import { describe, expect, it } from 'vitest'
import { addToShelf, maxShelfItems, parseSkin, runTool, screenshotUrl, type ShelfEntry } from '../src/local'

describe('skin boundaries', () => {
  const valid = { version: 1, name: '小岛', accent: 'pine', figure: 'pet' }

  it('accepts a bounded declarative skin', () => {
    expect(parseSkin(JSON.stringify(valid))).toEqual(valid)
  })

  it.each([
    { name: '<script>' }, { accent: 'url(https://example.com/skin.css)' },
    { figure: '{{ expression }}' }, { texture: 'data:image/png,abc' }, { version: 2 },
    { name: 'A'.repeat(25) }, { name: 'A\u202e' },
  ])('rejects invalid, executable or externally loaded fields: %j', change => {
    expect(() => parseSkin(JSON.stringify({ ...valid, ...change }))).toThrow()
  })

  it('rejects oversized data, prototype keys and alternate formats', () => {
    expect(() => parseSkin(' '.repeat(1024) + JSON.stringify(valid))).toThrow()
    expect(() => parseSkin('{"version":1,"name":"Test","accent":"pine","__proto__":{"figure":"pet"}}')).toThrow()
    expect(() => parseSkin('PK\u0003\u0004')).toThrow()
  })
})

describe('local clipboard', () => {
  const entry: ShelfEntry = { text: '原文本', originId: 'one', sourceApp: '编辑器', time: 100 }
  it('preserves source, ordering and origin IDs while ignoring origin echoes', () => {
    const shelf = addToShelf([], entry)
    expect(shelf).toEqual([entry])
    expect(addToShelf(shelf, { ...entry, text: 'repeated event' })).toBe(shelf)
    expect(addToShelf(shelf, { ...entry, originId: 'two' }).map(item => item.originId)).toEqual(['two'])
  })

  it('caps stored items and rejects oversized clipboard entries', () => {
    const shelf = Array.from({ length: maxShelfItems + 4 }, (_, index) => ({ ...entry, text: String(index), originId: String(index) }))
      .reduce<ShelfEntry[]>(addToShelf, [])
    expect(shelf.length).toBe(maxShelfItems)
    expect(addToShelf(shelf, { ...entry, text: 'x'.repeat(8193) })).toBe(shelf)
  })
})

describe('offline tools', () => {
  it('formats and validates JSON', () => {
    expect(runTool('json-format', '{"text":"拾光"}')).toBe('{\n  "text": "拾光"\n}')
    expect(runTool('json-validate', 'false')).toBe('JSON 格式有效。')
    expect(() => runTool('json-validate', '{"text":}')).toThrow()
  })

  it('round trips Unicode through Base64 and URL encoding', () => {
    const text = '拾光 ✦ ☕'
    expect(runTool('base64-decode', runTool('base64-encode', text))).toBe(text)
    expect(runTool('url-decode', runTool('url-encode', text))).toBe(text)
  })

  it('rejects invalid and oversized data', () => {
    expect(() => runTool('base64-decode', '%%%')).toThrow()
    expect(() => runTool('url-decode', '%xx')).toThrow()
    expect(() => runTool('base64-encode', 'a'.repeat(65536))).toThrow()
    expect(() => runTool('base64-encode', 'a'.repeat(65537))).toThrow()
  })
})

it('limits screenshot URLs to bounded PNG data', () => {
  expect(screenshotUrl('iVBORw0KGgoAAA=')).toBe('data:image/png;base64,iVBORw0KGgoAAA=')
  expect(() => screenshotUrl('https://example.com/image.png')).toThrow()
  expect(() => screenshotUrl('iVBORw0KGgo' + 'A'.repeat(12_000_000))).toThrow()
})
