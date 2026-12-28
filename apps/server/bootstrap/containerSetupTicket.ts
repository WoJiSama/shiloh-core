import { createHash, timingSafeEqual } from 'node:crypto'
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import path from 'node:path'

const ticketPattern = /^[A-Za-z0-9_-]{43}$/u
const ticketDigest = (value: string) => createHash('sha256').update(value).digest()
const lifetime = 30 * 60_000

export function readContainerSetupTicket(file: string | undefined, now = Date.now) {
  if (!file) return undefined
  if (!path.isAbsolute(file) || path.resolve(file) !== file) throw new Error('Invalid setup ticket file')
  const bytes = Buffer.alloc(513)
  let descriptor: number | undefined
  try {
    descriptor = openSync(file, constants.O_RDONLY |
      (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK))
    const info = fstatSync(descriptor)
    if (!info.isFile() || info.size > 512 || process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      throw new Error('Invalid setup ticket file')
    }
    let length = 0
    while (length < bytes.length) {
      const read = readSync(descriptor,bytes,length,bytes.length-length,null)
      if (!read) break
      length += read
    }
    if (length > 512) throw new Error('Invalid setup ticket file')
    const payload = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length)))
    if (!payload || typeof payload !== 'object' || Object.keys(payload).length !== 2 ||
        typeof payload.token !== 'string' || !ticketPattern.test(payload.token) ||
        Buffer.from(payload.token,'base64url').toString('base64url') !== payload.token ||
        !Number.isSafeInteger(payload.expiresAt) || payload.expiresAt > now()+lifetime) throw new Error('Invalid setup ticket file')
    const digest = ticketDigest(payload.token)
    const expiresAt: number = payload.expiresAt
    let consumed = false
    return {
      matches(value: string | undefined) {
        return !consumed && typeof value === 'string' && ticketPattern.test(value) &&
          now() < expiresAt && timingSafeEqual(ticketDigest(value),digest)
      },
      consume() { consumed = true; digest.fill(0) },
    }
  } catch { throw new Error('Invalid setup ticket file') }
  finally {
    bytes.fill(0)
    if (descriptor !== undefined) closeSync(descriptor)
  }
}
