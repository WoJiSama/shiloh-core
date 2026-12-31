import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { ref, shallowRef } from 'vue'
import { afterEach, expect, test, vi } from 'vitest'
import CommitmentPanel from './CommitmentPanel.vue'
import {
  mutateCommitment,
  resolveEvidenceSha256,
  sha256HexFallback,
  useOwnerCommitments,
  type CommitmentItem,
} from './commitmentApi'

vi.mock('./commitmentApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./commitmentApi')>()
  return {
    ...actual,
    mutateCommitment: vi.fn(),
    useOwnerCommitments: vi.fn(),
  }
})
enableAutoUnmount(afterEach)
afterEach(() => vi.restoreAllMocks())

const pending: CommitmentItem = {
  id: 'reminder', title: '<b>Reminder</b>', status: 'pending', version: 2,
  scheduleAt: 100, occurrenceAt: 50, recurring: true, attempts: 1, maxAttempts: 3, updatedAt: 50,
  allowedActions: ['cancel'],
}

function mountPanel(items: CommitmentItem[]) {
  vi.mocked(useOwnerCommitments).mockReturnValue({
    data: shallowRef({ commitments: items }), error: shallowRef(), loading: ref(false), refresh: vi.fn(),
  })
  vi.mocked(mutateCommitment).mockResolvedValue(items[0] ?? pending)
  return mount(CommitmentPanel)
}

test('shows pending and schedule details and sends only the action allowed by the service', async () => {
  const view = mountPanel([pending])
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  const row = view.find('.commitment-row')
  expect(row.text()).toContain('<b>Reminder</b>')
  expect(row.find('b').exists()).toBe(false)
  expect(row.findAll('button')).toHaveLength(1)
  await row.get('button').trigger('click')
  await flushPromises()
  expect(mutateCommitment).toHaveBeenCalledWith(pending, { type: 'cancel' })
  expect(view.text()).toContain('已取消该承诺。')
})

test('unknown outcomes accept pasted 64-hex digests directly', async () => {
  const unknown = { ...pending, status: 'unknown', allowedActions: ['reconcile'] } satisfies CommitmentItem
  const view = mountPanel([unknown])
  const row = view.find('.commitment-row')
  expect(row.findAll('button')).toHaveLength(1)
  await row.get('button').trigger('click')
  await view.get('dialog input').setValue('A'.repeat(64))
  await view.get('dialog select').setValue('failed')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(mutateCommitment).toHaveBeenCalledWith(unknown, { type: 'reconcile', outcome: 'failed', evidenceSha256: 'a'.repeat(64) })
})

test('unknown outcomes auto-hash plain verification notes and reject empty input', async () => {
  const unknown = { ...pending, status: 'unknown', allowedActions: ['reconcile'] } satisfies CommitmentItem
  const view = mountPanel([unknown])
  await view.find('.commitment-row button').trigger('click')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(mutateCommitment).not.toHaveBeenCalled()
  expect(view.get('dialog [role="alert"]').text()).toContain('请填写核实说明')

  const note = '已在 QQ 确认送达'
  const expected = await resolveEvidenceSha256(note)
  expect(expected).toMatch(/^[a-f0-9]{64}$/)
  await view.get('dialog input').setValue(note)
  await view.get('form').trigger('submit')
  await vi.waitFor(() => {
    expect(mutateCommitment).toHaveBeenCalledWith(unknown, { type: 'reconcile', outcome: 'completed', evidenceSha256: expected })
  })
})

test('resolveEvidenceSha256 falls back cleanly when crypto.subtle is unavailable', async () => {
  const originalCrypto = globalThis.crypto
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined })
  try {
    expect(await resolveEvidenceSha256('hello')).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  } finally {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: originalCrypto })
  }
})

test('pure-JS SHA-256 fallback matches FIPS 180-4 test vector', () => {
  const encoded = new TextEncoder().encode('hello')
  expect(sha256HexFallback(encoded)).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  const empty = new TextEncoder().encode('')
  expect(sha256HexFallback(empty)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
})

test('supports search, status filtering, and pagination', async () => {
  const items: CommitmentItem[] = Array.from({ length: 12 }, (_, index) => ({
    ...pending,
    id: `item-${index}`,
    title: index === 11 ? 'Special Failed Item' : `Reminder ${index}`,
    status: index === 11 ? 'failed' : index === 10 ? 'unknown' : 'pending',
  }))
  const view = mountPanel(items)
  expect(view.findAll('.commitment-row')).toHaveLength(10)
  expect(view.find('.commitment-pagination').exists()).toBe(true)

  await view.get('.commitment-status-select').setValue('failed')
  expect(view.findAll('.commitment-row')).toHaveLength(1)
  expect(view.text()).toContain('Special Failed Item')

  await view.get('.commitment-status-select').setValue('all')
  await view.get('.commitment-search').setValue('Reminder 1')
  expect(view.findAll('.commitment-row')).toHaveLength(2)
})
