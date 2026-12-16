import assert from 'node:assert/strict'
import test from 'node:test'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { createLinuxSystemdAgentDiceScriptRunner } = await load('modules/dice/infrastructure/agentDiceScriptProcess.js')

test('Linux systemd runner refuses Darwin and never promotes its diagnostic into verified metadata', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
    assert.throws(() => createLinuxSystemdAgentDiceScriptRunner(), /骰子脚本隔离环境不可用/u)
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})
