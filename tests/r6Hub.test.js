import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { initializeStandardHost, openStandardHost } = await load('bootstrap/standaloneStandardHost.js')
const { readStandaloneAgentConfig } = await load('bootstrap/standaloneAgentConfig.js')

test('Hub owner discovers, approves collection, displays and revokes a local session', { timeout: 40_000 }, async () => {
  const root = fs.mkdtempSync(path.join(
    fs.realpathSync.native(process.env.SHILOH_TEST_PRIVATE_ROOT || '.'),
    '.build-r6-hub-'
  ))
  const previousWorkspaces = process.env.SHILOH_SESSION_WORKSPACES
  const stopped = new AbortController()
  let host
  let exports
  try {
    const workspace = { workspaceId: 'workspace', profileId: 'native', provider: 'codex' }
    const sessionId = '01234567-89ab-cdef-0123-456789abcdef'
    exports = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shiloh-exports-'))
    fs.writeFileSync(path.join(exports, sessionId + '.jsonl'), JSON.stringify({
      role: 'assistant',
      content: [
        { type: 'thinking', text: 'hidden reasoning fixture' },
        { type: 'text', text: 'collected conversation fixture' }
      ]
    }) + '\n')
    process.env.SHILOH_SESSION_WORKSPACES = JSON.stringify([{ ...workspace, exports: fs.realpathSync.native(exports) }])
    const file = path.join(root, 'agent-config.sqlite')
    initializeStandardHost(file)
    const config = readStandaloneAgentConfig(file, {})
    config.console = { ...config.console, port: 0 }
    host = await openStandardHost(config, { hostMode: 'compat', signal: stopped.signal, onLost: () => stopped.abort() })

    const endpoint = 'http://127.0.0.1:' + host.address.port
    const center = '/api/task-center'
    const call = (url, data, cookie) => fetch(endpoint + url, {
      signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(data === undefined ? {} : { method: 'POST', body: JSON.stringify(data) })
    })
    async function expectJson(request, status = 200) {
      const response = await request
      const body = await response.text()
      assert.equal(response.status, status, body)
      return JSON.parse(body)
    }

    const setup = await call('/api/auth/setup', { username: 'operator', password: 'test-only-operator-password' })
    const cookie = setup.headers.get('set-cookie')?.split(';')[0]
    assert.ok(cookie)
    const list = () => expectJson(call(center, undefined, cookie))
    const action = (data, status) => expectJson(call(center + '/action', data, cookie), status)
    async function waitForSnapshot(predicate) {
      const end = Date.now() + 6000
      let snapshot
      do {
        snapshot = await list()
        if (predicate(snapshot)) return snapshot
        await delay(40)
      } while (Date.now() < end)
      assert.fail('Timed out waiting for task center state ' + JSON.stringify(snapshot))
    }

    await expectJson(call(center), 401)
    await expectJson(call(center + '/action', { action: 'discover' }), 401)
    const initial = await list()
    assert.deepEqual(initial.sessions, [])
    const key = { ...workspace, sessionId, deviceId: initial.selfDeviceId }
    const read = (status) => expectJson(call(center + '/read', { key }, cookie), status)
    const collect = () => ({ action: 'submit', capability: 'session.collect', key })
    const approval = ({ taskId, approvalId }) => ({ action: 'approve', taskId, approvalId })
    const pendingCollect = (snapshot) => snapshot.tasks.find(
      (task) => task.status === 'pending' && task.job?.capability === 'session.collect'
    )

    await action({ action: 'discover', exports }, 400)
    assert.deepEqual(await action({ action: 'discover' }), { ok: true })
    const indexed = await waitForSnapshot(({ sessions }) => sessions.some((session) => session.sessionId === sessionId))
    assert.equal(indexed.sessions.length, 1)
    assert.equal(indexed.sessions[0].content, false)
    assert.equal(indexed.sessions[0].modelGrantedUntil, undefined)
    assert.equal(indexed.sessions[0].nativeVerified, false)
    assert.ok(!JSON.stringify(indexed).includes('collected conversation fixture'))
    await expectJson(call(center + '/read', { key }), 401)
    assert.deepEqual((await read()).messages, [])
    await action(collect(), 403)
    await action({ action: 'grant', key, content: true, model: false, expiresAt: Date.now() + 60_000 })
    await action({ action: 'submit', key, capability: 'cli.resume', prompt: 'continue' }, 403)
    await action(collect())
    const pending = pendingCollect(await list())
    assert.ok(pending?.approvalId)
    assert.equal(pending.job.modelEgress, false)
    assert.equal(pending.runs.length, 0)
    await action(approval(pending))
    const completed = await waitForSnapshot(({ tasks }) =>
      tasks.some((task) => task.taskId === pending.taskId && task.status === 'succeeded')
    )
    const execution = completed.tasks.find((task) => task.taskId === pending.taskId).runs[0]
    assert.match(execution.receipts[0].evidenceSha256, /^[a-f0-9]{64}$/u)
    assert.equal(completed.sessions[0].content, true)
    assert.equal(completed.sessions[0].modelGrantedUntil, undefined)
    assert.deepEqual((await read()).messages, [{
      role: 'assistant',
      blocks: [{ type: 'text', text: 'collected conversation fixture' }],
      summary: 'collected conversation fixture'
    }])

    await action({ action: 'display', key, archived: true, briefing: true })
    const archived = await list()
    assert.equal(archived.sessions[0].archived, true)
    assert.equal(archived.sessions[0].briefing, true)
    assert.equal(archived.tasks.find((task) => task.taskId === pending.taskId).runs[0].receipts.length, 1)
    await action({ action: 'display', key, archived: false, briefing: false })
    assert.equal((await list()).sessions[0].archived, false)
    assert.equal((await list()).sessions[0].briefing, false)

    await action(collect())
    const late = pendingCollect(await list())
    assert.ok(late?.approvalId)
    await action({ action: 'revoke', key })
    assert.deepEqual((await read()).messages, [])
    await action(approval(late), 409)
    const revoked = await list()
    assert.equal(revoked.sessions[0].content, false)
    assert.equal(revoked.tasks.find((task) => task.taskId === late.taskId).status, 'cancelled')
    assert.ok(!JSON.stringify(revoked).includes('collected conversation fixture'))
  } finally {
    try {
      await host?.close()
    } finally {
      if (previousWorkspaces === undefined) delete process.env.SHILOH_SESSION_WORKSPACES
      else process.env.SHILOH_SESSION_WORKSPACES = previousWorkspaces
      if (exports) fs.rmSync(exports, { recursive: true, force: true, maxRetries: 5 })
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    }
  }
})
