import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { WorkflowClaim } from '../../packages/core/contracts/workflows.js'
import { createPlatformCli } from '../../apps/server/bootstrap/platformCli.js'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
function claim(): WorkflowClaim {
  return { runId: 'run', stepId: 'step', leaseId: 'lease', leaseUntilMs: Date.now() + 30_000,
    node: { id: 'review', kind: 'cli', label: 'review', goal: 'goal', target: {
      deviceId: 'the-device', workspaceId: 'workspace', tool: 'codex', permission: 'read-only',
    } },
    blackboard: { trigger: {}, input: [], shared: [] } }
}

test('bridge only accepts configured local device claims and enforces approved phase', () => {
  assert.equal(createPlatformCli({ deviceId: 'the-device', env: {}, allowsText: () => true }).eligible(claim()), false)
  const bridge = createPlatformCli({ deviceId: 'other', env: { SHILOH_HOST_CLI_CONFIG: process.execPath }, allowsText: () => false })
  assert.equal(bridge.eligible(claim()), false)
  const local = createPlatformCli({ deviceId: 'the-device', env: { SHILOH_HOST_CLI_CONFIG: process.execPath }, allowsText: () => false })
  assert.equal(local.eligible({ ...claim(), phase: 'execute' }), false)
})

test('busy or unverified native editors stay outside the dispatch transaction, with one slot per scheduler', async () => {
  let state = 'busy'
  const bridge = createPlatformCli({ deviceId: 'the-device', env: { SHILOH_HOST_CLI_CONFIG: process.execPath },
    allowsText: () => true, async inspectAgySlot() {
      if (state === 'unverified') throw new Error('not available')
      return state === 'idle'
    } })
  assert.equal(await bridge.reserveAgySlot(), undefined)
  state = 'unverified'
  assert.equal(await bridge.reserveAgySlot(), undefined)
  state = 'idle'
  const [release, refused] = await Promise.all([bridge.reserveAgySlot(), bridge.reserveAgySlot()])
  assert(release)
  assert.equal(refused, undefined)
  release()
  assert(await bridge.reserveAgySlot())
})

test('bridge verifies task-book bytes, uses local policy and binds resumed native IDs', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'shiloh-host-bridge-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = path.join(root, 'policy.json')
  const source = 'Review this file.\r\nKeep whitespace.\n'
  await writeFile(path.join(root, 'tasks.md'), source)
  await writeFile(config, JSON.stringify({ workspaces: [{ workspaceId: 'workspace', root, modelEgress: true,
    taskBookDirectory: root, profiles: { codex: { executable: process.execPath, sha256: 'b'.repeat(64),
      version: 'codex-cli 1', readOnly: true } } }] }), { mode: 0o600 })
  const sessionId = '02480000-abcd-1111-aaaa-0123456789ab'
  const observed: { prompt: string; sessionId?: string }[] = []
  const bridge = createPlatformCli({ deviceId: 'the-device', env: { SHILOH_HOST_CLI_CONFIG: config },
    allowsText: () => true, experience: async () => ['approved historical summary', 'x'.repeat(410)] }, {
    async run(request) {
      assert.equal(request.mode, 'read_only')
      assert.equal(await request.profile.authorize({ workspaceRoot: root, adapter: 'codex', mode: 'read_only', allowNativeSubagents: false }), true)
      assert.deepEqual(request.experience, ['approved historical summary'])
      observed.push(request)
      assert.equal(request.responseFormat, 'handoff')
      request.onFinal?.(JSON.stringify({ summary: 'Reviewed', verdict: 'PASS', taskBook: source, permission: 'worktree' }))
      return { status: 'succeeded', evidenceSha256: 'd'.repeat(64), reason: 'success', sessionId }
    },
  })
  const input = claim()
  input.node.target!.includeExperience = true
  input.blackboard.trigger.taskBook = { path: 'tasks.md', sha256: digest(source) }
  const signal = new AbortController().signal
  const result = await bridge.execute(input, signal, () => {})
  assert.equal(observed[0]?.prompt, source)
  assert.equal(result.status, 'success')
  assert.equal(result.output?.verdict, 'PASS')
  assert.deepEqual(result.output?.taskBook, { content: source, sha256: digest(source) })
  assert(!('permission' in result.output!))
  assert(result.output?.sessionRef)
  const resume = { ...input, node: { ...input.node, target: { ...input.node.target!, continueSession: true } } }
  assert.equal((await bridge.execute(resume, signal, () => {})).status, 'failure')
  await bridge.execute({ ...resume, sessionRef: result.output.sessionRef }, signal, () => {})
  assert.equal(observed[1]?.sessionId, sessionId)
  assert.equal((await bridge.execute({ ...resume, sessionRef: 'forged:' + sessionId }, signal, () => {})).status, 'failure')
  await writeFile(path.join(root, 'tasks.md'), 'changed')
  assert.equal((await bridge.execute(input, signal, () => {})).status, 'failure')
  assert.equal(observed.length, 2)
})

test('bridge provisions a named worktree and preserves changes for owner review', async t => {
  const { execFileSync } = await import('node:child_process')
  const { mkdir, readFile } = await import('node:fs/promises')
  const base = await mkdtemp(path.join(tmpdir(), 'shiloh-host-worktree-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = path.join(base, 'repo')
  const worktrees = path.join(base, 'worktrees')
  await mkdir(root)
  await mkdir(worktrees)
  const git = (args: string[], cwd = root) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  })
  git(['init'])
  await writeFile(path.join(root, 'fixture.txt'), 'before')
  git(['add', 'fixture.txt'])
  git(['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'synthetic'])
  const config = path.join(base, 'policy.json')
  await writeFile(config, JSON.stringify({ workspaces: [{ workspaceId: 'workspace', root, worktreeDirectory: worktrees, modelEgress: true,
    profiles: { codex: { executable: process.execPath, sha256: 'b'.repeat(64), version: 'codex-cli 1', controlledWrite: true, readOnly: true } } }] }), { mode: 0o600 })
  const bridge = createPlatformCli({ deviceId: 'the-device', env: { SHILOH_HOST_CLI_CONFIG: config }, allowsText: () => true }, {
    async run(request) {
      if (request.mode === 'read_only') {
        assert.equal(request.workspaceRoot, path.join(worktrees, 'run'))
        assert.equal(await readFile(path.join(request.workspaceRoot, 'fixture.txt'), 'utf8'), 'after')
        return { status: 'succeeded', evidenceSha256: 'd'.repeat(64), reason: 'success' }
      }
      assert.equal(request.worktreeRoot, path.join(worktrees, 'run'))
      assert.equal(git(['symbolic-ref', 'HEAD'], request.worktreeRoot), 'refs/heads/shiloh/run/run\n')
      await writeFile(path.join(request.worktreeRoot!, 'fixture.txt'), 'after')
      return { status: 'succeeded', evidenceSha256: 'd'.repeat(64), reason: 'success' }
    },
  })
  const input = claim()
  input.phase = 'execute'
  input.node.target!.permission = 'worktree'
  const result = await bridge.execute(input, new AbortController().signal, () => {})
  assert.equal(result.status, 'success')
  assert.deepEqual(result.output?.changedFiles, ['fixture.txt'])
  assert.equal(await readFile(path.join(root, 'fixture.txt'), 'utf8'), 'before')
  assert.equal(await readFile(path.join(worktrees, 'run', 'fixture.txt'), 'utf8'), 'after')
  const review = await bridge.execute(claim(), new AbortController().signal, () => {})
  assert.equal(review.status, 'success')
  assert.deepEqual(review.output?.changedFiles, ['fixture.txt'])

})

test('CI evidence comes from the pinned GitHub workflow on a clean, stable HEAD', async t => {
  const { execFileSync } = await import('node:child_process')
  const { mkdir } = await import('node:fs/promises')
  const base = await mkdtemp(path.join(tmpdir(), 'shiloh-ci-evidence-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = path.join(base, 'repo')
  await mkdir(root)
  const git = (args: string[]) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  }).trim()
  git(['init'])
  await writeFile(path.join(root, 'sample.txt'), 'tracked')
  git(['add', 'sample.txt'])
  git(['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'fixture'])
  const head = git(['rev-parse', 'HEAD'])
  const config = path.join(base, 'policy.json')
  const ci = { repository: 'fixture/example', workflow: 'ci.yml', branch: 'main', tokenEnv: 'SHILOH_WORKFLOW_CI_FIXTURE' }
  await writeFile(config, JSON.stringify({ workspaces: [{ workspaceId: 'workspace', root, modelEgress: true, ci,
    profiles: { codex: { executable: process.execPath, sha256: 'b'.repeat(64), version: 'codex-cli 1', readOnly: true } } }] }), { mode: 0o600 })
  let calls = 0
  let recordHead = head
  let conclusion = 'failure'
  const bridge = createPlatformCli({ deviceId: 'the-device', env: { SHILOH_HOST_CLI_CONFIG: config,
    SHILOH_WORKFLOW_CI_FIXTURE: 'synthetic-ci-token-00000' }, allowsText: () => true,
    async fetchCi(request, init) {
      calls++
      const url = new URL(String(request))
      assert.equal(url.origin, 'https://api.github.com')
      assert.equal(url.pathname, '/repos/fixture/example/actions/workflows/ci.yml/runs')
      assert.equal(url.searchParams.get('head_sha'), head)
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.method, 'GET')
      return Response.json({ workflow_runs: [{ head_sha: recordHead, head_branch: 'main', status: 'completed', conclusion,
        repository: { full_name: 'fixture/example' }, head_repository: { full_name: 'fixture/example' }, path: '.github/workflows/ci.yml' }] })
    },
  }, {
    async run(request) {
      request.onFinal?.('{"ciGreen":true}')
      return { status: 'succeeded', evidenceSha256: 'd'.repeat(64), reason: 'success' }
    },
  })
  const execute = () => bridge.execute(claim(), new AbortController().signal, () => {})
  assert.equal((await execute()).output?.ciGreen, false)
  conclusion = 'success'
  assert.equal((await execute()).output?.ciGreen, true)
  recordHead = '0'.repeat(40)
  assert.equal((await execute()).output?.ciGreen, undefined)
  await writeFile(path.join(root, 'sample.txt'), 'dirty')
  assert.equal((await execute()).output?.ciGreen, undefined)
  assert.equal(calls, 3)
})

test('a linked worktree cannot enroll under a second workspace ID', async t => {
  const { execFileSync } = await import('node:child_process')
  const { mkdir } = await import('node:fs/promises')
  const base = await mkdtemp(path.join(tmpdir(), 'shiloh-host-alias-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = path.join(base, 'repo')
  const alias = path.join(base, 'linked')
  await mkdir(root)
  const git = (args: string[]) => execFileSync('git', args, {
    cwd: root, stdio: 'ignore', timeout: 5000,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  })
  git(['init'])
  await writeFile(path.join(root, 'fixture.txt'), 'sample')
  git(['add', 'fixture.txt'])
  git(['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'fixture'])
  git(['worktree', 'add', '--detach', '--', alias, 'HEAD'])
  const config = path.join(base, 'policy.json')
  const profiles = { codex: { executable: process.execPath, sha256: 'b'.repeat(64), version: 'codex-cli 1', readOnly: true, controlledWrite: true } }
  const workspace = { workspaceId: 'workspace', root, modelEgress: true, profiles }
  const write = (workspaces: object[]) => writeFile(config, JSON.stringify({ workspaces }), { mode: 0o600 })
  let launches = 0
  const bridge = createPlatformCli({ deviceId: 'the-device', env: { SHILOH_HOST_CLI_CONFIG: config }, allowsText: () => true }, {
    async run() { launches++; return { status: 'succeeded', evidenceSha256: 'd'.repeat(64), reason: 'success' } },
  })
  const execute = (input = claim()) => bridge.execute(input, new AbortController().signal, () => {})
  const alternate = { ...workspace, workspaceId: 'alias', root: alias }
  await write([workspace, alternate])
  assert.equal((await execute()).status, 'failure')
  assert.equal(launches, 0)
  await write([workspace])
  assert.equal((await execute()).status, 'success')
  await write([alternate])
  const input = claim()
  input.node.target!.workspaceId = 'alias'
  assert.equal((await execute(input)).status, 'failure')
  assert.equal(launches, 1)
})
