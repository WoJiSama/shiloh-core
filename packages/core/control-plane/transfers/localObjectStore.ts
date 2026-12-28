import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, renameSync, statfsSync, unlinkSync, writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export interface LocalObjectActor {
  tenantId: string
  ownerUserId: string
  deviceId: string
}

export interface LocalObjectMetadata {
  objectId: string
  transferId?: string
  name: string
  size: number
  sha256: string
  createdAt: number
  expiresAt: number
}

export type LocalObjectRequest =
  | { operation: 'upload'; name: string; size: number; sha256: string; recipient?: string; transferId?: string }
  | { operation: 'download' | 'delete'; objectId: string }

export interface LocalObjectStore {
  list(actor: LocalObjectActor): LocalObjectMetadata[]
  issue(actor: LocalObjectActor, request: LocalObjectRequest): { ticket: string; objectId: string; expiresAt: number }
  upload(actor: LocalObjectActor, objectId: string, ticket: string, stream: AsyncIterable<Uint8Array>, guard: () => void): Promise<LocalObjectMetadata>
  download(actor: LocalObjectActor, objectId: string, ticket: string, guard: () => void): {
    size: number; stream: AsyncIterable<Uint8Array>; object: LocalObjectMetadata
  }
  remove(actor: LocalObjectActor, objectId: string, ticket: string): void
  purge(owner: Pick<LocalObjectActor, 'tenantId' | 'ownerUserId'>): void
  sweep(): void
  close(): void
}

export class LocalObjectStoreError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code)
  }
}

interface Options {
  root: string
  now: () => number
  maxFileBytes?: number
  maxTotalBytes?: number
  minFreeBytes?: number
  maxConcurrentUploads?: number
  ticketTtlMs?: number
  relayAllowed?(objectId: string, transferId: string, from: string, to: string): boolean
}

interface StoredObject extends LocalObjectActor {
  metadata: LocalObjectMetadata
  recipient?: string
}

interface Ticket {
  actor: LocalObjectActor
  request: LocalObjectRequest
  objectId: string
  expiresAt: number
}

const MiB = 1024 * 1024
const retentionMs = 7 * 24 * 60 * 60 * 1000
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const hashPattern = /^[0-9a-f]{64}$/i
const managedName = /^([0-9a-f-]{36})\.(body|meta|part|pending|thumbnail|cache)$/

function fail(status: number, code: string): never {
  throw new LocalObjectStoreError(status, code)
}

function exists(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}

function sameOwner(a: Pick<LocalObjectActor, 'tenantId' | 'ownerUserId'>, b: LocalObjectActor) {
  return a.tenantId === b.tenantId && a.ownerUserId === b.ownerUserId
}

function validActor(actor: LocalObjectActor) {
  return [actor.tenantId, actor.ownerUserId, actor.deviceId].every(value => typeof value === 'string' && value.length > 0)
}

export function createLocalObjectStore(options: Options): LocalObjectStore {
  const { now, maxFileBytes = 50 * MiB, maxTotalBytes = 500 * MiB, minFreeBytes = 100 * MiB,
    maxConcurrentUploads = 4, ticketTtlMs = 60_000 } = options
  const root = resolve(options.root)
  const directories: { path: string; dev: bigint; ino: bigint }[] = []
  for (let path = root; ; path = dirname(path)) {
    directories.unshift({ path, dev: 0n, ino: 0n })
    if (dirname(path) === path) break
  }
  for (const directory of directories) {
    if (!exists(directory.path)) mkdirSync(directory.path, { mode: 0o700 })
    const stat = lstatSync(directory.path, { bigint: true })
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail(500, 'unsafe_object_store')
    directory.dev = stat.dev
    directory.ino = stat.ino
  }
  const canonicalRoot = realpathSync.native(root)
  const objects = new Map<string, StoredObject>()
  const tickets = new Map<string, Ticket>()
  const active = new Map<string, Ticket>()
  let closed = false

  function checkRoot() {
    for (const { path, dev, ino } of directories) {
      const stat = lstatSync(path, { bigint: true })
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== dev || stat.ino !== ino) {
        fail(500, 'unsafe_object_store')
      }
    }
    if (realpathSync.native(root) !== canonicalRoot) fail(500, 'unsafe_object_store')
  }

  function pathFor(id: string, suffix: string) {
    if (!idPattern.test(id)) fail(404, 'object_not_found')
    checkRoot()
    return join(root, id + '.' + suffix)
  }

  function checkedOpen(path: string, create = false) {
    checkRoot()
    const before = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!create && (!before?.isFile() || before.nlink !== 1n)) fail(500, 'unsafe_object_file')
    const noFollow = constants.O_NOFOLLOW ?? 0
    const fd = openSync(path, noFollow | (create ? constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY : constants.O_RDONLY), 0o600)
    try {
      checkRoot()
      const actual = fstatSync(fd, { bigint: true })
      const after = lstatSync(path, { bigint: true })
      if (!actual.isFile() || actual.nlink !== 1n || !after.isFile() || after.nlink !== 1n ||
          actual.dev !== after.dev || actual.ino !== after.ino ||
          (before && (actual.dev !== before.dev || actual.ino !== before.ino))) {
        fail(500, 'unsafe_object_file')
      }
      return fd
    } catch (error) {
      closeSync(fd)
      throw error
    }
  }

  function unlink(id: string, suffix: string) {
    const path = pathFor(id, suffix)
    try {
      unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  function cleanup(id: string) {
    for (const suffix of ['body', 'thumbnail', 'cache', 'part', 'pending', 'meta']) unlink(id, suffix)
  }

  function removeObject(id: string) {
    // The index remains recoverable until all associated files are gone.
    cleanup(id)
    objects.delete(id)
  }

  function flushDirectory() {
    if (process.platform === 'win32') return
    checkRoot()
    const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }

  checkRoot()
  for (const name of readdirSync(root)) {
    const [, id, suffix] = managedName.exec(name) ?? []
    if (!id || !idPattern.test(id) || suffix !== 'meta') continue
    try {
      const fd = checkedOpen(pathFor(id, 'meta'))
      let data: StoredObject
      try {
        if (fstatSync(fd).size > 16_384) fail(500, 'invalid_object_metadata')
        data = JSON.parse(readFileSync(fd, 'utf8')) as StoredObject
      } finally { closeSync(fd) }
      const meta = data.metadata
      if ((meta.transferId !== undefined || data.recipient !== undefined) &&
          (!meta.transferId || !idPattern.test(meta.transferId) || typeof data.recipient !== 'string' || !data.recipient)) continue
      if (!validActor(data) || meta.objectId !== id || !Number.isSafeInteger(meta.size) || meta.size < 0 ||
          typeof meta.name !== 'string' || !hashPattern.test(meta.sha256) ||
          !Number.isSafeInteger(meta.createdAt) || !Number.isSafeInteger(meta.expiresAt) || meta.expiresAt <= now()) continue
      const body = checkedOpen(pathFor(id, 'body'))
      try {
        if (fstatSync(body).size === meta.size) objects.set(id, data)
      } finally { closeSync(body) }
    } catch (error) {
      checkRoot()
      if ((error as NodeJS.ErrnoException).code === 'EACCES') throw error
    }
  }
  for (const name of readdirSync(root)) {
    const [, id, suffix] = managedName.exec(name) ?? []
    if (!id || !suffix || !idPattern.test(id)) continue
    if (!objects.has(id) || suffix === 'part' || suffix === 'pending') unlink(id, suffix)
  }

  function openStore() {
    if (closed) fail(503, 'object_store_closed')
    checkRoot()
  }

  function sweep() {
    openStore()
    const time = now()
    for (const [secret, ticket] of tickets) if (ticket.expiresAt <= time) tickets.delete(secret)
    for (const [id, object] of objects) if (object.metadata.expiresAt <= time) removeObject(id)
  }

  function visible(actor:LocalObjectActor, object:StoredObject) {
    if (!sameOwner(actor,object)) return false
    const {transferId,objectId}=object.metadata
    if (!transferId) return !object.recipient
    return actor.deviceId===object.recipient && !!options.relayAllowed?.(objectId,transferId,object.deviceId,actor.deviceId)
  }

  function owned(actor: LocalObjectActor, id: string) {
    const object = objects.get(id)
    if (!object || !visible(actor, object) || object.metadata.expiresAt <= now()) fail(404, 'object_not_found')
    return object.metadata
  }

  function consume(actor: LocalObjectActor, id: string, secret: string, operation: LocalObjectRequest['operation']) {
    sweep()
    const ticket = tickets.get(secret)
    if (!ticket || !sameOwner(ticket.actor, actor) || ticket.actor.deviceId !== actor.deviceId ||
        ticket.objectId !== id || ticket.request.operation !== operation) fail(403, 'invalid_object_ticket')
    tickets.delete(secret)
    return ticket
  }

  function checkSpace(additional: number) {
    checkRoot()
    const { bavail, bsize } = statfsSync(root, { bigint: true })
    if (bavail * bsize < BigInt(minFreeBytes) + BigInt(additional)) fail(507, 'object_disk_quota')
  }

  return {
    list(actor) {
      sweep()
      return [...objects.values()].filter(object => visible(actor, object)).map(object => ({ ...object.metadata }))
    },
    issue(actor, request) {
      sweep()
      if (!validActor(actor)) fail(403, 'invalid_object_actor')
      if (tickets.size >= 4096) fail(429, 'object_ticket_limit')
      let id: string
      if (request.operation === 'upload') {
        if ((request.transferId !== undefined || request.recipient !== undefined) &&
            (!request.transferId || !idPattern.test(request.transferId) || !request.recipient || !options.relayAllowed)) fail(400, 'invalid_recipient')
        if (!Number.isSafeInteger(request.size) || request.size < 0 || request.size > maxFileBytes) fail(413, 'object_size_limit')
        if (typeof request.name !== 'string' || request.name.length === 0 || request.name.length > 255 ||
            /[\x00-\x1f\x7f]/.test(request.name) || typeof request.sha256 !== 'string' ||
            !hashPattern.test(request.sha256)) fail(400, 'invalid_object_metadata')
        let total = 0
        let reserved = 0
        let uploads = 0
        for (const object of objects.values()) total += object.metadata.size
        for (const ticket of [...tickets.values(), ...active.values()]) {
          if (ticket.request.operation === 'upload') {
            reserved += ticket.request.size
            uploads += 1
          }
        }
        if (objects.size + uploads >= 4096) fail(507, 'object_count_limit')
        if (uploads >= maxConcurrentUploads) fail(429, 'object_upload_limit')
        if (total + reserved + request.size > maxTotalBytes) fail(507, 'object_total_quota')
        checkSpace(reserved + request.size)
        id = randomUUID()
      } else {
        owned(actor, request.objectId)
        id = request.objectId
      }
      const ticket = randomBytes(32).toString('base64url')
      const expiresAt = now() + ticketTtlMs
      tickets.set(ticket, { actor: { ...actor }, request: { ...request }, objectId: id, expiresAt })
      return { ticket, objectId: id, expiresAt }
    },
    async upload(actor, id, secret, stream, guard) {
      const ticket = consume(actor, id, secret, 'upload')
      const request = ticket.request
      if (request.operation !== 'upload') fail(403, 'invalid_object_ticket')
      active.set(id, ticket)
      let fd: number | undefined
      let committed = false
      try {
        guard()
        checkSpace(request.size)
        fd = checkedOpen(pathFor(id, 'part'), true)
        const hash = createHash('sha256')
        let size = 0
        for await (const chunk of stream) {
          guard()
          openStore()
          if (!active.has(id)) fail(403, 'object_upload_revoked')
          if (chunk.byteLength > request.size - size) fail(413, 'object_size_limit')
          if (fstatSync(fd).nlink !== 1) fail(500, 'unsafe_object_file')
          checkSpace(chunk.byteLength)
          for (let offset = 0; offset < chunk.byteLength;) {
            offset += writeSync(fd, chunk, offset, chunk.byteLength - offset)
          }
          size += chunk.byteLength
          hash.update(chunk)
        }
        guard()
        openStore()
        if (!active.has(id)) fail(403, 'object_upload_revoked')
        const sha256 = hash.digest('hex')
        if (size !== request.size || sha256 !== request.sha256.toLowerCase()) fail(422, 'object_integrity_mismatch')
        fsyncSync(fd)
        const verified = checkedOpen(pathFor(id, 'part'))
        try {
          const original = fstatSync(fd, { bigint: true })
          const current = fstatSync(verified, { bigint: true })
          if (original.dev !== current.dev || original.ino !== current.ino || original.nlink !== 1n) fail(500, 'unsafe_object_file')
        } finally { closeSync(verified) }
        closeSync(fd)
        fd = undefined
        const createdAt = now()
        const metadata = { objectId: id, ...(request.transferId ? { transferId:request.transferId }:{}),name: request.name, size, sha256, createdAt, expiresAt: createdAt + retentionMs }
        const object = { ...ticket.actor, metadata, ...(request.recipient ? {recipient:request.recipient} : {}) }
        const index = checkedOpen(pathFor(id, 'pending'), true)
        try {
          const contents = Buffer.from(JSON.stringify(object))
          for (let offset = 0; offset < contents.length;) offset += writeSync(index, contents, offset, contents.length - offset)
          fsyncSync(index)
        } finally { closeSync(index) }
        renameSync(pathFor(id, 'part'), pathFor(id, 'body'))
        renameSync(pathFor(id, 'pending'), pathFor(id, 'meta'))
        flushDirectory()
        objects.set(id, object)
        committed = true
        return { ...metadata }
      } finally {
        if (fd !== undefined) closeSync(fd)
        active.delete(id)
        if (!committed) cleanup(id)
      }
    },
    download(actor, id, secret, guard) {
      consume(actor, id, secret, 'download')
      const object = { ...owned(actor, id) }
      guard()
      const inspected = checkedOpen(pathFor(id, 'body'))
      let identity
      try {
        identity = fstatSync(inspected, { bigint: true })
        if (identity.size !== BigInt(object.size)) fail(500, 'object_integrity_mismatch')
      } finally { closeSync(inspected) }
      const stream = (async function* () {
        guard()
        openStore()
        owned(actor, id)
        const fd = checkedOpen(pathFor(id, 'body'))
        try {
          const opened = fstatSync(fd, { bigint: true })
          if (opened.size !== identity.size || opened.dev !== identity.dev || opened.ino !== identity.ino) {
            fail(500, 'object_integrity_mismatch')
          }
          let remaining = object.size
          while (remaining > 0) {
            guard()
            openStore()
            owned(actor, id)
            if (fstatSync(fd).nlink !== 1) fail(500, 'unsafe_object_file')
            const chunk = Buffer.allocUnsafe(Math.min(remaining, 64 * 1024))
            const count = readSync(fd, chunk)
            if (count === 0) fail(500, 'object_integrity_mismatch')
            remaining -= count
            yield chunk.subarray(0, count)
          }
        } finally { closeSync(fd) }
      })()
      return { size: object.size, stream, object }
    },
    remove(actor, id, secret) {
      consume(actor, id, secret, 'delete')
      owned(actor, id)
      removeObject(id)
      flushDirectory()
    },
    purge(owner) {
      openStore()
      for (const [secret, ticket] of tickets) if (sameOwner(owner, ticket.actor)) tickets.delete(secret)
      for (const [id, ticket] of active) {
        if (sameOwner(owner, ticket.actor)) {
          active.delete(id)
          cleanup(id)
        }
      }
      for (const [id, object] of objects) if (sameOwner(owner, object)) removeObject(id)
      flushDirectory()
    },
    sweep,
    close() {
      closed = true
      tickets.clear()
    },
  }
}
