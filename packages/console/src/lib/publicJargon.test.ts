import { expect, it } from 'vitest'
import { hasInternalJargon, humanizePublicText } from './publicJargon'

it('detects internal jargon and risk codes while keeping ordinary text untouched', () => {
  expect(hasInternalJargon('core.L0_READ')).toBe(true)
  expect(hasInternalJargon('Verify-Repair pipeline')).toBe(true)
  expect(hasInternalJargon('自动自愈')).toBe(true)
  expect(hasInternalJargon('仅读取')).toBe(false)
  expect(hasInternalJargon('Pick a phase')).toBe(false)
})

it('humanizes known internal codes into plain display text', () => {
  expect(humanizePublicText('L0_READ')).toBe('仅读取')
  expect(humanizePublicText('L1_SAFE_WRITE')).toBe('受限修改')
  expect(humanizePublicText('L2_CONFIRM_REQUIRED')).toBe('需要确认')
  expect(humanizePublicText('Verify-Repair')).toBe('校验与修正')
  expect(humanizePublicText('ReviewAnchor / WorkDispatcher')).toBe('审阅锚点 / 任务调度器')
  expect(humanizePublicText('自动自愈与短板桶')).toBe('自动修复与待改进项')
  expect(humanizePublicText('自愈能力')).toBe('自动修复能力')
  expect(humanizePublicText('普通文本')).toBe('普通文本')
})
