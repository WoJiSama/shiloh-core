import assert from 'node:assert/strict'
import test from 'node:test'
import { download, sha } from './helpers/requesterArchiveFixture.mjs'
import { groupLog, artifact, logBytes, target, openQqGroupLogBridge, socketFixture, success } from './helpers/oneBotFileDeliveryFixture.mjs'

const { action } = groupLog

for (const transport of ['forward-websocket', 'reverse-websocket']) {
  test(`${transport} transmits a complete 100 MiB group log via local HTTP with small native WebSocket frames`, { timeout: 30000 }, async t => {
    const bytes = logBytes(104857600), expectedHash = sha(bytes), owned = artifact(bytes); let nativeUrl
    const f = await socketFixture(t, transport, groupLog, { openBridge: openQqGroupLogBridge, directoryPrefix: 'qq-log-100m-' }, async request => {
      assert.equal(request.action, 'upload_group_file'); assert.equal(request.params.group_id, target.id)
      assert.deepEqual(Object.keys(request.params), ['group_id', 'file', 'name']); assert.ok(request.frameBytes < 2048)
      nativeUrl = request.params.file; assert.match(nativeUrl, /^http:\/\/127\.0\.0\.1:\d+\/qq-group-log\/[a-f\d]{64}$/u)
      const result = await download(nativeUrl)
      assert.equal(result.status, 200); assert.equal(result.size, 104857600); assert.equal(result.sha256, expectedHash)
      return success()
    })
    assert.deepEqual(await f.adapter.actions.sendGroupLog({ ...action(), log: owned }), { state: 'uploaded', fileId: 'native-file-17' })
    assert.deepEqual(f.requests.map(row => row.action), ['get_login_info', 'get_msg', 'get_msg', 'upload_group_file', 'get_msg'])
    assert.equal((await download(nativeUrl)).status, 404)
    const oversized = artifact(logBytes(104857601)), before = f.requests.length
    assert.equal((await f.adapter.actions.sendGroupLog({ ...action(), log: oversized })).state, 'failed'); assert.equal(f.requests.length, before)
  })
}
