import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { parseExternalSessionMessage } from '../../contracts/externalSession.js'

const sessionName = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u
const sensitiveName = /^(?:auth|credentials?|secrets?|tokens?|passwords?|ssh|gnupg|keychains?)$/iu
const maxEntries = 4096
const maxWindow = 128 * 1024
const maxLine = 64 * 1024
const maxRecords = 32
const markBytes = 1024

type Stat = fs.BigIntStats
type Cursor = { epoch: number, offset: number, fingerprint?: string }

function validNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function sameFile(left: Stat, right: Stat): boolean {
  return left.ino !== 0n && left.ino === right.ino && left.dev === right.dev && left.birthtimeNs === right.birthtimeNs
}

function canonical(value: string): string {
  return fs.realpathSync.native(value)
}

function ordinaryDirectory(root: string): Stat {
  const stat = fs.lstatSync(root, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Invalid local session export directory')
  }
  return stat
}

function verifyRoot(root: string): Stat {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Absolute local session export directory required')
  const anchor = path.parse(root).root
  const parts = root.slice(anchor.length).split(path.sep)
  if (parts.some(part => !part || part.startsWith('.') || /[:\\/\u0000-\u001f]/u.test(part)
    || /[ .]$/u.test(part) || sensitiveName.test(part))
    || (process.platform === 'win32' && !/^[A-Za-z]:\\$/u.test(anchor))) {
    throw new Error('Invalid local session export directory')
  }

  if (canonical(root) !== root) throw new Error('Invalid local session export directory')
  let current = anchor
  let stat = ordinaryDirectory(anchor)
  for (const part of parts) {
    current = path.join(current, part)
    stat = ordinaryDirectory(current)
  }
  return stat
}

function ordinaryExport(filename: string): Stat {
  const stat = fs.lstatSync(filename, { bigint: true })
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || canonical(filename) !== filename) {
    throw new Error('Invalid local session export file')
  }
  return stat
}

function readSlice(fd: number, start: number, end: number): Buffer {
  const buffer = Buffer.alloc(end - start)
  let written = 0
  while (written < buffer.length) {
    const count = fs.readSync(fd, buffer, written, buffer.length - written, start + written)
    if (!count) throw new Error('Local session export changed during collection')
    written += count
  }
  return buffer
}

function withExport<T>(root: string, rootStat: Stat, sessionId: string, read: (fd: number, stat: Stat, size: number) => T): T {
  const filename = path.join(root, sessionId + '.jsonl')
  const before = ordinaryExport(filename)
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
  const fd = fs.openSync(filename, flags)
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (!opened.isFile() || opened.nlink !== 1n || !sameFile(before, opened) || !sameFile(opened, ordinaryExport(filename))) {
      throw new Error('Local session export changed during collection')
    }
    const size = Number(opened.size)
    if (!validNumber(size)) throw new Error('Invalid local session export size')
    const header = readSlice(fd, 0, Math.min(16, size))
    if (header.toString('latin1').startsWith('SQLite format 3') || header.includes(0)) {
      throw new Error('Invalid local session export format')
    }

    const result = read(fd, opened, size)
    if (!sameFile(rootStat, verifyRoot(root)) || !sameFile(opened, ordinaryExport(filename))) {
      throw new Error('Local session export changed during collection')
    }
    return result
  } finally {
    fs.closeSync(fd)
  }
}

function expose<T>(action: () => T): T {
  try {
    return action()
  } catch {
    // Operating-system exceptions include file paths. Keep them local.
    throw new Error('Local session export is invalid or unavailable')
  }
}

export function discoverSessionFiles(root: string): Array<{ sessionId: string }> {
  return expose(() => {
    const rootStat = verifyRoot(root)
    const directory = fs.opendirSync(root)
    const sessions: Array<{ sessionId: string }> = []
    try {
      for (let index = 0; index < maxEntries; index++) {
        const entry = directory.readSync()
        if (!entry) {
          if (!sameFile(rootStat, verifyRoot(root))) throw new Error('Local session export directory changed')
          return sessions.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
        }
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
        const sessionId = entry.name.slice(0, -6)
        if (!sessionName.test(sessionId)) continue
        try {
          withExport(root, rootStat, sessionId, () => undefined)
          sessions.push({ sessionId })
        } catch {
          // A disappearing, linked or unrecognized file is ineligible.
        }
      }
      throw new Error('Local session export directory exceeds entry limit')
    } finally {
      directory.closeSync()
    }
  })
}

function fingerprint(fd: number, stat: Stat, offset: number): string {
  return createHash('sha256')
    .update([stat.dev, stat.ino, stat.birthtimeNs, offset].join(':') + ':')
    .update(readSlice(fd, 0, Math.min(offset, markBytes)))
    .update(readSlice(fd, Math.max(0, offset - markBytes), offset))
    .digest('hex')
}

export function readSessionWindow(root: string, sessionId: string, body: boolean, after: Cursor) {
  return expose(() => {
    if (typeof sessionId !== 'string' || !sessionName.test(sessionId) || typeof body !== 'boolean'
      || !validNumber(after.epoch) || !validNumber(after.offset)
      || (after.fingerprint === undefined ? after.offset !== 0 : !/^[0-9a-f]{64}$/u.test(after.fingerprint))) {
      throw new Error('Invalid local session cursor')
    }
    const rootStat = verifyRoot(root)
    return withExport(root, rootStat, sessionId, (fd, stat, size) => {
      const rotated = after.offset > size
        || (after.fingerprint !== undefined && fingerprint(fd, stat, after.offset) !== after.fingerprint)
      const epoch = after.epoch + Number(rotated)
      if (!validNumber(epoch)) throw new Error('Local session cursor exhausted')
      const start = rotated ? 0 : after.offset
      const oldMark = fingerprint(fd, stat, start)
      if (!rotated && after.fingerprint !== undefined && oldMark !== after.fingerprint) {
        throw new Error('Local session export changed during collection')
      }
      const bytes = readSlice(fd, start, Math.min(size, start + maxWindow))
      const decoder = new TextDecoder('utf-8', { fatal: true })
      const messages: Array<{ role: string, content: Array<{ type: string, text: string }> }> = []
      let consumed = 0
      let count = 0
      while (consumed < bytes.length && count < maxRecords) {
        const newline = bytes.indexOf(10, consumed)
        const scanned = (newline === -1 ? bytes.length : newline + 1) - consumed
        if (scanned > maxLine || (newline === -1 && consumed === 0 && scanned === maxLine)) {
          throw new Error('Local session export record exceeds limit')
        }
        if (newline === -1) break

        const raw: unknown = JSON.parse(decoder.decode(bytes.subarray(consumed, newline)))
        if (body) {
          const message = parseExternalSessionMessage(raw)
          if (message) messages.push({ role: message.role, content: message.blocks })
        }
        consumed = newline + 1
        count++
      }

      const offset = start + consumed
      const mark = fingerprint(fd, stat, offset)
      if (!readSlice(fd, start, offset).equals(bytes.subarray(0, consumed))
        || fingerprint(fd, stat, start) !== oldMark || fingerprint(fd, stat, offset) !== mark) {
        throw new Error('Local session export changed during collection')
      }
      const wire = JSON.stringify({ epoch, start, end: offset, count, messages: body ? messages : undefined })
      if (Buffer.byteLength(wire) > maxWindow + 4096) throw new Error('Local session export window exceeds limit')
      return { wire, epoch, offset, fingerprint: mark }
    })
  })
}
