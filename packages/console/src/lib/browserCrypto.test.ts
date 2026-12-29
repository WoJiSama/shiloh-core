import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUuid, sha256Bytes, sha256Fallback, sha256Hex } from './browserCrypto'

afterEach(() => vi.unstubAllGlobals())

describe('browser crypto fallback', () => {
  it('matches Node SHA-256 across empty, boundary, and multi-block inputs', async () => {
    const samples = [
      new Uint8Array(0),
      new TextEncoder().encode('abc'),
      new TextEncoder().encode('a'.repeat(55)),
      new TextEncoder().encode('a'.repeat(56)),
      new TextEncoder().encode('a'.repeat(64)),
      new TextEncoder().encode('shiloh-hub-http-fallback-check-'.repeat(17))
    ]
    for (const sample of samples) {
      const expected = createHash('sha256').update(sample).digest('hex')
      const actual = Array.from(sha256Fallback(sample), (b) => b.toString(16).padStart(2, '0')).join('')
      expect(actual).toBe(expected)
    }
    vi.stubGlobal('crypto', undefined)
    const expected = createHash('sha256').update('plain-http').digest('hex')
    expect(await sha256Hex(new TextEncoder().encode('plain-http'))).toBe(expected)
    expect((await sha256Bytes(new TextEncoder().encode('plain-http'))).byteLength).toBe(32)
  })

  it('produces valid UUIDv4 values when crypto.randomUUID is unavailable over plain HTTP', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i++) arr[i] = (i * 37 + 11) & 0xff
        return arr
      }
    })
    const id = randomUuid()
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
  })
})
