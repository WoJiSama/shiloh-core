import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const run = promisify(execFile)
const entry = resolve('scripts/shiloh-workflow.mjs')
const token = 'local-test-auth'
const privateTask = 'Original task book\nwith a private requirement\n'
const publicView = { runId: 'r1', workflowId: 'wf', status: 'RUNNING', steps: [{ nodeId: 'inspect', status: 'READY' }] }

test('local CLI and MCP forward approved Markdown and expose only scoped workflow status', async t => {
  const sandbox = await mkdtemp(resolve('.build-wf-command-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  const root = join(sandbox, 'workspace')
  await mkdir(root)
  await writeFile(join(root, 'prd.md'), privateTask)
  await writeFile(join(sandbox, 'outside.md'), 'Outside approved workspace')
  let symlinkAvailable = true
  try { await symlink(join(sandbox, 'outside.md'), join(root, 'escape.md'), 'file') }
  catch (error) { if (error.code !== 'EPERM') throw error; symlinkAvailable = false }
  const requests = []
  const server = createServer(async (request, response) => {
    const fragments = []
    for await (const chunk of request) fragments.push(chunk)
    const encoded = Buffer.concat(fragments).toString('utf8')
    const payload = encoded ? JSON.parse(encoded) : undefined
    requests.push({ url: request.url, method: request.method, authorization: request.headers['x-console-token'], payload })
    if (request.headers['x-console-token'] !== token) {
      response.writeHead(403).end('Do not reveal ' + privateTask)
      return
    }
    if (request.url === '/api/workflows/run?runId=redirect') {
      response.writeHead(302, { location: 'https://example.invalid/' }).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      id: payload?.requestId || 'r1', workflowId: 'wf', status: 'RUNNING',
      taskBook: { content: privateTask }, graph: { title: 'private title' },
      steps: [{ nodeId: 'inspect', state: 'READY', output: { sessionRef: 'private-session' } }],
    }))
  })
  await new Promise((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  t.after(() => new Promise(done => server.close(done)))
  const env = { ...process.env, SHILOH_CONSOLE_URL: 'http://127.0.0.1:' + server.address().port,
    SHILOH_CONSOLE_TOKEN: token, SHILOH_APPROVED_WORKSPACE: root }
  const cli = (args, override = {}) => run(process.execPath, [entry, 'workflow', ...args], { env: { ...env, ...override } })
  const created = await cli(['run', 'wf', '--request-id', 'r1', '--task-book', 'prd.md'])
  assert.deepEqual(JSON.parse(created.stdout), publicView)
  assert.deepEqual(requests[0], { url: '/api/workflows/trigger', method: 'POST', authorization: token,
    payload: { workflowId: 'wf', requestId: 'r1', taskBook: {
      content: privateTask, sha256: createHash('sha256').update(privateTask).digest('hex'),
    } },
  })
  assert.deepEqual(JSON.parse((await cli(['status', 'r1'])).stdout), publicView)
  assert.equal(requests[1].url, '/api/workflows/run?runId=r1')
  await assert.rejects(cli(['run', 'wf', '--task-book', '../outside.md']), /approved workspace/)
  if (symlinkAvailable) await assert.rejects(cli(['run', 'wf', '--task-book', 'escape.md']), /approved workspace/)
  await assert.rejects(cli(['run', 'wf', '--task-book', 'prd.md'], { SHILOH_APPROVED_WORKSPACE: '' }), /SHILOH_APPROVED_WORKSPACE/)
  await assert.rejects(cli(['status', 'r1'], { SHILOH_CONSOLE_URL: 'http://example.invalid' }), /numeric loopback/)
  assert.equal(requests.length, 2)
  await assert.rejects(cli(['status', 'redirect']), /console is unavailable/)
  await assert.rejects(cli(['status', 'r1'], { SHILOH_CONSOLE_TOKEN: 'rejected' }), error =>
    /HTTP 403/.test(error.stderr) && !error.stderr.includes(privateTask) && !error.stderr.includes(token))

  const client = new Client({ name: 'workflow-client-test', version: '1.0.0' })
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, 'workflow', 'mcp'], env,
    stderr: 'pipe' })
  await client.connect(transport)
  try {
    const inventory = await client.listTools()
    assert.deepEqual(inventory.tools.map(tool => tool.name), ['trigger_workflow', 'get_workflow_run'])
    const triggered = await client.callTool({ name: 'trigger_workflow', arguments: {
      workflowId: 'wf', requestId: 'r1', taskBook: 'prd.md',
    } })
    assert.deepEqual(triggered.structuredContent, publicView)
    assert.doesNotMatch(JSON.stringify(triggered), /private/u)
    const status = await client.callTool({ name: 'get_workflow_run', arguments: { runId: 'r1' } })
    assert.deepEqual(status.structuredContent, publicView)
    const extra = await client.callTool({ name: 'trigger_workflow', arguments: { workflowId: 'wf', command: 'git' } })
    assert.equal(extra.isError, true)
    const outside = await client.callTool({ name: 'trigger_workflow', arguments: { workflowId: 'wf', taskBook: '../outside.md' } })
    assert.equal(outside.isError, true)
  } finally { await client.close() }
})
