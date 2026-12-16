import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readStandaloneAgentConfig } from '../dist/backend/bootstrap/standaloneAgentConfig.js'
import { account, address, token } from './helpers/oneBotReverseFixture.js'

test('reverse OneBot host configuration requires a token reference and a plain WS listener', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-reverse-config-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const config = {
    version: 1, instance: 'reverse-check', dataDir: 'ledger',
    model: { baseUrl: 'http://127.0.0.1:1/v1', name: 'fixture', apiKeyEnv: 'REVERSE_MODEL_KEY' },
    connections: [{ id: 'reverse', transport: 'reverse-websocket', url: await address(), accessTokenEnv: 'REVERSE_QQ_TOKEN' }],
  }
  await writeFile(path.join(directory, 'agent-bindings.yaml'), JSON.stringify({
    version: 1, agents: [{ id: 'role', personaId: 'default' }],
    connections: [{ id: 'reverse', platform: 'qq', namespace: 'global', accountId: account.id }],
    bindings: [{ connectionId: 'reverse', kind: 'private', conversationId: '324152', agentId: 'role' }],
  }))
  const file = path.join(directory, 'agent-host.yaml')
  const read = async (connection, env = { REVERSE_MODEL_KEY: 'fake-key', REVERSE_QQ_TOKEN: token }, options) => {
    await writeFile(file, JSON.stringify({ ...config, connections: [connection] }))
    return readStandaloneAgentConfig(file, env, options)
  }
  const connection = config.connections[0]
  const actual = await read(connection)
  assert.equal(actual.connections[0].transport, 'reverse-websocket')
  assert.equal(actual.connections[0].accessToken, token)
  const { accessTokenEnv, ...missingToken } = connection
  await assert.rejects(read(missingToken), /必须声明 accessTokenEnv/)
  await assert.rejects(read(connection, { REVERSE_MODEL_KEY: 'fake-key' }), /缺少 OneBot access token/)
  assert.equal((await read(connection, {}, { requireCredentials: false })).connections[0].transport, 'reverse-websocket')
  await assert.rejects(read({ ...connection, transport: 'http' }), /connections.transport/)
  await assert.rejects(read({ ...connection, url: connection.url.replace('ws:', 'wss:') }), /须使用 ws:\/\//)
})
