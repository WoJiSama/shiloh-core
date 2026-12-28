import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandalonePhase8ConsoleServices, type StandalonePhase8ConsolePorts } from '../../apps/server/bootstrap/standaloneAgentConsolePhase8.js'
import type { AgentConsoleAuthPort, AgentConsoleMethod } from '../../packages/core/contracts/agentConsole.js'
import type { KernelMessageAttachment, KernelModelRequest, KernelToolContext, KernelTurnInput } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { AgentTool, AgentToolContext } from '../../packages/plugin-sdk/contracts/agentTool.js'
import type { ButlerBriefingServicePort, ButlerMemoryConsolidatorPort, JarvisMcpServerSetting, UnifiedEmbeddingPort } from '../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createMcpKernelBridge } from '../../packages/core/control-plane/extensions/infrastructure/mcpKernelBridge.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createOpenAiStreamingProvider } from '../../packages/core/kernel/infrastructure/openaiStreamingProvider.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import type { AgentMcpServerConfig, AgentMcpTools } from '../../packages/core/control-plane/tools/infrastructure/agentMcpTools.js'

const agentId = 'shiloh'
const ownerUserId = 'owner-1'
const timestamp = 2_000
const ownerScope = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
const publicScope = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'group-a' } satisfies UnifiedScopeKey
const embeddingModel = 'fixture-embedding-model'
const mcpSecret = 'fixture-mcp-private-value'

function mcpTool(name: string, execute: AgentTool['execute'] = async () => ({ status: 'succeeded', content: name })): AgentTool {
  return { name, description: `Inspect ${name}`, parameters: { type: 'object', properties: {}, required: [] }, execute }
}

function mcpHandle(servers: Record<string, readonly AgentTool[]>, lifecycle: Partial<Pick<AgentMcpTools, 'reload' | 'close'>> = {}): AgentMcpTools {
  return {
    registry: { get custom() { return Object.values(servers).flat() } },
    status: () => Object.entries(servers).map(([name, tools]) => ({ name, state: 'ready', tools: tools.map(tool => tool.name) })),
    getDeferredDefinitions: () => [],
    async reload() {},
    async close() {},
    ...lifecycle,
  }
}

test('bridges host and settings MCP tools with isolated trust domains, safe names, risk tiers and credentials', async t => {
  const longName = 'reference_'.repeat(8)
  const host = mcpHandle({ z_host: [mcpTool('heartbeat')], host_big: [mcpTool('mcp_host_big_lookup')] }, {
    async reload() { events.push('reload:host') },
    async close() { events.push('close:host') },
  })
  const stdioSecret = 'fixture-stdio-private-value'
  const sseSecret = 'fixture-sse-private-value'
  const env = { MCP_TOKEN: mcpSecret, STDIO_TOKEN: stdioSecret, SSE_TOKEN: sseSecret, EMPTY: '', NOT_FORWARDED: 'private' }
  const events: string[] = []
  const configs = new Map<string, AgentMcpServerConfig>()
  let failProbe = true
  let probeTime = timestamp
  let received: AgentToolContext | undefined
  const fetchImpl: typeof fetch = async () => assert.fail('The injected MCP handle makes no network requests')
  const bridge = createMcpKernelBridge({ hostMcp: host, env, fetchImpl, now: () => probeTime,
    async openMcpTools(options) {
      const [name, config] = Object.entries(options?.servers ?? {})[0]!
      assert.equal(options?.fetchImpl, fetchImpl)
      configs.set(name, config)
      events.push(`open:${name}`)
      if (name === 'broken') throw new Error(`Upstream initialization error with ${mcpSecret}`)
      const tools = name === 'host-big' ? [mcpTool('lookup', async (input, context) => {
        received = context
        await context.ensureCurrent?.()
        assert.equal(context.isCurrent(), true)
        return { status: 'failed', content: input.echo ? mcpSecret : '!'.repeat(16_001) }
      }), mcpTool(mcpSecret)] : name === 'local' ? [mcpTool(`${longName}a`), mcpTool(`${longName}b`)] : [mcpTool('info')]
      return mcpHandle({ [name]: tools }, {
        async reload() {
          events.push(`reload:${name}`)
          if (name === 'host-big' && failProbe) throw new Error(`Authorization failed for ${mcpSecret}`)
        },
        async close() {
          events.push(`close:${name}`)
          if (name === 'local') throw new Error(stdioSecret)
        },
      })
    },
  })
  t.after(() => bridge.close())

  const http = { name: 'host-big', enabled: true, transport: 'http', baseUrl: 'https://mcp.example.test', authTokenEnv: 'MCP_TOKEN',
    trustDomain: 'public', defaultRiskTier: 'L0_READ', includeTools: ['lookup', 'info'] } satisfies JarvisMcpServerSetting
  const stdio = { name: 'local', enabled: true, transport: 'stdio', command: 'fixture-mcp', args: ['--pipe'],
    envNames: ['STDIO_TOKEN', 'MISSING', 'EMPTY'], trustDomain: 'owner', defaultRiskTier: 'L2_CONFIRM_REQUIRED' } satisfies JarvisMcpServerSetting
  const sse = { ...http, name: 'sse_host', transport: 'sse', authHeaderName: 'X-API-Key', authTokenEnv: 'SSE_TOKEN',
    trustDomain: 'owner', defaultRiskTier: 'L1_SAFE_WRITE' } satisfies JarvisMcpServerSetting
  const disabled = { ...http, name: 'disabled', enabled: false }
  const broken = { ...http, name: 'broken' }
  await bridge.syncSettingsServers([stdio, sse, disabled, http, broken])

  assert.deepEqual([...configs.keys()].sort(), ['broken', 'host-big', 'local', 'sse_host'])
  assert.deepEqual(configs.get('host-big')?.headers, { Authorization: `Bearer ${mcpSecret}` })
  assert.deepEqual(configs.get('sse_host')?.headers, { 'X-API-Key': sseSecret })
  assert.deepEqual(configs.get('local')?.env, { EMPTY: '', STDIO_TOKEN: stdioSecret })
  assert.equal(configs.get('local')?.headers, undefined)
  assert.deepEqual(bridge.listServers().map(({ name, source, state, toolCount }) => [name, source, state, toolCount]), [
    ['host_big', 'host', 'ready', 1], ['z_host', 'host', 'ready', 1],
    ['broken', 'settings', 'unavailable', 0], ['disabled', 'settings', 'disabled', 0], ['host-big', 'settings', 'ready', 1],
    ['local', 'settings', 'ready', 2], ['sse_host', 'settings', 'ready', 1],
  ])
  assert.ok(bridge.listServers().find(server => server.name === 'broken')?.errorMessage)
  for (const credential of [mcpSecret, stdioSecret, sseSecret]) assert.equal(JSON.stringify(bridge.listServers()).includes(credential), false)

  const ownerTools = bridge.resolveKernelTools(ownerScope)
  const publicTools = bridge.resolveKernelTools(publicScope)
  assert.deepEqual(publicTools.map(({ name, riskTier, readOnly, deviceTool }) => [name, riskTier, readOnly, deviceTool]), [
    ['mcp_host_big_lookup', 'L0_READ', true, false],
  ])
  assert.deepEqual(ownerTools.map(({ name, riskTier, readOnly }) => [name, riskTier, readOnly]), [
    ['mcp_host_big_lookup', 'L1_SAFE_WRITE', false], ['mcp_z_host_heartbeat', 'L1_SAFE_WRITE', false],
    ['mcp_host_big_lookup_2', 'L0_READ', true],
    [`mcp_local_${longName}a`.slice(0, 64), 'L2_CONFIRM_REQUIRED', false],
    [`${`mcp_local_${longName}b`.slice(0, 62)}_2`, 'L2_CONFIRM_REQUIRED', false],
    ['mcp_sse_host_info', 'L1_SAFE_WRITE', false],
  ])
  for (const { name } of ownerTools) assert.match(name, /^[A-Za-z0-9_]{1,64}$/u)

  const abort = new AbortController()
  let current = true
  let checked = 0
  const kernelContext: KernelToolContext = { turnId: 'lookup-turn', platform: 'qq', scope: publicScope, senderId: 'member-1',
    senderName: 'Member', trustDomain: 'public', taskFirst: true, signal: abort.signal,
    isCurrent: () => current, async ensureCurrent() { checked++ } }
  assert.deepEqual(await publicTools[0]!.execute({ query: 'catalog' }, kernelContext), { status: 'failed', content: '!'.repeat(16_000) })
  assert.equal(received?.signal, abort.signal)
  assert.equal(received?.actor.kind, 'user')
  assert.equal(received?.actor.user?.id, 'member-1')
  assert.equal(received?.binding.target.id, publicScope.scopeId)
  assert.ok(checked >= 1)
  const credentialResult = await publicTools[0]!.execute({ echo: true }, kernelContext)
  assert.equal(credentialResult.status, 'unknown')
  assert.equal(credentialResult.content.includes(mcpSecret), false)
  received = undefined
  current = false
  assert.equal((await publicTools[0]!.execute({}, kernelContext)).status, 'failed')
  current = true
  abort.abort()
  assert.equal((await publicTools[0]!.execute({}, kernelContext)).status, 'failed')
  assert.equal(received, undefined)

  assert.equal(await bridge.probeServer('missing'), null)
  assert.equal((await bridge.probeServer('disabled'))?.lastProbedAt, undefined)
  assert.equal((await bridge.probeServer('z_host'))?.lastProbedAt, timestamp)
  await assert.rejects(bridge.probeServer('host-big', { signal: abort.signal }), { name: 'AbortError' })
  const failedProbe = await bridge.probeServer('host-big')
  assert.equal(failedProbe?.lastProbedAt, timestamp)
  assert.ok(failedProbe?.errorMessage)
  assert.equal(failedProbe.errorMessage.includes(mcpSecret), false)
  failProbe = false
  probeTime++
  const recovered = await bridge.probeServer('host-big')
  assert.equal(recovered?.lastProbedAt, timestamp + 1)
  assert.equal(recovered?.errorMessage, undefined)

  events.length = 0
  await bridge.syncSettingsServers([sse, { ...stdio, envNames: ['EMPTY', 'MISSING', 'STDIO_TOKEN'] }, disabled,
    { ...http, baseUrl: 'https://mcp.example.test/', authHeaderName: 'authorization', includeTools: ['info', 'lookup'] }])
  assert.equal(events.length, 0)
  assert.equal(bridge.listServers().some(server => server.name === 'broken'), false)
  assert.equal(bridge.listServers().find(server => server.name === 'host-big')?.lastProbedAt, timestamp + 1)

  env.MCP_TOKEN = 'Basic Zml4dHVyZQ=='
  await bridge.syncSettingsServers([http, { ...stdio, enabled: false }])
  assert.deepEqual(events.slice(0, -1).sort(), ['close:host-big', 'close:local', 'close:sse_host'])
  assert.equal(events.at(-1), 'open:host-big')
  assert.deepEqual(configs.get('host-big')?.headers, { Authorization: env.MCP_TOKEN })
  assert.equal(bridge.listServers().find(server => server.name === 'local')?.state, 'disabled')
  assert.equal((await publicTools[0]!.execute({}, { ...kernelContext, signal: new AbortController().signal })).status, 'failed')
  await Promise.all([bridge.close(), bridge.close()])
  assert.deepEqual(bridge.listServers().map(server => server.name), ['host_big', 'z_host'])
  assert.equal(events.filter(event => event === 'close:host-big').length, 2)
  assert.equal(events.includes('close:host'), false)
})

test('serializes settings syncs and closes a handle returned during bridge shutdown', async t => {
  const settings = { name: 'catalog', enabled: true, transport: 'http', baseUrl: 'https://mcp.example.test',
    trustDomain: 'public', defaultRiskTier: 'L0_READ' } satisfies JarvisMcpServerSetting
  const events: string[] = []
  let replacementStarted!: () => void
  const openingReplacement = new Promise<void>(resolve => { replacementStarted = resolve })
  const bridge = createMcpKernelBridge({ async openMcpTools(options) {
    const server = options?.servers?.catalog
    events.push(`open:${server?.baseUrl}`)
    if (server?.baseUrl?.endsWith('/changed')) {
      const signal = options?.signal
      assert.ok(signal)
      replacementStarted()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => { events.push('abort'); resolve() }, { once: true }))
    }
    return mcpHandle({ catalog: [] }, { async close() { events.push('close') } })
  } })
  t.after(() => bridge.close())
  const first = bridge.syncSettingsServers([settings])
  const second = bridge.syncSettingsServers([{ ...settings, baseUrl: 'https://mcp.example.test/changed' }])
  await openingReplacement
  assert.deepEqual(events, ['open:https://mcp.example.test/', 'close', 'open:https://mcp.example.test/changed'])
  await Promise.all([first, second, bridge.close()])
  assert.deepEqual(events.slice(-2), ['abort', 'close'])
  assert.deepEqual(bridge.listServers(), [])
})

test('OpenAI keeps plain messages and sends bounded multimodal parts for user attachments', async () => {
  const base64 = (value: string) => Buffer.from(value, 'utf8').toString('base64')
  const excerpt = 'a'.repeat(16_383)
  const responseProvider = createOpenAiStreamingProvider({ endpointUrl: 'https://model.example.test/v1/chat/completions',
    async fetch(_url, init) {
      assert.deepEqual(JSON.parse(String(init?.body)).messages, [
        { role: 'user', content: 'Plain text' },
        { role: 'assistant', content: 'Previous answer' },
        { role: 'user', content: [
          { type: 'text', text: '  Compare these.  ' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,YQ==' } },
          { type: 'image_url', image_url: { url: 'https://images.example.test/photo.png' } },
          { type: 'text', text: '[附件文件: readme.MD]\n雪のメモ' },
        ] },
        { role: 'user', content: [
          { type: 'text', text: '请查看用户发送的附件。' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,Yg==' } },
          { type: 'text', text: '[图片]' },
          { type: 'text', text: '[附件文件: bundle.zip (application/zip)]' },
          { type: 'text', text: '[附件文件: invalid.txt (binary)]' },
          { type: 'text', text: '[附件(audio): sound.ogg]' },
          { type: 'text', text: '[附件(video): https://media.example.test/demo]' },
          { type: 'image_url', image_url: { url: 'data:image/gif;base64,Yw==' } },
          { type: 'text', text: `[附件文件: notes]\n${excerpt}` },
        ] },
      ])
      return Response.json({ choices: [{ message: { content: 'Received' }, finish_reason: 'stop' }] })
    },
  })
  const chunks = []
  for await (const chunk of responseProvider.streamCompletion({ model: 'fixture-vision', stream: true, messages: [
    { role: 'user', content: 'Plain text', attachments: [] },
    { role: 'assistant', content: 'Previous answer', attachments: [{ kind: 'image', base64: 'YQ==' }] },
    { role: 'user', content: '  Compare these.  ', attachments: [
      { kind: 'image', mime: 'image/jpeg', base64: 'YQ==', url: 'https://unused.example.test/image' },
      { kind: 'image', url: 'https://images.example.test/photo.png' },
      { kind: 'file', name: 'readme.MD', mime: 'application/octet-stream', base64: base64('雪のメモ') },
    ] },
    { role: 'user', content: ' ', attachments: [
      { kind: 'image', mime: 'text/html', base64: 'Yg==' },
      { kind: 'image', url: 'file:///private/image.png' },
      { kind: 'file', mime: 'application/zip', name: 'bundle.zip', base64: 'YQ==' },
      { kind: 'file', name: 'invalid.txt', base64: '!' },
      { kind: 'audio', name: 'sound.ogg' },
      { kind: 'video', url: 'https://media.example.test/demo' },
      { kind: 'image', url: 'data:image/gif;base64,Yw==' },
      { kind: 'file', mime: 'text/plain; charset=utf-8', name: 'notes', base64: base64(`${excerpt}🎉outside excerpt`) },
      { kind: 'audio', name: 'outside attachment limit' },
    ] },
  ] })) chunks.push(chunk)
  assert.deepEqual(chunks, [{ type: 'text_delta', delta: 'Received' }, { type: 'done', finishReason: 'stop' }])
})

test('kernel recalls a vector-only match and keeps attachment metadata from the three latest eligible user messages', async t => {
  const storage = createSqliteUnifiedStorage({ now: timestamp })
  t.after(() => storage.close())
  const query = 'vehicle maintenance'
  const fact = 'Automobile tune-up scheduled'
  const provenance = { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), occurredAt: 1_000 }
  await storage.longTerm.upsertEntry({ scope: ownerScope, kind: 'knowledge', content: fact, epistemic: 'confirmed',
    now: 1_000, provenance, embedding: [1, 0], embeddingModel })
  await storage.longTerm.upsertEntry({ scope: ownerScope, kind: 'knowledge', content: 'Incompatible model', epistemic: 'confirmed',
    now: 1_000, provenance, embedding: [1, 0], embeddingModel: 'different-model' })
  assert.deepEqual(await storage.longTerm.hybridSearch({ viewerScope: ownerScope, queryText: query }), [])

  const attachment = (name: string): KernelMessageAttachment => ({ kind: 'image', name, url: `https://images.example.test/${name}` })
  const metadata = (name: string): KernelMessageAttachment => ({ kind: 'image', name })
  const incoming = [attachment('fresh')]
  for (const [role, text, attachmentsJson] of [
    ['user', 'oldest', JSON.stringify([attachment('oldest')])],
    ['user', 'history one', JSON.stringify([attachment('one')])],
    ['assistant', 'prior response', JSON.stringify([attachment('ignored')])],
    ['user', 'invalid JSON', '{'],
    ['user', 'history two', JSON.stringify([attachment('two')])],
    ['user', 'invalid type', JSON.stringify([{ kind: 'image', url: 1 }])],
    ['user', query, JSON.stringify([attachment('persisted')])],
  ] as const) {
    await storage.working.appendMessage({ scope: ownerScope, role, text, attachmentsJson, senderId: ownerUserId, senderName: 'Owner',
      ...(text === query ? { platformMessageId: 'deduplicated-turn' } : {}), createdAt: 1_000 })
  }

  const signal = new AbortController().signal
  const calls: string[] = []
  const requests: KernelModelRequest[] = []
  const kernel = createAgentKernel({ storage, defaultModel: 'fixture-vision', baseSystemPrompt: 'You are Shiloh.', now: () => timestamp,
    embeddingPort: { configured: true, model: embeddingModel, async embed(text, options) {
      assert.ok(options?.signal instanceof AbortSignal)
      assert.equal(options.signal.aborted, signal.aborted)
      calls.push(text)
      if (text === query) return { vector: [1, 0], model: embeddingModel }
      throw new Error('Embedding backend unavailable')
    } },
    modelProvider: { async *streamCompletion(request) { requests.push(request); yield { type: 'text_delta', delta: 'OK' } } },
  })
  const input: KernelTurnInput = { turnId: 'vision', platform: 'web', scope: ownerScope, senderId: ownerUserId, senderName: 'Owner',
    text: query, directlyAddressed: true, occurredAt: timestamp, signal }
  assert.equal((await kernel.runTurn({ ...input, platformMessageId: 'deduplicated-turn', attachments: incoming })).status, 'completed')
  const [prompt, ...history] = requests[0]!.messages
  const systemPrompt = prompt?.content ?? ''
  assert.ok(systemPrompt.includes(fact))
  assert.equal(systemPrompt.includes('Incompatible model'), false)
  assert.deepEqual(history, [
    { role: 'user', content: 'oldest' },
    { role: 'user', content: 'history one', attachments: [metadata('one')] },
    { role: 'assistant', content: 'prior response' },
    { role: 'user', content: 'invalid JSON' },
    { role: 'user', content: 'history two', attachments: [metadata('two')] },
    { role: 'user', content: 'invalid type' },
    { role: 'user', content: query, attachments: incoming },
  ])

  assert.equal((await kernel.runTurn({ ...input, turnId: 'stored-attachments', platformMessageId: 'deduplicated-turn' })).status, 'completed')
  assert.deepEqual(requests[1]?.messages.at(-1)?.attachments, [metadata('persisted')])
  assert.equal((await kernel.runTurn({ ...input, turnId: 'keyword-fallback', text: 'automobile' })).status, 'completed')
  assert.ok(requests[2]?.messages[0]?.content?.includes(fact))
  assert.equal((await kernel.runTurn({ ...input, turnId: 'attachment-only', text: '', attachments: incoming })).status, 'completed')
  assert.deepEqual(requests[3]?.messages.at(-1), { role: 'user', content: '', attachments: incoming })
  assert.deepEqual(calls, [query, query, 'automobile'])
})

async function startConsole(t: TestContext, ports: StandalonePhase8ConsolePorts) {
  const token = 'fixture-phase8-console-token'
  const auth: AgentConsoleAuthPort = {
    async state() { return { hasUser: true, username: 'Owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials) {
      return credentials.token === token ? { id: ownerUserId, username: 'Owner', via: 'token' } : undefined
    },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent: () => true,
  }
  const app = createStandaloneAgentConsole({ frontendDir: tmpdir(), host: '127.0.0.1', port: 0, auth,
    services: createStandalonePhase8ConsoleServices(ports), bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: new AbortController().signal, isCurrent: () => true }, allowsResponse: () => true })
  t.after(() => app.close())
  const { port } = await app.listen()
  return async (path: string, method: AgentConsoleMethod = 'GET', body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/jarvis${path}`, { method,
      headers: { 'x-console-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      signal: AbortSignal.timeout(5_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const json = await response.json()
    const serialized = JSON.stringify(json)
    assert.doesNotMatch(serialized, /"embedding"\s*:/u)
    assert.equal(serialized.includes(mcpSecret), false)
    return { status: response.status, json }
  }
}

test('Phase 8 console runs all seven HTTP operations against SQLite and injected integrations', async t => {
  const storage = createSqliteUnifiedStorage({ now: timestamp })
  t.after(() => storage.close())
  const sourceScope = { ...ownerScope, scopeId: 'web:garage' }
  const provenance = { sourceScopeKey: serializeUnifiedScopeKey(sourceScope), occurredAt: 1_000, authorId: ownerUserId, excerpt: 'Sensitive source excerpt' }
  const edited = await storage.longTerm.upsertEntry({ id: 'garage-memory', scope: sourceScope, kind: 'knowledge', subjectId: ownerUserId,
    content: 'Automobile tune-up scheduled', epistemic: 'reported', confidence: 0.9, portable: true, importance: 0.4,
    tags: ['garage'], provenance, embedding: [1, 0], embeddingModel, expiresAt: 5_000, now: 1_003 })
  const otherPublicScope = { ...publicScope, scopeId: 'group-b' }
  const foreignScope = { ...ownerScope, agentId: 'another-agent' }
  for (const [id, scope, at] of [['public-a', publicScope, 1_001], ['public-b', otherPublicScope, 1_002], ['foreign', foreignScope, 1_004]] as const) {
    await storage.longTerm.upsertEntry({ id, scope, kind: 'episode', content: `${id} catalog`, epistemic: 'reported', portable: true,
      provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), occurredAt: at }, now: at })
  }

  const embeddedTexts: string[] = []
  const embeddingPort: UnifiedEmbeddingPort = { configured: true, model: embeddingModel, async embed(text, options) {
    assert.ok(options?.signal)
    options.signal.throwIfAborted()
    embeddedTexts.push(text)
    if (text === 'vehicle maintenance') return { vector: [1, 0], model: embeddingModel }
    if (text === 'Replace wipers') return { vector: [0, 1], model: embeddingModel }
    throw new Error('Embedding backend unavailable')
  } }

  await storage.working.appendMessage({ scope: sourceScope, senderId: ownerUserId, senderName: 'Owner', role: 'user',
    text: 'Update the garage notes', createdAt: 1_000 })
  const consolidations: unknown[] = []
  const consolidator: ButlerMemoryConsolidatorPort = {
    async consolidateScope(scope, options) {
      assert.ok(options?.signal)
      options.signal.throwIfAborted()
      consolidations.push({ scope, force: options.force, now: options.now })
      const session = await storage.working.getSession(scope)
      return { scopeKey: serializeUnifiedScopeKey(scope), processedMessages: session?.lastSeq ?? 0,
        summaryUpdated: false, newSummaryLength: 0, extractedMemories: 0, embeddedMemories: 0 }
    },
    async consolidateIdleSessions(options) {
      assert.ok(options?.signal)
      options.signal.throwIfAborted()
      consolidations.push({ now: options.now })
      return []
    },
    start() {}, stop() {},
  }

  let reloads = 0
  const mcpBridge = createMcpKernelBridge({ env: { MCP_TOKEN: mcpSecret }, now: () => timestamp,
    async openMcpTools() {
      return mcpHandle({ catalog: [mcpTool('mcp_catalog_read')] }, { async reload() {
        reloads++
        if (reloads === 2) throw new Error(`Upstream exposed ${mcpSecret}`)
      } })
    } })
  t.after(() => mcpBridge.close())
  await mcpBridge.syncSettingsServers([{ name: 'catalog', enabled: true, transport: 'http', baseUrl: 'https://mcp.example.test/catalog',
    authTokenEnv: 'MCP_TOKEN', trustDomain: 'owner', defaultRiskTier: 'L0_READ' }])

  const briefings: unknown[] = []
  const briefingService: ButlerBriefingServicePort = {
    async generateBriefing(kind, options) {
      assert.ok(options?.signal)
      options.signal.throwIfAborted()
      briefings.push({ kind, deliver: options.deliver, force: options.force, now: options.now })
      return { kind, generatedAt: options.now ?? 0, title: 'Daily review', content: 'The garage notes are current.',
        delivered: options.deliver ?? false, suppressedByQuietHours: false,
        stats: { upcomingCommitments: 0, pendingApprovals: 0, onlineDevices: 0, offlineDevices: 0, recentTasks: 0 } }
    },
    async tick() { return null }, getLastReport: () => null, start() {}, stop() {},
  }

  const request = await startConsole(t, { agentId, ownerUserId, storage, embeddingPort, consolidator, mcpBridge, briefingService, now: () => timestamp })
  const listed = await request('/memories')
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.json.memories.map(({ id }: { id: string }) => id), [edited.id, 'public-b', 'public-a'])
  assert.equal(listed.json.total, 3)
  assert.equal(listed.json.embeddingConfigured, true)
  assert.equal(listed.json.embeddingModel, embeddingModel)
  assert.equal(listed.json.memories[0].hasEmbedding, true)
  assert.equal(listed.json.memories[0].embeddingModel, embeddingModel)
  assert.equal(listed.json.memories[0].sourceScopeKey, provenance.sourceScopeKey)
  assert.equal(JSON.stringify(listed.json).includes(provenance.excerpt), false)
  const ownerOnly = await request('/memories?trustDomain=owner')
  assert.deepEqual(ownerOnly.json.memories.map(({ id }: { id: string }) => id), [edited.id])

  const semantic = await request('/memories?q=vehicle+maintenance&kind=knowledge')
  assert.equal(semantic.status, 200)
  assert.deepEqual(semantic.json.memories.map(({ id }: { id: string }) => id), [edited.id])
  const scoped = await request('/memories?trustDomain=public&scopeId=group-a')
  assert.deepEqual(scoped.json.memories.map(({ id }: { id: string }) => id), ['public-a'])
  const wildcard = await request('/memories?trustDomain=public&limit=1')
  assert.deepEqual(wildcard.json.memories.map(({ id }: { id: string }) => id), ['public-b'])
  const keyword = await request('/memories?trustDomain=public&q=catalog')
  assert.deepEqual(keyword.json.memories.map(({ id }: { id: string }) => id), ['public-b', 'public-a'])
  assert.equal((await request('/memories?kind=invalid')).status, 400)
  assert.equal((await request('/memories?trustDomain=private')).status, 400)
  assert.equal((await request('/memories?limit=fifty')).status, 400)

  const edit = await request(`/memories/${edited.id}`, 'PUT', { content: '  Replace wipers  ', tags: ['car'], importance: 0, kind: 'self_note' })
  assert.equal(edit.status, 200)
  assert.equal(edit.json.ok, true)
  assert.equal(edit.json.memory.hasEmbedding, true)
  assert.equal(edit.json.memory.embeddingModel, embeddingModel)
  assert.deepEqual(await storage.longTerm.getEntry(edited.id), { ...edited, content: 'Replace wipers', tags: ['car'], importance: 0,
    kind: 'self_note', epistemic: 'confirmed', embedding: [0, 1], lastAccessedAt: timestamp, updatedAt: timestamp, version: edited.version + 1 })
  assert.deepEqual(embeddedTexts, ['vehicle maintenance', 'catalog', 'Replace wipers'])
  for (const body of [{}, { content: '   ' }, { content: 'x'.repeat(2_001) }, { content: 'ok', embedding: [1, 0] },
    { content: 'ok', tags: ['x'.repeat(49)] }, { content: 'ok', tags: [1] }, { content: 'ok', importance: 1.1 }, { content: 'ok', kind: 'invalid' }]) {
    assert.equal((await request(`/memories/${edited.id}`, 'PUT', body)).status, 400)
  }
  assert.equal((await request('/memories/foreign', 'PUT', { content: 'Outside this agent' })).status, 404)
  assert.equal((await request('/memories/foreign', 'DELETE')).status, 404)
  const noEmbedding = await request(`/memories/${edited.id}`, 'PUT', { content: 'Check the oil' })
  assert.equal(noEmbedding.json.memory.hasEmbedding, false)
  assert.deepEqual(noEmbedding.json.memory.tags, ['car'])
  assert.equal(noEmbedding.json.memory.importance, 0)

  assert.deepEqual(await request(`/memories/${edited.id}`, 'DELETE'), {
    status: 200, json: { ok: true, id: edited.id, scope: {
      scopeKey: edited.scopeKey, trustDomain: edited.scope.trustDomain, scopeKind: edited.scope.scopeKind,
      scopeId: edited.scope.scopeId, portable: edited.portable,
    } },
  })
  assert.deepEqual(await request(`/memories/${edited.id}`, 'DELETE'), { status: 404, json: { error: 'not_found' } })
  assert.equal((await request(`/memories/${edited.id}`, 'PUT', { content: 'Restore' })).status, 404)
  const redacted = await storage.longTerm.getEntry(edited.id)
  assert.equal(redacted?.status, 'redacted')
  assert.equal(redacted?.content, '')
  assert.equal(redacted?.embedding, null)
  assert.equal((await request('/memories')).json.total, 2)

  const scopedConsolidation = await request('/memories/consolidate', 'POST', { sessionId: 'garage' })
  assert.equal(scopedConsolidation.status, 200)
  assert.equal(scopedConsolidation.json.results[0].processedMessages, 1)
  assert.deepEqual(await request('/memories/consolidate', 'POST'), { status: 200, json: { ok: true, results: [] } })
  assert.equal((await request('/memories/consolidate', 'POST', { sessionId: '../invalid' })).status, 400)
  assert.deepEqual(consolidations, [{ scope: sourceScope, force: true, now: timestamp }, { now: timestamp }])

  const servers = await request('/mcp/servers')
  assert.equal(servers.status, 200)
  assert.equal(servers.json.available, true)
  assert.deepEqual(servers.json.servers, [{ name: 'catalog', source: 'settings', enabled: true, state: 'ready', trustDomain: 'owner',
    defaultRiskTier: 'L0_READ', toolCount: 1, toolNames: ['mcp_catalog_read'] }])
  const probe = await request('/mcp/servers/catalog/probe', 'POST')
  assert.equal(probe.status, 200)
  assert.equal(probe.json.server.lastProbedAt, timestamp)
  const failedProbe = await request('/mcp/servers/catalog/probe', 'POST')
  assert.equal(failedProbe.status, 200)
  assert.ok(failedProbe.json.server.errorMessage)
  assert.equal(reloads, 2)
  assert.equal((await request('/mcp/servers/missing/probe', 'POST')).status, 404)
  assert.equal((await request('/mcp/servers/1invalid/probe', 'POST')).status, 400)

  const manual = await request('/briefing/run', 'POST')
  assert.equal(manual.status, 200)
  assert.equal(manual.json.report.kind, 'manual')
  assert.equal(manual.json.report.delivered, false)
  const evening = await request('/briefing/run', 'POST', { kind: 'evening', deliver: true, force: false })
  assert.equal(evening.json.report.kind, 'evening')
  assert.equal(evening.json.report.delivered, true)
  assert.deepEqual(briefings, [
    { kind: 'manual', deliver: false, force: true, now: timestamp }, { kind: 'evening', deliver: true, force: false, now: timestamp },
  ])
  assert.equal((await request('/briefing/run', 'POST', { kind: 'invalid' })).status, 400)
})

test('Phase 8 console reports unavailable integrations while memory listing still works', async t => {
  const storage = createSqliteUnifiedStorage({ now: timestamp })
  t.after(() => storage.close())
  const request = await startConsole(t, { agentId, ownerUserId, storage, now: () => timestamp })
  assert.deepEqual(await request('/memories'), { status: 200,
    json: { memories: [], total: 0, embeddingConfigured: false, embeddingModel: null } })
  assert.deepEqual(await request('/mcp/servers'), { status: 200, json: { available: false, servers: [] } })
  for (const path of ['/memories/consolidate', '/mcp/servers/catalog/probe', '/briefing/run']) {
    assert.deepEqual(await request(path, 'POST'), { status: 503, json: { error: 'unavailable' } })
  }
})
