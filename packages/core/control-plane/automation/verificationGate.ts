export interface GateTarget {
  readonly repositoryId: string
  readonly targetRef: string
  readonly expectedCommitSha: string
  readonly requiredChecks: readonly string[]
  readonly trustedWorkflowIdentity: string
  readonly gatePolicyVersion: string
}

interface GateRunBinding {
  readonly repositoryId: string
  readonly targetRef: string
  readonly headSha: string
  readonly workflowIdentity: string
  readonly runId: string
  readonly attempt: number
  readonly status: string
  readonly conclusion: string | null
}

export interface GateRunEvidence extends GateRunBinding {
  readonly runNumber: number
}

export interface GateCheckEvidence extends GateRunBinding {
  readonly checkId: string
  readonly name: string
}

export type GateEvidence =
  | { readonly status: 'unavailable' }
  | {
      readonly status: 'available'
      readonly repositoryId: string
      readonly targetRef: string
      readonly headSha: string
      readonly runs: readonly GateRunEvidence[]
      readonly checks: readonly GateCheckEvidence[]
    }

export type GateVerdict =
  | { readonly status: 'passed'; readonly kind: 'verification'; readonly reason: 'required_checks_passed' }
  | {
      readonly status: 'waiting'
      readonly kind: 'verification'
      readonly reason: 'head_mismatch' | 'workflow_missing' | 'workflow_pending' | 'check_missing' | 'check_pending'
    }
  | { readonly status: 'failed'; readonly kind: 'verification'; readonly reason: 'workflow_unsuccessful' | 'check_unsuccessful' }
  | { readonly status: 'unavailable'; readonly kind: 'configuration'; readonly reason: 'invalid_target' }
  | {
      readonly status: 'unavailable'
      readonly kind: 'infrastructure'
      readonly reason: 'evidence_unavailable' | 'invalid_evidence' | 'ambiguous_workflow' | 'ambiguous_check'
    }

export type GateReason = GateVerdict['reason']

const pendingStatuses = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending'])
const terminalConclusions = new Set([
  'success', 'failure', 'cancelled', 'skipped', 'neutral', 'timed_out', 'action_required',
  'stale', 'startup_failure',
])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function matchingText(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && value === value.trim() && pattern.test(value)
}

function numericId(value: unknown): value is string {
  return matchingText(value, /^[1-9][0-9]{0,19}$/)
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function commitSha(value: unknown): value is string {
  return matchingText(value, /^[a-f0-9]{40}$/) && value !== '0'.repeat(40)
}

function branchRef(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('refs/heads/') || value.length > 255) return false
  if (/[\x00-\x20\x7f~^:?*\[\\]/.test(value) || value.includes('..') || value.includes('@{') || value.endsWith('.')) {
    return false
  }
  const branch = value.slice('refs/heads/'.length)
  return !branch.startsWith('-') && branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
}

function checkName(value: unknown): value is string {
  return matchingText(value, /^[^\p{Cc}\p{Zl}\p{Zp}]{1,255}$/u)
}

function workflowIdentity(value: unknown): value is string {
  return matchingText(value, /^github-actions:15368:[1-9][0-9]{0,19}:\.github\/workflows\/[A-Za-z0-9_.-]{1,240}\.ya?ml$/)
}

export function validateGateTarget(target: unknown): target is GateTarget {
  if (!record(target)) return false
  const checks: unknown = target.requiredChecks
  return numericId(target.repositoryId)
    && branchRef(target.targetRef)
    && commitSha(target.expectedCommitSha)
    && workflowIdentity(target.trustedWorkflowIdentity)
    && matchingText(target.gatePolicyVersion, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)
    && Array.isArray(checks)
    && checks.length > 0
    && Array.from(checks).every(checkName)
    && new Set(checks).size === checks.length
}

function validRunBinding(value: unknown): value is GateRunBinding {
  if (!record(value) || typeof value.status !== 'string') return false
  const validState = value.status === 'completed'
    ? typeof value.conclusion === 'string' && terminalConclusions.has(value.conclusion)
    : pendingStatuses.has(value.status) && value.conclusion === null
  return validState
    && numericId(value.repositoryId)
    && branchRef(value.targetRef)
    && commitSha(value.headSha)
    && workflowIdentity(value.workflowIdentity)
    && numericId(value.runId)
    && positiveInteger(value.attempt)
}

function validEvidence(evidence: unknown): evidence is Extract<GateEvidence, { status: 'available' }> {
  return record(evidence)
    && evidence.status === 'available'
    && numericId(evidence.repositoryId)
    && branchRef(evidence.targetRef)
    && commitSha(evidence.headSha)
    && Array.isArray(evidence.runs)
    && Array.from(evidence.runs).every(run => validRunBinding(run) && 'runNumber' in run && positiveInteger(run.runNumber))
    && Array.isArray(evidence.checks)
    && Array.from(evidence.checks).every(check => validRunBinding(check)
      && 'checkId' in check && numericId(check.checkId)
      && 'name' in check && checkName(check.name))
}

export function evaluateGate(target: GateTarget, evidence: GateEvidence): GateVerdict {
  if (!validateGateTarget(target)) {
    return { status: 'unavailable', kind: 'configuration', reason: 'invalid_target' }
  }
  if (evidence?.status === 'unavailable') {
    return { status: 'unavailable', kind: 'infrastructure', reason: 'evidence_unavailable' }
  }
  if (!validEvidence(evidence) || evidence.repositoryId !== target.repositoryId || evidence.targetRef !== target.targetRef) {
    return { status: 'unavailable', kind: 'infrastructure', reason: 'invalid_evidence' }
  }
  if (evidence.headSha !== target.expectedCommitSha) {
    return { status: 'waiting', kind: 'verification', reason: 'head_mismatch' }
  }

  const matchesTarget = (row: GateRunBinding) => row.repositoryId === target.repositoryId
    && row.targetRef === target.targetRef
    && row.headSha === target.expectedCommitSha
    && row.workflowIdentity === target.trustedWorkflowIdentity
  const runs = evidence.runs.filter(matchesTarget)
  if (!runs.length) return { status: 'waiting', kind: 'verification', reason: 'workflow_missing' }

  const latestRunNumber = runs.reduce((latest, run) => Math.max(latest, run.runNumber), 0)
  const latestRuns = runs.filter(run => run.runNumber === latestRunNumber)
  const latestAttempt = latestRuns.reduce((latest, run) => Math.max(latest, run.attempt), 0)
  const latest = latestRuns.find(run => run.attempt === latestAttempt)!
  if (latestRuns.some(run => run.runId !== latest.runId)
    || latestRuns.filter(run => run.attempt === latestAttempt).length !== 1
    || runs.some(run => run.runId === latest.runId && run.runNumber !== latestRunNumber)) {
    return { status: 'unavailable', kind: 'infrastructure', reason: 'ambiguous_workflow' }
  }
  if (latest.status !== 'completed') {
    return { status: 'waiting', kind: 'verification', reason: 'workflow_pending' }
  }
  if (latest.conclusion !== 'success') {
    return { status: 'failed', kind: 'verification', reason: 'workflow_unsuccessful' }
  }

  const checks = evidence.checks.filter(check => matchesTarget(check) && check.runId === latest.runId
    && check.attempt === latest.attempt)
  if (new Set(checks.map(check => check.checkId)).size !== checks.length) {
    return { status: 'unavailable', kind: 'infrastructure', reason: 'ambiguous_check' }
  }

  let waiting: GateVerdict | undefined
  for (const name of target.requiredChecks) {
    const matches = checks.filter(check => check.name === name)
    if (matches.length > 1) return { status: 'unavailable', kind: 'infrastructure', reason: 'ambiguous_check' }
    const [check] = matches
    if (!check) {
      waiting ??= { status: 'waiting', kind: 'verification', reason: 'check_missing' }
    } else if (check.status !== 'completed') {
      waiting ??= { status: 'waiting', kind: 'verification', reason: 'check_pending' }
    } else if (check.conclusion !== 'success') {
      return { status: 'failed', kind: 'verification', reason: 'check_unsuccessful' }
    }
  }
  return waiting ?? { status: 'passed', kind: 'verification', reason: 'required_checks_passed' }
}
