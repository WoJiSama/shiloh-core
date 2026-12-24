import assert from 'node:assert/strict'
import test from 'node:test'
import { importBilibiliHost } from './helpers/bilibiliQualitySource.mjs'
const { groupTextInteractionToolNames, groupTextScopedToolNames } = await importBilibiliHost('modules/conversation/infrastructure/groupTextTools.js')
test('recall joins the text interaction surface', () => {
  assert.deepEqual(groupTextInteractionToolNames, ['pokeTool', 'likeTool', 'reactionTool', 'recallTool', 'jinyanTool', 'changeCardTool'])
  assert.equal(groupTextScopedToolNames.includes('recallTool'), true)
})

test('group management joins group text tools', () => {
  for (const name of ['jinyanTool', 'changeCardTool']) {
    assert.equal(groupTextScopedToolNames.includes(name), true)
  }
})
