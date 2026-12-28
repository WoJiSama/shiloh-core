import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createControlledGit, createGitPushAdapter, type ControlledGitPush, type GitBinding } from '../../apps/server/bootstrap/controlledGit.js'
import { GIT_SCHEMA_SQL } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteGitSchema.js'
import { createWriterLocks } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteWriterLocks.js'

const scope = { tenantId: 'tenant', ownerUserId: 'owner' }
const binding: GitBinding = { workspaceId: 'workspace', taskId: 'task', sessionId: 'session' }
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), ...args],
    { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ALLOW_PROTOCOL: '' } }).trimEnd()
}
function fixture(t: { after(f: () => void): void }, overrides: { push?: ControlledGitPush; idle?: () => boolean | undefined } = {}) {
  const parent = realpathSync.native(process.env.SHILOH_TEST_PRIVATE_ROOT ?? os.tmpdir())
  const directory = mkdtempSync(path.join(parent, 'shiloh-r8git-fixture-'))
  const root = path.join(directory, 'repo')
  const worktreeDirectory = path.join(directory, 'worktrees')
  mkdirSync(root)
  mkdirSync(worktreeDirectory)
  const db = new DatabaseSync(':memory:')
  t.after(() => {
    db.close()
    assert.equal(path.dirname(directory), parent)
    rmSync(directory, { recursive: true, force: true })
  })
  db.exec(`CREATE TABLE writer_locks (tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, domain TEXT NOT NULL,
    resource TEXT NOT NULL, execution_id TEXT NOT NULL, acquired_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, owner_user_id, domain, resource)) STRICT;` + GIT_SCHEMA_SQL)
  git(root, 'init', '--quiet', '--template=')
  git(root, 'config', 'user.email', 'test@example.invalid')
  git(root, 'config', 'user.name', 'Local Fixture')
  writeFileSync(path.join(root, '.gitignore'), 'ignored/\n')
  writeFileSync(path.join(root, 'first.txt'), 'original\n')
  writeFileSync(path.join(root, 'second.txt'), 'unrelated\n')
  git(root, 'add', '--', '.gitignore', 'first.txt', 'second.txt')
  git(root, 'commit', '--quiet', '-m', 'Initial fixture')
  const options = { db, now: Date.now, scope, workspaces: [{ ...binding, root, worktreeDirectory, remoteIds: ['origin'] }],
    ...overrides.push && { push: overrides.push }, ...overrides.idle && { worktreeIdle: overrides.idle } }
  return { db, root, worktreeDirectory, options, service: createControlledGit(options) }
}

test('controlled edits and commits are checked against the exact workspace and only include approved paths', t => {
  const { root, service } = fixture(t)
  const first = path.join(root, 'first.txt')
  const second = path.join(root, 'second.txt')
  const stale = service.version(binding)
  writeFileSync(second, 'external edit\n')
  assert.throws(() => service.edit(binding, stale, { path: 'first.txt', content: 'edited\n' }), { message: 'conflict' })
  assert.equal(readFileSync(first, 'utf8'), 'original\n')
  const before = service.version(binding)
  assert.throws(() => service.edit(binding, before, { path: '../outside', content: 'escape' }), { message: 'invalid_request' })
  const after = service.edit(binding, before, { path: 'first.txt', content: 'edited\n' })
  assert.notEqual(after.snapshot, before.snapshot)
  assert.equal(after.head, before.head)
  git(root, 'add', '--', 'second.txt')
  assert.throws(() => service.commit(binding, service.version(binding), { message: 'approved', paths: ['first.txt'] }), { message: 'conflict' })
  git(root, 'reset', '--quiet', 'HEAD', '--', 'second.txt')
  const result = service.commit(binding, service.version(binding), { message: 'approved', paths: ['first.txt'] })
  assert.notEqual(result.head, before.head)
  assert.equal(git(root, 'show', 'HEAD:first.txt'), 'edited')
  assert.equal(git(root, 'show', 'HEAD:second.txt'), 'unrelated')
  assert.equal(readFileSync(second, 'utf8'), 'external edit\n')
  assert.equal(git(root, 'status', '--short'), ' M second.txt')
})

test('commit rejects unknown untracked changes and records newly approved text by scope and content', t => {
  const { root, options, service } = fixture(t)
  writeFileSync(path.join(root, 'unreviewed.txt'), 'outside edit\n')
  assert.throws(() => service.commit(binding, service.version(binding), { message: 'approve', paths: ['unreviewed.txt'] }), { message: 'forbidden' })
  const version = service.edit(binding, service.version(binding), { path: 'new.txt', content: 'approved\n' })
  const reopened = createControlledGit(options)
  assert.throws(() => reopened.commit({ ...binding, taskId: 'other' }, version, { message: 'approve', paths: ['new.txt'] }), { message: 'forbidden' })
  assert.throws(() => reopened.edit(binding, version, { path: '.env', content: 'secret' }), { message: 'invalid_request' })
  reopened.commit(binding, version, { message: 'approve', paths: ['new.txt'] })
  assert.equal(git(root, 'show', 'HEAD:new.txt'), 'approved')
})

test('push is injected, checks the remote version, and rejects local changes during the remote read', async t => {
  let remote: string | null = null
  let pushes = 0
  let change = () => {}
  const adapter: ControlledGitPush = {
    async read() { change(); return remote },
    async compareAndSwap(input) {
      pushes++
      assert.equal(input.expectedRemote, remote)
      remote = input.head
      return remote
    },
  }
  const { options, root, service } = fixture(t, { push: adapter })
  const target = { remoteId: 'origin', ref: 'refs/heads/managed', expectedRemote: null }
  const initial = service.version(binding)
  const { push: _push, ...offlineOptions } = options
  await assert.rejects(createControlledGit(offlineOptions).push(binding, initial, target), { message: 'forbidden' })
  remote = initial.head
  await assert.rejects(service.push(binding, initial, target), { message: 'conflict' })
  remote = null
  change = () => writeFileSync(path.join(root, 'first.txt'), 'competing edit\n')
  await assert.rejects(service.push(binding, initial, target), { message: 'conflict' })
  assert.equal(pushes, 0)
  assert.equal(readFileSync(path.join(root, 'first.txt'), 'utf8'), 'competing edit\n')
  change = () => {}
  const updated = service.version(binding)
  remote = initial.head
  const forward = { ...target, expectedRemote: initial.head }
  await assert.rejects(service.push(binding, updated, forward), { message: 'conflict' })
  const controlled = service.commit(binding, updated, { message: 'approve', paths: ['first.txt'] })
  let authorizationChecks = 0
  const completed = await service.push(binding, controlled, forward, () => { authorizationChecks++ })
  assert.deepEqual(completed, { head: controlled.head, remoteHead: controlled.head })
  assert.equal(authorizationChecks, 2)
  assert.equal(pushes, 1)
  assert.throws(() => createGitPushAdapter([{ ...target, workspaceId: binding.workspaceId,
    url: 'https://username:secret@example.invalid/repo.git' }]), { message: 'invalid_request' })
})

test('worktree cleanup binds task and session, requires idle confirmation and refuses ignored, dirty and committed changes', t => {
  let idle: boolean | undefined
  const { root, service } = fixture(t, { idle: () => idle })
  assert.deepEqual(service.previewCleanup(binding), { eligible: false, reason: 'current_worktree' })
  const created = service.createWorktree(binding, service.version(binding))
  const work = { ...binding, worktreeId: created.worktreeId }
  const workRoot = service.authorizedRoot(work)
  assert.throws(() => service.authorizedRoot({ ...work, sessionId: 'another' }), { message: 'forbidden' })
  assert.equal(service.listWorktrees(binding.workspaceId)[0]?.worktreeId, work.worktreeId)
  assert.deepEqual(service.previewCleanup(work), { eligible: false, reason: 'process_unverified' })
  idle = true
  const allowed = service.previewCleanup(work)
  assert.deepEqual(allowed, { eligible: true, version: created.version })
  const ignored = path.join(workRoot, 'ignored')
  mkdirSync(ignored)
  const ignoredFile = path.join(ignored, 'keep')
  writeFileSync(ignoredFile, 'local')
  assert.throws(() => service.cleanup(work, created.version), { message: 'conflict' })
  assert.deepEqual(service.previewCleanup(work), { eligible: false, reason: 'working_changes' })
  rmSync(ignoredFile)
  rmdirSync(ignored)
  writeFileSync(path.join(workRoot, 'first.txt'), 'different\n')
  assert.deepEqual(service.previewCleanup(work), { eligible: false, reason: 'working_changes' })
  git(workRoot, 'add', '--', 'first.txt')
  git(workRoot, 'commit', '--quiet', '-m', 'Local commit')
  git(workRoot, 'reset', '--hard', created.version.head)
  assert.deepEqual(service.previewCleanup(work), { eligible: false, reason: 'local_commits' })
  assert.ok(existsSync(workRoot))
  const disposable = service.createWorktree(binding, service.version(binding))
  const disposableBinding = { ...binding, worktreeId: disposable.worktreeId }
  const disposableRoot = service.authorizedRoot(disposableBinding)
  const preview = service.previewCleanup(disposableBinding)
  if (!preview.eligible) assert.fail(JSON.stringify(preview))
  service.cleanup(disposableBinding, preview.version)
  assert.ok(!existsSync(disposableRoot))
  assert.ok(existsSync(root))
  assert.equal(service.listWorktrees(binding.workspaceId).length, 1)
})

test('all writer domains block controlled changes without clearing the existing lock', t => {
  const { db, root, service } = fixture(t)
  const locks = createWriterLocks(db, scope, Date.now)
  const key = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name
  const version = service.version(binding)
  const keys = [['session', binding.sessionId], ['worktree', key(root)], ['refs', key(path.join(root, '.git'))]] as const
  for (const [domain, resource] of keys) {
    locks.acquire(domain, resource, 'other-writer')
    assert.throws(() => service.edit(binding, version, { path: 'first.txt', content: 'new' }), { message: 'conflict' })
    assert.equal(locks.owner(domain, resource), 'other-writer')
    locks.release(domain, resource, 'other-writer')
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM writer_locks').get()?.count, 0)
})

test('creating a remote branch requires a controlled worktree lineage and rechecks authorization', async t => {
  let remote: string | null = null
  let mutations = 0
  const { root, service } = fixture(t, { push: {
    async read() { return remote },
    async compareAndSwap(input) {
      mutations++
      assert.equal(input.expectedRemote, remote)
      remote = input.head
      return remote
    },
  } })
  const request = { remoteId: 'origin', ref: 'refs/heads/managed', expectedRemote: null }
  const main = service.version(binding)
  const worktree = service.createWorktree(binding, main)
  const work = { ...binding, worktreeId: worktree.worktreeId }
  const edited = service.edit(work, worktree.version, { path: 'first.txt', content: 'approved worktree change\n' })
  const committed = service.commit(work, edited, { message: 'approved worktree change', paths: ['first.txt'] })
  let calls = 0
  await assert.rejects(service.push(work, committed, request, () => {
    if (++calls === 2) throw new Error('revoked')
  }), { message: 'unavailable' })
  assert.equal(mutations, 0)
  assert.deepEqual(await service.push(work, committed, request), { head: committed.head, remoteHead: committed.head })
  assert.equal(mutations, 1)
  assert.equal(git(root, 'rev-parse', 'HEAD'), main.head)
})
