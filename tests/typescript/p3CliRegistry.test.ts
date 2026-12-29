import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { createDshAcpPool } from '../../packages/core/control-plane/jobs/hostCliAcp.js'
import { cliLiveWindow } from '../../packages/core/control-plane/jobs/cliLiveWindow.js'
import { DshAcpTurn } from '../../packages/core/control-plane/jobs/hostCliDsh.js'
import { buildHostCodexArgs, createHostCliAdapterRegistry } from '../../packages/core/control-plane/jobs/hostCliAdapterRegistry.js'

test('one live window withholds a configured value across arbitrary splits, and releases safe frames before completion', () => {
  const secret = 'protected-' + 'x'.repeat(96) + '-last'
  const guard = Object.assign((text: string) => !text.includes(secret), { maxSecretLength: secret.length })
  const received: string[] = []
  const watch = cliLiveWindow(guard, value => received.push(value))
  watch.push('review underway')
  watch.push('a'.repeat(128))
  assert.deepEqual(received, ['review underway'])
  for (const fragment of secret) watch.push(fragment)
  watch.push('review completed')
  watch.finish()
  assert.deepEqual(received, ['review underway', 'a'.repeat(128), 'review completed'])
  assert.equal(watch.push('api_'), true)
  assert.equal(watch.push('key: synthetic'), false)
  watch.finish()
  assert.equal(received.length, 3)
})

test('CLI output is bounded, fail-closed on guard failures and discardable after a gap', () => {
  const received: string[] = []
  const watch = cliLiveWindow(text => {
    if (text.includes('broken')) throw new Error('guard unavailable')
    return true
  }, text => received.push(text))
  watch.push('first')
  watch.discard()
  watch.push('broken')
  assert.equal(watch.push('x'.repeat(8193)), false)
  assert.equal(watch.push('ignored'), false)
  watch.finish()
  assert.deepEqual(received, [])
})

test('Codex args bind resumed sessions to the permissioned sandbox', () => {
  const sessionId = '02480000-abcd-1111-aaaa-0123456789ab'
  const readOnly = buildHostCodexArgs({ mode: 'read_only', allowNativeSubagents: true, sessionId }, 'workspace')
  assert(readOnly.includes('read-only'))
  assert(readOnly.includes('features.multi_agent=false'))
  assert(readOnly.includes('features.multi_agent_v2=false'))
  assert(readOnly.includes('resume'))
  assert.deepEqual(readOnly.slice(-2), [sessionId, '-'])
  const write = buildHostCodexArgs({ mode: 'controlled_write', allowNativeSubagents: true }, 'run-worktree')
  assert(write.includes('workspace-write'))
  assert(write.includes('features.multi_agent=true'))
  assert.equal(write.includes('resume'), false)
})

test('DSH ACP handshake binds the exact session and prompt and denies requests for additional permissions', () => {
  const sent: Record<string, unknown>[] = []
  const turn = new DshAcpTurn('/workspace', 'session-1', 'raw task', request => sent.push(request))
  turn.start()
  turn.read({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  turn.read({ jsonrpc: '2.0', id: 2, result: {} })
  turn.read({ jsonrpc: '2.0', id: 71, method: 'session/request_permission' })
  assert.deepEqual(sent.map(request => request.method), ['initialize', 'session/load', 'session/prompt', undefined])
  assert.deepEqual(sent[2]?.params, { sessionId: 'session-1', prompt: [{ type: 'text', text: 'raw task' }] })
  assert.deepEqual(sent[3]?.result, { outcome: { outcome: 'cancelled' } })
  turn.read({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } })
  assert.equal(turn.terminal, 'succeeded')
})

test('DSH ACP rejects unsupported protocol, out-of-order replies and unknown outcomes', () => {
  const make = () => new DshAcpTurn('/workspace', 'session-1', 'raw task', () => {})
  assert.throws(() => make().read({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 2 } }), /unverified/)
  assert.throws(() => make().read({ jsonrpc: '2.0', id: 2, result: {} }), /unverified/)
  assert.throws(() => make().read({ jsonrpc: '2.0', id: 1, error: { code: -32603 } }), /failed/)
  const turn = make()
  turn.read({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  turn.read({ jsonrpc: '2.0', id: 2, result: {} })
  assert.throws(() => turn.read({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'other' } }), /drift/)
  assert.throws(() => turn.read({ jsonrpc: '2.0', id: 3, result: { stopReason: 'max_tokens' } }), /unverified/)
  assert.equal(turn.terminal, undefined)
})

test('native registry fails closed before process launch for expired or unapproved requests', async () => {
  const registry = createHostCliAdapterRegistry(() => 10)
  const profile = { executable: process.execPath, version: 'version', sha256: '0'.repeat(64), authorize: () => false }
  const base = { adapter: 'codex' as const, profile, mode: 'read_only' as const, workspaceRoot: process.cwd(),
    prompt: 'check docs', signal: new AbortController().signal, modelEgress: true as const }
  assert.equal((await registry.run({ ...base, expiresAt: 10 })).reason, 'native_authority_expired')
  assert.equal((await registry.run({ ...base, expiresAt: 11, allowNativeSubagents: true })).reason, 'invalid_native_request')
  assert.equal((await registry.run({ ...base, expiresAt: 11 })).reason, 'native_policy_denied')
  assert.equal((await registry.run({ ...base, adapter: 'agy', expiresAt: 11 })).reason, 'agy_slot_unavailable')
  assert.equal((await registry.run({ ...base, adapter: 'dsh', expiresAt: 11 })).reason, 'native_policy_denied')
  const fixed = { ...profile, restrictedMode: 'read_only' as const, nativeSubagents: false }
  assert.equal((await registry.run({ ...base, adapter: 'dsh', profile: fixed, sessionId: 'abc', expiresAt: 11 })).reason, 'native_resume_not_enrolled')
  assert.equal((await registry.probe('codex', profile)).supported, false)
})

test('DSH ACP only returns the current complete message, bounded and bound to this session', () => {
  const turn = new DshAcpTurn('/repo', 'abc', 'question', () => {})
  const reply = (id: number, result: object) => turn.read({ jsonrpc: '2.0', id, result })
  const delta = (text: string) => turn.read({ jsonrpc: '2.0', method: 'session/update', params: {
    sessionId: 'abc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  } })
  turn.start()
  reply(1, { protocolVersion: 1, agentCapabilities: { loadSession: true } })
  delta('replayed history')
  reply(2, {})
  delta('new ')
  assert.equal(turn.output, undefined)
  assert.throws(() => turn.resume('another'), /busy/)
  delta('turn')
  reply(3, { stopReason: 'end_turn' })
  assert.equal(turn.output, 'new turn')
  turn.resume('another')
  assert.equal(turn.output, undefined)
  assert.throws(() => reply(3, { stopReason: 'end_turn' }), /unverified/)
  assert.throws(() => delta('😀'.repeat(17000)), /limit/)
})

test('DSH ACP uses a persistent stdio process, rejects overlapping calls, redacts split credentials and cancels on close', { timeout: 15000 }, async t => {
  const fixture = String.raw`
    const { createInterface } = require('node:readline')
    const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }))
    createInterface({input: process.stdin}).on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
      if (method === 'session/new') return send({ id, result: { sessionId: 'thread' } })
      if (method === 'session/load') return send({ id, result: {} })
      if (params.prompt[0].text === 'hang') return
      const delta = text => send({ method: 'session/update', params: { sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: {type: 'text', text} } } })
      if (params.prompt[0].text === 'secret') { delta('api_'); delta('key: fixture') }
      else { delta('answer: '); delta(params.prompt[0].text) }
      send({ id, result: { stopReason: 'end_turn' } })
    })
  `
  let launches = 0
  const pool = createDshAcpPool(Date.now, () => ({}), child => { child.kill() }, () => {
    launches++
    return spawn(process.execPath, ['-e', fixture], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  })
  t.after(() => pool.close())
  const output: string[] = []
  const live: string[] = []
  const request = {
    adapter: 'dsh' as const, mode: 'read_only' as const, runId: 'run', workspaceRoot: process.cwd(),
    profile: { executable: 'fixture', version: '1', sha256: 'a'.repeat(64), authorize: () => true },
    signal: new AbortController().signal, modelEgress: true as const, expiresAt: Date.now() + 10000,
    allowLiveText: () => true, onLive: (s: string) => live.push(s), onFinal: (s: string) => output.push(s),
  }
  const first = await pool.run('fixture', process.cwd(), { ...request, prompt: 'first' })
  assert.equal(first.sessionId, 'thread')
  const run = (prompt: string) => pool.run('fixture', process.cwd(), { ...request, sessionId: 'thread', prompt })
  assert.equal((await run('second')).status, 'succeeded')
  assert.equal((await run('secret')).status, 'succeeded')
  assert.equal(launches, 1)
  assert.deepEqual(output, ['answer: first', 'answer: second'])
  assert.deepEqual(live, output)
  const stalled = run('hang')
  assert.equal((await run('overlap')).reason, 'native_session_busy')
  pool.close()
  assert.equal((await stalled).status, 'unknown')
  assert.equal((await run('another')).notStarted, true)
})
