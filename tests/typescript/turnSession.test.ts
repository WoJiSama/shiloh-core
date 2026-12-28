import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createTurnSessionStore, TURN_SESSION_FIELDS, TURN_SESSION_MAX, TURN_SESSION_TTL_MS } from '../../apps/server/modules/runtime/domain/turnSession.js'
import type { TurnSession, SessionId } from '../../apps/server/modules/runtime/domain/turnSession.js'

test('a default store initializes the turn fields and returns the same session by key', () => {
  const store = createTurnSessionStore()
  const first = store.getOrCreate('s1', ['toolA'])
  assert.deepEqual(
    { tools: first.tools, groupUserMessages: first.groupUserMessages, actionOutcomes: first.actionOutcomes },
    { tools: ['toolA'], groupUserMessages: [], actionOutcomes: [] }
  )
  assert.ok(first.__createdAt !== undefined && first.__createdAt > 0)
  assert.equal(store.getOrCreate('s1', ['toolB']), first)
  assert.equal(store.get('s1'), first)
  assert.equal(store.get('missing'), undefined)
})

test('fake clock at epoch zero: TTL boundary, activity refresh and object identity', () => {
  let time = 0
  const store = createTurnSessionStore({ now: () => time, ttlMs: 10 })
  const first = store.getOrCreate('uuid', [])
  assert.equal(first.__createdAt, 0)
  assert.equal(first.__lastActiveAt, 0)
  time = 10
  assert.equal(store.sweep(), 0)
  assert.equal(store.getOrCreate('uuid', ['ignored']), first)
  assert.equal(first.__lastActiveAt, 10)
  assert.deepEqual(first.tools, [])
  time = 20
  assert.equal(store.sweep(), 0)
  time = 21
  assert.equal(store.sweep(), 1)
  assert.equal(store.stats().sessions, 0)
})

test('an explicit sweep timestamp overrides the injected clock', () => {
  const store = createTurnSessionStore({ now: () => 10, ttlMs: 10 })
  store.getOrCreate('explicit-time')
  assert.equal(store.sweep(20), 0)
  assert.equal(store.sweep(21), 1)
  assert.equal(store.stats().sessions, 0)
})

test('capacity removes least active sessions, including numeric zero keys', () => {
  let time = 0
  const store = createTurnSessionStore({ now: () => time, maxSessions: 2 })
  store.getOrCreate(0, [])
  time = 1
  store.getOrCreate('a', [])
  time = 2
  store.getOrCreate('b', [])
  assert.equal(store.sweep(), 1)
  assert.equal(store.get(0), undefined)
  time = 3
  store.getOrCreate('a', [])
  time = 4
  store.getOrCreate('c', [])
  assert.equal(store.sweep(), 1)
  assert.equal(store.get('b'), undefined)
  assert.ok(store.get('a'))
  assert.ok(store.get('c'))
  assert.equal(store.stats().sessions, 2)
})

test('shared legacy map identity, missing metadata and zero activity are preserved', () => {
  const existing: TurnSession = { tools: [], __createdAt: 100, __lastActiveAt: 0 }
  const map = new Map<SessionId, TurnSession>([['legacy', existing], ['missing', {}]])
  const store = createTurnSessionStore({ map, now: () => 11, ttlMs: 10 })
  assert.equal(store.map, map)
  assert.equal(store.get('legacy'), existing)
  assert.equal(store.sweep(), 2)
  assert.equal(map.size, 0)
})

test('refresh tools, clear and zero capacity operate on the shared map', () => {
  const store = createTurnSessionStore({ maxSessions: 0, now: () => 0 })
  const a = store.getOrCreate('a', [])
  const b = store.getOrCreate('b', [])
  const tools = ['updated']
  store.refreshTools(tools)
  assert.equal(a.tools, tools)
  assert.equal(b.tools, tools)
  store.clear('b')
  assert.equal(store.get('b'), undefined)
  store.clear('absent')
  assert.equal(store.stats().sessions, 1)
  assert.equal(store.sweep(), 1)
  assert.equal(store.stats().sessions, 0)
})

test('a completed turn does not carry its no-tool decision into another turn', () => {
  const store = createTurnSessionStore()
  const first = store.getOrCreate('first', [])
  first.toolDecision = { intent: 'chat' }
  first.executionTools = []
  store.clear('first')
  assert.equal(store.getOrCreate('second', ['searchInformationTool']).toolDecision, undefined)
  const recreated = store.getOrCreate('first', ['searchInformationTool'])
  assert.equal(recreated.toolDecision, undefined)
  assert.equal(recreated.executionTools, undefined)
})

test('default session capacity and TTL are bounded', () => {
  assert.ok(TURN_SESSION_TTL_MS > 0 && TURN_SESSION_TTL_MS <= 60 * 60 * 1000)
  assert.ok(TURN_SESSION_MAX > 0 && TURN_SESSION_MAX <= 1000)
})

test('conversation and tool session accesses match the session field registry', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const sources: string[] = []
  function collectTyped(directory: string): void {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name)
      if (item.isDirectory()) collectTyped(file)
      else if (item.name.endsWith('.ts') && !item.name.endsWith('.d.ts')) sources.push(file)
    }
  }
  for (const group of ['apps/server/modules', 'packages/plugin-sdk/modules', 'packages/core/control-plane',
    'packages/core/butler', 'packages/core/contracts/modules', 'packages/core/kernel/modules',
    ...fs.readdirSync(path.join(root, 'plugins')).map(name => 'plugins/' + name + '/modules')]) {
    for (const mod of ['conversation', 'tools']) {
      const directory = path.join(root, group, mod)
      if (fs.existsSync(directory)) collectTyped(directory)
    }
  }

  assert.equal(new Set(TURN_SESSION_FIELDS.map(field => field.name)).size, TURN_SESSION_FIELDS.length)
  const registered = new Set<string>(TURN_SESSION_FIELDS.map(field => field.name))
  const accessed = new Set<string>()
  for (const file of sources) {
    const source = fs.readFileSync(file, 'utf8')
    // The MCP adapter owns a separate client session lifecycle.
    if (path.basename(file) === 'agentMcpTools.ts') {
      assert.match(source, /interface Session\b/u)
      assert.doesNotMatch(source, /\b(?:TurnSession|createTurnSessionStore|TURN_SESSION_FIELDS)\b/u)
      continue
    }
    for (const [, field] of source.matchAll(/\bsession\??\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      assert.ok(field)
      accessed.add(field)
    }
  }
  const metadata = new Set(['__createdAt', '__lastActiveAt'])
  const unregistered = [...accessed].filter(field => !registered.has(field) && !metadata.has(field)).sort()
  assert.deepEqual(unregistered, [], `Register these accessed fields in TURN_SESSION_FIELDS: ${unregistered.join(', ')}`)
  const unused = TURN_SESSION_FIELDS.filter(field => !accessed.has(field.name)).map(field => field.name)
  assert.deepEqual(unused, [], `Check these unused entries in TURN_SESSION_FIELDS: ${unused.join(', ')}`)
})
