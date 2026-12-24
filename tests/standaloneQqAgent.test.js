import assert from 'node:assert/strict'
import test from 'node:test'
import { readQqMessageImage } from '../dist/backend/adapters/qqMessageImage.js'

const fixturePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII='

test('QQ image downloads pin a public QQ CDN address and reject other resources', async () => {
  const calls = []
  const guard = { signal: AbortSignal.timeout(5_000), isCurrent: () => true, authorize: async () => true }
  const publicAddress = { address: '8.8.8.8', family: 4 }
  const dependencies = {
    lookup: async host => { calls.push({ host }); return [publicAddress] },
    request: async (url, address) => { calls.push({ url: url.href, address }); return Buffer.from(fixturePng, 'base64') },
  }
  const signedUrl = 'http://multimedia.nt.qq.com.cn/download?appid=1406&fileid=image&rkey=fixture'
  const image = await readQqMessageImage({ kind: 'url', value: signedUrl }, guard, dependencies)
  assert.deepEqual(image, { mime: 'image/png', base64: fixturePng })
  assert.deepEqual(calls.splice(0), [{ host: 'multimedia.nt.qq.com.cn' }, { url: signedUrl.replace('http:', 'https:'), address: publicAddress }])
  for (const url of ['https://127.0.0.1/image', 'https://multimedia.nt.qq.com.cn.evil.test/download',
    'https://gchat.qpic.cn:8443/download', 'https://x@gchat.qpic.cn/download', 'https://gchat.qpic.cn/api']) {
    assert.equal(await readQqMessageImage({ kind: 'url', value: url }, guard, dependencies), undefined)
  }
  assert.equal(await readQqMessageImage({ kind: 'reference', value: '/tmp/private.png' }, guard, dependencies), undefined)
  assert.equal(await readQqMessageImage({ kind: 'reference', value: 'base64://AAAA' }, guard, dependencies), undefined)
  assert.deepEqual(calls, [])
  const resource = { kind: 'url', value: signedUrl }
  assert.equal(await readQqMessageImage(resource, guard, {
    ...dependencies, lookup: async () => [publicAddress, { address: '127.0.0.1', family: 4 }],
  }), undefined)
  assert.equal(await readQqMessageImage(resource, guard, {
    ...dependencies, lookup: async () => [{ address: '2::1', family: 6 }],
  }), undefined)
  assert.equal(await readQqMessageImage(resource, { ...guard, authorize: async () => false }, dependencies), undefined)
  assert.deepEqual(calls.splice(0), [{ host: 'multimedia.nt.qq.com.cn' }])
  for (const bytes of [Buffer.alloc(2 * 1024 * 1024 + 1), Buffer.from(fixturePng, 'base64')]) {
    if (bytes.length < 1024) bytes.writeUInt32BE(32_000, 16)
    assert.equal(await readQqMessageImage(resource, guard, { ...dependencies, request: async () => bytes }), undefined)
  }
})
