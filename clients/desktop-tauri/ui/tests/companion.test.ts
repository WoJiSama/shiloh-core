// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { bubbleReason, clampPetOpacity, clampPetSize, parseProgressSummary, parseWorkflowList, readSelectedSkinAccent, relativeRegion, type PetSignal } from '../src/companion'
import { inspectImage, validateSkin } from '../src/companionSkin'

const png = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU2sAAAAASUVORK5CYII=', 'base64',
))
const gif = Uint8Array.from(Buffer.from('R0lGODlhAQABAIABAP///wAAACwAAAAAAQABAAACAkQBADs=', 'base64'))
const signal: PetSignal = { state: 'alert', reason: 'approval', revision: 1 }

describe('companion', () => {
  it('shows only approval, loop, and priority bubbles', () => {
    expect(bubbleReason()).toBeUndefined()
    expect(bubbleReason({ ...signal, reason: 'quiet' })).toBeUndefined()
    expect(bubbleReason({ ...signal, state: 'working' })).toBeUndefined()
    expect(bubbleReason({ ...signal, state: 'success' })).toBeUndefined()
    expect(bubbleReason(signal)).toBe('approval')
    expect(bubbleReason({ ...signal, reason: 'loop' })).toBe('loop')
    expect(bubbleReason({ ...signal, reason: 'priority' })).toBe('priority')
  })

  it('normalizes a reversed or clipped screenshot selection independently of DPI', () => {
    expect(relativeRegion({ x: 1200, y: 500 }, { x: 300, y: 0 }, 1000, 1000))
      .toEqual({ x: 0.3, y: 0, width: 0.7, height: 0.5 })
    expect(relativeRegion({ x: 300, y: 0 }, { x: 1000, y: 500 }, 1000, 1000))
      .toEqual(relativeRegion({ x: 450, y: 0 }, { x: 1500, y: 750 }, 1500, 1500))
    expect(relativeRegion({ x: 1, y: 1 }, { x: 3, y: 2 }, 500, 500)).toBeUndefined()
    expect(relativeRegion({ x: Infinity, y: 1 }, { x: 20, y: 20 }, 500, 500)).toBeUndefined()
  })

  it('parses title · id workflow lines and clamps companion size and opacity', () => {
    expect(parseWorkflowList('[]')).toEqual([])
    expect(parseWorkflowList('Nightly · Build · wf-1\nDeploy · wf-2\nDeploy · wf-2\nignored')).toEqual([
      { id: 'wf-1', title: 'Nightly · Build' },
      { id: 'wf-2', title: 'Deploy' },
    ])
    expect(clampPetSize(20)).toBe(48)
    expect(clampPetSize(200)).toBe(144)
    expect(clampPetSize(Number.NaN)).toBe(72)
    expect(clampPetOpacity(0.1)).toBe(0.35)
    expect(clampPetOpacity(1.5)).toBe(1)
  })

  it('parses valid progress summary JSON objects and rejects malformed or non-summary text', () => {
    expect(parseProgressSummary('{"active":2,"pending":1,"online":3}')).toEqual({ active: 2, pending: 1, online: 3 })
    expect(parseProgressSummary('  {"active":0,"pending":0,"online":0}  ')).toEqual({ active: 0, pending: 0, online: 0 })
    expect(parseProgressSummary('{"active":-1,"pending":0,"online":1}')).toBeUndefined()
    expect(parseProgressSummary('{"active":2,"pending":"1","online":3}')).toBeUndefined()
    expect(parseProgressSummary('{"active":2,"pending":1}')).toBeUndefined()
    expect(parseProgressSummary('[1,2,3]')).toBeUndefined()
    expect(parseProgressSummary('Step 2 running')).toBeUndefined()
    expect(parseProgressSummary('{invalid json}')).toBeUndefined()
  })

  it('reads the selected main-window skin accent with safe fallback', () => {
    localStorage.clear()
    expect(readSelectedSkinAccent()).toBe('pine')
    localStorage.setItem('shiloh.desktop.skin', 'pet')
    expect(readSelectedSkinAccent()).toBe('violet')
    localStorage.setItem('shiloh.desktop.skin', 'custom')
    localStorage.setItem('shiloh.desktop.custom', JSON.stringify({ version: 1, name: 'Blue', accent: 'blue', figure: 'spark' }))
    expect(readSelectedSkinAccent()).toBe('blue')
    localStorage.setItem('shiloh.desktop.custom', '{bad json')
    expect(readSelectedSkinAccent()).toBe('pine')
    localStorage.clear()
  })
})

describe('visual skin limits', () => {
  it('accepts a still PNG, an image GIF, or a bounded PNG sequence', () => {
    expect(inspectImage(png)).toEqual({ kind: 'png', frames: 1, pixels: 1 })
    expect(inspectImage(gif)).toEqual({ kind: 'gif', frames: 1, pixels: 1 })
    expect(validateSkin([png, png])).toEqual(['png', 'png'])
    expect(() => validateSkin([png, gif])).toThrow()
  })

  it('rejects SVG, URLs, hidden PNG chunks, trailing bytes, and oversized dimensions', () => {
    for (const value of ['<svg></svg>', 'https://example.invalid/skin.png', 'data:image/png;base64,invalid']) {
      expect(() => inspectImage(new TextEncoder().encode(value))).toThrow()
    }
    const huge = png.slice()
    new DataView(huge.buffer).setUint32(16, 8192)
    expect(() => inspectImage(huge)).toThrow()
    const animated = png.slice()
    animated.set(new TextEncoder().encode('acTL'), 37)
    expect(() => inspectImage(animated)).toThrow()
    expect(() => inspectImage(Uint8Array.of(...png, 0))).toThrow()
    expect(() => inspectImage(Uint8Array.of(...gif, 0))).toThrow()
  })

  it('enforces aggregate decoded pixels and GIF frame boundaries and counts', () => {
    const large = png.slice()
    const dimensions = new DataView(large.buffer)
    dimensions.setUint32(16, 512)
    dimensions.setUint32(20, 512)
    expect(() => validateSkin(Array(17).fill(large))).toThrow()
    const frames = gif.slice(19, -1)
    expect(() => inspectImage(Uint8Array.of(...gif.slice(0, 19), ...Array.from({ length: 33 }, () => [...frames]).flat(), 0x3b))).toThrow()
    const outOfBounds = gif.slice()
    outOfBounds[20] = 1
    expect(() => inspectImage(outOfBounds)).toThrow()
  })
})
