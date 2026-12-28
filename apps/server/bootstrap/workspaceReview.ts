import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { safeRepositoryText } from './repositoryGit.js'

const pageBytes = 256 * 1024
const fileBytes = 64 * 1024
const pageFiles = 100
const hex = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const blockedPath = /(?:^|\/)(?:\.(?:env[^/]*|git[^/]*|ssh|aws|gnupg|kube|npmrc|pypirc|netrc|docker|codex|agents)|(?:secrets?|credentials?|private|id_rsa|id_ed25519|passwd|shadow|tokens?)(?:[._-][^/]*)?|node_modules|antigravity-manager)(?:\/|$)|(?:^|\/)(?:application|config)[.-](?:prod(?:uction)?|online)(?:[.-]|$)|\.(?:pem|p12|pfx|keystore|key|kdbx|sqlite(?:3)?|db)(?:[-.]|$)/iu
const unsafePart = /[<>:"\\|?*\p{Cc}\ufffd]|[. ]$|^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu
const forbiddenRoot = /(?:^|[\\/])antigravity-manager(?:[\\/]|$)/iu
const idPattern = /^[a-f0-9-]{36}$/u
const reviewTextSafe = (text: string) => safeRepositoryText(text) &&
  !/\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|AIza[\w-]{35}|hf_[A-Za-z0-9]{18,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,})\b/u.test(text)
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const linesOf = (value: string) => value === '' ? [] : value.replace(/\r\n/gu, '\n').replace(/\n$/u, '').split('\n')

export interface WorkspaceReviewIdentity {
  readonly tenantId: string
  readonly repositoryId: string
  readonly deviceId: string
  readonly workspaceId: string
  readonly worktreeId: string
  readonly root: string
  readonly repositoryRoot?: string
  readonly ownerId: string
  readonly agentId: string
  readonly allowedPaths?: readonly string[]
}

export interface WorkspaceReviewOptions {
  readonly db: DatabaseSync
  readonly identity: WorkspaceReviewIdentity
  readonly now?: () => number
  readonly allowsText?: (file: string, text: string) => boolean
}

export interface ReviewBlob {
  blobId?: string
  size: number
  kind: 'text' | 'binary' | 'large' | 'redacted'
  text?: string
}

export interface ReviewFile {
  path: string
  base?: ReviewBlob
  head?: ReviewBlob
  index?: ReviewBlob
  committed?: ReviewBlob
  committedPatch?: ReviewFile['patch']
  stagedPatch?: ReviewFile['patch']
  workingPatch?: ReviewFile['patch']
  patch?: { baseStart: number; headStart: number; removed: string[]; added: string[] }
}

export interface ReviewSnapshot {
  snapshotId: string
  baseRevision: string
  headRevision: string
  offset: number
  nextOffset?: number
  files: ReviewFile[]
}

export interface ReviewAnchor {
  repositoryId: string
  deviceId: string
  workspaceId: string
  worktreeId: string
  baseRevision: string
  headRevision: string
  snapshotId: string
  blobId: string
  path: string
  side: 'base' | 'head'
  startLine: number
  endLine: number
  quote: string
  contextDigest: string
  threadVersion: number
}

interface StoredThread {
  threadId: string
  anchor: ReviewAnchor
  body: string
  blocking: boolean
  status: 'Draft' | 'Open' | 'Resolved'
  suggestions: { body: string; createdAt: number }[]
  createdAt: number
}

type TreeEntry = { blobId: string; size: number; mode: string }
type IndexEntry = { blobId: string; mode: string }
type LocalEntry = { absolute: string; info: Stats }
export type ReviewThread = StoredThread & { outdated: boolean; anchorState: 'Current' | 'Outdated' }

export class WorkspaceReviewError extends Error {
  constructor(readonly code: string) { super(code) }
}

function fail(code: string): never { throw new WorkspaceReviewError(code) }

function validPath(file: string): boolean {
  return typeof file === 'string' && Buffer.byteLength(file) <= 1024 && Buffer.from(file).toString() === file &&
    file.split('/').every(part => part && part !== '.' && part !== '..' && !unsafePart.test(part))
}

function validateOffset(offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) fail('review_invalid_offset')
  return offset
}

function patchBetween(base?: ReviewBlob, head?: ReviewBlob): ReviewFile['patch'] {
  if (base && base.text === undefined || head && head.text === undefined) return
  const oldLines = linesOf(base?.text ?? '')
  const newLines = linesOf(head?.text ?? '')
  let start = 0
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++
  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  if (base?.text === head?.text) return
  return { baseStart: start + 1, headStart: start + 1, removed: oldLines.slice(start, oldEnd), added: newLines.slice(start, newEnd) }
}

function commentMarkup(value: unknown): string {
  const encoded = JSON.stringify(value).replace(/[<>&\u2028\u2029]/gu, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
  return '<review-comments>\n' + encoded + '\n</review-comments>'
}

export function createWorkspaceReview({ db, identity, now = Date.now, allowsText }: WorkspaceReviewOptions) {
  const { tenantId, ownerId, agentId, repositoryId, deviceId, workspaceId, worktreeId } = identity
  for (const id of [tenantId, ownerId, agentId, repositoryId, deviceId, workspaceId, worktreeId]) {
    if (typeof id !== 'string' || !id.trim() || Buffer.byteLength(id) > 256) fail('review_invalid_identity')
  }
  if (!path.isAbsolute(identity.root) || forbiddenRoot.test(identity.root) ||
      identity.repositoryRoot !== undefined && (!path.isAbsolute(identity.repositoryRoot) || forbiddenRoot.test(identity.repositoryRoot))) {
    fail('review_invalid_root')
  }
  const root = path.resolve(identity.root)
  const repositoryRoot = path.resolve(identity.repositoryRoot ?? root)
  const allowedPaths = [...(identity.allowedPaths ?? [])]
  if (allowedPaths.some(prefix => !validPath(prefix) || blockedPath.test(prefix))) fail('review_invalid_allowlist')
  const scope = JSON.stringify([tenantId, ownerId, agentId, repositoryId, deviceId, workspaceId, worktreeId])
  const subject = [tenantId, ownerId, agentId] as const
  const owner = (actor: string) => { if (actor !== ownerId) fail('review_forbidden') }
  const agent = (actor: string) => { if (actor !== agentId) fail('review_forbidden') }
  const allowsFile = (file: string) => validPath(file) && !blockedPath.test(file) && !/~/u.test(file) &&
    (allowedPaths.length === 0 || allowedPaths.some(prefix => file === prefix || file.startsWith(prefix + '/')))
  const allowsDirectory = (file: string) => allowsFile(file) || validPath(file) && !blockedPath.test(file) &&
    allowedPaths.some(prefix => prefix.startsWith(file + '/'))
  const allowsContent = (file: string, value: string) => reviewTextSafe(value) && (allowsText?.(file, value) ?? true)

  function checkedRoot() {
    try {
      const real = realpathSync.native(root)
      if (forbiddenRoot.test(real) || !lstatSync(root).isDirectory() || path.relative(root, real) !== '') fail('review_invalid_root')
    } catch {
      fail('review_invalid_root')
    }
  }

  function checkedMetadata() {
    checkedRoot()
    const common = path.join(repositoryRoot, '.git')
    const same = (left: string, right: string) => path.relative(left, right) === ''
    const metadata = (file: string, type: 'file' | 'directory') => {
      const info = lstatSync(file)
      if (!same(file, realpathSync.native(file)) ||
          (type === 'directory' ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) fail('review_invalid_root')
    }
    const optional = (file: string, type: 'file' | 'directory') => {
      try { metadata(file, type) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    try {
      metadata(common, 'directory')
      const marker = path.join(root, '.git')
      let worktreeGitDir = common
      if (same(root, repositoryRoot)) metadata(marker, 'directory')
      else {
        metadata(marker, 'file')
        const markerInfo = lstatSync(marker)
        if (markerInfo.size > 4096) fail('review_invalid_root')
        const markerContent = readSmallMetadata(marker, markerInfo)
        if (!markerContent.startsWith('gitdir: ') || /[\r\n\0]/u.test(markerContent.slice(8))) fail('review_invalid_root')
        worktreeGitDir = path.resolve(root, markerContent.slice(8))
        if (!same(path.dirname(worktreeGitDir), path.join(common, 'worktrees'))) fail('review_invalid_root')
        metadata(worktreeGitDir, 'directory')
        const commonLink = path.join(worktreeGitDir, 'commondir')
        metadata(commonLink, 'file')
        if (!same(common, path.resolve(worktreeGitDir, readSmallMetadata(commonLink, lstatSync(commonLink))))) fail('review_invalid_root')
      }
      for (const directory of ['objects', 'objects/info', 'objects/pack', 'refs', 'info']) optional(path.join(common, directory), 'directory')
      for (const file of ['config', 'packed-refs', 'info/exclude']) optional(path.join(common, file), 'file')
      for (const file of ['HEAD', 'index']) optional(path.join(worktreeGitDir, file), 'file')
      const forbidden = ['objects/info/alternates', 'objects/info/http-alternates', 'info/grafts']
      for (const suffix of forbidden) {
        try { lstatSync(path.join(common, suffix)); fail('review_invalid_root') }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      }
      const config = git(['config', '--local', '--no-includes', '--null', '--list'], 64 * 1024).toString('utf8')
      if (config.split('\0').some(row => /^(?:include(?:if)?\.|core\.(?:worktree|excludesfile|attributesfile)\n|extensions\.(?:partialclone|worktreeconfig)\n|remote\..*\.promisor\n)/iu.test(row))) {
        fail('review_invalid_root')
      }
    } catch { fail('review_invalid_root') }
  }

  function readSmallMetadata(file: string, before: Stats) {
    if (before.size > 4096) fail('review_invalid_root')
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const open = fstatSync(fd)
      if (!open.isFile() || open.nlink !== 1 || open.dev !== before.dev || open.ino !== before.ino || open.size !== before.size) {
        fail('review_invalid_root')
      }
      const bytes = Buffer.alloc(open.size)
      if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) fail('review_invalid_root')
      return bytes.toString('utf8').replace(/\r?\n$/u, '')
    } finally { closeSync(fd) }
  }

  function localEntry(file: string): LocalEntry | undefined {
    checkedRoot()
    let absolute = root
    const parts = file.split('/')
    try {
      for (const [index, part] of parts.entries()) {
        absolute = path.join(absolute, part)
        const info = lstatSync(absolute)
        if (info.isSymbolicLink() || path.relative(absolute, realpathSync.native(absolute)) !== '') return
        if (index === parts.length - 1) {
          if (info.isDirectory() || info.isFile() && info.nlink === 1) return { absolute, info }
          return
        }
        if (!info.isDirectory()) return
      }
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return
      fail('review_file_unavailable')
    }
  }

  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:path|systemroot|windir|tmp|temp|tmpdir|homedrive|homepath|home|userprofile|localappdata)$/iu.test(key)))
  Object.assign(gitEnv, { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ALLOW_PROTOCOL: '' })

  function git(args: readonly string[], maxBuffer = 8 * 1024 * 1024): Buffer {
    try {
      return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', ...args],
        { cwd: root, env: gitEnv, maxBuffer, timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      fail('review_git_unavailable')
    }
  }

  function repoHead(): string {
    checkedMetadata()
    const top = git(['rev-parse', '--show-toplevel'], 8 * 1024).toString('utf8').replace(/\r?\n$/u, '')
    if (!path.isAbsolute(top) || path.relative(root, top) !== '') fail('review_invalid_root')
    const head = git(['rev-parse', '--verify', 'HEAD^{commit}'], 256).toString().trim()
    if (!hex.test(head)) fail('review_git_unavailable')
    return head
  }

  function tree(revision: string): Map<string, TreeEntry> {
    const result = new Map<string, TreeEntry>()
    for (const row of git(['ls-tree', '-r', '-z', '-l', '--full-tree', revision]).toString('utf8').split('\0')) {
      const match = /^(100(?:644|755)) blob ([a-f0-9]{40,64}) +(\d+)\t(.+)$/u.exec(row)
      if (match && allowsFile(match[4]!)) result.set(match[4]!, { mode: match[1]!, blobId: match[2]!, size: Number(match[3]) })
    }
    return result
  }

  function index(): Map<string, IndexEntry> {
    const result = new Map<string, IndexEntry>()
    for (const row of git(['ls-files', '-z', '--stage']).toString('utf8').split('\0')) {
      const match = /^(100(?:644|755)) ([a-f0-9]{40,64}) 0\t(.+)$/u.exec(row)
      if (match && allowsFile(match[3]!)) result.set(match[3]!, { mode: match[1]!, blobId: match[2]! })
    }
    return result
  }

  function toBlob(file: string, bytes: Buffer, blobId: string): ReviewBlob {
    const size = bytes.length
    const text = bytes.toString('utf8')
    if (!Buffer.from(text).equals(bytes) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
      return { blobId, size, kind: 'binary' }
    }
    if (!allowsContent(file, text)) return { size, kind: 'redacted' }
    return { blobId, size, kind: 'text', text }
  }

  function workingBlob(file: string, hashLength: number, entry?: LocalEntry | null): ReviewBlob | undefined {
    const target = entry === undefined ? localEntry(file) : entry
    if (!target?.info.isFile()) return
    const { absolute, info } = target
    if (info.size > fileBytes) return { size: info.size, kind: 'large' }
    let fd: number | undefined
    try {
      fd = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const opened = fstatSync(fd)
      const checked = localEntry(file)?.info
      if (!checked || !opened.isFile() || opened.nlink !== 1 || checked.dev !== opened.dev || checked.ino !== opened.ino ||
          info.dev !== opened.dev || info.ino !== opened.ino || info.size !== opened.size || info.mtimeMs !== opened.mtimeMs) {
        fail('review_file_changed')
      }
      const bytes = Buffer.alloc(opened.size)
      let read = 0
      while (read < bytes.length) {
        const count = readSync(fd, bytes, read, bytes.length - read, read)
        if (count === 0) fail('review_file_changed')
        read += count
      }
      const after = fstatSync(fd)
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) fail('review_file_changed')
      const blobId = createHash(hashLength === 64 ? 'sha256' : 'sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
      return toBlob(file, bytes, blobId)
    } catch (error) {
      if (error instanceof WorkspaceReviewError) throw error
      fail('review_file_unavailable')
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  function objectBlob(file: string, entry?: TreeEntry | IndexEntry): ReviewBlob | undefined {
    if (!entry) return
    const size = 'size' in entry ? entry.size : Number(git(['cat-file', '-s', entry.blobId], 128).toString().trim())
    if (!Number.isSafeInteger(size) || size < 0) fail('review_git_unavailable')
    if (size > fileBytes) return { blobId: entry.blobId, size, kind: 'large' }
    return toBlob(file, git(['cat-file', 'blob', entry.blobId], fileBytes + 128), entry.blobId)
  }

  function safeBlob(file: string, blob: ReviewBlob | undefined): boolean {
    return !blob || blob.kind !== 'redacted' && (blob.text === undefined || allowsContent(file, blob.text))
  }

  function sanitizeSnapshot(snapshot: ReviewSnapshot): ReviewSnapshot {
    return { ...snapshot, files: snapshot.files.filter(file => allowsFile(file.path) &&
      safeBlob(file.path, file.base) && safeBlob(file.path, file.head) && safeBlob(file.path, file.index) && safeBlob(file.path, file.committed)) }
  }

  function storedSnapshot(snapshotId: string): ReviewSnapshot {
    if (typeof snapshotId !== 'string' || !idPattern.test(snapshotId)) fail('review_snapshot_not_found')
    const row = db.prepare('SELECT data FROM workspace_review_snapshots WHERE scope = ? AND id = ?').get(scope, snapshotId)
    if (typeof row?.data !== 'string') fail('review_snapshot_not_found')
    return sanitizeSnapshot(JSON.parse(row.data) as ReviewSnapshot)
  }

  function capture(baseInput?: string, offsetInput?: number): ReviewSnapshot {
    const offset = validateOffset(offsetInput)
    const headRevision = repoHead()
    const baseRevision = baseInput ?? headRevision
    if (typeof baseRevision !== 'string' || !hex.test(baseRevision)) fail('review_invalid_revision')
    if (baseRevision !== headRevision) {
      try {
        if (git(['rev-parse', '--verify', baseRevision + '^{commit}'], 256).toString().trim() !== baseRevision) fail('review_invalid_revision')
      } catch { fail('review_invalid_revision') }
    }
    const baseEntries = tree(baseRevision)
    const headEntries = headRevision === baseRevision ? baseEntries : tree(headRevision)
    const indexed = index()
    const indexState = JSON.stringify([...indexed])
    const untracked = git(['ls-files', '-z', '--others', '--exclude-standard']).toString('utf8').split('\0').filter(allowsFile)
    const files = [...new Set([...baseEntries.keys(), ...headEntries.keys(), ...indexed.keys(), ...untracked])].sort()
    const snapshot: ReviewSnapshot = { snapshotId: randomUUID(), baseRevision, headRevision, offset, files: [] }
    let cursor = offset
    for (; cursor < Math.min(offset + pageFiles, files.length); cursor++) {
      const file = files[cursor]!
      const local = localEntry(file)
      if (local?.info.isDirectory()) continue
      const work = workingBlob(file, headRevision.length, local ?? null)
      const baseEntry = baseEntries.get(file)
      const headEntry = headEntries.get(file)
      const indexEntry = indexed.get(file)
      if (!safeBlob(file, work)) continue
      if (baseEntry?.blobId === headEntry?.blobId && baseEntry?.mode === headEntry?.mode &&
          headEntry?.blobId === indexEntry?.blobId && headEntry?.mode === indexEntry?.mode &&
          (indexEntry?.blobId === work?.blobId && work?.kind !== 'large')) continue
      const base = objectBlob(file, baseEntry)
      const committed = headEntry && headEntry.blobId === baseEntry?.blobId ? base : objectBlob(file, headEntry)
      const indexBlob = indexEntry && indexEntry.blobId === headEntry?.blobId ? committed : objectBlob(file, indexEntry)
      if (!safeBlob(file, base) || !safeBlob(file, indexBlob) || !safeBlob(file, committed)) continue
      const record: ReviewFile = { path: file, ...(base ? { base } : {}), ...(work ? { head: work } : {}),
        ...(committed ? { committed } : {}), ...(indexBlob ? { index: indexBlob } : {}) }
      const patch = patchBetween(base, work)
      const committedPatch = patchBetween(base, committed)
      const stagedPatch = patchBetween(committed, indexBlob)
      const workingPatch = patchBetween(indexBlob, work)
      if (patch) record.patch = patch
      if (committedPatch) record.committedPatch = committedPatch
      if (stagedPatch) record.stagedPatch = stagedPatch
      if (workingPatch) record.workingPatch = workingPatch
      snapshot.files.push(record)
      if (byteSize(snapshot) > pageBytes - 128) {
        snapshot.files.pop()
        if (snapshot.files.length) break
        delete record.patch
        delete record.committedPatch
        delete record.stagedPatch
        delete record.workingPatch
        snapshot.files.push(record)
        if (byteSize(snapshot) > pageBytes - 128) {
          for (const source of [record.base, record.head, record.index, record.committed]) if (source?.text !== undefined) {
            delete source.text
            source.kind = 'large'
          }
        }
      }
    }
    if (cursor < files.length) snapshot.nextOffset = cursor
    if (repoHead() !== headRevision || JSON.stringify([...index()]) !== indexState) fail('review_workspace_changed')
    db.prepare('INSERT INTO workspace_review_snapshots (scope, id, tenant_id, owner_id, agent_id, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(scope, snapshot.snapshotId, ...subject, now(), JSON.stringify(snapshot))
    return snapshot
  }

  function persistedThreads(): StoredThread[] {
    return db.prepare('SELECT data FROM workspace_review_threads WHERE scope = ? ORDER BY created_at, id')
      .all(scope).map(row => JSON.parse(String(row.data)) as StoredThread).filter(visibleThread)
  }

  function visibleThread(thread: StoredThread): boolean {
    const { anchor } = thread
    return allowsFile(anchor.path) && allowsContent(anchor.path, anchor.quote) && allowsContent(anchor.path, thread.body) &&
      thread.suggestions.every(suggestion => allowsContent(anchor.path, suggestion.body))
  }

  function storedThread(threadId: string, hidden = false): StoredThread {
    if (typeof threadId !== 'string' || !idPattern.test(threadId)) fail('review_thread_not_found')
    const row = db.prepare('SELECT data FROM workspace_review_threads WHERE scope = ? AND id = ?').get(scope, threadId)
    if (typeof row?.data !== 'string') fail('review_thread_not_found')
    const result = JSON.parse(row.data) as StoredThread
    if (!hidden && !visibleThread(result)) fail('review_thread_not_found')
    return result
  }

  function outdated(thread: StoredThread, state?: { head: string; indexed: Map<string, IndexEntry> }): boolean {
    try {
      const { anchor } = thread
      if ((state?.head ?? repoHead()) !== anchor.headRevision) return true
      const original = storedSnapshot(anchor.snapshotId).files.find(file => file.path === anchor.path)
      if (!original) return true
      const current = workingBlob(anchor.path, anchor.headRevision.length)
      return !safeBlob(anchor.path, current) || current?.blobId !== original.head?.blobId ||
        (state?.indexed ?? index()).get(anchor.path)?.blobId !== original.index?.blobId
    } catch { return true }
  }

  function view(thread: StoredThread, state?: { head: string; indexed: Map<string, IndexEntry> }): ReviewThread {
    const stale = outdated(thread, state)
    return { ...thread, outdated: stale, anchorState: stale ? 'Outdated' : 'Current' }
  }

  function views(threads: StoredThread[]) {
    if (threads.length === 0) return []
    let state: { head: string; indexed: Map<string, IndexEntry> }
    try { state = { head: repoHead(), indexed: index() } }
    catch { return threads.map(thread => ({ ...thread, outdated: true, anchorState: 'Outdated' as const })) }
    return threads.map(thread => view(thread, state))
  }

  function validateBody(file: string, body: string) {
    if (typeof body !== 'string' || !body.trim() || Buffer.byteLength(body) > 4096 || !allowsContent(file, body)) fail('review_invalid_comment')
  }

  function update(thread: StoredThread, version: number) {
    thread.anchor.threadVersion = version + 1
    const result = db.prepare('UPDATE workspace_review_threads SET version = ?, data = ? WHERE scope = ? AND id = ? AND version = ?')
      .run(thread.anchor.threadVersion, JSON.stringify(thread), scope, thread.threadId, version)
    if (result.changes !== 1) fail('review_thread_conflict')
  }

  return {
    browse(actorId: string, { path: directory = '', offset: requestedOffset }: { path?: string; offset?: number } = {}) {
      owner(actorId)
      const offset = validateOffset(requestedOffset)
      checkedRoot()
      const target = directory ? allowsDirectory(directory) && localEntry(directory) : { absolute: root, info: lstatSync(root) }
      if (!target || !target.info.isDirectory()) fail('review_path_unavailable')
      const names = readdirSync(target.absolute).sort()
      const entries: { name: string; path: string; kind: 'directory' | 'file'; size?: number }[] = []
      let cursor = 0
      let visible = 0
      for (; cursor < names.length; cursor++) {
        const name = names[cursor]!
        const file = directory ? directory + '/' + name : name
        if (!allowsDirectory(file)) continue
        const entry = localEntry(file)
        if (!entry || !entry.info.isDirectory() && !allowsFile(file)) continue
        if (visible++ < offset) continue
        if (entries.length === pageFiles) break
        if (entry.info.isDirectory()) entries.push({ name, path: file, kind: 'directory' })
        else {
          const content = workingBlob(file, 40, entry)
          if (content && safeBlob(file, content)) entries.push({ name, path: file, kind: 'file', size: content.size })
          else continue
        }
        if (byteSize({ entries }) > pageBytes - 128) {
          entries.pop()
          break
        }
      }
      return { path: directory, entries, offset, ...(cursor < names.length ? { nextOffset: visible - 1 } : {}) }
    },

    preview(actorId: string, { path: file, offset }: { path: string; offset?: number }): ReviewBlob & { path: string } {
      owner(actorId)
      if (validateOffset(offset) !== 0 || !allowsFile(file)) fail('review_path_unavailable')
      const content = workingBlob(file, 40)
      if (!content || !safeBlob(file, content)) fail('review_path_unavailable')
      return { path: file, ...content }
    },

    snapshot(actorId: string, options: { baseRevision?: string; offset?: number; snapshotId?: string } = {}) {
      owner(actorId)
      return options.snapshotId ? storedSnapshot(options.snapshotId) : capture(options.baseRevision, options.offset)
    },

    createDraft(actorId: string, input: { snapshotId: string; path: string; side: 'base' | 'head';
      startLine: number; endLine: number; body: string; blocking?: boolean }): ReviewThread {
      owner(actorId)
      if (!allowsFile(input.path) || !['base', 'head'].includes(input.side) || !Number.isSafeInteger(input.startLine) ||
          !Number.isSafeInteger(input.endLine) || input.startLine < 1 || input.endLine < input.startLine ||
          input.endLine - input.startLine > 49 || input.blocking !== undefined && typeof input.blocking !== 'boolean') fail('review_invalid_anchor')
      validateBody(input.path, input.body)
      const snapshot = storedSnapshot(input.snapshotId)
      const blob = snapshot.files.find(file => file.path === input.path)?.[input.side]
      if (blob?.text === undefined || !blob.blobId) fail('review_invalid_anchor')
      const lines = linesOf(blob.text)
      if (input.endLine > lines.length) fail('review_invalid_anchor')
      const quote = lines.slice(input.startLine - 1, input.endLine).join('\n')
      if (Buffer.byteLength(quote) > 8192) fail('review_invalid_anchor')
      const contextDigest = digest(JSON.stringify(lines.slice(Math.max(0, input.startLine - 4), input.endLine + 3)))
      const anchor: ReviewAnchor = { repositoryId, deviceId, workspaceId, worktreeId, baseRevision: snapshot.baseRevision,
        headRevision: snapshot.headRevision, snapshotId: snapshot.snapshotId, blobId: blob.blobId, path: input.path,
        side: input.side, startLine: input.startLine, endLine: input.endLine, quote, contextDigest, threadVersion: 1 }
      const thread: StoredThread = { threadId: randomUUID(), anchor, body: input.body, blocking: input.blocking ?? false,
        status: 'Draft', createdAt: now(), suggestions: [] }
      db.prepare('INSERT INTO workspace_review_threads (scope, id, tenant_id, owner_id, agent_id, version, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(scope, thread.threadId, ...subject, 1, thread.createdAt, JSON.stringify(thread))
      return view(thread)
    },

    publishDrafts(actorId: string, { threadIds }: { threadIds: readonly string[] }) {
      owner(actorId)
      if (!Array.isArray(threadIds) || !threadIds.length || threadIds.length > 20 || new Set(threadIds).size !== threadIds.length) {
        fail('review_invalid_batch')
      }
      const threads = threadIds.map(threadId => storedThread(threadId))
      if (threads.some(thread => thread.status !== 'Draft')) fail('review_thread_conflict')
      db.exec('SAVEPOINT workspace_review_publish')
      try {
        for (const thread of threads) {
          thread.status = 'Open'
          update(thread, thread.anchor.threadVersion)
        }
        const published = views(threads)
        const markup = commentMarkup({ trust: 'untrusted', comments: published })
        if (Buffer.byteLength(markup) > pageBytes) fail('review_invalid_batch')
        db.exec('RELEASE workspace_review_publish')
        return { markup, threads: published }
      } catch (error) {
        db.exec('ROLLBACK TO workspace_review_publish')
        db.exec('RELEASE workspace_review_publish')
        throw error
      }
    },

    hasBlockers(actorId: string): boolean {
      owner(actorId)
      return !!db.prepare(`SELECT 1 FROM workspace_review_threads WHERE scope = ?
        AND json_extract(data, '$.status') IN ('Draft', 'Open') AND json_extract(data, '$.blocking') = 1 LIMIT 1`).get(scope)
    },

    listThreads(actorId: string): ReviewThread[] {
      owner(actorId)
      return views(persistedThreads())
    },

    reply(actorId: string, { threadId, threadVersion, body }: { threadId: string; threadVersion: number; body: string }) {
      agent(actorId)
      const thread = storedThread(threadId)
      if (thread.status !== 'Open' || threadVersion !== thread.anchor.threadVersion) fail('review_thread_conflict')
      validateBody(thread.anchor.path, body)
      if (thread.suggestions.length >= 20) fail('review_reply_limit')
      thread.suggestions.push({ body, createdAt: now() })
      update(thread, threadVersion)
      return { threadId, threadVersion: thread.anchor.threadVersion, status: thread.status, blocking: thread.blocking }
    },

    resolve(actorId: string, { threadId, threadVersion }: { threadId: string; threadVersion: number }) {
      owner(actorId)
      const thread = storedThread(threadId, true)
      if (thread.status === 'Resolved' || threadVersion !== thread.anchor.threadVersion) fail('review_thread_conflict')
      thread.status = 'Resolved'
      thread.blocking = false
      update(thread, threadVersion)
      return visibleThread(thread) ? view(thread) : { threadId, threadVersion: thread.anchor.threadVersion, status: thread.status, blocking: thread.blocking }
    },

    forget(actorId: string) {
      owner(actorId)
      db.exec('SAVEPOINT workspace_review_forget')
      try {
        const threads = db.prepare('DELETE FROM workspace_review_threads WHERE scope = ?').run(scope).changes
        const snapshots = db.prepare('DELETE FROM workspace_review_snapshots WHERE scope = ?').run(scope).changes
        db.exec('RELEASE workspace_review_forget')
        return { threads: Number(threads), snapshots: Number(snapshots) }
      } catch (error) {
        db.exec('ROLLBACK TO workspace_review_forget')
        db.exec('RELEASE workspace_review_forget')
        throw error
      }
    }
  }
}
