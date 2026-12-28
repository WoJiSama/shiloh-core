// Offline acceptance helper. Run with Node 24 from the checkout or an extracted docs directory.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

if (process.argv[2] === '--phase2') {
  const {verifyPhase2} = await import('./verify-phase2.mjs')
  await verifyPhase2(process.argv.slice(3))
} else {
const folder = resolve(process.argv[2] || '..')
const json = name => JSON.parse(readFileSync(join(folder, name), 'utf8').replace(/^\uFEFF/u, ''))
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const record = json('shiloh-r0-r9-verification.json')
const bundle = join(folder, 'shiloh-r0-r9.bundle')
const report = 'shiloh-r0-r9-evaluation.json'
assert.equal(record.base, 'd2227a538f5185075d7354636c10b716dc8df396')
assert.equal(record.branch, 'feat/shiloh-platform-r0-r9')
assert.match(record.head, /^[a-f0-9]{40}$/u)
assert.equal(statSync(bundle).size, record.bundle.size)
assert.equal(digest(bundle), record.bundle.sha256)
assert.equal(digest(join(folder, report)), record.evaluation.sha256)
assert.equal(digest(join(folder, 'SHILOH-ACCEPTANCE.md')), record.handoff.sha256)
const scores = json(report)
assert.deepEqual([scores.provenance.codeCommit, scores.k, scores['pass@k'], scores['pass^k'], scores.vetoed],
  [record.head, 3, 1, 1, false])
for (const [group, ids] of [[scores.scenarios, record.evaluation.scored.ids], [scores.must_pass, record.evaluation.mustPass.ids]]) {
  assert.ok(group.length > 0)
  assert.deepEqual(group.map(item => item.id), ids)
  assert.ok(group.every(item => item.passed && item.attempts.length === 3 && item.attempts.every(run => run.passed)))
}
if (process.argv.includes('--logs')) {
  for (const [name, sha256] of Object.entries(record.logs)) {
    assert.match(name, /^[\w.-]+\.log$/u)
    assert.equal(digest(join(folder, name)), sha256, name)
  }
}

// Retain the restored bare repository for independent inspection. No checkout or configured remote.
const directory = mkdtempSync(join(folder, 'shiloh-restore-'))
const git = (...args) => execFileSync('git', ['-C', directory, ...args],
  { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
git('init', '--bare', '--initial-branch=main')
git('bundle', 'verify', bundle)
const expected = [record.base + ' refs/heads/main', record.head + ' refs/heads/' + record.branch]
assert.deepEqual(git('bundle', 'list-heads', bundle).split(/\r?\n/u).sort(), expected.sort())
git('bundle', 'unbundle', bundle)
for (const line of expected) {
  const [commit, ref] = line.split(' ')
  git('update-ref', ref, commit)
}
git('fsck', '--full', '--strict')
git('merge-base', '--is-ancestor', '9070000d4f8c7b43f7984a37f7d11e000c79bb18', record.head)
git('diff', '--check', 'main..' + record.head)
assert.equal(git('remote'), '')
const commits = git('log', '--format=%H %s', '--reverse', 'main..' + record.head).split(/\r?\n/u)
assert.deepEqual(commits, record.commits)
const index = git('show', record.head + ':docs/delivery/ACCEPTANCE.md')
const ids = [...index.matchAll(/^\| (D\d+|R0|E\d+) \|/gmu)].map(row => row[1])
const sequence = (letter, count) => Array.from({ length: count }, (_, index) => letter + (index + 1))
assert.deepEqual(ids, [...sequence('D', 22), 'R0', ...sequence('E', 32)])
assert.equal(record.stageEvidence.length, 13)
for (const stage of record.stageEvidence) {
  assert.ok(commits.some(entry => entry.startsWith(stage.commit + ' ')), stage.stage)
}
for (const suite of ['portable', 'browser', 'security', 'r5Ext', 'r7bExt']) {
  const result = record.offlineWindows[suite]
  assert.ok(result.pass > 0)
  assert.equal(result.fail + result.cancelled + result.todo, 0)
  assert.equal(result.tests, result.pass + result.skipped)
}
console.log(JSON.stringify({ head: record.head, commits: commits.length, coverage: ids.length, restored: directory }))
}
