import assert from 'node:assert/strict'
import test from 'node:test'
import { HybridCache } from '../../packages/core/control-plane/cache/infrastructure/hybridCache.js'

test('LRU local cache is bounded, expires, evicts and rate-limits', async t => {
  const cache = new HybridCache({ namespace:'local', maxEntries:2, async notify() { assert.fail() } })
  t.after(() => cache.close())
  await cache.start()
  assert.equal(cache.status().state,'local')
  await cache.set('a','A',10000)
  await cache.set('b','B',10000)
  assert.equal(await cache.get('a'),'A')
  await cache.set('c','C',10000)
  assert.equal(await cache.get('b'),null)
  assert.equal(await cache.tryOnce('d',1),true)
  assert.equal(await cache.tryOnce('d',1),false)
  await new Promise(resolve => setTimeout(resolve,10))
  assert.equal(await cache.tryOnce('d',100),true)
  await assert.rejects(cache.invalidate('*'))
})

test('connect failure, half-open recovery, end-to-end timeout, stale replies and SCAN', async t => {
  const events:string[] = [], commands:string[] = []
  let gen=0, stalls=false, destroyed=0, stale!: () => void
  const cache = new HybridCache({ namespace:'test', url:'redis://localhost', deadlineMs:20, retryMs:60000,
    async notify(e) { events.push(e) },
    connect(_, fault) {
      const id=++gen
      if (id===2) stale=fault
      return { async open(){ if(id===1) throw new Error() }, destroy(){destroyed++},
        async send<T>(args:string[]) {
          commands.push(args[0]!)
          if (stalls) return new Promise<T>(()=>{})
          return (args[0]==='PING'?'PONG':args[0]==='SCAN'?['0',[args[3]]]:args[0]==='GET'?null:'OK') as T
        } }
    } })
  t.after(()=>cache.close())
  await cache.start()
  assert.equal(cache.status().state,'open')
  await cache.set('a','v',20000)
  await cache.start()
  assert.equal(cache.status().state,'closed')
  await cache.invalidate('other')
  assert.ok(commands.includes('SCAN') && commands.includes('UNLINK') && !commands.includes('KEYS'))
  stalls=true
  assert.equal(await cache.get('a'),'v')
  assert.equal(cache.status().state,'open')
  assert.equal(destroyed,2)
  stalls=false
  await cache.start()
  stale()
  assert.equal(cache.status().state,'closed')
  await cache.close()
  assert.deepEqual(events,['redis_unavailable','redis_recovered','redis_unavailable','redis_recovered'])
})

test('Redis leases share handshake and faults but isolate keys and release only the last subscriber', async t => {
  let sockets = 0, pings = 0, closed = 0
  const faults: (() => void)[] = [], keys: string[] = []
  const connect = (_url: string, fault: () => void) => {
    sockets++
    faults.push(fault)
    return { async open() {}, destroy() { closed++ }, async send<T>(args: string[]) {
      if (args[0] === 'PING') { pings++; return 'PONG' as T }
      keys.push(args[1]!)
      return 'OK' as T
    } }
  }
  const make = (namespace: string, url = 'redis://one') => new HybridCache({namespace, url, connect, async notify() {}})
  const a = make('tenant.alice'), b = make('tenant.bob'), c = make('tenant.c', 'redis://two')
  t.after(async () => { await a.close(); await b.close(); await c.close() })
  await Promise.all([a.start(), b.start(), c.start()])
  assert.deepEqual([sockets, pings], [2, 2])
  await a.set('same','alice',1000)
  await b.set('same','bob',1000)
  assert.match(keys[0]!, /:tenant\.alice:/)
  assert.match(keys[1]!, /:tenant\.bob:/)
  faults[0]!()
  assert.deepEqual([a.status().state, b.status().state, c.status().state, closed], ['open','open','closed',1])
  await Promise.all([a.start(),b.start()])
  assert.equal(sockets,3)
  await a.close()
  await a.close()
  assert.equal(closed,1)
  await b.set('same','still running',1000)
  assert.equal(keys.length,3)
  await b.close()
  assert.equal(closed,2)
})
