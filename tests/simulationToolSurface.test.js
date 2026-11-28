import assert from 'node:assert/strict'
import test from 'node:test'
import { selectDirectedToolSurface } from '../dist/backend/modules/simulation/domain/simulationToolSurface.js'

const available = new Set(['memberInfoTool', 'simGetGroupMembers', 'simGetRecentMessages', 'simGetMessageDetail', 'changeCardTool', 'jinyanTool'])
const surface = text => selectDirectedToolSurface({ kind: 'text', text, atOther: false }, available)

test('a group management request keeps the full tool surface whatever wording it uses', () => {
  // "群名片" is also a member lookup keyword; a request to change it must not narrow the surface.
  for (const text of ['把我的群名片改成 新的群名片', '把 member-one 的群名片改成 新名字', '清空我的群名片', '帮我改一下名片',
    '禁言 member-one 300秒', '解除禁言 member-one', '开启全体禁言']) assert.equal(surface(text), undefined, text)
})

test('a member lookup still narrows the surface to reads', () => {
  assert.deepEqual(surface('member-one 是谁'), { mode: 'lookup', reads: new Set(['memberInfoTool', 'simGetGroupMembers', 'simGetRecentMessages', 'simGetMessageDetail']) })
  assert.deepEqual(surface('看看他的名片'), { mode: 'lookup', reads: new Set(['memberInfoTool', 'simGetGroupMembers', 'simGetRecentMessages', 'simGetMessageDetail']) })
})
