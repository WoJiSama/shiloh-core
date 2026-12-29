#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const taskBookLimit = 8192
const states = new Set(['RUNNING', 'PAUSED', 'SUCCEEDED', 'STOPPED'])
const stepStates = new Set(['READY', 'WAITING_APPROVAL', 'RUNNING', 'SUCCEEDED', 'FAILED', 'UNKNOWN', 'STOPPED'])
const tools = [
  {
    name: 'trigger_workflow', description: 'Start a saved workflow. Optionally send a Markdown task book inside the approved workspace.',
    inputSchema: { type: 'object', properties: {
      workflowId: { type: 'string' }, requestId: { type: 'string' }, taskBook: { type: 'string' },
    }, required: ['workflowId'], additionalProperties: false },
  },
  {
    name: 'get_workflow_run', description: 'Get workflow progress and step states.',
    inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'], additionalProperties: false },
  },
]

function ident(value) {
  if (typeof value !== 'string' || !identifier.test(value)) throw new Error('Invalid workflow identifier.')
  return value
}

function endpoint(value) {
  let url
  try { url = new URL(value) } catch { throw new Error('Set SHILOH_CONSOLE_URL to the local console origin.') }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('The console URL must be a numeric loopback origin.')
  }
  return url.origin
}

function within(root, file) {
  const segment = relative(root, file)
  return segment !== '' && !isAbsolute(segment) && segment !== '..' && !segment.startsWith('..' + sep)
}

async function taskBook(approved, supplied) {
  if (!approved || !isAbsolute(approved)) throw new Error('Set SHILOH_APPROVED_WORKSPACE to an absolute approved directory.')
  if (typeof supplied !== 'string' || !supplied || !supplied.toLowerCase().endsWith('.md') || supplied.includes('\0')) {
    throw new Error('Choose a Markdown task book in the approved workspace.')
  }
  try {
    const root = await realpath(approved)
    const candidate = resolve(root, supplied)
    const existing = await realpath(candidate)
    if (!within(root, candidate) || !within(root, existing) || !existing.toLowerCase().endsWith('.md')) throw new Error()
    const file = await open(existing, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stats = await file.stat()
      const resolved = await realpath(existing)
      const resolvedStats = await stat(resolved)
      if (!stats.isFile() || stats.size > taskBookLimit || resolved !== existing || !within(root, resolved) ||
          stats.dev !== resolvedStats.dev || stats.ino !== resolvedStats.ino) throw new Error()
      const bytes = Buffer.alloc(taskBookLimit + 1)
      let length = 0
      while (length <= taskBookLimit) {
        const read = await file.read(bytes, length, bytes.length - length, length)
        if (!read.bytesRead) break
        length += read.bytesRead
      }
      if (length > taskBookLimit) throw new Error()
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length))
      if (!content.trim() || content.includes('\0')) throw new Error()
      return { content, sha256: createHash('sha256').update(content).digest('hex') }
    } finally { await file.close() }
  } catch {
    throw new Error('Read a valid UTF-8 Markdown file of at most 8192 bytes inside the approved workspace.')
  }
}

function summary(run, runId) {
  if (!run || typeof run !== 'object' || ident(run.id) !== runId || !states.has(run.status) ||
      !Array.isArray(run.steps) || run.steps.length > 1024) throw new Error('Unexpected workflow response.')
  return {
    runId: run.id,
    workflowId: ident(run.workflowId),
    status: run.status,
    steps: run.steps.map(step => {
      if (!step || !stepStates.has(step.state)) throw new Error('Unexpected workflow response.')
      return { nodeId: ident(step.nodeId), status: step.state }
    }),
  }
}

export function workflowClient(env = process.env) {
  const origin = endpoint(env.SHILOH_CONSOLE_URL)
  const token = env.SHILOH_CONSOLE_TOKEN
  if (!token || token.length > 4096 || /[\u0000-\u0020\u007f]/u.test(token)) throw new Error('Set SHILOH_CONSOLE_TOKEN.')
  async function request(path, body) {
    let response
    try {
      response = await fetch(origin + path, {
        headers: { 'x-console-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
        redirect: 'error', signal: AbortSignal.timeout(10_000),
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      })
    } catch { throw new Error('The local console is unavailable.') }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('The local console rejected the request (HTTP ' + response.status + ').')
    }
    try { return await response.json() } catch { throw new Error('Unexpected workflow response.') }
  }
  return {
    async run(workflowId, requestId = randomUUID(), taskBookPath) {
      ident(workflowId)
      ident(requestId)
      const book = taskBookPath === undefined ? undefined : await taskBook(env.SHILOH_APPROVED_WORKSPACE, taskBookPath)
      const run = await request('/api/workflows/trigger', { workflowId, requestId, ...(book ? { taskBook: book } : {}) })
      if (run?.workflowId !== workflowId) throw new Error('Unexpected workflow response.')
      return summary(run, requestId)
    },
    async status(runId) {
      return summary(await request('/api/workflows/run?runId=' + encodeURIComponent(ident(runId))), runId)
    },
  }
}

export async function serveWorkflowMcp(client, transport = new StdioServerTransport()) {
  const server = new Server({ name: 'shiloh-workflow', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const { name, arguments: args } = request.params
    const definition = tools.find(tool => tool.name === name)
    try {
      if (!definition || !args || Object.keys(args).some(key => !Object.hasOwn(definition.inputSchema.properties, key))) {
        throw new Error('Unknown workflow tool or unsupported argument.')
      }
      const value = name === 'trigger_workflow'
        ? await client.run(args.workflowId, args.requestId, args.taskBook) : await client.status(args.runId)
      return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Workflow request failed.' }] }
    }
  })
  await server.connect(transport)
  return server
}

const usage = 'Usage: shiloh workflow run <workflow-id> [--task-book prd.md] [--request-id id]\n' +
  '       shiloh workflow status <run-id>\n       shiloh workflow mcp'

async function main(args) {
  if (args[0] === 'workflow') args = args.slice(1)
  if (!args.length || (args.length === 1 && args[0] === '--help')) {
    process.stdout.write(usage + '\n')
    return
  }
  const [mode, id, ...flags] = args
  if (mode === 'mcp' && id === undefined) {
    await serveWorkflowMcp(workflowClient())
    return
  }
  if (mode === 'status' && id && !flags.length) {
    process.stdout.write(JSON.stringify(await workflowClient().status(id)) + '\n')
    return
  }
  if (mode !== 'run' || !id || flags.length % 2) throw new Error(usage)
  const values = new Map()
  for (let i = 0; i < flags.length; i += 2) {
    const [name, value] = flags.slice(i, i + 2)
    if (!['--task-book', '--request-id'].includes(name) || !value || value.startsWith('--') || values.has(name)) throw new Error(usage)
    values.set(name, value)
  }
  process.stdout.write(JSON.stringify(await workflowClient().run(id, values.get('--request-id'), values.get('--task-book'))) + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1]).catch(() => resolve(process.argv[1]))).href) {
  try { await main(process.argv.slice(2)) }
  catch (error) {
    process.stderr.write((error instanceof Error ? error.message : 'Workflow request failed.') + '\n')
    process.exitCode = 1
  }
}
