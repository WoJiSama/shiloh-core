import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { AgentConsoleAuthPort, AgentConsolePrincipal } from '../../packages/core/contracts/agentConsole.js'
import type { JarvisSettingsSnapshot } from '../../packages/plugin-sdk/contracts/jarvisSettings.js'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import {
  buildKernelPersonaSystemPrompt,
  formatKernelGroupUserMessage,
  resolveOwnerAccountId,
} from '../../apps/server/core/index.js'
import { openSqliteDeviceStores } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDeviceStore.js'

const shilohPersona = {
  name: '希洛',
  identity: 'QQ 群里的希洛，是个活泼的女孩子，平时是个乖乖宝，待人温柔。',
  tone: '活泼、亲近，语气轻快柔和；聊到正事就认真说清楚。',
  speechStyle: ['短句优先', '少用刻意完整的你我他句式'],
  boundaries: ['认真提问或交任务时收起玩笑，先把事做完说清。', '不用客服腔'],
  notes: '沃基（群里名片 wj归尘）是你的哥哥，你是他的妹妹。',
}

const xingcaiPersona = {
  name: '星彩',
  identity: '沉稳干练的姐姐星彩，说话利落可靠。',
  tone: '温和笃定',
  notes: '希洛是你的妹妹，沃基是家人。',
}

const ruanxiPersona = {
  name: '阮溪',
  identity: '温和知性的阮溪，擅长细致整理信息。',
  tone: '清淡温和',
  notes: '在书友群里和大家自然交流。',
}

function createOwnerAuth(): AgentConsoleAuthPort {
  const principal: AgentConsolePrincipal = { id: 'owner-persona', username: 'owner', via: 'token' }
  return {
    async state() { return { hasUser: true, username: 'owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials) { return credentials.token === 'persona-token' ? principal : undefined },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent() { return true },
  }
}

function sseResponse(reply: string): Response {
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`
    + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

test('QQ binding persona and history remain isolated when the workspace role order changes', async t => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shiloh-qq-bound-persona-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const actors = [
    { agentId: 'role-one', personaId: 'one', accountId: '11111', persona: shilohPersona, systemContent: '角色一独有指令' },
    { agentId: 'role-two', personaId: 'two', accountId: '22222', persona: xingcaiPersona, systemContent: '角色二独有指令' },
  ] as const
  const requests: Array<Array<{ role: string; content: string }>> = []
  function open(primary: typeof actors[number]) {
    const order = [primary, ...actors.filter(actor => actor !== primary)]
    return createStandaloneJarvisRuntime({
      dataDir, agentId: primary.agentId, qqAgentIds: order.map(actor => actor.agentId), qqLegacyScopeOwner: null,
      ownerUserId: '33333', personaCatalog: {
        listPersonas: () => order.map(actor => ({ id: actor.personaId, name: actor.persona.name })),
        resolvePersonaById: id => {
          const actor = order.find(actor => actor.personaId === id)
          return actor && { id, persona: actor.persona }
        },
        resolveQqTurnPersona: ({ scope, accountId, personaId }) => order.find(actor =>
          actor.agentId === scope.agentId && actor.accountId === accountId && actor.personaId === personaId),
      },
      resolveChatBackend: () => ({ apiUrl: 'https://llm.example/v1/chat/completions', apiKey: 'test-key', model: 'test-model' }),
      async fetch(_url, init) {
        const { messages } = JSON.parse(String(init?.body)) as { messages: typeof requests[number] }
        requests.push(messages)
        return sseResponse(`角色回复 ${requests.length}`)
      },
    })
  }
  async function receive(runtime: ReturnType<typeof open>, actor: typeof actors[number], platformMessageId: string, text: string) {
    const outcome = await runtime.qqRouter.handleIncomingMessage({
      conversationKind: 'group', conversationId: '55555', binding: actor, accountId: actor.accountId,
      senderName: '群友', senderId: '44444', text, platformMessageId, mentionedBot: true, occurredAt: Date.now(),
      async sendReply() { return { state: 'sent', messageId: `sent-${requests.length}` } },
    })
    assert.equal(outcome.replied, true)
  }
  const first = open(actors[0])
  try {
    await receive(first, actors[0], 'same-id', '第一位角色的第一条消息')
    await receive(first, actors[1], 'same-id', '第二位角色的第一条消息')
  } finally { await first.close() }

  const restarted = open(actors[1])
  try {
    await receive(restarted, actors[1], 'second-id', '第二位角色继续')
    await receive(restarted, actors[0], 'second-id', '第一位角色继续')
    for (const [index, actor] of [actors[0], actors[1], actors[1], actors[0]].entries()) {
      const prompt = requests[index]?.find(message => message.role === 'system')?.content ?? ''
      const other = actors.find(candidate => candidate !== actor)!
      assert.ok(prompt.includes(`【${actor.persona.name}口吻优先规则】`) && prompt.includes(actor.systemContent),
        `Missing ${actor.agentId} persona in request ${index + 1}`)
      assert.ok(!prompt.includes(other.systemContent), `Foreign persona in request ${index + 1}`)
    }
    assert.deepEqual(requests[2]?.filter(message => message.role === 'assistant').map(message => message.content), ['角色回复 2'])
    assert.deepEqual(requests[3]?.filter(message => message.role === 'assistant').map(message => message.content), ['角色回复 1'])
  } finally { await restarted.close() }
})

test('resolveOwnerAccountId extracts real QQ ID from PlatformAccountRef objects and never returns [object Object]', () => {
  assert.equal(
    resolveOwnerAccountId([{ platform: 'qq', namespace: 'global', id: '925640859' }]),
    '925640859',
  )
  assert.equal(resolveOwnerAccountId(['925640859']), '925640859')
  assert.equal(resolveOwnerAccountId(['[object Object]', { id: 123456 }]), '123456')
  assert.equal(resolveOwnerAccountId([]), 'owner')
})

test('buildKernelPersonaSystemPrompt injects full configured persona without hardcoded 主人的专属 and preserves persona during taskFirst', () => {
  const ownerTaskPrompt = buildKernelPersonaSystemPrompt({
    persona: shilohPersona,
    trustDomain: 'owner',
    scopeKind: 'owner',
    platform: 'web',
    taskFirst: true,
  })
  assert.match(ownerTaskPrompt, /希洛/)
  assert.match(ownerTaskPrompt, /沃基（群里名片 wj归尘）是你的哥哥/)
  assert.match(ownerTaskPrompt, /绝不要擅自改口喊「主人」/)
  assert.doesNotMatch(ownerTaskPrompt, /主人的专属个人管家/)

  const groupPrompt = buildKernelPersonaSystemPrompt({
    persona: shilohPersona,
    trustDomain: 'public',
    scopeKind: 'group',
    platform: 'qq',
    taskFirst: false,
  })
  assert.match(groupPrompt, /沃基（群里名片 wj归尘）是你的哥哥/)
  assert.match(groupPrompt, /已核验为本人/)
  assert.match(groupPrompt, /绝不在公开群聊中泄露私域记忆/)

  assert.equal(
    formatKernelGroupUserMessage({ senderId: '925640859', senderName: 'wj归尘', text: '希洛在吗', ownerUserId: '925640859' }),
    '[wj归尘 (ID:925640859，已核验为本人)] 希洛在吗',
  )
  assert.equal(
    formatKernelGroupUserMessage({ senderId: '777777', senderName: '群友A', text: '希洛你好', ownerUserId: '925640859' }),
    '[群友A (ID:777777)] 希洛你好',
  )
})

test('Unified Persona Binding E2E: repairs legacy [object Object] device ownership, resolves per-target personas across Web/Device/QQ Group even during tasks', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shiloh-persona-e2e-'))
  const dataDir = path.join(dir, 'data')
  const frontendDir = path.join(dir, 'fe')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(frontendDir, { recursive: true })
  writeFileSync(path.join(frontendDir, 'index.html'), '<!doctype html><title>Shiloh</title>')

  // Pre-seed a device owned by the corrupted legacy "[object Object]" owner ID to verify automatic repair!
  const dbPath = path.join(dataDir, 'jarvis-unified.sqlite')
  const seedStores = openSqliteDeviceStores({ filename: dbPath, now: 1_000 })
  seedStores.registry.upsert({
    deviceId: 'prod-shiloh-hub',
    name: 'Shiloh 主控服务器',
    platform: 'linux_server',
    ownerUserId: '[object Object]',
    sessionTokenHashHex: 'a'.repeat(64),
    version: '0.0.1',
    lastSeenAt: 1_000,
    createdAt: 1_000,
    updatedAt: 1_000,
  })
  seedStores.close()

  const capturedSystems: string[] = []
  const capturedLastUserMessages: string[] = []
  const mockFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> }
    const sys = body.messages?.find(m => m.role === 'system')?.content ?? ''
    const lastUser = [...(body.messages ?? [])].reverse().find(m => m.role === 'user')?.content ?? ''
    capturedSystems.push(sys)
    capturedLastUserMessages.push(lastUser)
    return sseResponse('收到啦，哥哥！')
  }

  const personasById: Record<string, { id: string; persona: typeof shilohPersona | typeof xingcaiPersona | typeof ruanxiPersona }> = {
    default: { id: 'default', persona: shilohPersona },
    pgtw2wf: { id: 'pgtw2wf', persona: xingcaiPersona },
    ruanxi: { id: 'ruanxi', persona: ruanxiPersona },
  }

  const runtime = createStandaloneJarvisRuntime({
    dataDir,
    agentId: 'shiloh',
    ownerUserId: '925640859',
    personaCatalog: {
      listPersonas: () => [
        { id: 'default', name: '希洛' },
        { id: 'pgtw2wf', name: '星彩' },
        { id: 'ruanxi', name: '阮溪' },
      ],
      resolvePersonaById: id => personasById[id] ?? null,
      resolveQqGroupPersona: groupId => groupId === '609235590'
        ? { personaId: 'default', persona: shilohPersona }
        : undefined,
    },
    resolveChatBackend: () => ({ apiUrl: 'https://llm.example/v1/chat/completions', apiKey: 'test-key', model: 'test-model' }),
    fetch: mockFetch,
  })

  const authority = new AbortController()
  const consoleHost = createStandaloneAgentConsole({
    frontendDir,
    host: '127.0.0.1',
    port: 0,
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    bindings: { list: () => [], resolve: () => undefined },
    auth: createOwnerAuth(),
    services: runtime.services,
    allowsResponse: () => true,
  })
  const addr = await consoleHost.listen()
  const base = `http://${addr.address}:${addr.port}`
  const api = async (method: string, endpoint: string, body?: unknown) => {
    const res = await fetch(base + endpoint, {
      method,
      headers: {
        'x-console-token': 'persona-token',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: res.status, text: await res.text() }
  }

  const webTaskPrompt = async (sessionId: string) => {
    const modelCall = capturedSystems.length
    const chat = await api('POST', '/api/jarvis/chat/stream', { sessionId, text: '帮我查一下服务器状态' })
    assert.equal(chat.status, 200)
    assert.match(chat.text, /收到啦，哥哥！/)
    const prompt = capturedSystems[modelCall]
    assert.ok(prompt, `Missing model prompt for Web session ${sessionId}`)
    assert.match(prompt, /当前为明确任务\/指令/)
    return prompt
  }

  try {
    // 1. Verify legacy "[object Object]" ownerUserId was automatically repaired to '925640859'
    const devicesRes = await api('GET', '/api/jarvis/devices')
    assert.equal(devicesRes.status, 200)
    const { devices } = JSON.parse(devicesRes.text) as { devices: Array<{ deviceId: string; ownerUserId: string }> }
    const hub = devices.find(d => d.deviceId === 'prod-shiloh-hub')
    assert.ok(hub, 'repaired prod-shiloh-hub must be visible to real owner 925640859')
    assert.equal(hub.ownerUserId, '925640859')

    // 2. Verify GET /api/jarvis/personas lists all 3 personas
    const personasRes = await api('GET', '/api/jarvis/personas')
    assert.equal(personasRes.status, 200)
    const { available, personas } = JSON.parse(personasRes.text) as { available: boolean; personas: unknown[] }
    assert.equal(available, true)
    assert.equal(personas.length, 3)

    // 3. Save Web session, device, and group persona bindings via PUT /api/jarvis/settings
    const loaded = await api('GET', '/api/jarvis/settings')
    const { settings } = JSON.parse(loaded.text) as { settings: JarvisSettingsSnapshot }
    const { schema: _s, version, updatedAt: _u, ...settingsData } = settings
    const personaBindings = {
      defaultPersonaId: 'missing-default',
      devicePersonas: { 'win-pc': 'pgtw2wf' },
      groupPersonas: { '888888': 'ruanxi' },
      sessionPersonas: { workbench: 'pgtw2wf', retired: 'removed-persona' },
    }
    const saved = await api('PUT', '/api/jarvis/settings', {
      expectedVersion: version,
      settings: { ...settingsData, personaBindings },
    })
    assert.equal(saved.status, 200)

    // 4. An unavailable Web binding and configured default fall back to 希洛 during a task.
    assert.match(await webTaskPrompt('retired'), /沃基（群里名片 wj归尘）是你的哥哥/)

    // 5. Turn B: QQ group 609235590 (inherits host binding -> 希洛) with verified brother speaker prefix!
    await runtime.qqRouter.handleIncomingMessage({
      conversationKind: 'group',
      conversationId: '609235590',
      senderId: '925640859',
      senderName: 'wj归尘',
      text: '希洛在吗',
      mentionedBot: true,
      repliedToBot: false,
      occurredAt: Date.now(),
      sendReply: async () => ({ state: 'sent', messageId: 'group-persona-reply-1' }),
    })
    assert.match(capturedSystems[1]!, /沃基（群里名片 wj归尘）是你的哥哥/)
    assert.equal(capturedLastUserMessages[1], '[wj归尘 (ID:925640859，已核验为本人)] 希洛在吗')

    // 6. Turn C: QQ group 888888 (overridden to ruanxi) -> dynamically injects 阮溪 persona!
    await runtime.qqRouter.handleIncomingMessage({
      conversationKind: 'group',
      conversationId: '888888',
      senderId: '555555',
      senderName: '书友小王',
      text: '希洛帮我总结一下',
      mentionedBot: true,
      repliedToBot: false,
      occurredAt: Date.now(),
      sendReply: async () => ({ state: 'sent', messageId: 'group-persona-reply-2' }),
    })
    assert.match(capturedSystems[2]!, /温和知性的阮溪/)
    assert.equal(capturedLastUserMessages[2], '[书友小王 (ID:555555)] 希洛帮我总结一下')

    // 7. Turn D: Device prompt from win-pc (bound to pgtw2wf -> 星彩) executing explicit task -> injects 星彩!
    await runtime.kernel.runTurn({
      turnId: 't-device-task',
      platform: 'device',
      scope: { trustDomain: 'owner', agentId: 'shiloh', scopeKind: 'owner', scopeId: 'device:win-pc' },
      senderId: '925640859',
      senderName: 'Owner',
      text: '帮我重启容器',
      directlyAddressed: true,
      forcedIntent: 'explicit_task',
      occurredAt: Date.now(),
    })
    assert.match(capturedSystems[3]!, /沉稳干练的姐姐星彩/)

    assert.match(await webTaskPrompt('workbench'), /沉稳干练的姐姐星彩/)

    const { settings: savedSettings } = JSON.parse(saved.text) as { settings: JarvisSettingsSnapshot }
    const updated = await api('PUT', '/api/jarvis/settings', {
      expectedVersion: savedSettings.version,
      settings: {
        ...settingsData,
        personaBindings: {
          ...personaBindings,
          defaultPersonaId: 'ruanxi',
          sessionPersonas: { ...personaBindings.sessionPersonas, workbench: 'default' },
        },
      },
    })
    assert.equal(updated.status, 200)
    assert.match(await webTaskPrompt('workbench'), /沃基（群里名片 wj归尘）是你的哥哥/)
    for (const sessionId of ['default', 'retired', 'constructor']) {
      assert.match(await webTaskPrompt(sessionId), /温和知性的阮溪/, sessionId)
    }
  } finally {
    authority.abort()
    await runtime.close()
    await consoleHost.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
