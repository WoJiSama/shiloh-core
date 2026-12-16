import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createAgentRedisFixture, redisAvailable } from './helpers/agentRedis.js'
import { account, address, event, login, peerAt, token, waitFor } from './helpers/oneBotReverseFixture.js'

test('reverse OneBot CLI preflight validates login and exits without event, model or storage work', {
  skip: !redisAvailable, timeout: 25_000,
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-reverse-preflight-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { url: redisUrl, reader, prefix } = await createAgentRedisFixture(t, 'reverse-check')
  const url = await address()
  const config = {
    version: 1, instance: 'reverse-check', dataDir: 'ledger',
    model: { baseUrl: 'http://127.0.0.1:1/v1', name: 'fixture', apiKeyEnv: 'REVERSE_MODEL_KEY' },
    connections: [{ id: 'reverse', transport: 'reverse-websocket', url, accessTokenEnv: 'REVERSE_QQ_TOKEN' }],
  }
  await writeFile(path.join(directory, 'agent-host.yaml'), JSON.stringify(config))
  await writeFile(path.join(directory, 'agent-bindings.yaml'), JSON.stringify({
    version: 1, agents: [{ id: 'role', personaId: 'default' }],
    connections: [{ id: 'reverse', platform: 'qq', namespace: 'global', accountId: account.id }],
    bindings: [{ connectionId: 'reverse', kind: 'group', conversationId: '315320', agentId: 'role' }],
  }))
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const entry = path.join(process.env.SHILOH_AGENT_RELEASE_DIR || repo, 'scripts/start-agent.mjs')
  const check = promisify(execFile)(process.execPath, [entry, '--config', path.join(directory, 'agent-host.yaml'), '--check'], {
    env: { ...process.env, SHILOH_AGENT_REDIS_URL: redisUrl, REVERSE_MODEL_KEY: 'fake-key', REVERSE_QQ_TOKEN: token },
    cwd: directory, timeout: 20_000,
  })
  void check.catch(() => {})
  const requests = []
  await peerAt(t, url, (peer, request) => {
    requests.push(request.action)
    peer.send(JSON.stringify(event('check-before-login')))
    login(peer, request)
    peer.send(JSON.stringify(event('check-after-login')))
  }, 15_000)
  const result = await check
  const report = JSON.parse(result.stdout.trim())
  assert.equal(report.mode, 'check')
  assert.equal(report.connections[0].loginVerified, true)
  assert.deepEqual(requests, ['get_login_info'])
  assert.deepEqual(await reader.keys(prefix + '*'), [prefix + 'agent:host-lease'])
  await assert.rejects(stat(path.join(directory, 'ledger')), { code: 'ENOENT' })
  assert.ok(!result.stdout.includes(token) && !result.stderr.includes(token))
})

test('standalone Core starts with two offline listeners and carries a verified account’s private turn', {
  skip: !redisAvailable, timeout: 25_000,
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-reverse-turn-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { url: redisUrl, reader } = await createAgentRedisFixture(t, 'reverse-turn-fixture')
  const requests = [], deliveries = []
  const model = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push(JSON.parse(body))
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ choices: [{ message: { content: '反向宿主已收到。' } }] }))
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  t.after(() => new Promise(resolve => model.close(resolve)))
  const url = await address(), offlineUrl = await address()
  await writeFile(path.join(directory, 'agent-host.yaml'), JSON.stringify({
    version: 1, instance: 'reverse-turn', dataDir: 'ledger', privateChat: { enabled: true },
    model: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, name: 'fixture', apiKeyEnv: 'REVERSE_MODEL_KEY' },
    connections: [{ id: 'reverse', transport: 'reverse-websocket', url, accessTokenEnv: 'REVERSE_QQ_TOKEN' },
      { id: 'offline', transport: 'reverse-websocket', url: offlineUrl, accessTokenEnv: 'REVERSE_QQ_TOKEN' }],
  }))
  await writeFile(path.join(directory, 'agent-bindings.yaml'), JSON.stringify({
    version: 1, agents: [{ id: 'role', personaId: 'default' }],
    connections: [{ id: 'reverse', platform: 'qq', namespace: 'global', accountId: account.id },
      { id: 'offline', platform: 'qq', namespace: 'global', accountId: '987654321' }],
    bindings: [{ connectionId: 'reverse', kind: 'private', conversationId: '324152', agentId: 'role' }],
  }))
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const entry = path.join(process.env.SHILOH_AGENT_RELEASE_DIR || repo, 'scripts/start-agent.mjs')
  const child = spawn(process.execPath, [entry, '--config', path.join(directory, 'agent-host.yaml')], {
    env: { ...process.env, SHILOH_AGENT_REDIS_URL: redisUrl, REVERSE_MODEL_KEY: 'fake-key', REVERSE_QQ_TOKEN: token },
    cwd: directory, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  let log = ''
  child.stdout.on('data', bytes => { log += bytes })
  child.stderr.on('data', bytes => { log += bytes })
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await exited })
  try {
    await waitFor(() => log.includes('已启动'), 'standalone Core starts while neither account has logged in', 12_000)
    const peer = await peerAt(t, url, (client, request) => {
      if (request.action === 'get_login_info') return login(client, request)
      deliveries.push(request)
      client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: { message_id: 'reply-17' } }))
    }, 15_000)
    await waitFor(() => log.includes('onebot_recovery succeeded'), 'the connected account finishes verification')
    peer.send(JSON.stringify({
      ...event('private-17'), message_type: 'private', sub_type: 'friend', group_id: undefined, message: '反向独立回合',
    }))
    await waitFor(() => deliveries.length === 1, 'confirmed private delivery')
    assert.equal(requests.length, 1)
    assert.ok(JSON.stringify(requests[0].messages).includes('反向独立回合'))
    assert.equal(deliveries[0].action, 'send_private_msg')
    assert.equal(String(deliveries[0].params.user_id), '324152')
    assert.ok(JSON.stringify(deliveries[0].params.message).includes('反向宿主已收到'))
    await waitFor(async () => {
      const [key] = await reader.keys('shiloh-agent:reverse-turn:agent:private-history:*')
      const history = key && JSON.parse(await reader.get(key))
      return history?.turns.some(turn => turn.user.includes('反向独立回合') && turn.reply.includes('反向宿主已收到'))
    }, 'confirmed private history saved')
  } finally {
    child.kill('SIGTERM')
    const [code] = await exited
    assert.equal(code, 0, log)
  }
})
