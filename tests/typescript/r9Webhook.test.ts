import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import test from 'node:test'
import {
  AUTOMATION_WEBHOOK_MAX_BODY_BYTES, AutomationWebhookError, createAutomationWebhook,
} from '../../apps/server/bootstrap/automationWebhook.js'
import type { WebhookSpec } from '../../apps/server/bootstrap/automationWebhook.js'

const secret = 'fixture-secret'
const now = 1_800_000_000_000
const commit = 'b'.repeat(40)
const github: WebhookSpec = {
  kind: 'github', hosts: ['localhost:8080'], secretEnv: 'GITHUB_WEBHOOK_SECRET',
  events: ['push', 'pull_request', 'issue_comment', 'workflow_run'],
}
const generic: WebhookSpec = { ...github, kind: 'generic', events: ['build.completed'] }

function sign(body: Buffer, prefix = '') {
  return 'sha256=' + createHmac('sha256', secret).update(prefix).update(body).digest('hex')
}

function request(headers: Record<string, string>, remoteAddress = '127.0.0.1', encrypted = false) {
  return {
    method: 'POST',
    rawHeaders: Object.entries({ host: 'localhost:8080', 'content-type': 'application/json', ...headers }).flat(),
    socket: { remoteAddress, encrypted },
  } as unknown as IncomingMessage
}

function githubRequest(raw: Buffer, event = 'push', extra: Record<string, string> = {}) {
  return request({
    'x-hub-signature-256': sign(raw),
    'x-github-delivery': 'delivery-1',
    'x-github-event': event,
    ...extra,
  })
}

function rejectsStatus(callback: () => unknown, statusCode: number) {
  assert.throws(callback, (error: unknown) => error instanceof AutomationWebhookError && error.statusCode === statusCode)
}

test('authenticates raw GitHub bytes and extracts only signed routing metadata plus delivery ID', () => {
  const hook = createAutomationWebhook({ now: () => now })
  hook.validate(github)
  const raw = Buffer.from(JSON.stringify({
    repository: { id: 123, private: true }, after: commit, ref: 'refs/heads/main',
    commits: [{ message: 'sensitive text' }],
  }, null, 2))
  const req = githubRequest(raw)
  hook.preflight(req, github)
  assert.deepEqual(hook.verify(req, github, raw, secret), {
    deliveryId: 'delivery-1', event: 'push', repositoryId: '123',
    targetRef: 'refs/heads/main', sha: commit, untrusted: false,
  })
  rejectsStatus(() => hook.verify(req, github, Buffer.concat([raw, Buffer.from(' ')]), secret), 401)
  rejectsStatus(() => hook.verify(githubRequest(raw, 'pull_request'), github, raw, secret), 400)
  rejectsStatus(() => hook.preflight(githubRequest(raw, 'pull_request_target'), github), 400)
  rejectsStatus(() => hook.verify(req, github, raw, 'incorrect'), 401)
})

test('marks public and lower-authority GitHub events untrusted', () => {
  const hook = createAutomationWebhook({ now: () => now })
  const verify = (event: string, body: object) => {
    const raw = Buffer.from(JSON.stringify(body))
    return hook.verify(githubRequest(raw, event), github, raw, secret)
  }
  assert.equal(verify('push', {
    repository: { id: 123, private: false }, ref: 'refs/heads/main', after: commit,
  }).untrusted, true)

  const repository = { id: 123, private: true }
  assert.deepEqual(verify('pull_request', {
    repository, action: 'opened', number: 19, pull_request: { head: { sha: commit } },
  }), {
    deliveryId: 'delivery-1', event: 'pull_request', repositoryId: '123',
    targetRef: 'refs/pull/19/head', sha: commit, untrusted: true,
  })
  const comment = verify('issue_comment', {
    repository, issue: { number: 19, pull_request: {} }, comment: { body: 'irrelevant' },
  })
  assert.equal(comment.targetRef, 'refs/pull/19/head')
  assert.equal(comment.untrusted, true)
  assert.equal(comment.sha, undefined)
  rejectsStatus(() => verify('issue_comment', {
    repository, issue: { number: 19 }, comment: { body: 'irrelevant' },
  }), 400)
  const workflow = verify('workflow_run', {
    repository, workflow_run: { id: 921, head_branch: 'topic/build', head_sha: commit },
  })
  assert.equal(workflow.targetRef, 'refs/heads/topic/build')
  assert.equal(workflow.workflowRunId, '921')
  assert.equal(workflow.untrusted, true)
})

test('authenticates generic envelopes with a signed fresh timestamp and forces untrusted status', () => {
  const hook = createAutomationWebhook({ now: () => now })
  const timestamp = String(now / 1000)
  const raw = Buffer.from(JSON.stringify({
    deliveryId: 'delivery-2', repositoryId: 'acme/project', event: 'build.completed',
    targetRef: 'refs/tags/v1', untrusted: false, arbitrary: 'discard',
  }))
  const req = request({
    'x-webhook-timestamp': timestamp, 'x-webhook-signature': sign(raw, timestamp + '.'),
  })
  hook.preflight(req, generic)
  assert.deepEqual(hook.verify(req, generic, raw, secret), {
    deliveryId: 'delivery-2', repositoryId: 'acme/project', event: 'build.completed',
    targetRef: 'refs/tags/v1', untrusted: true,
  })
  const stale = String(now / 1000 - 301)
  rejectsStatus(() => hook.preflight(request({
    'x-webhook-timestamp': stale, 'x-webhook-signature': sign(raw, stale + '.'),
  }), generic), 401)
  rejectsStatus(() => hook.verify(request({
    'x-webhook-timestamp': String(Number(timestamp) - 1),
    'x-webhook-signature': sign(raw, timestamp + '.'),
  }), generic, raw, secret), 401)
})

test('requires an exact Host and protects the local TLS exception at the proxy boundary', () => {
  const hook = createAutomationWebhook({ now: () => now })
  const spec = { ...github, hosts: ['hook.example.test'], trustedProxies: ['192.0.2.1'] }
  hook.validate(spec)
  rejectsStatus(() => hook.validate({ ...spec, hosts: ['*.example.test'] }), 400)
  rejectsStatus(() => hook.validate({ ...spec, trustedProxies: ['192.0.2.0/24'] }), 400)
  const headers = {
    host: 'hook.example.test',
    'x-github-delivery': 'delivery-1',
    'x-github-event': 'push',
    'x-hub-signature-256': sign(Buffer.alloc(0)),
  }
  const forwarded = { ...headers, 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.10' }
  rejectsStatus(() => hook.preflight(request(forwarded, '192.0.2.2'), spec), 403)
  rejectsStatus(() => hook.preflight(request(headers, '127.0.0.1'), spec), 403)
  rejectsStatus(() => hook.preflight(request({ ...headers, host: 'hook.example.test:443' }, '192.0.2.2', true), spec), 403)
  rejectsStatus(() => hook.preflight(request({ ...forwarded, 'x-forwarded-for': '203.0.113.10, 127.0.0.1' }, '192.0.2.1'), spec), 403)
  hook.preflight(request(forwarded, '::ffff:192.0.2.1'), spec)
  hook.preflight(request(headers, '192.0.2.2', true), spec)
  const duplicate = request(headers, '192.0.2.2', true)
  duplicate.rawHeaders.push('Host', 'hook.example.test')
  rejectsStatus(() => hook.preflight(duplicate, spec), 400)
})

test('checks known and actual size and applies a bounded request rate before reading', () => {
  let at = now
  const hook = createAutomationWebhook({ now: () => at })
  const raw = Buffer.alloc(AUTOMATION_WEBHOOK_MAX_BODY_BYTES + 1)
  rejectsStatus(() => hook.preflight(githubRequest(raw, 'push', { 'content-length': String(raw.length) }), github), 413)
  rejectsStatus(() => hook.verify(githubRequest(raw), github, raw, secret), 413)
  const req = githubRequest(Buffer.alloc(0))
  for (let index = 0; index < 59; index += 1) hook.preflight(req, github)
  rejectsStatus(() => hook.preflight(req, github), 429)
  at += 60_000
  hook.preflight(req, github)
})
