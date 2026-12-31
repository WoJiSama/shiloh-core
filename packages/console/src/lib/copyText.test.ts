import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyText } from './copyText'

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value })
}

function setExecCommand(value: unknown) {
  Object.defineProperty(document, 'execCommand', { configurable: true, value })
}

afterEach(() => {
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
  if (originalExecCommand) Object.defineProperty(document, 'execCommand', originalExecCommand)
  else Reflect.deleteProperty(document, 'execCommand')
  document.body.innerHTML = ''
})

describe('copyText', () => {
  it('uses navigator.clipboard.writeText when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    setClipboard({ writeText })
    setExecCommand(vi.fn(() => false))

    await expect(copyText('https://hespera.local')).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledExactlyOnceWith('https://hespera.local')
  })

  it('falls back to hidden textarea + execCommand when clipboard API is missing', async () => {
    setClipboard(undefined)
    const execCommand = vi.fn(() => true)
    setExecCommand(execCommand)

    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()

    await expect(copyText('lan-token-123')).resolves.toBe(true)
    expect(execCommand).toHaveBeenCalledExactlyOnceWith('copy')
    expect(document.body.querySelector('textarea')).toBeNull()
    expect(document.activeElement).toBe(input)
  })

  it('falls back when navigator.clipboard.writeText rejects (e.g. NotAllowedError)', async () => {
    const writeText = vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
    setClipboard({ writeText })
    const execCommand = vi.fn(() => true)
    setExecCommand(execCommand)

    await expect(copyText('fallback-value')).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledOnce()
    expect(execCommand).toHaveBeenCalledExactlyOnceWith('copy')
    expect(document.body.querySelector('textarea')).toBeNull()
  })

  it('returns false without throwing when both clipboard and execCommand fail', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('nope')) })
    setExecCommand(vi.fn(() => false))

    await expect(copyText('cannot-copy')).resolves.toBe(false)
    expect(document.body.querySelector('textarea')).toBeNull()
  })

  it('returns false without throwing when execCommand is unavailable', async () => {
    setClipboard(undefined)
    setExecCommand(undefined)

    await expect(copyText('no-support')).resolves.toBe(false)
  })
})
