import { createHash } from 'node:crypto'

export type RepairTool = 'strip-trailing-space' | 'final-newline' | 'normalize-eol'

const repairTools: readonly RepairTool[] = ['strip-trailing-space', 'final-newline', 'normalize-eol']
const sourceRoots = new Set(['apps', 'clients', 'packages', 'plugins', 'src', 'utils'])
const sensitiveWords = new Set([
  'acceptance', 'approval', 'auth', 'authorization', 'automation', 'build', 'cd', 'check', 'checks', 'ci',
  'config', 'configuration', 'credential', 'credentials', 'dependabot', 'dependencies', 'dependency', 'deploy',
  'eval', 'evaluation', 'gate', 'guards', 'hook', 'hooks', 'infra', 'infrastructure', 'lock', 'lockfile',
  'manifest', 'package', 'pipeline', 'policies', 'policy', 'release', 'rules', 'script', 'scripts', 'secret',
  'secrets', 'security', 'setup', 'spec', 'test', 'tests', 'verification', 'verify', 'workflow', 'workflows',
])
const reservedPath = /^(?:aux|con|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)/i

export function allowedRepairPath(path: string): boolean {
  const parts = path.split('/')
  if (path.length > 240 || parts.length < 2 || !sourceRoots.has(parts[0] ?? '')) return false
  if (!/\.(?:ts|js)$/.test(parts.at(-1) ?? '') || /\.d\.ts$/.test(path)) return false

  return parts.every((part) => {
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part) || part !== part.trim() || part.endsWith('.') || reservedPath.test(part)) return false
    const words = part.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
    return words.every((word) => !sensitiveWords.has(word))
  })
}

export function allowedRepairRef(ref: string): boolean {
  const match = /^refs\/heads\/(?:repair|shiloh-repair)\/([a-zA-Z0-9][a-zA-Z0-9._/-]*)$/.exec(ref)
  if (!match?.[1] || match[0] !== ref || ref.length > 240 || ref.includes('..')) return false

  return match[1].split('/').every((part) =>
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part) &&
    !part.endsWith('.') && !/\.lock$/i.test(part) && !reservedPath.test(part),
  )
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function failureFingerprint(text: string): string {
  const normalized = text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/gi, '<timestamp>')
    .replace(/^([\t ]*\[?)\d{2}:\d{2}:\d{2}(?:[.,]\d+)?/gm, '$1<timestamp>')
    .replace(/\b(?:[a-z]:[/\\])?(?:[^\s"'<>:()\[\]]*[/\\])?(?:tmp|temp|tmpdir|_temp)[/\\][^\s"'<>:()\[\]]+/gi, '<temp-path>')
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b((?:(?:request|trace|span|correlation|run|job|random|session|process)[-_ ]?id|pid)["']?\s*[:=]\s*["']?)[a-z0-9_-]+/gi, '$1<id>')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ').trim()
  return digest(normalized)
}

export function repairDecision(input: {
  attempt: number
  maxRetries: number
  previousFingerprint?: string
  fingerprint: string
  failure: 'code' | 'infrastructure' | 'unknown'
  cancelled: boolean
  authorized: boolean
  remainingBudget: number
}): 'repair' | 'reconcile' | 'circuit_open' | 'stopped' | 'review' {
  if (input.cancelled || !input.authorized || input.failure === 'infrastructure') return 'stopped'
  if (input.failure === 'unknown') return 'reconcile'
  if (input.failure !== 'code' || (!input.fingerprint || input.fingerprint === digest(''))) return 'review'
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 0 ||
      !Number.isSafeInteger(input.maxRetries) || input.maxRetries <= 0 ||
      !Number.isFinite(input.remainingBudget) || input.remainingBudget <= 0) return 'stopped'
  if (input.fingerprint === input.previousFingerprint || input.attempt >= Math.min(input.maxRetries, 3)) {
    return 'circuit_open'
  }
  return 'repair'
}

// Template literals and escape sequences can make physical line endings or whitespace
// part of a value. Decline those sources, along with interpreter and compiler directives.
function supportedSource(source: string): boolean {
  return source.length > 0 && source.length <= 1_000_000 &&
    !/[`\\\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u2028\u2029\ufeff]/.test(source) &&
    !/^#!/.test(source) && !/\/\/\s*(?:[#!@]|\/\s*<)/.test(source)
}

function applyTool(tool: RepairTool, source: string): string {
  switch (tool) {
    case 'strip-trailing-space':
      return source.replace(/[\t ]+(?=\r\n?|\n|$)/g, '')
    case 'final-newline':
      return /[\r\n]$/.test(source) ? source : source + (source.includes('\r\n') ? '\r\n' : '\n')
    case 'normalize-eol':
      return source.replace(/\r\n?/g, '\n')
  }
}

export function proposeRepair(tool: RepairTool, path: string, source: string): string {
  if (!repairTools.includes(tool) || !allowedRepairPath(path) || !supportedSource(source)) {
    throw new TypeError('Unsupported repair tool, path, or source')
  }

  return applyTool(tool, source)
}

export function verifyPatch(input: {
  path: string
  before: string
  after: string
  previousDigests: string[]
}): { allowed: boolean; digest: string } {
  const patchDigest = digest(JSON.stringify([input.path, input.after]))
  const allowed = allowedRepairPath(input.path) && input.before !== input.after &&
    !input.previousDigests.includes(patchDigest) && supportedSource(input.before) &&
    repairTools.some((tool) => applyTool(tool, input.before) === input.after)
  return { allowed, digest: patchDigest }
}
