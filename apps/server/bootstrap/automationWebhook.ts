import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import type { TLSSocket } from 'node:tls'

export const AUTOMATION_WEBHOOK_MAX_BODY_BYTES = 256 * 1024

export interface WebhookSpec {
  kind: 'github' | 'generic'
  hosts: string[]
  trustedProxies?: string[]
  secretEnv: string
  events: string[]
}

export interface WebhookEvent {
  deliveryId: string
  event: string
  repositoryId: string
  targetRef: string
  sha?: string
  untrusted: boolean
  workflowRunId?: string
}

export class AutomationWebhookError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message)
    this.name = 'AutomationWebhookError'
  }
}

const githubEvents = new Set(['push', 'pull_request', 'issue_comment', 'workflow_run'])
const eventName = /^[a-z][a-z0-9_.-]{0,63}$/
const deliveryName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const repositoryName = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const signaturePattern = /^sha256=([0-9a-f]{64})$/i
const rateWindowMs = 60_000
const maxPerAddress = 60
const maxTotal = 600

function fail(statusCode: number, message: string): never {
  throw new AutomationWebhookError(statusCode, message)
}

// Use the raw header list since Node can silently discard duplicate Host headers.
function header(request: IncomingMessage, name: string): string | undefined {
  const values: string[] = []
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name) {
      values.push(request.rawHeaders[index + 1] ?? '')
    }
  }
  if (values.length > 1) fail(400, 'Duplicate webhook header')
  return values[0]
}

function canonicalAddress(value: string): string | undefined {
  const version = isIP(value)
  if (version === 4) return value
  if (version !== 6 || value.includes('%')) return undefined
  const canonical = new URL('http://[' + value + ']').hostname.slice(1, -1)
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical)
  if (!mapped?.[1] || !mapped[2]) return canonical
  const high = parseInt(mapped[1], 16)
  const low = parseInt(mapped[2], 16)
  return [high >> 8, high & 255, low >> 8, low & 255].join('.')
}

function hostName(value: string): string | undefined {
  if (value.length > 260) return undefined
  const match = /^(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/i.exec(value)
  if (match?.[0] !== value || !match[1] || (match[2] && Number(match[2]) > 65535)) return undefined
  const name = match[1].toLowerCase()
  if (name.startsWith('[')) {
    return isIP(name.slice(1, -1)) === 6 ? name : undefined
  }
  const validLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
  return name.length <= 253 && name.split('.').every(label => validLabel.test(label))
    ? name
    : undefined
}

function validEvents(spec: WebhookSpec): boolean {
  return Array.isArray(spec.events) && spec.events.length > 0 && spec.events.every(event =>
    typeof event === 'string' && eventName.exec(event)?.[0] === event && (spec.kind !== 'github' || githubEvents.has(event)))
}

function validate(spec: WebhookSpec): void {
  if (spec.kind !== 'generic' && spec.kind !== 'github') fail(400, 'Invalid webhook kind')
  if (!Array.isArray(spec.hosts) || spec.hosts.length === 0 || spec.hosts.some(host =>
    typeof host !== 'string' || !hostName(host))) fail(400, 'Invalid webhook host allowlist')
  if (spec.trustedProxies !== undefined && (!Array.isArray(spec.trustedProxies) ||
    spec.trustedProxies.some(ip => typeof ip !== 'string' || !canonicalAddress(ip)))) {
    fail(400, 'Invalid webhook proxy allowlist')
  }
  if (typeof spec.secretEnv !== 'string' || /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.exec(spec.secretEnv)?.[0] !== spec.secretEnv) {
    fail(400, 'Invalid webhook secret environment variable')
  }
  if (!validEvents(spec)) fail(400, 'Invalid webhook event allowlist')
}

function isLoopback(address: string): boolean {
  return address === '::1' || (isIP(address) === 4 && address.startsWith('127.'))
}

function requestAddress(request: IncomingMessage, spec: WebhookSpec): string {
  const host = header(request, 'host')?.toLowerCase() ?? ''
  const name = hostName(host)
  if (!name || !spec.hosts.some(allowed => allowed.toLowerCase() === host)) {
    fail(403, 'Webhook Host is not allowed')
  }

  const peer = canonicalAddress(request.socket.remoteAddress ?? '')
  if (!peer) fail(403, 'Webhook peer address is unavailable')
  const trusted = spec.trustedProxies?.some(proxy => canonicalAddress(proxy) === peer) === true
  const proto = header(request, 'x-forwarded-proto')
  const forwardedFor = header(request, 'x-forwarded-for')
  let encrypted = (request.socket as TLSSocket).encrypted === true
  if (!trusted && (proto !== undefined || forwardedFor !== undefined)) fail(403, 'Untrusted webhook proxy')

  let client = peer
  if (trusted) {
    // The edge must overwrite both values with one protocol and one client IP.
    if ((proto !== 'https' && proto !== 'http') || forwardedFor === undefined) {
      fail(403, 'Invalid webhook proxy headers')
    }
    const forwardedAddress = canonicalAddress(forwardedFor)
    if (!forwardedAddress) fail(403, 'Invalid webhook proxy client address')
    client = forwardedAddress
    encrypted = proto === 'https'
  }

  const localName = name === 'localhost' || isLoopback(canonicalAddress(name.replace(/^\[|\]$/g, '')) ?? '')
  if (!encrypted && !(isLoopback(peer) && isLoopback(client) && localName)) fail(403, 'Webhook requires HTTPS')
  return client
}

function requiredHeader(request: IncomingMessage, name: string, pattern: RegExp): string {
  const value = header(request, name)
  if (value === undefined || pattern.exec(value)?.[0] !== value) fail(401, 'Invalid webhook authentication headers')
  return value
}

function credentials(request: IncomingMessage, spec: WebhookSpec, now: number) {
  if (spec.kind === 'github') {
    const signature = requiredHeader(request, 'x-hub-signature-256', signaturePattern)
    const deliveryId = requiredHeader(request, 'x-github-delivery', deliveryName)
    const event = requiredHeader(request, 'x-github-event', eventName)
    if (!spec.events.includes(event) || !githubEvents.has(event)) fail(400, 'Webhook event is not allowed')
    return { signature, deliveryId, event }
  }
  const signature = requiredHeader(request, 'x-webhook-signature', signaturePattern)
  const timestamp = requiredHeader(request, 'x-webhook-timestamp', /^(?:0|[1-9][0-9]{0,11})$/)
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > 300) fail(401, 'Webhook timestamp is outside the allowed window')
  return { signature, timestamp }
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(400, 'Invalid webhook payload')
  }
  return value as Record<string, unknown>
}

function payload(raw: Buffer): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as unknown
  } catch {
    fail(400, 'Invalid webhook JSON')
  }
  return record(parsed)
}

function identifier(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || pattern.exec(value)?.[0] !== value) fail(400, 'Invalid webhook metadata')
  return value
}

function githubId(value: unknown): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(400, 'Invalid GitHub identifier')
  }
  return String(value)
}

function ref(value: unknown): string {
  const name = identifier(value, /^refs\/(?:heads|tags|pull)\/[A-Za-z0-9_./-]{1,240}$/)
  if (name.includes('..') || name.split('/').some(part => !part || part.startsWith('.') ||
    part.endsWith('.') || part.endsWith('.lock'))) fail(400, 'Invalid webhook ref')
  if (name.startsWith('refs/pull/') && !/^refs\/pull\/[1-9][0-9]*\/head$/.test(name)) {
    fail(400, 'Invalid pull request ref')
  }
  return name
}

function sha(value: unknown): string {
  return identifier(value, /^[a-f0-9]{40}$/)
}

function parseGithub(body: Record<string, unknown>, deliveryId: string, event: string): WebhookEvent {
  // GitHub authenticates the body independently of the event header.
  const markers = ['after', 'pull_request', 'comment', 'workflow_run'].filter(marker => Object.hasOwn(body, marker))
  const expectedMarker = { push: 'after', pull_request: 'pull_request', issue_comment: 'comment', workflow_run: 'workflow_run' }[event]
  if (markers.length !== 1 || markers[0] !== expectedMarker) fail(400, 'GitHub event does not match the payload')

  const repository = record(body.repository)
  const base = { deliveryId, event, repositoryId: githubId(repository.id), untrusted: true }
  switch (event) {
    case 'push': {
      const targetRef = ref(body.ref)
      if (targetRef.startsWith('refs/pull/')) fail(400, 'Invalid GitHub push ref')
      return {
        ...base,
        targetRef,
        sha: sha(body.after),
        untrusted: repository.private !== true || (repository.visibility !== undefined && repository.visibility !== 'private'),
      }
    }
    case 'pull_request': {
      const pr = record(body.pull_request)
      const head = record(pr.head)
      const number = githubId(body.number)
      if (pr.number !== undefined && githubId(pr.number) !== number) fail(400, 'Invalid GitHub pull request number')
      return { ...base, targetRef: 'refs/pull/' + number + '/head', sha: sha(head.sha) }
    }
    case 'issue_comment': {
      const issue = record(body.issue)
      record(issue.pull_request)
      record(body.comment)
      return { ...base, targetRef: 'refs/pull/' + githubId(issue.number) + '/head' }
    }
    case 'workflow_run': {
      const run = record(body.workflow_run)
      if (typeof run.head_branch !== 'string') fail(400, 'Invalid workflow run branch')
      return {
        ...base,
        targetRef: ref('refs/heads/' + run.head_branch),
        sha: sha(run.head_sha),
        workflowRunId: githubId(run.id),
      }
    }
    default:
      return fail(400, 'Unsupported GitHub event')
  }
}

function parseGeneric(body: Record<string, unknown>, spec: WebhookSpec): WebhookEvent {
  const event = identifier(body.event, eventName)
  if (!spec.events.includes(event)) fail(400, 'Webhook event is not allowed')
  return {
    deliveryId: identifier(body.deliveryId, deliveryName),
    event,
    repositoryId: identifier(body.repositoryId, repositoryName),
    targetRef: ref(body.targetRef),
    ...(body.sha === undefined ? {} : { sha: sha(body.sha) }),
    ...(body.workflowRunId === undefined ? {} : { workflowRunId: identifier(body.workflowRunId, deliveryName) }),
    untrusted: true,
  }
}

export function createAutomationWebhook({ now }: { now: () => number }) {
  const byAddress = new Map<string, number>()
  let windowStart = -Infinity
  let total = 0

  return {
    validate,
    preflight(request: IncomingMessage, spec: WebhookSpec): void {
      const address = requestAddress(request, spec)
      const at = now()
      if (at >= windowStart + rateWindowMs || at < windowStart) {
        byAddress.clear()
        windowStart = at
        total = 0
      }
      const count = byAddress.get(address) ?? 0
      if (count >= maxPerAddress || total >= maxTotal) fail(429, 'Webhook rate limit exceeded')
      byAddress.set(address, count + 1)
      total += 1

      if (request.method !== 'POST') fail(405, 'Webhook requires POST')
      const type = header(request, 'content-type')
      const encoding = header(request, 'content-encoding')
      if (!type || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type) ||
        (encoding !== undefined && encoding.toLowerCase() !== 'identity')) {
        fail(415, 'Webhook requires UTF-8 JSON')
      }
      const length = header(request, 'content-length')
      if (length !== undefined) {
        if (!/^[0-9]+$/.test(length)) fail(400, 'Invalid webhook body length')
        if (Number(length) > AUTOMATION_WEBHOOK_MAX_BODY_BYTES) fail(413, 'Webhook body is too large')
      }
      credentials(request, spec, at)
    },
    verify(request: IncomingMessage, spec: WebhookSpec, raw: Buffer, secret: string): WebhookEvent {
      if (raw.byteLength > AUTOMATION_WEBHOOK_MAX_BODY_BYTES) fail(413, 'Webhook body is too large')
      if (!secret) fail(503, 'Webhook secret is unavailable')
      const auth = credentials(request, spec, now())
      const hmac = createHmac('sha256', secret)
      if (auth.timestamp !== undefined) hmac.update(auth.timestamp + '.')
      const signature = Buffer.from(auth.signature.slice('sha256='.length), 'hex')
      if (!timingSafeEqual(hmac.update(raw).digest(), signature)) fail(401, 'Invalid webhook signature')
      const body = payload(raw)
      return auth.event !== undefined
        ? parseGithub(body, auth.deliveryId, auth.event)
        : parseGeneric(body, spec)
    },
  }
}
