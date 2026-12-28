import assert from 'node:assert/strict'
import test from 'node:test'
import type { PluginData, PluginInvocation } from '../../packages/plugin-sdk/contracts/pluginSdk.js'
import type { PackTool, ScenePack } from '../../packages/plugin-sdk/contracts/scenePack.js'
import { compileScenePack, createScenePackToolLock, getScenePackMetadata } from '../../packages/core/control-plane/extensions/infrastructure/scenePack.js'

function fixture() {
  const lookup: PackTool = {
    id: 'core.lookup', version: '1.0.0', source: { kind: 'core', id: 'catalog' },
    definition: { output: 'number', input: 'string' }, risk: 'L0_READ', permissions: ['read'],
  }
  const summarize: PackTool = {
    id: 'mcp.summary', version: '1.0.0', source: { kind: 'mcp', id: 'summary-server' },
    definition: { input: 'number', output: 'boolean' }, risk: 'L0_READ', permissions: ['summarize'],
  }
  const tools = new Map([[lookup.id, lookup], [summarize.id, summarize]])
  const approved = new Set([summarize.source.id])
  const pack = {
    manifest: { id: 'research', version: '1.0.0', apiVersion: 2 },
    'tools.lock': [...tools.values()].map(createScenePackToolLock),
    policy: { allow: [...tools.keys()], deny: [], raiseRisk: { [summarize.id]: 'L1_SAFE_WRITE' } },
    budgets: { maxSteps: 2, maxInputBytes: 128, maxOutputBytes: 128, timeoutMs: 1000 },
    scenes: [{
      id: 'research.find', inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } },
      outputSchema: { type: 'boolean' },
      steps: [{ toolId: lookup.id, input: 'request' }, { toolId: summarize.id, input: 'previous' }],
    }],
    ui: { title: 'Research', fields: [{ component: 'text', label: 'Query', key: 'query', required: true }] },
  } satisfies ScenePack
  const invocations: PluginInvocation[] = []
  const options = {
    resolveTool: (id: string) => tools.get(id),
    approvedMcp: (id: string) => approved.has(id),
    dispatcher: {
      async dispatch(request: PluginInvocation): Promise<PluginData> {
        invocations.push(request)
        return request.capabilityId === lookup.id ? 42 : true
      },
    },
  }
  const request: PluginInvocation = {
    tenantId: 'tenant', principalId: 'principal', ownerUserId: 'owner', agentId: 'agent',
    taskId: 'task', executionId: 'execution', correlationId: 'correlation', policyVersion: 'policy',
    capabilityId: 'research.find', input: { query: 'example' }, signal: new AbortController().signal,
  }
  return { lookup, summarize, tools, approved, pack, invocations, options, request }
}

test('compiles host-authored adapter with aggregate permissions and dispatches the locked sequence', async () => {
  const { pack, options, request, invocations } = fixture()
  const plugin = compileScenePack(pack, options)
  assert.deepEqual(plugin.manifest.capabilities, [{
    id: request.capabilityId, version: '1.0.0', risk: 'L1_SAFE_WRITE', permissions: ['read', 'summarize'],
  }])
  assert.equal(plugin.manifest.kind, 'pack')
  assert.deepEqual(plugin.manifest.tables, [])
  assert.equal(await plugin.invoke(request), true)
  assert.deepEqual(invocations.map(({ signal, ...entry }) => entry), [
    { ...request, signal: undefined, capabilityId: 'core.lookup' },
    { ...request, signal: undefined, capabilityId: 'mcp.summary', input: 42 },
  ].map(({ signal, ...entry }) => entry))
  assert.throws(() => plugin.configure({ endpoint: 'custom' }), /unsupported fields/)
})

test('checks trusted source, permissions, version, definition, and MCP approval on every invocation', async () => {
  const { pack, options, request, tools, lookup, summarize, approved, invocations } = fixture()
  const plugin = compileScenePack(pack, options)
  for (const change of [
    { version: '2.0.0' },
    { definition: { input: 'number' } },
    { permissions: ['write'] },
    { risk: 'L2_CONFIRM_REQUIRED' },
    { source: { ...lookup.source, id: 'different-source' } },
  ] as const) {
    tools.set(lookup.id, { ...lookup, ...change })
    await assert.rejects(plugin.invoke(request), /tool lock mismatch/)
  }
  tools.set(lookup.id, lookup)
  approved.delete(summarize.source.id)
  await assert.rejects(plugin.invoke(request), /unapproved MCP/)
  assert.equal(invocations.length, 0)
})

test('checks lock again between steps and stops after policy drift', async () => {
  const { pack, options, request, approved, invocations } = fixture()
  const original = options.dispatcher.dispatch
  options.dispatcher.dispatch = async invocation => {
    approved.clear()
    return original(invocation)
  }
  await assert.rejects(compileScenePack(pack, options).invoke(request), /unapproved MCP/)
  assert.equal(invocations.length, 1)
})

test('rejects unsafe manifest, nested MCP, policy, schema and lock fields', () => {
  const { pack, options, summarize, tools } = fixture()
  const scene = pack.scenes[0]!
  const step = scene.steps[0]!
  assert.throws(() => compileScenePack({ ...pack, scripts: ['build'] }, options), /unsupported fields/)
  assert.throws(() => compileScenePack({ ...pack, manifest: { ...pack.manifest, hooks: {} } }, options), /unsupported fields/)
  assert.throws(() => compileScenePack({ ...pack, ui: { ...pack.ui, onRender: 'callback' } }, options), /unsupported fields/)
  assert.throws(() => compileScenePack({ ...pack, ui: { ...pack.ui, fields: [{ ...pack.ui.fields[0], options: ['a'] }] } }, options), /only select/)
  assert.throws(() => compileScenePack({ ...pack, scenes: [{ ...scene, steps: [{ ...step, mcp: { command: 'local' } }] }] }, options), /unsupported fields/)
  assert.throws(() => compileScenePack({ ...pack, scenes: [{ ...scene, steps: [step, step] }] }, options), /duplicate tool steps/)
  assert.throws(() => compileScenePack({ ...pack, scenes: [{ ...scene, inputSchema: { type: 'string', pattern: 'expression' } }] }, options), /unsupported fields/)
  assert.throws(() => compileScenePack({ ...pack, policy: { ...pack.policy, deny: [step.toolId] } }, options), /denied/)
  assert.throws(() => compileScenePack({ ...pack, 'tools.lock': pack['tools.lock'].map(lock => ({ ...lock, fingerprint: '0'.repeat(64) })) }, options), /lock mismatch/)
  assert.throws(() => compileScenePack({ ...pack, 'tools.lock': pack['tools.lock'].map(lock => ({ ...lock, source: { command: 'local' } })) }, options), /unsupported fields/)
  tools.set(summarize.id, { ...summarize, risk: 'L2_CONFIRM_REQUIRED' })
  const changed = { ...pack, 'tools.lock': [...tools.values()].map(createScenePackToolLock) }
  assert.throws(() => compileScenePack(changed, options), /must raise/)
})

test('rejects input and output schema mismatches and enforces byte budgets', async () => {
  const { pack, options, request, invocations } = fixture()
  const plugin = compileScenePack(pack, options)
  await assert.rejects(plugin.invoke({ ...request, input: { query: 42 } }), /input schema mismatch/)
  await assert.rejects(plugin.invoke({ ...request, input: { query: 'x', principalId: 'injected' } }), /input schema mismatch/)
  await assert.rejects(plugin.invoke({ ...request, input: { query: 'x'.repeat(128) } }), /input exceeds byte budget/)
  assert.equal(invocations.length, 0)
  options.dispatcher.dispatch = async () => 'wrong'
  await assert.rejects(plugin.invoke(request), /output schema mismatch/)
  options.dispatcher.dispatch = async () => Buffer.alloc(3) as unknown as PluginData
  await assert.rejects(plugin.invoke(request), /plain JSON/)
  options.dispatcher.dispatch = async () => 'x'.repeat(128)
  await assert.rejects(plugin.invoke(request), /output exceeds byte budget/)
})

test('aborts the dispatcher under a scene deadline and refuses subsequent steps', async () => {
  const { pack, options, request, invocations } = fixture()
  options.dispatcher.dispatch = async invocation => {
    invocations.push(invocation)
    return new Promise(() => {})
  }
  const plugin = compileScenePack({ ...pack, budgets: { ...pack.budgets, timeoutMs: 10 } }, options)
  await assert.rejects(plugin.invoke(request), /runtime budget exceeded/)
  assert.equal(invocations.length, 1)
  assert.equal(invocations[0]?.signal.aborted, true)
})

test('accepts inert versioned skill, prompts, and evaluators without executing them', async () => {
  const { pack, options, request, invocations } = fixture()
  const source = {
    ...pack,
    'SKILL.md': '# Research\nLook up an entry and summarize the result.',
    prompts: [{ id: 'summarize', text: 'Summarize the search result.' }],
    evals: [{ sceneId: request.capabilityId, input: request.input, expected: false }],
  }
  const plugin = compileScenePack(source, options)
  source.prompts[0]!.text = 'Changed after validation'
  assert.equal(getScenePackMetadata(plugin)?.prompts?.[0]?.text, 'Summarize the search result.')
  assert.equal(getScenePackMetadata(plugin)?.evals?.[0]?.expected, false)
  assert.equal(invocations.length, 0)
  assert.equal(await plugin.invoke(request), true)
  assert.equal(invocations.length, 2)
})

test('rejects active or credential-bearing static metadata and invalid evals', () => {
  const { pack, options, request } = fixture()
  for (const text of ['<script>alert(1)</script>', '&lt;script&gt;', '%3cscript%3e', 'api_key=example', 'curl https://example.test']) {
    assert.throws(() => compileScenePack({ ...pack, 'SKILL.md': text }, options), /unsafe content/)
  }
  assert.throws(() => compileScenePack({ ...pack, prompts: [{ id: 'x', text: 'Read the record.', hook: 'run' }] }, options), /unsupported fields/)
  assert.throws(() => compileScenePack({ ...pack, evals: [{ sceneId: 'other.scene', input: request.input, expected: true }] }, options), /unknown scene/)
  assert.throws(() => compileScenePack({ ...pack, evals: [{ sceneId: request.capabilityId, input: request.input, expected: 'wrong type' }] }, options), /eval schema mismatch/)
})
