import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import net from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '@redis/client'

async function loopbackProxy(url) {
  const pairs = new Set()
  let state = 'forward'
  const server = net.createServer(local => {
    if (state === 'reject') { local.destroy(); return }
    const upstream = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 6379) })
    const pair = { local, upstream }
    pairs.add(pair)
    const destroy = () => { pairs.delete(pair); local.destroy(); upstream.destroy() }
    for (const socket of [local, upstream]) {
      socket.on('error', destroy)
      socket.on('close', destroy)
    }
    local.on('data', chunk => { if (state === 'forward') upstream.write(chunk) })
    upstream.on('data', chunk => { if (state === 'forward') local.write(chunk) })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const localUrl = new URL(url.href)
  localUrl.hostname = '127.0.0.1'
  localUrl.port = String(server.address().port)
  function setState(next) {
    state = next
    if (next === 'reject') for (const pair of pairs) { pair.local.destroy(); pair.upstream.destroy() }
  }
  return {
    url: localUrl.href, setState,
    async close() {
      setState('reject')
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

async function until(condition, maxMs = 5000) {
  const deadline = performance.now() + maxMs
  while (!(await condition())) {
    if (performance.now() >= deadline) assert.fail('Redis state transition missed its deadline')
    await delay(25)
  }
}

export async function runRedisContract({ load, check, temporary, url, alertDatabase }) {
  const [{ HybridCache }, { openDatabase }, { migratePlatform }] = await Promise.all([
    load('modules/cache/infrastructure/hybridCache.js'),
    load('modules/sql/infrastructure/database.js'),
    load('modules/sql/infrastructure/migrations.js'),
  ])
  const namespace = 'contract-' + randomUUID()
  const db = await openDatabase(path.join(temporary, 'redis-alerts.sqlite'), alertDatabase?.href)
  const control = createClient({ url: url.href, disableOfflineQueue: true,
    socket: { connectTimeout: 1800, reconnectStrategy: false } })
  control.on('error', () => {})
  let proxy, ready = false
  let cache
  try {
    await migratePlatform(db, 'apply')
    ready = true
    const notices = async () => (await db.query('SELECT notice_kind FROM platform_notices WHERE tenant_id=? AND owner_user_id=? ORDER BY created_ms',
      [namespace, 'fixture-owner'])).map(row => row.notice_kind)
    let lastNotice = 0
    await check('redis_real_connection_and_cache_ttl', async () => {
      await control.connect()
      assert.equal(await control.ping(), 'PONG')
      proxy = await loopbackProxy(url)
      cache = new HybridCache({
        namespace, url: proxy.url, deadlineMs: 1800, retryMs: 1000, maxEntries: 8,
        async notify(kind) {
          await db.execute('INSERT INTO platform_notices (tenant_id,owner_user_id,actor_user_id,notice_id,notice_kind,payload_json,created_ms,delivered_ms) ' +
            'VALUES (?,?,?,?,?,?,?,?)', [namespace, 'fixture-owner', 'fixture-operator', randomUUID(), kind, '{}', ++lastNotice, 0])
        },
      })
      await cache.start()
      assert.equal(cache.status().state, 'closed')
      await cache.set('probe', 'cache-value', 15000)
      assert.equal(await cache.get('probe'), 'cache-value')
      const found = []
      let cursor = '0'
      do {
        const page = await control.scan(cursor, { MATCH: 'shiloh:' + namespace + ':*:probe', COUNT: 1000 })
        found.push(...page.keys)
        cursor = String(page.cursor)
      } while (cursor !== '0')
      assert.equal(found.length, 1)
      const [key] = found
      assert.equal(await control.get(key), 'cache-value')
      assert((await control.pTTL(key)) > 0)
      assert.equal(await cache.tryOnce('once', 15000), true)
      assert.equal(await cache.tryOnce('once', 15000), false)
      await cache.set('remove:a', 'a', 15000)
      await cache.set('remove:b', 'b', 15000)
      await cache.invalidate('remove:')
      assert.equal(await cache.get('remove:a'), null)
      assert.equal(await cache.get('remove:b'), null)
      assert.equal(cache.status().state, 'closed')
    })

    await check('redis_unreachable_on_cold_start', async () => {
      const disabled = await loopbackProxy(url)
      disabled.setState('reject')
      const errors = []
      const cold = new HybridCache({namespace:namespace + '-cold', url:disabled.url, retryMs:60000,
        deadlineMs:1800, async notify(kind) { errors.push(kind) }})
      try {
        const start = performance.now()
        await cold.start()
        assert(performance.now() - start <= 2100)
        assert.equal(cold.status().state,'open')
        await cold.set('offline','fallback',10000)
        assert.equal(await cold.get('offline'),'fallback')
        assert.deepEqual(errors,['redis_unavailable'])
      } finally { await cold.close(); await disabled.close() }
    })
    await check('redis_isolated_stall_fallback_and_persisted_alert', async () => {
      proxy.setState('stall')
      const start = performance.now()
      assert.equal(await cache.get('probe'), 'cache-value')
      assert(performance.now() - start <= 2100)
      assert.equal(cache.status().state, 'open')
      proxy.setState('reject')
      await cache.delete('probe')
      assert.equal(await cache.get('probe'), null)
      assert.equal(await control.ping(), 'PONG')
      await until(async () => (await notices()).length === 1)
      await cache.start()
      assert.equal(cache.status().state, 'open')
      assert.deepEqual(await notices(), ['redis_unavailable'])
    })

    await check('redis_failure_keeps_' + db.dialect + '_host_exclusive', async () => {
      const { createSqlPlatformHostStore } = await load('modules/execution/infrastructure/execution.js')
      const store = createSqlPlatformHostStore(db)
      const now = Date.now()
      const request = {tenantId:namespace, ownerUserId:'fixture-owner',actorUserId:'fixture-operator',
        hostId:'redis-test',now,expiresAt:now+30000}
      const lease = await store.acquire(request)
      assert(lease)
      assert(!await store.acquire(request))
      assert(await store.isCurrent({...request,...lease,now:Date.now()}))
      assert(await store.release({...request,...lease,now:Date.now()}))
      assert.equal(cache.status().state, 'open')
    })

    await check('redis_half_open_recovery_and_stale_generation_fence', async () => {
      const failed = cache.status().generation
      proxy.setState('forward')
      await until(() => cache.status().state === 'closed')
      assert(cache.status().generation > failed)
      assert.equal(await cache.get('probe'), null)
      await cache.set('new', 'fresh-value', 15000)
      assert.equal(await cache.get('new'), 'fresh-value')
      await until(async () => (await notices()).length === 2)
      assert.deepEqual(await notices(), ['redis_unavailable', 'redis_recovered'])
      assert.equal(cache.status().alertFailed, false)
    })

    await check('redis_client_disconnect_isolation', async () => {
      proxy.setState('reject')
      await until(() => cache.status().state === 'open')
      assert.equal(await cache.get('new'), 'fresh-value')
      assert.equal(await control.ping(), 'PONG')
      await until(async () => (await notices()).length === 3)
      assert.deepEqual(await notices(), ['redis_unavailable', 'redis_recovered', 'redis_unavailable'])
    })
  } finally {
    try { await cache?.close() }
    finally {
      if (control.isOpen) control.destroy()
      try { await proxy?.close() }
      finally {
        try {
          if (alertDatabase && ready) {
            await db.execute('DELETE FROM platform_notices WHERE tenant_id=? AND owner_user_id=?', [namespace,'fixture-owner'])
            await db.execute('DELETE FROM sql_platform_host WHERE tenant_id=? AND owner_user_id=?', [namespace,'fixture-owner'])
          }
        } finally { await db.close() }
      }
    }
  }
}
