// Track A only. Exercise @redis/client's real socket/queue against an in-process
// RESP3 fixture. This fixture cannot provide Redis version or service evidence.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runRedisContract } from './helpers/p3ServiceRedis.mjs'

const load = file => import(new URL('../dist/backend/' + file, import.meta.url))
const bulk = text => text === undefined ? '$-1\r\n' : '$' + Buffer.byteLength(text) + '\r\n' + text + '\r\n'
const list = values => '*' + values.length + '\r\n' + values.map(bulk).join('')

function fixture() {
  const records = new Map()
  const sockets = new Set()
  const inventory = new Set()
  function answer([command, name, ...args]) {
    const now = Date.now()
    inventory.add(command)
    for (const [key, row] of records) if (row.until <= now) records.delete(key)
    switch (command) {
      case 'HELLO': return '%2\r\n+server\r\n+synthetic\r\n+proto\r\n:3\r\n'
      case 'CLIENT': return '-ERR unsupported in this fixture\r\n'
      case 'PING': return '+PONG\r\n'
      case 'SET': {
        if (args.includes('NX') && records.has(name)) return bulk()
        assert.equal(args[1],'PX')
        records.set(name,{value:args[0],until:now+Number(args[2])})
        return '+OK\r\n'
      }
      case 'GET': return bulk(records.get(name)?.value)
      case 'PTTL': return ':' + (records.has(name) ? records.get(name).until - now : -2) + '\r\n'
      case 'SCAN': {
        assert.equal(args[0],'MATCH')
        const [prefix,suffix] = args[1].split('*')
        const keys = [...records.keys()].filter(key => key.startsWith(prefix) && key.endsWith(suffix))
        return '*2\r\n' + bulk('0') + list(keys)
      }
      case 'UNLINK': return ':' + [name,...args].filter(key=>records.delete(key)).length + '\r\n'
      default: throw new Error('Unexpected fixture command ' + command)
    }
  }
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('error',()=>socket.destroy())
    socket.on('close',()=>sockets.delete(socket))
    // All fixture arguments are ASCII without line breaks. Accept fragmented
    // lines and multiple pipelined requests in a single read.
    let input = ''
    socket.setEncoding('ascii')
    socket.on('data',chunk => {
      input += chunk
      assert(input.length <= 65536)
      while (input) {
        const lines = input.split('\r\n')
        const n = Number(lines[0].slice(1))
        if (lines.length < 2 || lines.length < 2*n + 2) return
        assert(lines[0].startsWith('*') && Number.isInteger(n) && n >= 1)
        const args = []
        for (let i = 0; i < n; i++) {
          const value = lines[2*i+2]
          assert.equal(lines[2*i+1], '$' + value.length)
          args.push(value)
        }
        input = lines.slice(2*n+1).join('\r\n')
        socket.write(answer(args))
      }
    })
  })
  return { server, inventory, async close() {
    for (const socket of sockets) socket.destroy()
    await new Promise(done=>server.close(done))
  } }
}

test('Redis contract rejects foreign or migration alert databases before connecting', () => {
  for (const db of ['postgresql://127.0.0.1/shiloh_phase3_migration', 'postgres://example.invalid/shiloh_p3']) {
    const script = fileURLToPath(new URL('../scripts/phase3-services.mjs',import.meta.url))
    const result = spawnSync(process.execPath,[script,'--redis'], {encoding:'utf8',timeout:5000,
      env:{...process.env,REDIS_URL:'redis://127.0.0.1:1',SHILOH_CONTRACT_PG_URL:db}})
    assert.equal(result.status,1)
    assert.match(result.stderr,/separate Phase 3 contract database|explicit loopback/u)
    assert(!result.stderr.includes(db))
  }
})

test('offline RESP fixture with real Redis client, network stalls and SQLite authority', {timeout:30000}, async t => {
  const temporary = await mkdtemp(join(tmpdir(),'shiloh-offline-resp-'))
  const local = fixture()
  t.after(async()=>{
    await local.close()
    await rm(temporary,{recursive:true,force:true})
  })
  local.server.listen(0,'127.0.0.1')
  await once(local.server,'listening')
  const url = new URL('redis://127.0.0.1:' + local.server.address().port)
  await runRedisContract({load,temporary,url,async check(name, work) {
    await t.test('synthetic ' + name, work)
  }})
  assert(!local.inventory.has('KEYS'))
  assert(['GET','SCAN','UNLINK','SET','PTTL'].every(key=>local.inventory.has(key)))
})
