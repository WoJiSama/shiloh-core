import test from 'node:test'
import assert from 'node:assert/strict'
import {createSemanticMemoryCommands} from '../../src/modules/memory/infrastructure/semanticMemoryCommands.js'
import {createSemanticMemoryWebApp} from '../../src/modules/memory/infrastructure/semanticMemoryWebApp.js'
import type { SemanticRuntime } from '../../src/modules/memory/infrastructure/semanticRuntime.js'

type WebApp = ReturnType<typeof createSemanticMemoryWebApp>
type Handler = Parameters<Parameters<WebApp['registerSemanticMemoryWebApp']>[0]['use']>[1]
type Request = Parameters<Handler>[0]
const tokens = { token: 'fixture-admin-token', observeToken: 'fixture-reads-token' }

function webFixture(getRuntime: () => SemanticRuntime | null, credentials = tokens) {
  const web = createSemanticMemoryWebApp(getRuntime)
  let handler: Handler | undefined
  web.registerSemanticMemoryWebApp({ use(_path, callback) { handler = callback } }, '/fixture', credentials)
  return async (path: string, options: Partial<Omit<Request, 'path'>> = {}) => {
    let status = 200, html = '', payload: unknown
    const response = {
      set() { return this },
      status(code: number) { status = code; return this },
      type() { return this },
      send(value: string) { html = value },
      json(value: unknown) { payload = value },
    }
    await handler!({ path, method: 'GET', query: {}, headers: {}, ...options }, response, () => assert.fail('expected a handled route'))
    return { status, html, payload }
  }
}

test('semantic command rejects non-owner before accessing runtime and reports unavailable to owner',async()=>{
 let reads=0;const replies:string[]=[]
 const {SemanticMemoryPlugin}=createSemanticMemoryCommands({PluginBase:class{},getSemanticMemoryRuntime:()=>{reads++;return null},buildVisibleFailureDetail:String,logger:{info(){},error(){}}})
 const command=new SemanticMemoryPlugin()
 await command.handleCommand({msg:'.语义记忆 状态',reply:message=>replies.push(message)})
 assert.equal(reads,0);assert.match(replies[0]!,/仅主人或群主/)
 await command.handleCommand({msg:'.语义记忆 状态',isMaster:true,reply:message=>replies.push(message)})
 assert.equal(reads,1);assert.match(replies[1]!,/未启用/)
})
test('semantic HTTP endpoint checks token and returns unavailable without runtime',async()=>{
 const request = webFixture(() => null)
 assert.equal((await request('/api/playground')).status, 401)
 const { status, payload } = await request('/api/playground', { query: { token: tokens.token } })
 assert.equal(status, 503)
 assert.deepEqual(payload, { error: '语义记忆未启用' })
})

test('semantic HTML exposes only the public shell until admin authentication and safely embeds JSON', async () => {
  const model = 'fixture </script> <model> $&'
  let reads = 0
  const request = webFixture(() => {
    reads++
    return {
      baseDir: '', config: {},
      store: { stats: () => ({ groups: 0, chunks: 0, dimension: 2 }), groupDir: () => '' },
      gateway: { model, stats: {}, cache: new Map() },
      retriever: { stats: {} }, indexer: { stats: {}, dirtyGroups: new Set() },
    } as unknown as SemanticRuntime
  })
  for (const query of [{}, { token: tokens.observeToken }]) {
    const { html } = await request('/', { query })
    assert.doesNotMatch(html, /__BL_AUTO_TOKEN__|__SM_SSR__/)
    assert.ok(!html.includes(tokens.token))
  }
  assert.equal(reads, 0)
  const { html } = await request('/', { headers: { 'x-commands-token': tokens.token } })
  assert.ok(!html.includes(tokens.token))
  const initial = /<script>window\.__SM_SSR__=([^<]*)<\/script>/.exec(html)
  assert.ok(initial)
  assert.equal(JSON.parse(initial[1]!).embedding.model, model)
})

test('semantic observer tokens authorize only read-only GET routes', async () => {
  const effects: string[][] = []
  const request = webFixture(() => ({
    baseDir: '', config: { rerankEnabled: false },
    store: {
      loadGroup() { return { chunks: new Map() } },
      async forgetChunk(group: string, id: string) { effects.push(['forget', group, id]); return true },
      reinforceChunks(group: string, ids: string[]) { effects.push(['reinforce', group, ...ids]); return 1 },
      async flushGroupDirty() {},
    },
    retriever: {
      async search(group: string) { effects.push(['search', group]); return { items: [] } },
    },
  }) as unknown as SemanticRuntime)
  const observer = { 'x-commands-token': tokens.observeToken }
  const group = 'qq:group-1', id = 'chunk'
  assert.equal((await request('/api/eval-history', { headers: observer })).status, 200)
  assert.equal((await request('/api/chunks', { headers: observer, query: { group } })).status, 200)
  assert.equal((await request('/api/stats', { method: 'PUT', headers: observer })).status, 401)
  assert.equal((await request('/api/playground', { headers: observer, query: { group, q: 'fixture' } })).status, 401)
  for (const route of ['forget', 'reinforce']) {
    assert.equal((await request('/api/' + route, { method: 'POST', headers: observer, body: { group, id } })).status, 401)
  }
  assert.deepEqual(effects, [])
  const admin = { token: tokens.token }
  assert.equal((await request('/api/playground', { query: { ...admin, group, q: 'fixture' } })).status, 200)
  for (const route of ['forget', 'reinforce']) {
    assert.equal((await request('/api/' + route, { method: 'POST', query: admin, body: { group, id } })).status, 200)
  }
  assert.deepEqual(effects, [['search', group], ['forget', group, id], ['reinforce', group, id]])

  const shared = webFixture(() => null, { ...tokens, observeToken: tokens.token })
  assert.equal((await shared('/api/stats', { query: admin })).status, 200)
  assert.equal((await shared('/api/forget', { method: 'POST', query: admin, body: { group, id } })).status, 401)
})

test('semantic group routes reject malformed identifiers before accessing the store', async () => {
  const request = webFixture(() => new Proxy({} as SemanticRuntime, {
    get() { assert.fail('invalid group reached the runtime') },
  }))
  const query = { token: tokens.token }
  for (const group of ['', '..', 'one/two', 'one\\two', 'group\n', 'group\u0000', 'x'.repeat(129), ['group']]) {
    assert.equal((await request('/api/chunks', { query: { ...query, group } })).status, 400)
    assert.equal((await request('/api/playground', { query: { ...query, group, q: 'fixture' } })).status, 400)
    for (const route of ['forget', 'reinforce']) {
      assert.equal((await request('/api/' + route, { method: 'POST', query, body: { group, id: 'chunk' } })).status, 400)
    }
  }
})
