import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { jargonPattern } from '../scripts/check-jargon.mjs'

const forbidden = new RegExp(jargonPattern, 'iu')
const root = fileURLToPath(new URL('../', import.meta.url))

test('public copy rejects risk enums and engineering codes at underscore boundaries', () => {
  for (const label of [
    'core-extensions.L0_READ', 'L1_SAFE_WRITE', 'L2_CONFIRM_REQUIRED',
    'third-party_L2_CONFIRM_REQUIRED', 'partnerL1_SAFE_WRITE', 'mcp-bridge.l1_safe_write',
    'D1_foo', 'E25_bar', 'R5_ext', 'code_E32', 'E33', 'E325', 'P2-D8', 'P2-E1',
    '（L2）', '需要L1确认', 'Phase9', 'Phase 5b', 'Phase_7_features',
    'Verify-Repair', 'verify repair', 'ReviewAnchor', 'WorkDispatcher', '自动自愈', '短板桶',
  ]) assert.match(label, forbidden, label)

  for (const [prefix, first, last] of [['L', 0, 2], ['D', 1, 22], ['E', 1, 32], ['R', 0, 9]]) {
    for (let i = first; i <= last; i++) {
      for (const text of [prefix + i, 'prefix_' + prefix + i + '_suffix']) assert.match(text, forbidden, text)
    }
  }
})

test('public copy accepts ordinary words, longer identifiers and numbers outside the reserved ranges', () => {
  for (const label of [
    'Read-only', 'Limited write', 'Needs confirmation', 'MCP connector', '仅读取', '受限修改', '需要确认',
    'Pick a phase', 'This is a multiphase update', 'Verify repairs', 'Review anchors',
    'workdispatcherTools', 'model2_version', 'user5_preferences', 'page25', 'Build1', 'D1st', 'L2cache',
    'L3', 'L10', 'D0', 'D23', 'D123', 'E0', 'E33rd', 'sectionE325', 'R10', 'R501', 'phase2beta',
  ]) assert.doesNotMatch(label, forbidden, label)
})

test('the static copy gate rejects rendered TS, Vue, message and tray literals', t => {
  const folder = mkdtempSync(join(root, '.build-jargon-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  mkdirSync(join(folder, 'messages'))
  const fixtures = {
    'notice.ts': "notify('L1_SAFE_WRITE')",
    'messages/plugins.ts': "export const enUS = { title: 'core-extensions.L0_READ' }",
    'inventory.vue': '<template><span aria-label="D1_foo">{{ format("E25_bar") }}</span></template>',
    'tray.rs': 'tray.tooltip("R5_ext");',
  }
  for (const [name, value] of Object.entries(fixtures)) writeFileSync(join(folder, name), value)
  const result = spawnSync(process.execPath, ['scripts/check-jargon.mjs',
    ...Object.keys(fixtures).map(name => relative(root, join(folder, name)))], { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr)
  for (const token of ['L1_SAFE_WRITE', 'core-extensions.L0_READ', 'D1_foo', 'E25_bar', 'R5_ext']) {
    assert.ok(result.stderr.includes(token), result.stderr)
  }
})
