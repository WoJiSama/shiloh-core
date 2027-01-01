import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import test, { type TestContext } from 'node:test'
import { createPlatformWorkspaceService } from '../../apps/server/bootstrap/platformWorkspace.js'
import { createPlatformCli } from '../../apps/server/bootstrap/platformCli.js'
import type { WorkflowClaim } from '../../packages/core/contracts/workflows.js'
import { createHash } from 'node:crypto'
import { normalizeWorkspaceRemote, verifyWindowsWorkspaceIdle } from '../../apps/server/bootstrap/platformWorkspaceGit.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { createSqlPlatformHostStore } from '../../packages/core/storage-sql/execution/infrastructure/platformHost.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const exec = promisify(execFile)
const scope = { tenantId: 'native', ownerUserId: 'owner', actorUserId: 'owner' }
async function git(root: string, ...args: string[]) {
  return (await exec('git', ['-c', 'user.name=Workspace Test', '-c', 'user.email=workspace@example.invalid', ...args], {
    cwd: root, windowsHide: true, shell: false, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ALLOW_PROTOCOL: '' },
  })).stdout.trim()
}
async function fixture(t: TestContext) {
  const parent = await realpath(process.cwd())
  const root = await mkdtemp(path.join(parent, '.shiloh-workspace-test-'))
  const scans = path.join(root, 'authorized')
  const managed = path.join(root, 'managed')
  await mkdir(scans)
  await mkdir(managed)
  const db = await openDatabase(':memory:')
  t.after(async () => { await db.close(); await rm(root, { force: true, recursive: true }) })
  await migratePlatform(db, 'apply')
  const env = { SHILOH_WORKSPACE_SCAN_ROOTS: scans, SHILOH_WORKSPACE_MANAGED_ROOT: managed }
  const service = createPlatformWorkspaceService({ db, env, scope })
  const repo = async (name: string, base = scans) => {
    const location = path.join(base, name)
    const remote = `https://workspaces.example.invalid/example/${name}`
    await mkdir(location)
    await git(location, 'init', '-b', 'main')
    await git(location, 'remote', 'add', 'origin', remote + '.git')
    await writeFile(path.join(location, 'fixture.txt'), 'fixture\n')
    await git(location, 'add', '.')
    await git(location, 'commit', '-m', 'fixture')
    const basis = await git(location, 'rev-parse', 'HEAD')
    return { repositoryId: name, location, remote, basis }
  }
  const bind = async (candidate: Awaited<ReturnType<typeof repo>>) => {
    await service.registerRepository(candidate)
    await service.bindRepository({ ...candidate, confirmed: true })
  }
  return { root, scans, managed, db, env, service, repo, bind }
}

test('repository normalization rejects credentials, aliases and local transports', () => {
  assert.equal(normalizeWorkspaceRemote('https://EXAMPLE.invalid:443/Team/Repo.git'), 'https://example.invalid/Team/Repo')
  assert.equal(normalizeWorkspaceRemote('git@EXAMPLE.invalid:Team/Repo.git'), 'ssh://git@example.invalid/Team/Repo')
  for (const value of ['file:///tmp/x', 'https://user:token@example.invalid/team/project',
    'https://example.invalid/team/../repo', 'ext::git -v', 'https://example.invalid/team%2Frepo']) {
    assert.throws(() => normalizeWorkspaceRemote(value), /workspace_remote_invalid/u)
  }
})

test('previous host slot states require idle execution and merge leases before recovery', async t => {
  const fx = await fixture(t)
  await fx.bind(await fx.repo('api'))
  await fx.service.registerWorkspace({ projectId: 'sample', repositoryIds: ['api'] })
  let clock = Date.now()
  const hosts = createSqlPlatformHostStore(fx.db)
  const lease = await hosts.acquire({ ...scope, hostId: 'fixture-host', now: clock, expiresAt: clock + 500 })
  assert(lease)
  const service = createPlatformWorkspaceService({ db: fx.db, env: fx.env, scope, hostFence: lease, now: () => clock })
  const request = { projectId: 'sample', runId: 'interrupted', repositoryId: 'api' }
  const active = await service.resolveCliWorkspace(request)
  const notes = path.join(active.worktreeRoot, 'notes.txt')
  await writeFile(notes, 'Preserved local changes')
  const live = await service.inspectSlotRecovery(active.slotId)
  assert.deepEqual(live.issues, ['active'])
  assert.equal(live.canArchive, false)
  const held = await fx.db.one<{ payload_json: string }>('SELECT payload_json FROM project_slots WHERE record_id=?', [active.slotId])
  assert(held)
  clock += 500
  const successor = await hosts.acquire({ ...scope, hostId: lease.hostId, now: clock, expiresAt: clock + 10000 })
  assert(successor)
  const restarted = createPlatformWorkspaceService({ db: fx.db, env: fx.env, scope, hostFence: successor, now: () => clock })
  const relatedRun = { steps: [{ mergeState: 'reviewing', mergeLeaseUntilMs: clock + 10 }] }
  await fx.db.execute('INSERT INTO workflow_runs VALUES (?,?,?,?,?,?,?,?,?)', [
    scope.tenantId, scope.ownerUserId, scope.actorUserId, request.runId, 'workflow', 'request', 'PAUSED', JSON.stringify(relatedRun), clock,
  ])
  assert.equal((await restarted.inspectSlotRecovery(active.slotId)).canArchive, false)
  clock += 10
  await fx.db.execute('INSERT INTO sql_exec_tasks VALUES (?,?,?,?,?,?,?,?)', [
    scope.tenantId, scope.ownerUserId, scope.actorUserId, 'step', '', JSON.stringify({ correlationId: request.runId }), 1, -1,
  ])
  await fx.db.execute('INSERT INTO sql_exec_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [
    scope.tenantId, scope.ownerUserId, scope.actorUserId, 'execution', 'step', 'approval', 1, 1, '', 'running', clock, clock, -1, 1,
  ])
  assert.equal((await restarted.inspectSlotRecovery(active.slotId)).canArchive, false)
  await fx.db.execute("UPDATE sql_exec_runs SET execution_state='unknown'")
  for (const status of ['active', 'initializing', 'merging', 'reviewing', 'reassigning', 'expiring', 'cleaning']) {
    await fx.db.execute('UPDATE project_slots SET state_code=?,payload_json=? WHERE record_id=?', [status, held.payload_json, active.slotId])
    const review = await restarted.inspectSlotRecovery(active.slotId)
    assert.equal(review.status, status)
    assert.equal(review.dirty, true)
    assert.equal(review.canReconcile, true)
    assert.equal(review.canArchive, true)
    const decision = status === 'cleaning' ? 'archive' : 'reconcile'
    const result = await restarted.applySlotRecovery({ slotId: active.slotId, revision: review.revision, decision, confirmed: true })
    assert.equal(result.status, decision === 'archive' ? 'archived' : 'dirty')
    assert.equal(await readFile(notes, 'utf8'), 'Preserved local changes')
  }
})

test('owner-bound pinned worktrees isolate multiple repositories and reviewed child merge', async t => {
  const fx = await fixture(t)
  const api = await fx.repo('api')
  const web = await fx.repo('web')
  await fx.service.registerRepository(api)
  assert.deepEqual((await fx.service.scanRepository('api')).candidates, [api.location])
  await assert.rejects(fx.service.bindRepository({ ...api }), /workspace_owner_confirmation_required/u)
  await fx.bind(api)
  await fx.bind(web)
  await fx.service.registerWorkspace({ projectId: 'sample', repositoryIds: ['api', 'web'] })
  const originalIndex = await readFile(path.join(api.location, '.git', 'index'))
  await writeFile(path.join(api.location, 'ide-untracked.txt'), 'owner work')
  const slot = await fx.service.prepareRun({ projectId: 'sample', runId: 'run-1' })
  assert.equal(slot.root, path.join(fx.managed, 'sample-run-1'))
  assert.deepEqual(slot.repositories.map(repo => [repo.repositoryId, repo.branch]), [
    ['api', 'shiloh/run/run-1'], ['web', 'shiloh/run/run-1'],
  ])
  const active = await fx.service.resolveCliWorkspace({ projectId: 'sample', runId: 'run-1', repositoryId: 'api' })
  assert.equal(active.sourceRoot, api.location)
  assert.equal(active.worktreeRoot, path.join(slot.root, 'api'))
  await assert.rejects(fx.service.resolveCliWorkspace({ projectId: 'sample', runId: 'run-1', repositoryId: 'web' }), /workspace_slot_unavailable/u)
  const child = await fx.service.prepareRun({ projectId: 'sample', runId: 'run-1', childId: 'feature' })
  await active.release(false)
  const childRoot = path.join(child.root, 'api')
  await writeFile(path.join(childRoot, 'child.txt'), 'child only')
  await git(childRoot, 'add', '.')
  await git(childRoot, 'commit', '-m', 'child change')
  const childHead = await git(childRoot, 'rev-parse', 'HEAD')
  const review = { slotId: child.slotId, repositoryId: 'api', expectedTaskHead: api.basis, expectedChildHead: childHead }
  await assert.rejects(fx.service.mergeSubtask({ ...review, confirmed: true, expectedChildHead: api.basis }), /workspace_merge_review_stale/u)
  const coordinator = { projectId: 'sample', runId: 'run-1', childId: 'feature', repositoryId: 'api' }
  assert.deepEqual(await fx.service.reviewSubtask({ ...coordinator, merge: false }), {
    merged: false, expectedTaskHead: api.basis, expectedChildHead: childHead, summary: 'Subtask review covers 1 changed file.',
  })
  const [result, repeat] = await Promise.all([
    fx.service.reviewSubtask({ ...coordinator, merge: true }), fx.service.reviewSubtask({ ...coordinator, merge: true }),
  ])
  assert.equal(result.merged && repeat.merged, true)
  assert.equal(await git(active.worktreeRoot, 'rev-parse', 'HEAD'), repeat.expectedTaskHead)
  assert.equal(await readFile(path.join(active.worktreeRoot, 'child.txt'), 'utf8'), 'child only')
  assert.equal(await git(path.join(slot.root, 'web'), 'rev-parse', 'HEAD'), web.basis)
  assert.equal(await git(api.location, 'rev-parse', 'HEAD'), api.basis)
  assert.equal(await git(api.location, 'symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.deepEqual(await readFile(path.join(api.location, '.git', 'index')), originalIndex)
  assert.equal(await readFile(path.join(api.location, 'ide-untracked.txt'), 'utf8'), 'owner work')
  await writeFile(path.join(childRoot, '.gitmodules'), 'unsupported module mapping')
  await git(childRoot, 'add', '.gitmodules')
  await git(childRoot, 'commit', '-m', 'sensitive Git path')
  await git(childRoot, 'rm', '.gitmodules')
  await git(childRoot, 'commit', '-m', 'remove sensitive Git path')
  await assert.rejects(fx.service.reviewSubtask({ ...coordinator, merge: true }), /workspace_subtask_diff_denied/u)
  const other = createPlatformWorkspaceService({ db: fx.db, env: fx.env, scope: { ...scope, ownerUserId: 'outsider' } })
  assert.deepEqual(await other.view(), { repositories: [], workspaces: [], slots: [] })
})

test('scanner rejects external roots, repository aliases and executable Git configuration', async t => {
  const fx = await fixture(t)
  const outside = await fx.repo('outside', fx.root)
  await fx.service.registerRepository(outside)
  await symlink(outside.location, path.join(fx.scans, 'reparse'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepEqual((await fx.service.scanRepository(outside.repositoryId)).candidates, [])
  await assert.rejects(fx.service.bindRepository({ ...outside, confirmed: true }), /workspace_repository_root_unapproved/u)
  const unsafe = await fx.repo('unsafe')
  await git(unsafe.location, 'config', 'alias.untrusted', '!echo not-executed')
  await fx.service.registerRepository(unsafe)
  await assert.rejects(fx.service.bindRepository({ ...unsafe, confirmed: true }), /workspace_git_config_denied/u)
  const safe = await fx.repo('safe')
  await fx.bind(safe)
  await fx.service.registerRepository({ ...safe, repositoryId: 'alias' })
  await assert.rejects(fx.service.bindRepository({ ...safe, repositoryId: 'alias', confirmed: true }), /workspace_repository_alias/u)
})

test('asset mounts preserve the IDE tree and cleanup uses a preview and local archive', async t => {
  const fx = await fixture(t)
  const api = await fx.repo('api')
  await fx.bind(api)
  const assets = await fx.repo('assets')
  await writeFile(path.join(assets.location, 'git-rules.md'), 'Run the local tests.')
  await writeFile(path.join(assets.location, 'architecture.md'), 'API fixture')
  await git(assets.location, 'add', 'git-rules.md', 'architecture.md')
  await git(assets.location, 'commit', '-m', 'asset fixture')
  await fx.bind({ ...assets, basis: await git(assets.location, 'rev-parse', 'HEAD') })
  await writeFile(path.join(assets.location, 'git-rules.md'), 'Unreviewed working tree change.')
  await fx.service.registerWorkspace({ projectId: 'sample', repositoryIds: ['api'], assetRepositoryId: assets.repositoryId })
  const slot = await fx.service.prepareRun({ projectId: 'sample', runId: 'assets-1' })
  const worktree = path.join(slot.root, 'api')
  const exclude = path.join(api.location, '.git', 'info', 'exclude')
  const old = await readFile(exclude, 'utf8')
  await fx.service.initializeWorkspace({ slotId: slot.slotId, context: { toolMemory: ['Test fixture observation.'] } })
  assert.equal(slot.repositories.length, 1)
  assert.equal(await readFile(path.join(worktree, '.shiloh-workspace', 'git-rules.md'), 'utf8'), 'Run the local tests.')
  assert.equal(await git(worktree, 'status', '--porcelain'), '')
  const resolved = await fx.service.resolveCliWorkspace({ projectId: 'sample', runId: slot.runId, repositoryId: 'api' })
  assert.equal(resolved.context.rules, 'Run the local tests.')
  await resolved.release(false)
  assert.ok((await readFile(exclude, 'utf8')).startsWith(old))
  await assert.rejects(readFile(path.join(api.location, '.shiloh-workspace', 'git-rules.md')), { code: 'ENOENT' })
  await writeFile(path.join(worktree, 'untracked.txt'), 'archive me')
  const preview = await fx.service.previewCleanup(slot.slotId)
  assert.equal(preview.dirty, true)
  await assert.rejects(fx.service.applyCleanup({ slotId: slot.slotId, token: preview.token }), /workspace_cleanup_archive_required/u)
  const confirmedPreview = await fx.service.previewCleanup(slot.slotId)
  const result = await fx.service.applyCleanup({ slotId: slot.slotId, token: confirmedPreview.token, archive: true })
  assert.ok(result.archive)
  assert.equal(await readFile(path.join(result.archive, 'files', 'api', 'untracked.txt'), 'utf8'), 'archive me')
  assert.equal((await fx.service.view()).slots[0]?.status, 'archived')
  assert.equal(await git(api.location, 'rev-parse', 'HEAD'), api.basis)
})

test('Windows native idle probe detects an open workspace file and other systems use the portable guard', async t => {
  const root = await mkdtemp(path.join(await realpath(process.cwd()), '.shiloh-workspace-idle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'owned.txt')
  await writeFile(file, 'fixture')
  assert.equal(await verifyWindowsWorkspaceIdle(root), true)
  const handle = await open(file, 'r')
  try { assert.equal(await verifyWindowsWorkspaceIdle(root), process.platform!=='win32') }
  finally { await handle.close() }
  assert.equal(await verifyWindowsWorkspaceIdle(root), true)
})

test('clean checked-out overlap can relocate to a different run and dirty runs retain their own slot', async t => {
  const fx = await fixture(t)
  const api = await fx.repo('api')
  await fx.bind(api)
  await fx.service.registerWorkspace({ projectId: 'sample', repositoryIds: ['api'] })
  const first = await fx.service.prepareRun({ projectId: 'sample', runId: 'reusable-1' })
  const second = await fx.service.prepareRun({ projectId: 'sample', runId: 'reusable-2' })
  assert.notEqual(first.root, second.root)
  assert.equal((await fx.service.getRun({ projectId: 'sample', runId: first.runId })).status, 'reused')
  assert.equal(await git(path.join(second.root, 'api'), 'symbolic-ref', 'HEAD'), 'refs/heads/shiloh/run/reusable-2')
  const active = await fx.service.resolveCliWorkspace({ projectId: 'sample', runId: second.runId, repositoryId: 'api' })
  await writeFile(path.join(active.worktreeRoot, 'dirty.txt'), 'still in progress')
  await active.release(false)
  assert.equal((await fx.service.getRun({ projectId: 'sample', runId: second.runId })).status, 'dirty')
  const resumed = await fx.service.resolveCliWorkspace({ projectId: 'sample', runId: second.runId, repositoryId: 'api' })
  assert.equal(await readFile(path.join(resumed.worktreeRoot, 'dirty.txt'), 'utf8'), 'still in progress')
  await resumed.release(false)
  const restored = await fx.service.prepareRun({ projectId: 'sample', runId: first.runId })
  assert.equal(restored.root, first.root)
  assert.equal(await git(path.join(restored.root, 'api'), 'rev-parse', 'HEAD'), api.basis)
  await fx.db.execute('UPDATE project_slots SET state_code=? WHERE record_id=?', ['quarantined', second.slotId])
  await assert.rejects(fx.service.resolveCliWorkspace({ projectId: 'sample', runId: second.runId, repositoryId: 'api' }),
    /workspace_slot_unavailable/u)
})

test('uncertain worktrees are inspected without touching the index and reconcile with local changes intact', async t => {
  const fx = await fixture(t)
  const api = await fx.repo('api')
  await fx.bind(api)
  await fx.service.registerWorkspace({ projectId: 'sample', repositoryIds: ['api'] })
  const request = { projectId: 'sample', runId: 'interrupted', repositoryId: 'api' }
  const active = await fx.service.resolveCliWorkspace(request)
  const checkout = active.worktreeRoot
  const tracked = path.join(checkout, 'fixture.txt')
  await writeFile(tracked, 'staged data\n')
  await git(checkout, 'add', 'fixture.txt')
  await writeFile(tracked, 'separate working data\n')
  await writeFile(path.join(checkout, 'notes.txt'), 'untracked data')
  await active.release(true)
  const index = path.join(await git(checkout, 'rev-parse', '--absolute-git-dir'), 'index')
  const originalIndex = await readFile(index)

  const review = await fx.service.inspectSlotRecovery(active.slotId)
  assert.equal(review.status, 'unknown')
  assert.equal(review.runId, request.runId)
  assert.equal(review.root, path.dirname(checkout))
  assert.equal(review.canReconcile, true)
  assert.equal(review.dirty, true)
  assert.deepEqual(review.repositories[0]?.changes, ['MM fixture.txt', '?? notes.txt'])
  assert.deepEqual(await readFile(index), originalIndex)
  const input = { slotId: active.slotId, revision: review.revision, decision: 'reconcile' }
  await assert.rejects(fx.service.applySlotRecovery({ ...input, confirmed: false }), /workspace_owner_confirmation_required/u)
  await assert.rejects(fx.service.applySlotRecovery({ ...input, revision: review.revision - 1, confirmed: true }), /workspace_recovery_stale/u)
  assert.equal((await fx.service.applySlotRecovery({ ...input, confirmed: true })).status, 'dirty')
  const resumed = await fx.service.resolveCliWorkspace(request)
  assert.equal(await git(checkout, 'show', ':fixture.txt'), 'staged data')
  assert.equal(await readFile(tracked, 'utf8'), 'separate working data\n')
  assert.equal(await readFile(path.join(checkout, 'notes.txt'), 'utf8'), 'untracked data')
  await resumed.release(false)

  const preview = await fx.service.previewCleanup(active.slotId)
  const archived = await fx.service.applyCleanup({ slotId: active.slotId, token: preview.token, archive: true })
  const retained = path.join(archived.archive!, 'worktrees', 'api')
  assert.equal(await git(retained, 'show', ':fixture.txt'), 'staged data')
  assert.equal(await readFile(path.join(retained, 'fixture.txt'), 'utf8'), 'separate working data\n')
  await assert.rejects(readFile(tracked), { code: 'ENOENT' })
})

test('a recovered clean slot can return to service only after its related job and Git operation finish', async t => {
  const fx = await fixture(t)
  await fx.bind(await fx.repo('api'))
  await fx.service.registerWorkspace({ projectId: 'sample', repositoryIds: ['api'] })
  const request = { projectId: 'sample', runId: 'restart-during-prepare' }
  const slot = await fx.service.prepareRun(request)
  const child = await fx.service.resolveCliWorkspace({ ...request, childId: 'active-child', repositoryId: 'api' })
  await fx.db.execute('UPDATE project_slots SET state_code=? WHERE record_id=?', ['creating', slot.slotId])
  const busy = await fx.service.inspectSlotRecovery(slot.slotId)
  assert.deepEqual(busy.issues, ['active'])
  const input = { slotId: slot.slotId, revision: busy.revision, confirmed: true }
  await assert.rejects(fx.service.applySlotRecovery({ ...input, decision: 'archive' }), /workspace_recovery_blocked/u)
  await child.release(false)

  const gitDirectory = await git(slot.repositories[0]!.root, 'rev-parse', '--absolute-git-dir')
  const lock = path.join(gitDirectory, 'index.lock')
  await writeFile(lock, '')
  const locked = await fx.service.inspectSlotRecovery(slot.slotId)
  assert.equal(locked.repositories[0]?.issue, 'gitBusy')
  assert.equal(locked.canArchive, false)
  await assert.rejects(fx.service.applySlotRecovery({ ...input, decision: 'reconcile' }), /workspace_recovery_blocked/u)
  await unlink(lock)
  assert.equal((await fx.service.applySlotRecovery({ ...input, decision: 'reconcile' })).status, 'idle')
})

test('failed multi-repository preparation can be retired while keeping its completed checkout in place', async t => {
  const fx = await fixture(t)
  const api = await fx.repo('api')
  const web = await fx.repo('web')
  await fx.bind(api)
  await fx.bind(web)
  await fx.service.registerWorkspace({ projectId: 'sample', repositoryIds: ['api', 'web'] })
  const request = { projectId: 'sample', runId: 'partial' }
  await git(web.location, 'branch', 'shiloh/run/partial')
  await assert.rejects(fx.service.prepareRun({ ...request, fresh: true }))
  const slot = await fx.service.getRun(request)
  const checkout = path.join(slot.root!, 'api')
  const notes = path.join(checkout, 'notes.txt')
  await writeFile(notes, 'keep unfinished work')
  await fx.db.execute('UPDATE project_slots SET state_code=? WHERE record_id=?', ['quarantined', slot.slotId])
  const review = await fx.service.inspectSlotRecovery(slot.slotId)
  assert.equal(review.status, 'quarantined')
  assert.deepEqual(review.repositories[0]?.changes, ['?? notes.txt'])
  assert.equal(review.repositories[1]?.issue, 'checkoutMissing')
  assert.equal(review.canReconcile, false)
  assert.equal(review.canArchive, true)
  const input = { slotId: slot.slotId, revision: review.revision, confirmed: true }
  await assert.rejects(fx.service.applySlotRecovery({ ...input, decision: 'reconcile' }), /workspace_recovery_blocked/u)
  assert.deepEqual(await fx.service.applySlotRecovery({ ...input, decision: 'archive' }), {
    slotId: slot.slotId, status: 'archived', archivedInPlace: true,
  })
  assert.equal(await readFile(notes, 'utf8'), 'keep unfinished work')
  assert.equal(await git(checkout, 'symbolic-ref', 'HEAD'), 'refs/heads/shiloh/run/partial')
  await assert.rejects(fx.service.prepareRun(request), /workspace_slot_unavailable/u)
  const next = await fx.service.prepareRun({ ...request, runId: 'next' })
  assert.notEqual(next.root, slot.root)
  assert.equal(await readFile(notes, 'utf8'), 'keep unfinished work')
})

test('ignored dependency caches survive same-project reassignment but cannot authorize cleanup', async t => {
  const fx = await fixture(t)
  const api = await fx.repo('api')
  await writeFile(path.join(api.location,'.gitignore'), '/.cache/\n/.private/\n')
  await git(api.location,'add','.gitignore')
  await git(api.location,'commit','-m','Project cache policy')
  api.basis = await git(api.location,'rev-parse','HEAD')
  await fx.bind(api)
  const service = createPlatformWorkspaceService({ db:fx.db, scope, env:{ ...fx.env, SHILOH_WORKSPACE_CACHE_DIRS:'.cache' } })
  await service.registerWorkspace({projectId:'sample',repositoryIds:['api']})
  const active = await service.resolveCliWorkspace({projectId:'sample',runId:'old',repositoryId:'api'})
  await mkdir(path.join(active.worktreeRoot,'.cache'))
  await writeFile(path.join(active.worktreeRoot,'.cache','build.data'),'local dependency')
  await active.release(false)
  assert.equal((await service.getRun({projectId:'sample',runId:'old'})).status,'idle')
  const next = await service.resolveCliWorkspace({projectId:'sample',runId:'next',repositoryId:'api'})
  assert.equal(await readFile(path.join(next.worktreeRoot,'.cache','build.data'),'utf8'),'local dependency')
  await next.release(false)
  assert.equal((await service.previewCleanup(next.slotId)).dirty,true)
  const resumed = await service.resolveCliWorkspace({projectId:'sample',runId:'next',repositoryId:'api'})
  await mkdir(path.join(resumed.worktreeRoot,'.private'))
  await writeFile(path.join(resumed.worktreeRoot,'.private','keep'),'owner file')
  await resumed.release(false)
  assert.equal((await service.getRun({projectId:'sample',runId:'next'})).status,'dirty')
})

test('partial pool reuse retains remaining checkouts and LRU expires only explicitly clean slots', async t => {
  const fx = await fixture(t)
  const repos = await Promise.all(['api', 'web', 'docs'].map(name => fx.repo(name)))
  for (const repo of repos) await fx.bind(repo)
  let timestamp = 1_000
  const service = createPlatformWorkspaceService({ db: fx.db, scope, env: {
    ...fx.env, SHILOH_WORKSPACE_IDLE_TTL_MS: '1000',
  }, now: () => timestamp })
  await service.registerWorkspace({ projectId: 'source', repositoryIds: ['api', 'web'] })
  await service.registerWorkspace({ projectId: 'target', repositoryIds: ['api', 'docs'] })
  const oldest = await service.prepareRun({ projectId: 'source', runId: 'oldest', fresh: true })
  timestamp += 100
  const donor = await service.prepareRun({ projectId: 'source', runId: 'donor', fresh: true })
  await writeFile(path.join(oldest.root, 'web', 'untracked.txt'), 'keep dirty run')
  timestamp += 100
  const target = await service.prepareRun({ projectId: 'target', runId: 'target' })
  assert.equal((await service.getRun({ projectId: 'source', runId: donor.runId })).status, 'reused-partial')
  assert.equal(await readFile(path.join(donor.root, 'web', 'fixture.txt'), 'utf8'), 'fixture\n')
  assert.equal(await git(path.join(target.root, 'api'), 'symbolic-ref', 'HEAD'), 'refs/heads/shiloh/run/target')
  const restored = await service.prepareRun({ projectId: 'source', runId: donor.runId })
  assert.equal(await git(path.join(restored.root, 'api'), 'symbolic-ref', 'HEAD'), 'refs/heads/shiloh/run/donor')
  timestamp += 2000
  assert.deepEqual((await service.expireCleanSlots()).expired.sort(), [donor.slotId, target.slotId].sort())
  assert.equal((await service.getRun({ projectId: 'source', runId: oldest.runId })).status, 'dirty')
  assert.equal(await readFile(path.join(oldest.root, 'web', 'untracked.txt'), 'utf8'), 'keep dirty run')
  assert.equal((await service.getRun({ projectId: 'target', runId: target.runId })).status, 'expired-clean')
  await service.prepareRun({ projectId: 'target', runId: target.runId })
  assert.equal(await git(path.join(target.root, 'docs'), 'symbolic-ref', 'HEAD'), 'refs/heads/shiloh/run/target')
})

test('workspace facts and lessons are owner-reviewed suggestions', async t => {
  const fx = await fixture(t)
  const api = await fx.repo('api')
  await fx.bind(api)
  await fx.service.registerWorkspace({ projectId: 'sample', repositoryIds: ['api'] })
  const first = await fx.service.proposeProjectFacts({ projectId: 'sample', architecture: 'The API is a synthetic fixture.' })
  const competing = await fx.service.proposeProjectFacts({ projectId: 'sample', architecture: 'Competing observation.' })
  assert.equal((await fx.service.listProposals('sample')).facts, undefined)
  assert.equal((await fx.service.listProposals('sample')).proposals.length, 2)
  await assert.rejects(fx.service.decideWorkspaceProposal({ proposalId: first.proposalId, decision: 'approve' }), /confirmation_required/u)
  assert.equal((await fx.service.decideWorkspaceProposal({ proposalId: first.proposalId, decision: 'approve', confirmed: true })).status, 'approved')
  await assert.rejects(fx.service.decideWorkspaceProposal({ proposalId: competing.proposalId, decision: 'approve', confirmed: true }))
  await fx.service.decideWorkspaceProposal({ proposalId: competing.proposalId, decision: 'reject', confirmed: true })
  const active = await fx.service.resolveCliWorkspace({ projectId: 'sample', runId: 'facts-1', repositoryId: 'api' })
  assert.equal(active.context.architecture, 'The API is a synthetic fixture.')
  await active.release(false)
  await assert.rejects(fx.service.proposeRepositoryLesson({ projectId: 'sample', repositoryId: 'api',
    summary: 'Use the local runner.', path: '../outside', keywords: ['runner'] }), /workspace_lesson_path_invalid/u)
  const lesson = await fx.service.proposeRepositoryLesson({ projectId: 'sample', repositoryId: 'api',
    summary: 'Use the local runner.', path: 'tests/runner.ts', keywords: ['runner'] })
  const evidence = () => fx.db.one<{payload_json: string}>('SELECT payload_json FROM platform_documents WHERE document_kind=?', ['experience'])
  assert.equal(await evidence(), undefined)
  assert.equal((await fx.service.decideWorkspaceProposal({ proposalId: lesson.proposalId, decision: 'approve', confirmed: true })).status, 'experience-draft')
  const library = JSON.parse((await evidence())!.payload_json)
  assert.deepEqual(library.entries, [])
  assert.deepEqual(library.drafts[0], { id: lesson.proposalId, bucket: 'repo_lesson', summary: lesson.summary, criteria: lesson.criteria })
})

test('native lane receives its goal with a reviewed book except during execute', async t => {
  const fx = await fixture(t)
  const api = await fx.repo('api')
  await fx.bind(api)
  await fx.service.registerWorkspace({ projectId: 'sample', repositoryIds: ['api'] })
  const policy = path.join(fx.root, 'cli-policy.json')
  await writeFile(policy, JSON.stringify({ workspaces: [{
    workspaceId: 'api', root: api.location, modelEgress: true,
    profiles: { codex: { executable: process.execPath, sha256: 'a'.repeat(64), version: 'fixture', readOnly: true, controlledWrite: true } },
  }] }), { mode: 0o600 })
  const calls: string[] = []
  const final = JSON.stringify({ action: 'ask', question: 'Confirm test scope?' })
  const cli = createPlatformCli({ workspaceService: fx.service, env: { SHILOH_HOST_CLI_CONFIG: policy },
    allowsText: () => true, deviceId: 'fixture-device',
  }, {
    async run(request) {
      calls.push(request.prompt)
      const mounted=path.join(request.worktreeRoot??request.workspaceRoot,'.shiloh-workspace','task-context.json')
      assert.equal(JSON.parse(await readFile(mounted,'utf8')).join(''),request.prompt)
      assert.match(request.workspaceSlotId!, /^slot-/u)
      request.onFinal?.(JSON.stringify({ taskBook: final }))
      return { status: 'succeeded', evidenceSha256: 'e'.repeat(64), reason: 'accepted' }
    },
  })
  const book = 'Use the approved recipe.'
  const base: WorkflowClaim = {
    runId: 'native-lane', laneId: 'fixture-lane', stepId: 'step', leaseId: 'lease', leaseUntilMs: Date.now() + 90_000,
    node: { id: 'run', label: 'Run', kind: 'cli', goal: 'Local child goal.', target: {
      deviceId: 'fixture-device', workspaceId: 'api', tool: 'codex', permission: 'read-only',
    } },
    workspace: { projectId: 'sample', repositoryId: 'api', childId: 'worker' },
    blackboard: { trigger: { taskBook: { content: book, sha256: createHash('sha256').update(book).digest('hex') } }, input: [], shared: [] },
  }
  const signal = new AbortController().signal
  const read = await cli.execute(base, signal, () => {})
  assert.equal(read.status, 'success')
  assert.ok(read.output?.taskBook && 'content' in read.output.taskBook)
  assert.equal(read.output.taskBook.content, final)
  const write = await cli.execute({ ...base, phase: 'execute', node: {
    ...base.node, target: { ...base.node.target!, permission: 'worktree' },
  } }, signal, () => {})
  assert.equal(write.status, 'success')
  assert.deepEqual(calls, ['Local child goal.\n\n' + book, book])
})
