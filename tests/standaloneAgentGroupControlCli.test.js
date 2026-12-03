import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { WebSocketServer } from 'ws'
import { createAgentRedisFixture, redisAvailable } from './helpers/agentRedis.js'

const repo = fileURLToPath(new URL('../', import.meta.url))
const release = path.resolve(process.env.SHILOH_AGENT_RELEASE_DIR || repo)
const bot = 19000631, admin = 330631, member = 330632, newcomer = 330633, group = 310631
const instance = 'group-control-cli'
const modelKey = 'synthetic-group-control-model-key', token = 'synthetic-group-control-onebot-token'

test('legacy controls preview preserves account scope and treats non-QQ dice records as archive-only', {
  skip: typeof process.getuid !== 'function' && 'private SQLite files require Unix ownership checks',
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-legacy-controls-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const load = name => import(pathToFileURL(path.join(release, 'dist/backend/bootstrap', name)).href)
  const { importStandaloneAgentConfig } = await load('standaloneAgentConfigImport.js')
  const { planStandaloneLegacyControls } = await load('standaloneAgentLegacyControls.js')
  const bindings = { version: 1, agents: [{ id: 'daily', personaId: 'default' }],
    connections: [{ id: 'main', platform: 'qq', namespace: 'global', accountId: String(bot) }],
    bindings: [{ connectionId: 'main', kind: 'group', conversationId: String(group), agentId: 'daily' }] }
  const candidate = path.join(directory, 'candidate.json'), config = path.join(directory, 'agent-config.sqlite')
  const oldSettings = path.join(directory, 'message.yaml'), oldBindings = path.join(directory, 'agent-bindings.yaml'), dice = path.join(directory, 'state.json')
  const host = { version: 1, instance, model: { baseUrl: 'http://127.0.0.1:1/v1', name: 'fixture', apiKeyEnv: 'CORE_MODEL_KEY' },
    connections: [{ id: 'main', url: 'ws://127.0.0.1:1/onebot', accessTokenEnv: 'CORE_ONEBOT_TOKEN' },
      { id: 'second', url: 'ws://127.0.0.1:2/onebot', accessTokenEnv: 'CORE_SECOND_TOKEN' }] }
  const source = path.join(directory, 'target.json')
  const write = (file, value) => writeFile(file, JSON.stringify(value), { mode: 0o600 })
  await Promise.all([write(source, { host, bindings: { ...bindings, connections: [...bindings.connections,
    { id: 'second', platform: 'qq', namespace: 'global', accountId: String(bot + 1) }] } }), write(oldBindings, bindings),
  write(oldSettings, { pluginSettings: { userBlacklist: { enabled: true, users: [member] } } }),
  write(dice, { version: 1, users: { [member]: { cards: {} }, 'external:user': { cards: {} } },
    groups: { [group]: { enabled: false, logAiSilent: false, defaultDiceSides: 12 }, 'external:group': { enabled: true } } })])
  await importStandaloneAgentConfig(source, config, { env: {}, apply: true, signal: new AbortController().signal })
  const result = planStandaloneLegacyControls({ configPath: config, sourceConfig: oldSettings, sourceBindings: oldBindings,
    connection: 'main', candidate, dice, env: {} })
  assert.equal(result.dice.archivedUserRecords, 2)
  assert.equal(result.dice.otherUserKeys, 1)
  assert.equal(result.dice.scenes, 1)
  const projected = JSON.parse(await readFile(candidate, 'utf8')).host
  assert.deepEqual(projected.userBlacklist.accounts, { [bot]: [String(member)] })
  assert.equal(projected.chatCommands.diceScenes.length, 1)
  assert.equal(projected.chatCommands.diceScenes[0].dice, false)
  assert.equal(projected.chatCommands.diceScenes[0].logAi, true)
  assert.equal(projected.chatCommands.diceScenes[0].defaultDiceSides, 12)
  assert.equal(projected.chatCommands.diceScenes[0].account, String(bot))
})

async function waitFor(predicate, label) {
  const until = Date.now() + 15_000
  while (Date.now() < until) {
    const result = await predicate()
    if (result) return result
    await delay(25)
  }
  assert.fail('timed out: ' + label)
}

test('standalone Core uses native QQ member roles, verifies membership and folds long text', {
  skip: !redisAvailable && 'local Redis required', timeout: 75_000,
}, async t => {
  const redis = await createAgentRedisFixture(t, 'group-control-fixture')
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-group-control-'))
  const websocket = new WebSocketServer({ noServer: true })
  const sources = new Map(), replies = [], forwards = [], recalls = [], actions = [], children = []
  let connection, runtime, sequence = 63500, log = ''
  const server = createServer((_request, response) => response.writeHead(503).end())
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/onebot' || request.headers.authorization !== 'Bearer ' + token) { socket.destroy(); return }
    websocket.handleUpgrade(request, socket, head, peer => websocket.emit('connection', peer))
  })
  websocket.on('connection', peer => {
    connection = peer
    peer.on('message', raw => {
      const { action, params, echo } = JSON.parse(String(raw))
      actions.push(action)
      let data
      if (action === 'get_login_info') data = { user_id: bot, nickname: '合成机器人' }
      if (action === 'get_msg') data = sources.get(String(params.message_id))
      if (action === 'get_group_member_info' && Number(params.group_id) === group) {
        const id = Number(params.user_id)
        data = { group_id: group, user_id: id, nickname: '成员' + id, role: id === bot ? 'admin' : id === admin ? 'owner' : 'member' }
      }
      if (action === 'send_group_msg' && Number(params.group_id) === group) {
        replies.push(params.message.filter(part => part.type === 'text').map(part => part.data.text).join(''))
        data = { message_id: ++sequence }
      }
      if (action === 'delete_msg') {
        recalls.push(String(params.message_id))
        data = {}
      }
      if (action === 'send_group_forward_msg' && Number(params.group_id) === group) {
        forwards.push(params.messages)
        data = { message_id: ++sequence }
      }
      peer.send(JSON.stringify(data === undefined ? { status: 'failed', retcode: 1404, echo } : { status: 'ok', retcode: 0, echo, data }))
    })
  })
  t.after(async () => {
    if (t.error) {
      t.diagnostic(log)
      const journal = path.join(directory, 'data', 'operations')
      for (const entry of await readdir(journal).catch(() => [])) {
        if (entry.endsWith('.jsonl')) t.diagnostic((await readFile(path.join(journal, entry), 'utf8')).slice(-3000))
      }
      t.diagnostic(JSON.stringify({ actions, replies: replies.map(text => text.slice(0, 120)), recalls, forwards: forwards.length }))
    }
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await exited
    }
    await runtime?.stop()
    for (const peer of websocket.clients) peer.terminate()
    await new Promise(resolve => websocket.close(resolve))
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port, config = path.join(directory, 'agent-host.yaml')
  const groupPolicy = { rules: {
    'groupGuard.enabled': true,
    'groupGuard.questionOperators': ['add'],
    'groupGuard.passMessage': '合成验证通过',
    'groupNotice.enabled': true,
    'groupNotice.leaveMessage': '合成退群 {userId}',
  } }
  const bindings = {
    version: 1, agents: [{ id: 'daily', personaId: 'default' }],
    connections: [{ id: 'main', platform: 'qq', namespace: 'global', accountId: String(bot) }],
    bindings: [{ connectionId: 'main', kind: 'group', conversationId: String(group), agentId: 'daily' }],
  }
  await writeFile(config, JSON.stringify({
    version: 1, instance, dataDir: path.join(directory, 'data'),
    model: { baseUrl: 'http://127.0.0.1:' + port + '/v1', name: 'fixture', apiKeyEnv: 'GROUP_CONTROL_MODEL_KEY' },
    connections: [{ id: 'main', url: 'ws://127.0.0.1:' + port + '/onebot', accessTokenEnv: 'GROUP_CONTROL_ONEBOT_TOKEN' }],
    chatCommands: { operators: [String(admin)] },
    groupAdmin: groupPolicy,
    simulation: { wake: { probability: 0, proactiveProbability: 0 }, rhythm: { enabled: false }, reflection: { enabled: false } },
  }))
  const load = name => import(pathToFileURL(path.join(release, 'dist/backend', name)).href)
  if (process.getuid) {
    await writeFile(path.join(directory, 'agent-bindings.yaml'), JSON.stringify(bindings))
    const env = { ...process.env, SHILOH_AGENT_REDIS_URL: redis.url, GROUP_CONTROL_MODEL_KEY: modelKey, GROUP_CONTROL_ONEBOT_TOKEN: token }
    delete env.SHILOH_AGENT_ALERT_WEBHOOK_URL
    delete env.SHILOH_AGENT_ALERT_QQ_OWNER_CONNECTION
    const { readStandaloneAgentConfig } = await load('bootstrap/standaloneAgentConfig.js')
    readStandaloneAgentConfig(config, env).checkBindings()
    const child = spawn(process.execPath, [path.join(release, 'scripts/start-agent.mjs'), '--config', config], { cwd: directory, env })
    children.push({ child, exited: once(child, 'exit') })
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk })
    await waitFor(() => {
      if (child.exitCode !== null) assert.fail('standalone startup failed: ' + log)
      return log.includes('已启动') && connection?.readyState === connection.OPEN
    }, 'standalone startup')
  } else {
    const { createAgentRuntime, createAgentBindingDirectory } = await load('core/index.js')
    const { createOneBotConnection } = await load('adapters/oneBotConnection.js')
    const { readAgentGroupPolicy } = await load('modules/groupAdmin/domain/agentGroupPolicy.js')
    const directory = createAgentBindingDirectory(bindings, 'fixture')
    const adapter = createOneBotConnection({ connection: directory.connectionById('main'), url: 'ws://127.0.0.1:' + port + '/onebot', accessToken: token })
    const policy = readAgentGroupPolicy(groupPolicy)
    runtime = createAgentRuntime({
      adapters: [adapter], storage: redis.storage, isExecutionCurrent: redis.isCurrent, unifiedGroupChat: true,
      groupLog: { enabled: true },
      groupPolicy: binding => policy.effective(binding.connectionId, binding.target.id), groupControl: {},
      chatCommands: { operators: [String(admin)], blocked: [] },
      resolvePersona(target) { const binding = directory.resolve(target); return binding && { binding, persona: { name: '合成机器人' }, systemContent: '合成角色' } },
      logger: { info() {}, warn(...args) { log += args.join(' ') }, error(...args) { log += args.join(' ') } },
      getSection: () => ({ reflection: { enabled: false }, rhythm: { enabled: false }, wake: { probability: 0, proactiveProbability: 0 } }),
      getExecutionConfig: () => ({}), async YTapi() { return { choices: [{ message: { content: '' } }] } },
    })
    await runtime.start()
  }
  const send = (text, id = admin) => {
    const event = {
      post_type: 'message', message_type: 'group', sub_type: 'normal', self_id: bot, group_id: group, user_id: id,
      message_id: ++sequence, time: Math.floor(Date.now() / 1000), sender: { user_id: id, role: 'owner' },
      message: [{ type: 'text', data: { text } }],
    }
    sources.set(String(event.message_id), event)
    connection.send(JSON.stringify(event))
    return event
  }
  const notice = (type, sub, account = bot) => connection.send(JSON.stringify({
    post_type: 'notice', notice_type: type, sub_type: sub, self_id: account, group_id: group,
    user_id: newcomer, time: Math.floor(Date.now() / 1000),
  }))
  const replied = text => replies.find(reply => reply.includes(text))
  send('。群管')
  await waitFor(() => replied('群内设置实时保存'), 'group settings')
  send('。群管 超长折叠 开', member)
  await waitFor(() => replied('只有群主'), 'unverified claimed role')
  send('。群管 超长折叠 开')
  await waitFor(() => replied('已更新超长消息折叠'), 'verified owner update')
  notice('group_increase', 'approve', bot + 1)
  notice('group_increase', 'approve')
  const prompt = await waitFor(() => replied('请在 300 秒内回答'), 'join verification')
  const math = prompt.match(/(\d+)\s*\+\s*(\d+)/u)
  assert.ok(math, prompt)
  const answer = send(String(Number(math[1]) + Number(math[2])), newcomer)
  await waitFor(() => replied('合成验证通过'), 'verified answer')
  connection.send(JSON.stringify(answer))
  notice('group_decrease', 'leave')
  await waitFor(() => replied('合成退群 ' + newcomer), 'leave notice')
  assert.equal(replies.filter(reply => reply.includes('合成验证通过')).length, 1)

  if (runtime) {
    send('.log on 审核独立性')
    await waitFor(() => replied('团录已开启'), 'group log active')
  }
  const normal = send('散文段落，描写白天的云。'.repeat(450), member)
  await waitFor(() => forwards.length > 0, 'confirmed folded forward')
  assert.ok(recalls.includes(String(normal.message_id)))
  assert.ok(JSON.stringify(forwards[0]).includes('描写白天的云'))
  const advertising = send('兼职返利，加微信咨询。' + '宣传片段'.repeat(1500), member)
  await waitFor(() => replied('明确广告话术'), 'advertisement caught before folding')
  assert.equal(forwards.length, 1)
  assert.ok(!recalls.includes(String(advertising.message_id)))
  send('#拉黑 ' + member)
  await waitFor(() => replied('已加入 QQ 黑名单'), 'blacklist update')
  send('。群管 超长折叠 开', member)
  await delay(200)
  assert.equal(replies.filter(reply => reply.includes('只有群主')).length, 1)
  assert.ok(!actions.includes('set_group_kick'))
})
