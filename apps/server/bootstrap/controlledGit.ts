import { execFile, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, linkSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { ExecutionScope } from '../../../packages/core/contracts/execution.js'
import { createWriterLocks, type WriterDomain } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteWriterLocks.js'
import { safeRepositoryText } from './repositoryGit.js'

export interface GitBinding {
  readonly workspaceId: string
  readonly taskId: string
  readonly sessionId: string
  readonly worktreeId?: string
}
export interface GitVersion { readonly head: string; readonly snapshot: string }
export interface GitWorkspace {
  readonly workspaceId: string
  readonly root: string
  readonly worktreeDirectory?: string
  readonly remoteIds?: readonly string[]
}
export interface GitRemoteRequest {
  readonly workspaceId: string
  readonly root: string
  readonly remoteId: string
  readonly ref: string
}
export interface ControlledGitPush {
  read(request: GitRemoteRequest): Promise<string | null>
  /** Atomically require expectedRemote and reject non-fast-forward updates. */
  compareAndSwap(request: GitRemoteRequest & { head: string; expectedRemote: string | null }): Promise<string>
}
export interface ControlledGitOptions {
  readonly db: DatabaseSync
  readonly scope: ExecutionScope
  readonly now: () => number
  readonly workspaces: readonly GitWorkspace[]
  readonly push?: ControlledGitPush
  /** Host-local process and directory-handle check. Uncertain or incomplete checks fail closed. */
  readonly worktreeIdle?: (binding: GitBinding, root: string) => boolean | undefined
  /** Shared R6 writer key, when the session is managed by that dispatcher. */
  readonly sessionResource?: (binding: GitBinding) => string
}
export interface GitWorktree {
  readonly workspaceId: string
  readonly worktreeId: string
  readonly taskId: string
  readonly sessionId: string
  readonly createdAt: number
}
export type GitCleanupPreview = { eligible: true; version: GitVersion } | {
  eligible: false
  reason: 'process_unverified' | 'worktree_unverified' | 'working_changes' | 'local_commits' | 'current_worktree'
}
type GitSnapshot = { version: GitVersion; entries: Map<string, string>; index: string; status: string; headRef: string }
type WorktreeRecord = GitWorktree & { root: string; repository: string; head: string; snapshot: string }
type Resolved = { configuration: GitWorkspace; root: string; common: string; gitDir: string; record?: WorktreeRecord }

const invalid = (): never => { throw new AgentConsoleError('invalid_request') }
const denied = (): never => { throw new AgentConsoleError('forbidden') }
const conflict = (): never => { throw new AgentConsoleError('conflict') }
const uncertain = (): never => { throw new AgentConsoleError('unavailable') }
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const identity = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const refPattern = /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,229}$/u
const validRef = (ref: string) => typeof ref === 'string' && refPattern.test(ref) && !ref.includes('..') &&
  ref.split('/').every(part => !!part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'))
const digest = (body: string | Buffer) => createHash('sha256').update(body).digest('hex')
const gitParameters = ['--no-pager', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
  '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-c', 'submodule.recurse=false',
  '-c', 'fetch.recurseSubmodules=false', '-c', 'core.quotePath=false', '-c', 'commit.gpgSign=false', '-c', 'push.gpgSign=false',
  '-c', 'credential.helper=', '-c', 'credential.interactive=never', '-c', 'http.followRedirects=false',
  '-c', 'protocol.ext.allow=never', '-c', 'core.logAllRefUpdates=true', '-c', 'core.untrackedCache=false', '-c', 'core.splitIndex=false']
const baseEnvironment = (network = false): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:path|systemroot|windir|tmp|temp|tmpdir|homedrive|homepath|home|userprofile|localappdata)$/iu.test(key)) env[key] = value
  }
  return { ...env, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_COUNT: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: network ? 'https' : '', GIT_LITERAL_PATHSPECS: '1' }
}
function git(root: string, args: readonly string[], options: { ok?: number; indexFile?: string; input?: Buffer | string } = {}) {
  const env = baseEnvironment()
  if (options.indexFile) env.GIT_INDEX_FILE = options.indexFile
  if (args[0] === 'check-ignore') delete env.GIT_LITERAL_PATHSPECS
  const result = spawnSync('git', [...gitParameters, ...args], { cwd: root, env, input: options.input, encoding: 'utf8',
    windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })
  if (result.error || result.signal || (result.status !== 0 && result.status !== options.ok)) return uncertain()
  if (result.stdout.includes('\ufffd')) return uncertain()
  return { status: result.status, output: result.stdout }
}
const gitText = (root: string, ...args: string[]) => git(root, args).output.trimEnd()
const keyPath = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
const samePath = (a: string, b: string) => keyPath(path.normalize(a)) === keyPath(path.normalize(b))
function inside(root: string, value: string) {
  const relative = path.relative(root, value)
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}
function canonical(value: string) {
  if (!path.isAbsolute(value)) return denied()
  const absolute = path.resolve(value)
  const resolved = realpathSync.native(absolute)
  if (!samePath(absolute, resolved)) return denied()
  const base = path.parse(absolute).root
  let current = base
  for (const part of absolute.slice(base.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    if (lstatSync(current).isSymbolicLink()) return denied()
  }
  return resolved
}
function optionalStat(value: string) {
  try { return lstatSync(value) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
function currentCommit(root: string) {
  const head = gitText(root, 'rev-parse', '--verify', 'HEAD^{commit}')
  if (!sha.test(head)) return uncertain()
  return head
}
function currentHeadRef(root: string) {
  const branch = git(root, ['symbolic-ref', '--quiet', '--no-recurse', 'HEAD'], { ok: 1 })
  if (branch.status === 1) return 'HEAD'
  const value = branch.output.trimEnd()
  if (!validRef(value)) return denied()
  return value
}
function checkConfig(root: string) {
  const output = git(root, ['config', '--local', '--no-includes', '--null', '--list']).output
  for (const row of output.split('\0').filter(Boolean)) {
    const key = row.split('\n', 1)[0]?.toLowerCase() ?? ''
    if (/^(?:include(?:if)?\.|filter\.|url\.|http\.|credential\.|alias\.|diff\.|merge\.|gpg\.|protocol\.|maintenance\.|submodule\.|extensions\.worktreeconfig|extensions\.partialclone|extensions\.refstorage|core\.(?:worktree|attributesfile|excludesfile|sshcommand)|remote\..*\.(?:promisor|partialclonefilter|vcs|proxy|receivepack|uploadpack)|fsck\.)/u.test(key)) {
      return denied()
    }
  }
}

function inspectRoot(dir: string, repository?: string) {
  const root = canonical(dir)
  if (!lstatSync(root).isDirectory()) return denied()
  const marker = lstatSync(path.join(root, '.git'))
  if (!(repository ? marker.isFile() : marker.isDirectory()) || marker.isSymbolicLink()) return denied()
  checkConfig(root)
  const top = canonical(gitText(root, 'rev-parse', '--show-toplevel'))
  const common = canonical(gitText(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
  const gitDir = canonical(gitText(root, 'rev-parse', '--absolute-git-dir'))
  if (!samePath(root, top) || !samePath(common, repository ?? path.join(root, '.git')) ||
    (repository ? !samePath(path.dirname(gitDir), path.join(common, 'worktrees')) : !samePath(common, gitDir))) return denied()
  for (const suffix of ['objects/info/alternates', 'objects/info/http-alternates', 'info/grafts']) {
    if (optionalStat(path.join(common, suffix))) return denied()
  }
  return { root, common, gitDir }
}
function guardRepositoryState(gitDir: string, common: string) {
  for (const name of ['HEAD.lock', 'index.lock', 'MERGE_HEAD', 'AUTO_MERGE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'BISECT_LOG', 'rebase-apply', 'rebase-merge', 'sequencer', 'config.worktree']) {
    if (optionalStat(path.join(gitDir, name))) return conflict()
  }
  if (optionalStat(path.join(common, 'config.lock'))) return conflict()
}
function fileName(value: string) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..' &&
      !/^\.git(?:~[0-9]+)?$/iu.test(part) && !/[. ]$/u.test(part) &&
      !/[\u0000-\u001f\u007f\ufffd<>:"\\|?*]/u.test(part) &&
      !/^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/iu.test(part))
}
function fullFile(root: string, name: string) {
  if (!fileName(name)) return denied()
  const result = path.join(root, ...name.split('/'))
  const parent = path.dirname(result)
  if (!samePath(parent, root)) {
    let candidate = parent
    while (!optionalStat(candidate)) {
      candidate = path.dirname(candidate)
      if (!inside(root, candidate) && !samePath(root, candidate)) return denied()
    }
    canonical(candidate)
    if (!lstatSync(candidate).isDirectory()) return denied()
  }
  return result
}
function fileState(target: string, takeBytes: (length: number) => void = () => {}) {
  const before = optionalStat(target)
  if (!before) return 'missing'
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) return denied()
  if (before.size > 64 * 1024 * 1024) return uncertain()
  takeBytes(before.size)
  const bytes = readFileSync(target)
  const after = lstatSync(target)
  if (!after.isFile() || after.nlink !== 1 || after.size !== before.size || before.ino !== after.ino ||
    before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || bytes.length !== before.size) return conflict()
  return (before.mode & 0o777) + ':' + digest(bytes)
}
function indexListing(root: string) {
  const index = git(root, ['ls-files', '--stage', '-z']).output
  if (git(root, ['ls-files', '-v', '-z']).output.split('\0').some(row => !!row && !row.startsWith('H '))) return denied()
  const tracked = index.split('\0').filter(Boolean).map(row => {
    const entry = /^100(?:644|755) ([0-9a-f]{40}|[0-9a-f]{64}) 0\t(.+)$/su.exec(row)
    if (!entry?.[2]) return denied()
    return entry[2]
  })
  return { index, tracked }
}
function snapshot(resolved: Resolved, ignored = false): GitSnapshot {
  const { root, gitDir, common } = resolved
  guardRepositoryState(gitDir, common)
  const head = currentCommit(root)
  const headRef = currentHeadRef(root)
  const { index, tracked } = indexListing(root)
  const statusArgs = ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', ...(ignored ? ['--ignored=matching'] : [])]
  const status = git(root, statusArgs).output
  const others = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).output.split('\0').filter(Boolean)
  const entries = new Map<string, string>()
  let total = 0
  for (const name of [...new Set([...tracked, ...others])].sort()) {
    entries.set(name, fileState(fullFile(root, name), size => {
      total += size
      if (total > 256 * 1024 * 1024) return uncertain()
    }))
  }
  if (currentCommit(root) !== head || currentHeadRef(root) !== headRef || git(root, ['ls-files', '--stage', '-z']).output !== index ||
    git(root, statusArgs).output !== status) return conflict()
  return { version: { head, snapshot: digest(JSON.stringify([keyPath(root), head, headRef, index, status, [...entries]])) }, entries, index, status, headRef }
}
function compare(resolved: Resolved, expected: GitVersion) {
  if (!expected || !sha.test(expected.head) || !/^[a-f0-9]{64}$/u.test(expected.snapshot)) return invalid()
  const observed = snapshot(resolved)
  if (observed.version.head !== expected.head || observed.version.snapshot !== expected.snapshot) return conflict()
  return observed
}
function publicError(error: unknown): never {
  if (error instanceof AgentConsoleError) throw error
  return uncertain()
}
function checked<T>(run: () => T): T {
  try { return run() }
  catch (error) { return publicError(error) }
}
function cleanMessage(message: string) {
  if (typeof message !== 'string' || !message.trim() || message.length > 4000 || !safeRepositoryText(message)) return invalid()
  return message
}
function editFile(resolved: Resolved, observed: GitSnapshot, edit: { path: string; content: string }) {
  if (!edit || typeof edit.content !== 'string' || Buffer.byteLength(edit.content) > 1024 * 1024 ||
    !safeRepositoryText(edit.content) || !fileName(edit.path) ||
    /(?:^|\/)(?:\.env(?:\.|$)|\.gitattributes$|\.gitmodules$|\.gitconfig$|(?:secrets?|credentials?)(?:[./]|$)|id_(?:rsa|ed25519)(?:[./]|$))/iu.test(edit.path)) return invalid()
  const target = fullFile(resolved.root, edit.path)
  canonical(path.dirname(target))
  const previous = observed.entries.get(edit.path)
  const tracked = observed.index.split('\0').some(entry => entry.slice(entry.indexOf('\t') + 1) === edit.path)
  if ((!tracked && (previous !== undefined || optionalStat(target))) || (tracked && previous === 'missing')) return conflict()
  if (!tracked && git(resolved.root, ['check-ignore', '-z', '--stdin'], { ok: 1, input: edit.path + '\0' }).status === 0) return denied()
  const base = path.join(path.dirname(target), '.shiloh-edit-' + randomUUID())
  const pending = base + '.new'
  const backup = base + '.original'
  let displaced = false
  try {
    writeFileSync(pending, edit.content, { flag: 'wx', mode: tracked ? lstatSync(target).mode & 0o777 : 0o644 })
    if (currentCommit(resolved.root) !== observed.version.head || currentHeadRef(resolved.root) !== observed.headRef ||
      fileState(target) !== (previous ?? 'missing')) return conflict()
    if (tracked) {
      renameSync(target, backup)
      displaced = true
      if (fileState(backup) !== previous) return conflict()
    }
    // A competing file created after the rename wins. Never replace that file.
    try { linkSync(pending, target) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return conflict()
      throw error
    }
    if (displaced && fileState(backup) !== previous) return conflict()
    if (displaced) unlinkSync(backup)
    displaced = false
  } finally {
    if (displaced) {
      // If the target was recreated by another writer, retain both versions.
      try { linkSync(backup, target); unlinkSync(backup) } catch { /* retain original for recovery */ }
    }
    if (optionalStat(pending)) unlinkSync(pending)
  }
}

function applyCommit(resolved: Resolved, observed: GitSnapshot, request: { message: string; paths: readonly string[] },
  verifiedNewPath: (file: string, state: string) => boolean, publish: (head: string, parent: string) => void) {
  const { root, gitDir } = resolved
  if (!request || !Array.isArray(request.paths) || !request.paths.length || request.paths.length > 64 ||
    new Set(request.paths).size !== request.paths.length) return invalid()
  const message = cleanMessage(request.message)
  if (git(root, ['diff', '--cached', '--quiet', '--no-ext-diff', 'HEAD', '--'], { ok: 1 }).status !== 0) return conflict()
  const tracked = new Set(observed.index.split('\0').filter(Boolean).map(row => row.slice(row.indexOf('\t') + 1)))
  const approvedBlobs = new Map<string, string>()
  for (const name of request.paths) {
    if (!editableName(name)) return invalid()
    const target = fullFile(root, name)
    const expectedState = observed.entries.get(name)
    if (!expectedState || (!tracked.has(name) && !verifiedNewPath(name, expectedState))) return denied()
    if (expectedState !== 'missing') {
      const file = readFileSync(target)
      if (file.length > 1024 * 1024 || !safeRepositoryText(file.toString('utf8')) ||
        expectedState.split(':')[1] !== digest(file)) return denied()
      const blob = git(root, ['hash-object', '--stdin', '--path=' + name], { input: file }).output.trimEnd()
      if (!sha.test(blob)) return uncertain()
      approvedBlobs.set(name, blob)
    }
  }

  const index = path.join(gitDir, 'index')
  const lock = index + '.lock'
  const temporary = path.join(gitDir, 'shiloh-index-' + randomUUID())
  const originalIndex = optionalStat(index) ? fileState(index) : 'missing'
  const indexContents = originalIndex === 'missing' ? undefined : readFileSync(index)
  const descriptor = openSync(lock, 'wx', 0o600)
  closeSync(descriptor)
  let ownLock = true
  try {
    if (fileState(index) !== originalIndex || currentCommit(root) !== observed.version.head ||
      currentHeadRef(root) !== observed.headRef || indexListing(root).index !== observed.index) return conflict()
    if (indexContents) writeFileSync(temporary, indexContents, { flag: 'wx', mode: 0o600 })
    else git(root, ['read-tree', observed.version.head], { indexFile: temporary })
    git(root, ['add', '--', ...request.paths], { indexFile: temporary })
    for (const name of request.paths) {
      if (fileState(fullFile(root, name)) !== observed.entries.get(name)) return conflict()
    }
    const changed = git(root, ['diff', '--cached', '--name-only', '-z', '--no-renames', '--no-ext-diff', observed.version.head, '--'],
      { indexFile: temporary }).output.split('\0').filter(Boolean)
    if (!changed.length || changed.some(name => !request.paths.includes(name))) return conflict()
    // Validate the actual staged text as well, including path attribute conversions.
    for (const name of changed) {
      if (observed.entries.get(name) === 'missing') continue
      const staged = git(root, ['rev-parse', '--verify', ':' + name], { indexFile: temporary }).output.trimEnd()
      if (staged !== approvedBlobs.get(name)) return conflict()
      const blob = git(root, ['cat-file', 'blob', staged]).output
      if (!safeRepositoryText(blob) || Buffer.byteLength(blob) > 1024 * 1024) return denied()
    }
    const tree = git(root, ['write-tree'], { indexFile: temporary }).output.trimEnd()
    if (!sha.test(tree)) return uncertain()
    const head = git(root, ['commit-tree', tree, '-p', observed.version.head, '-F', '-'], { input: message }).output.trimEnd()
    if (!sha.test(head)) return uncertain()
    writeFileSync(lock, readFileSync(temporary))
    // Ref compare-and-swap leaves a concurrent ref update alone. The regular Git
    // index lock excludes concurrent staging until the new index is installed.
    if (currentHeadRef(root) !== observed.headRef) return conflict()
    if (git(root, ['update-ref', '--no-deref', '-m', 'shiloh controlled commit', observed.headRef, head, observed.version.head], { ok: 1 }).status !== 0) return conflict()
    renameSync(lock, index)
    ownLock = false
    publish(head, observed.version.head)
  } finally {
    if (ownLock) unlinkSync(lock)
    if (optionalStat(temporary)) unlinkSync(temporary)
  }
}
function editableName(name: string) {
  return fileName(name) &&
    !/(?:^|\/)(?:\.[^/]+|(?:secrets?|credentials?)(?:[./]|$)|id_(?:rsa|ed25519)(?:[./]|$))/iu.test(name)
}
const worktreeColumns = 'workspace_id AS workspaceId, worktree_id AS worktreeId, task_id AS taskId, session_id AS sessionId, created_at AS createdAt'
function registeredWorktree(resolved: Resolved, branch?: string) {
  if (!resolved.record) return false
  const listing = git(resolved.root, ['worktree', 'list', '--porcelain', '-z']).output
  const blocks = listing.split('\0\0')
  const root = resolved.root
  const records = blocks.map(block => block.split('\0')).filter(record => {
    const first = record[0]
    return !!first?.startsWith('worktree ') && samePath(first.slice(9), root)
  })
  const record = records.length === 1 ? records[0] : undefined
  return !!record && record.includes(branch ? 'branch ' + branch : 'detached') &&
    record.some(row => /^HEAD [a-f0-9]+$/u.test(row)) && !record.some(row => /^(?:locked|prunable|bare)(?: |$)/u.test(row))
}
function inventoryMatches(root: string, tracked: Iterable<string>) {
  const paths = new Set<string>(['.git'])
  for (const name of tracked) {
    for (let relative = name; relative !== '.'; relative = path.posix.dirname(relative)) paths.add(relative)
  }
  function visit(directory: string, prefix: string): boolean {
    return readdirSync(directory, { withFileTypes: true }).every(entry => {
      const relative = prefix + entry.name
      if (!paths.delete(relative) || entry.isSymbolicLink() || !(entry.isFile() || entry.isDirectory())) return false
      return !entry.isDirectory() || visit(path.join(directory, entry.name), relative + '/')
    })
  }
  return visit(root, '') && paths.size === 0
}
function removePreview(resolved: Resolved, idle: () => boolean | undefined): GitCleanupPreview {
  const record = resolved.record
  if (!record) return { eligible: false, reason: 'current_worktree' }
  if (samePath(resolved.root, process.cwd()) || inside(resolved.root, process.cwd())) return { eligible: false, reason: 'current_worktree' }
  if (!registeredWorktree(resolved) || !sha.test(record.head) || !record.snapshot) return { eligible: false, reason: 'worktree_unverified' }
  const state = snapshot(resolved, true)
  if (state.status || !inventoryMatches(resolved.root, state.entries.keys())) return { eligible: false, reason: 'working_changes' }
  const log = git(resolved.root, ['reflog', 'show', '--format=%H', 'HEAD']).output.trimEnd()
  if (state.version.head !== record.head || !log || log.split('\n').some(entry => entry !== record.head)) {
    return { eligible: false, reason: 'local_commits' }
  }
  if (state.version.snapshot !== record.snapshot) return { eligible: false, reason: 'working_changes' }
  if (idle() !== true) return { eligible: false, reason: 'process_unverified' }
  return { eligible: true, version: state.version }
}

/** Only trusted host configuration may supply filesystem roots or push adapters. */
export function createControlledGit(options: ControlledGitOptions) {
  const { db, scope, now } = options
  const owner = [scope.tenantId, scope.ownerUserId] as const
  const writer = createWriterLocks(db, scope, now)
  const configurations = new Map<string, GitWorkspace>()
  const roots = new Set<string>()
  for (const workspace of options.workspaces) {
    if (!identity.test(workspace.workspaceId) || configurations.has(workspace.workspaceId) || !path.isAbsolute(workspace.root) ||
      (workspace.worktreeDirectory !== undefined && !path.isAbsolute(workspace.worktreeDirectory)) ||
      workspace.remoteIds?.some(id => !identity.test(id))) return invalid()
    const rootKey = keyPath(path.resolve(workspace.root))
    if (roots.has(rootKey)) return invalid()
    roots.add(rootKey)
    configurations.set(workspace.workspaceId, { ...workspace, ...(workspace.remoteIds ? { remoteIds: [...workspace.remoteIds] } : {}) })
  }
  const lookup = db.prepare(`SELECT ${worktreeColumns}, root, repository, head, snapshot FROM controlled_git_worktrees
    WHERE tenant_id=? AND owner_user_id=? AND workspace_id=? AND worktree_id=?`)
  const list = db.prepare(`SELECT ${worktreeColumns} FROM controlled_git_worktrees
    WHERE tenant_id=? AND owner_user_id=? AND workspace_id=? ORDER BY created_at, worktree_id`)
  const insert = db.prepare('INSERT INTO controlled_git_worktrees VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const stamp = db.prepare('UPDATE controlled_git_worktrees SET snapshot=? WHERE tenant_id=? AND owner_user_id=? AND workspace_id=? AND worktree_id=?')
  const remove = db.prepare('DELETE FROM controlled_git_worktrees WHERE tenant_id=? AND owner_user_id=? AND workspace_id=? AND worktree_id=?')
  const getEdit = db.prepare(`SELECT file_state FROM controlled_git_edits WHERE tenant_id=? AND owner_user_id=?
    AND workspace_id=? AND task_id=? AND session_id=? AND root=? AND file=?`)
  const putEdit = db.prepare(`INSERT INTO controlled_git_edits VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT DO UPDATE SET file_state=excluded.file_state`)
  const saveCommit = db.prepare('INSERT OR IGNORE INTO controlled_git_commits VALUES (?,?,?,?,?)')
  const lookupCommit = db.prepare('SELECT parent FROM controlled_git_commits WHERE tenant_id=? AND owner_user_id=? AND repository=? AND head=?')
  const removeEdits = db.prepare('DELETE FROM controlled_git_edits WHERE tenant_id=? AND owner_user_id=? AND root=?')
  const editKey = (binding: GitBinding, root: string) => [...owner, binding.workspaceId, binding.taskId, binding.sessionId, root] as const

  function configuration(id: string) {
    if (typeof id !== 'string' || !identity.test(id)) return invalid()
    return configurations.get(id) ?? denied()
  }
  function resolve(binding: GitBinding): Resolved {
    if (!binding || typeof binding.taskId !== 'string' || !identity.test(binding.taskId) ||
      typeof binding.sessionId !== 'string' || !identity.test(binding.sessionId)) return invalid()
    const config = configuration(binding.workspaceId)
    const main = inspectRoot(config.root)
    if (binding.worktreeId === undefined) return { configuration: config, ...main }
    if (typeof binding.worktreeId !== 'string' || !uuid.test(binding.worktreeId)) return invalid()
    const record = lookup.get(...owner, config.workspaceId, binding.worktreeId) as WorktreeRecord | undefined
    if (record?.taskId !== binding.taskId || record.sessionId !== binding.sessionId ||
      !samePath(record.repository, main.common) || !config.worktreeDirectory ||
      !samePath(record.root, path.join(canonical(config.worktreeDirectory), record.worktreeId))) return denied()
    return { configuration: config, ...inspectRoot(record.root, record.repository), record }
  }
  function acquire(binding: GitBinding, resolved: Resolved) {
    const executionId = 'controlled-git-' + randomUUID()
    const resources: [WriterDomain, string][] = [['session', options.sessionResource?.(binding) ?? binding.sessionId],
      ['worktree', keyPath(resolved.root)], ['refs', keyPath(resolved.common)]]
    const claimed: [WriterDomain, string][] = []
    const release = () => {
      for (const [domain, resource] of claimed.reverse()) writer.release(domain, resource, executionId)
    }
    try {
      for (const [domain, resource] of resources) {
        if (writer.owner(domain, resource)) return conflict()
        writer.acquire(domain, resource, executionId)
        claimed.push([domain, resource])
      }
      return release
    } catch (error) {
      release()
      // The UNIQUE lock constraint also arbitrates races between host processes.
      if ((error as NodeJS.ErrnoException).code === 'ERR_SQLITE_ERROR') return conflict()
      throw error
    }
  }
  function write<T>(binding: GitBinding, run: (resolved: Resolved) => T) {
    return checked(() => {
      const resolved = resolve(binding)
      const release = acquire(binding, resolved)
      try { return run(resolve(binding)) }
      finally { release() }
    })
  }
  function preview(binding: GitBinding, resolved: Resolved) {
    try { return removePreview(resolved, () => options.worktreeIdle?.(binding, resolved.root)) }
    catch { return { eligible: false, reason: 'worktree_unverified' } as const }
  }
  return {
    repairVersion(binding: GitBinding, ref: string, source: string) {
      const resolved=resolve(binding)
      const observed=snapshot(resolved)
      if (observed.headRef!==ref || observed.status || !editableName(source) || !observed.entries.has(source) ||
          !observed.index.split('\0').some(line=>line.startsWith('100644 ') && line.endsWith('\t'+source))) return conflict()
      return observed.version
    },
    authorizedRoot(binding: GitBinding) { return checked(() => resolve(binding).root) },
    listWorktrees(workspaceId: string): GitWorktree[] {
      configuration(workspaceId)
      return list.all(...owner, workspaceId) as unknown as GitWorktree[]
    },
    version(binding: GitBinding) { return checked(() => snapshot(resolve(binding)).version) },
    edit(binding: GitBinding, expected: GitVersion, edit: { path: string; content: string }) {
      return write(binding, resolved => {
        if (!edit || !editableName(edit.path)) return invalid()
        editFile(resolved, compare(resolved, expected), edit)
        const state = snapshot(resolved)
        const file = state.entries.get(edit.path)
        if (!file || file === 'missing') return conflict()
        putEdit.run(...editKey(binding, resolved.root), edit.path, file)
        return state.version
      })
    },
    commit(binding: GitBinding, expected: GitVersion, request: { message: string; paths: readonly string[] }) {
      return write(binding, resolved => {
        applyCommit(resolved, compare(resolved, expected), request,
          (file, state) => getEdit.get(...editKey(binding, resolved.root), file)?.file_state === state,
          (head, parent) => saveCommit.run(...owner, keyPath(resolved.common), head, parent))
        return snapshot(resolved).version
      })
    },
    async push(binding: GitBinding, expected: GitVersion, request: { remoteId: string; ref: string; expectedRemote: string | null },
      ensureCurrent: () => void = () => {}): Promise<{ head: string; remoteHead: string }> {
      try {
        if (!request || typeof request.remoteId !== 'string' || !identity.test(request.remoteId) ||
          !validRef(request.ref) || (request.expectedRemote !== null &&
            (typeof request.expectedRemote !== 'string' || !sha.test(request.expectedRemote)))) return invalid()
        const initial = resolve(binding)
        const adapter = options.push
        if (!adapter || !initial.configuration.remoteIds?.includes(request.remoteId)) return denied()
        const release = acquire(binding, initial)
        try {
          const resolved = resolve(binding)
          const version = compare(resolved, expected).version
          ensureCurrent()
          const target = { workspaceId: binding.workspaceId, root: resolved.root, remoteId: request.remoteId, ref: request.ref }
          let observedRemote: string | null
          try { observedRemote = await adapter.read(target) }
          catch { return uncertain() }
          if (observedRemote !== request.expectedRemote) return conflict()
          compare(resolve(binding), expected)
          if (!observedRemote && (!resolved.record?.snapshot || !registeredWorktree(resolved))) return denied()
          const base = observedRemote ?? resolved.record?.head
          if (!base || !sha.test(base) || version.head === base) return conflict()
          let cursor = version.head
          const visited = new Set<string>()
          while (cursor !== base) {
            if (visited.size >= 256 || visited.has(cursor)) return denied()
            visited.add(cursor)
            const parent = lookupCommit.get(...owner, keyPath(resolved.common), cursor)?.parent
            if (typeof parent !== 'string' || !sha.test(parent)) return denied()
            cursor = parent
          }
          if (observedRemote && git(resolved.root, ['merge-base', '--is-ancestor', observedRemote, version.head], { ok: 1 }).status !== 0) return conflict()
          ensureCurrent()
          let remoteHead: string
          try { remoteHead = await adapter.compareAndSwap({ ...target, head: version.head, expectedRemote: observedRemote }) }
          catch { return uncertain() }
          if (remoteHead !== version.head) return uncertain()
          return { head: version.head, remoteHead }
        } finally { release() }
      } catch (error) { return publicError(error) }
    },
    createWorktree(binding: GitBinding, expected: GitVersion, runId?: string): { worktreeId: string; version: GitVersion } {
      return write(binding, resolved => {
        if (resolved.record || !resolved.configuration.worktreeDirectory) return denied()
        const { version } = compare(resolved, expected)
        const directory = canonical(resolved.configuration.worktreeDirectory)
        if (!lstatSync(directory).isDirectory() || samePath(directory, resolved.root) || inside(resolved.root, directory)) return denied()
        if (runId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u.test(runId)) return invalid()
        const branch = runId === undefined ? undefined : 'shiloh/run/' + runId
        const worktreeId = randomUUID()
        const root = path.join(directory, worktreeId)
        if (optionalStat(root)) return conflict()
        insert.run(...owner, binding.workspaceId, worktreeId, binding.taskId, binding.sessionId, root,
          resolved.common, version.head, '', now())
        git(resolved.root, ['worktree', 'add', ...(branch ? ['-b', branch] : ['--detach']), '--', root, version.head])
        const created = resolve({ ...binding, worktreeId })
        const baseline = snapshot(created)
        if (baseline.status || baseline.version.head !== version.head ||
            (branch && !registeredWorktree(created, 'refs/heads/' + branch))) return uncertain()
        stamp.run(baseline.version.snapshot, ...owner, binding.workspaceId, worktreeId)
        return { worktreeId, version: baseline.version }
      })
    },
    previewCleanup(binding: GitBinding): GitCleanupPreview {
      return checked(() => preview(binding, resolve(binding)))
    },
    cleanup(binding: GitBinding, expected: GitVersion) {
      return write(binding, resolved => {
        if (!resolved.record || !binding.worktreeId) return denied()
        compare(resolved, expected)
        const decision = preview(binding, resolved)
        if (!decision.eligible || decision.version.head !== expected.head || decision.version.snapshot !== expected.snapshot) return conflict()
        const finalState = snapshot(resolved, true)
        if (finalState.status || finalState.version.snapshot !== expected.snapshot ||
          !inventoryMatches(resolved.root, finalState.entries.keys())) return conflict()
        // The parent checkout drives removal, so Git never removes its own cwd.
        git(resolved.configuration.root, ['worktree', 'remove', '--', resolved.root])
        removeEdits.run(...owner, resolved.root)
        remove.run(...owner, binding.workspaceId, binding.worktreeId)
      })
    },
  }
}

/** Fail closed on systems without a process table or when a relevant process is opaque. */
export function createLocalWorktreeIdleCheck(): NonNullable<ControlledGitOptions['worktreeIdle']> {
  return (_binding, root) => {
    if (process.platform === 'win32') {
      // Process enumeration can disprove idleness. Windows lacks a built-in cwd/handle listing
      // that can prove idleness across all processes, so an unobserved holder remains uncertain.
      try {
        const system = process.env.SystemRoot
        if (!system || !path.isAbsolute(system)) return undefined
        const powershell = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const script = "$ErrorActionPreference='Stop'; Get-CimInstance -ClassName Win32_Process | Select-Object -Property ExecutablePath | ConvertTo-Json -Compress"
        const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
          shell: false, windowsHide: true, encoding: 'utf8', timeout: 3000, maxBuffer: 2 * 1024 * 1024,
        })
        if (result.status !== 0) return undefined
        const processes: unknown = JSON.parse(result.stdout)
        if (!Array.isArray(processes)) return undefined
        for (const entry of processes) {
          if (typeof entry?.ExecutablePath === 'string' &&
              (samePath(entry.ExecutablePath, root) || inside(root, entry.ExecutablePath))) return false
        }
      } catch { return undefined }
      return undefined
    }
    if (process.platform !== 'linux' || !process.getuid) return undefined
    try {
      const current = process.getuid()
      for (const pid of readdirSync('/proc').filter(entry => /^[1-9][0-9]*$/u.test(entry))) {
        const processDirectory = '/proc/' + pid
        try {
          const info = readFileSync(processDirectory + '/status', 'utf8')
          const match = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/mu.exec(info)
          if (!match) return undefined
          if (!match.slice(1).map(Number).includes(current)) {
            // Different accounts can still hold this directory if it is shared.
            if ((lstatSync(root).mode & 0o077) !== 0) return undefined
            continue
          }
          if (/^State:\s+(?:Z|X)\b/mu.test(info)) continue
          const fdDirectory = processDirectory + '/fd'
          for (const entry of ['cwd', 'root', 'exe', ...readdirSync(fdDirectory).map(fd => 'fd/' + fd)]) {
            try {
              const location = readlinkSync(processDirectory + '/' + entry).replace(/ \(deleted\)$/u, '')
              if (path.isAbsolute(location) && (samePath(root, location) || inside(root, location))) return false
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT' && entry.startsWith('fd/')) continue
              throw error
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !optionalStat(processDirectory)) continue
          return undefined
        }
      }
      return true
    } catch { return undefined }
  }
}

export interface GitPushTarget {
  readonly workspaceId: string
  readonly remoteId: string
  readonly ref: string
  readonly url: string
}
function remoteGit(root: string, args: readonly string[], noMatch = false) {
  const env = baseEnvironment(true)
  for (const name of Object.keys(env)) {
    if (/^(?:home|homedrive|homepath|userprofile|localappdata)$/iu.test(name)) delete env[name]
  }
  env.HOME = process.platform === 'win32' ? 'NUL' : '/dev/null'
  return new Promise<{ output: string; missing: boolean }>((resolve, reject) => {
    execFile('git', [...gitParameters, ...args], { cwd: root, env, encoding: 'utf8', windowsHide: true,
      timeout: 30_000, maxBuffer: 128 * 1024 }, (error, output) => {
      if (error && !(noMatch && error.code === 2)) return reject(new AgentConsoleError('unavailable'))
      resolve({ output, missing: !!error })
    })
  })
}
/** Explicitly configured HTTPS destinations only. A deployment needing authentication
 * can instead inject a credential-isolated ControlledGitPush adapter. */
export function createGitPushAdapter(targets: readonly GitPushTarget[]): ControlledGitPush {
  const allowed = new Map<string, string>()
  const key = (target: Pick<GitPushTarget, 'workspaceId' | 'remoteId' | 'ref'>) => JSON.stringify([target.workspaceId, target.remoteId, target.ref])
  for (const target of targets) {
    if (!identity.test(target.workspaceId) || !identity.test(target.remoteId) || !validRef(target.ref) ||
      typeof target.url !== 'string' || !/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?\/[a-zA-Z0-9._/-]+$/u.test(target.url)) return invalid()
    const parsed = new URL(target.url)
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== target.url.slice(target.url.indexOf('/', 8)) ||
      parsed.pathname.split('/').slice(1).some(part => !part)) return invalid()
    if (allowed.has(key(target))) return invalid()
    allowed.set(key(target), parsed.href)
  }
  function destination(request: GitRemoteRequest) {
    const url = allowed.get(key(request))
    if (!url) return denied()
    canonical(request.root)
    checkConfig(request.root)
    return url
  }
  async function read(request: GitRemoteRequest) {
    const url = destination(request)
    const result = await remoteGit(request.root, ['ls-remote', '--exit-code', '--refs', '--', url, request.ref], true)
    if (result.missing) return null
    const [oid, ref, ...extra] = result.output.trimEnd().split('\t')
    if (!oid || !sha.test(oid) || ref !== request.ref || extra.length) return uncertain()
    return oid
  }
  return {
    read,
    async compareAndSwap(request) {
      const url = destination(request)
      if (!sha.test(request.head) || (request.expectedRemote !== null && !sha.test(request.expectedRemote))) return invalid()
      if (request.expectedRemote &&
        git(request.root, ['merge-base', '--is-ancestor', request.expectedRemote, request.head], { ok: 1 }).status !== 0) return conflict()
      await remoteGit(request.root, ['push', '--porcelain', '--no-verify', '--no-follow-tags', '--recurse-submodules=no',
        '--force-with-lease=' + request.ref + ':' + (request.expectedRemote ?? ''), '--', url, request.head + ':' + request.ref])
      const verified = await read(request)
      if (verified !== request.head) return uncertain()
      return verified
    },
  }
}
