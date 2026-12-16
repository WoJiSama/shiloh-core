import assert from 'node:assert/strict'
import test from 'node:test'
import { archive, download, sha, zip } from './helpers/requesterArchiveFixture.mjs'
import { requesterArchive, sender, openQqRequesterArchiveBridge, socketFixture, success } from './helpers/oneBotFileDeliveryFixture.mjs'

const { action } = requesterArchive

for (const transport of ['forward-websocket', 'reverse-websocket']) {
  test(`${transport} transmits a complete 50,000,000-byte ZIP via local HTTP under the native 50 MiB WebSocket bound`, { timeout: 30000 }, async t => {
    const bytes = zip(50000000), expectedHash = sha(bytes), owned = archive(bytes); let nativeUrl
    const f = await socketFixture(t, transport, requesterArchive, { openBridge: openQqRequesterArchiveBridge, directoryPrefix: 'qq-zip-50m-' }, async request => {
      assert.equal(request.action, 'upload_private_file'); assert.equal(request.params.user_id, sender.id)
      assert.deepEqual(Object.keys(request.params), ['user_id', 'file', 'name']); assert.ok(request.frameBytes < 2048)
      nativeUrl = request.params.file; assert.match(nativeUrl, /^http:\/\/127\.0\.0\.1:\d+\/qq-requester-archive\/[a-f\d]{64}$/u)
      const result = await download(nativeUrl)
      assert.equal(result.status, 200); assert.equal(result.size, 50000000); assert.equal(result.sha256, expectedHash)
      return success()
    })
    assert.deepEqual(await f.adapter.actions.sendRequesterArchive({ ...action(), archive: owned }), { state: 'uploaded', fileId: 'native-file-17' })
    assert.deepEqual(f.requests.map(row => row.action), ['get_login_info', 'get_msg', 'get_msg', 'upload_private_file', 'get_msg'])
    assert.equal((await download(nativeUrl)).status, 404)
    const oversized = archive(zip(50000001)), before = f.requests.length
    assert.equal((await f.adapter.actions.sendRequesterArchive({ ...action(), archive: oversized })).state, 'failed'); assert.equal(f.requests.length, before)
  })
}
