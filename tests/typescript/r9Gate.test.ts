import assert from 'node:assert/strict'
import test from 'node:test'
import {
  evaluateGate, validateGateTarget,
  type GateTarget, type GateEvidence, type GateRunEvidence, type GateCheckEvidence,
} from '../../packages/core/control-plane/automation/verificationGate.js'

const target: GateTarget = {
  repositoryId: '1345',
  targetRef: 'refs/heads/release/stable',
  expectedCommitSha: 'a'.repeat(40),
  requiredChecks: ['test', 'build (Windows)'],
  trustedWorkflowIdentity: 'github-actions:15368:6734:.github/workflows/ci.yml',
  gatePolicyVersion: 'v1',
}

const run: GateRunEvidence = {
  repositoryId: target.repositoryId,
  targetRef: target.targetRef,
  headSha: target.expectedCommitSha,
  workflowIdentity: target.trustedWorkflowIdentity,
  runId: '54321',
  runNumber: 41,
  attempt: 1,
  status: 'completed',
  conclusion: 'success',
}

const checks: readonly [GateCheckEvidence, GateCheckEvidence] = [
  { ...run, name: 'test', checkId: '67890' },
  { ...run, name: 'build (Windows)', checkId: '67891' },
]

const evidence: Extract<GateEvidence, { status: 'available' }> = {
  status: 'available',
  repositoryId: target.repositoryId,
  targetRef: target.targetRef,
  headSha: target.expectedCommitSha,
  runs: [run],
  checks,
}

test('the gate accepts all required checks from the trusted run and current attempt', () => {
  assert.deepEqual(evaluateGate(target, evidence), {
    status: 'passed', kind: 'verification', reason: 'required_checks_passed',
  })
})

test('scope, workflow, run ID, and attempt are required for each check', () => {
  for (const mismatch of [
    { repositoryId: '987' },
    { targetRef: 'refs/heads/another' },
    { headSha: 'b'.repeat(40) },
    { workflowIdentity: 'github-actions:15368:6735:.github/workflows/ci.yml' },
    { workflowIdentity: 'github-actions:15368:6734:.github/workflows/other.yml' },
    { runId: '101010' },
    { attempt: 2 },
    { name: 'TEST' },
  ]) {
    const [first, second] = checks
    const result = evaluateGate(target, { ...evidence, checks: [{ ...first, ...mismatch }, second] })
    assert.equal(result.reason, 'check_missing', JSON.stringify(mismatch))
  }
  assert.equal(evaluateGate(target, {
    ...evidence,
    checks: [{ ...checks[0], workflowIdentity: 'github-actions:15369:6734:.github/workflows/ci.yml' }, checks[1]],
  }).reason, 'invalid_evidence')
})

test('the gate waits for the expected branch head and matching trusted workflow', () => {
  assert.equal(evaluateGate(target, { ...evidence, headSha: 'b'.repeat(40) }).reason, 'head_mismatch')
  assert.equal(evaluateGate(target, { ...evidence, repositoryId: '777' }).reason, 'invalid_evidence')
  assert.equal(evaluateGate(target, { ...evidence, targetRef: 'refs/heads/wrong' }).reason, 'invalid_evidence')
  for (const mismatch of [
    { repositoryId: '777' },
    { targetRef: 'refs/heads/wrong' },
    { headSha: 'b'.repeat(40) },
    { workflowIdentity: 'github-actions:15368:777:.github/workflows/ci.yml' },
  ]) {
    assert.equal(evaluateGate(target, { ...evidence, runs: [{ ...run, ...mismatch }] }).reason, 'workflow_missing')
  }
})

test('a newer concurrent attempt invalidates an earlier successful attempt', () => {
  const retry = { ...run, attempt: 2 }
  for (const runs of [[run, retry], [retry, run]]) {
    assert.equal(evaluateGate(target, { ...evidence, runs }).reason, 'check_missing')
  }
  const running = { ...retry, status: 'in_progress', conclusion: null }
  assert.equal(evaluateGate(target, { ...evidence, runs: [running, run] }).reason, 'workflow_pending')
  const cancelled = { ...retry, conclusion: 'cancelled' }
  assert.equal(evaluateGate(target, { ...evidence, runs: [run, cancelled] }).reason, 'workflow_unsuccessful')
  const retriedChecks = checks.map(check => ({ ...check, attempt: 2, checkId: '1' + check.checkId }))
  assert.equal(evaluateGate(target, { ...evidence, runs: [run, retry], checks: [...checks, ...retriedChecks] }).status, 'passed')
})

test('the highest workflow run number wins even when the earlier run has more attempts', () => {
  const newer = { ...run, runId: '103', runNumber: 42 }
  const earlier = { ...run, attempt: 4 }
  assert.equal(evaluateGate(target, { ...evidence, runs: [newer, earlier] }).reason, 'check_missing')
  assert.equal(evaluateGate(target, {
    ...evidence, runs: [newer, { ...newer, runId: '999', attempt: 2 }],
  }).reason, 'ambiguous_workflow')
  assert.equal(evaluateGate(target, { ...evidence, runs: [run, run] }).reason, 'ambiguous_workflow')
})

test('duplicate checks and all non-success outcomes stay non-green', () => {
  assert.equal(evaluateGate(target, {
    ...evidence, checks: [...checks, { ...checks[0], checkId: '777' }],
  }).reason, 'ambiguous_check')
  assert.equal(evaluateGate(target, {
    ...evidence, checks: [checks[0], { ...checks[1], checkId: checks[0].checkId }],
  }).reason, 'ambiguous_check')
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral', 'timed_out', 'action_required', 'stale']) {
    const first = { ...checks[0], conclusion }
    assert.equal(evaluateGate(target, { ...evidence, checks: [first, checks[1]] }).reason, 'check_unsuccessful')
  }
  assert.equal(evaluateGate(target, {
    ...evidence, checks: [{ ...checks[0], status: 'queued', conclusion: null }, checks[1]],
  }).reason, 'check_pending')
})

test('the gate classifies missing access and malformed evidence as infrastructure failures', () => {
  assert.deepEqual(evaluateGate(target, { status: 'unavailable' }), {
    status: 'unavailable', kind: 'infrastructure', reason: 'evidence_unavailable',
  })
  for (const malformed of [
    { status: 'passed' }, { ...evidence, cliReport: 'success', runs: undefined, checks: undefined },
    { ...evidence, runs: [{ ...run, attempt: 1.1 }] }, { ...evidence, runs: new Array(1) },
    { ...evidence, checks: [null] }, { ...evidence, checks: [{ ...checks[0], status: 'queued' }] },
    { ...evidence, checks: [{ ...checks[0], conclusion: null }] },
  ]) {
    const verdict = evaluateGate(target, malformed as GateEvidence)
    assert.equal(verdict.kind, 'infrastructure')
    assert.equal(verdict.reason, 'invalid_evidence')
  }
})

test('target validation requires canonical values and unique exact check names', () => {
  assert.equal(validateGateTarget(target), true)
  for (const field of [
    { repositoryId: 'owner/repo' }, { repositoryId: '01' }, { repositoryId: '12\n' }, { repositoryId: 42 },
    { targetRef: 'main' }, { targetRef: 'refs/tags/release' }, { targetRef: 'refs/heads/' },
    { targetRef: 'refs/heads/a..b' }, { targetRef: 'refs/heads/a//b' }, { targetRef: 'refs/heads/a/b.lock' },
    { targetRef: 'refs/heads/main\n' }, { targetRef: 'refs/heads/a\\b' },
    { expectedCommitSha: 'AA'.repeat(20) }, { expectedCommitSha: 'aabbcc' }, { expectedCommitSha: '0'.repeat(40) },
    { trustedWorkflowIdentity: '.github/workflows/ci.yml' },
    { trustedWorkflowIdentity: 'github-actions:15368:06734:.github/workflows/ci.yml' },
    { trustedWorkflowIdentity: 'github-actions:15368:6734:.github/workflows/../ci.yml' },
    { requiredChecks: [] }, { requiredChecks: ['test', 'test'] }, { requiredChecks: ['test\n'] },
    { requiredChecks: [' test'] }, { requiredChecks: new Array(1) },
    { gatePolicyVersion: '' }, { gatePolicyVersion: 'v1\n' },
  ]) {
    const invalid = { ...target, ...field }
    assert.equal(validateGateTarget(invalid), false, JSON.stringify(field))
    assert.equal(evaluateGate(invalid as GateTarget, evidence).kind, 'configuration')
  }
})
