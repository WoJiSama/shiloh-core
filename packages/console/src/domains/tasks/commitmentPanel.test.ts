import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { ref, shallowRef } from 'vue'
import { afterEach, expect, test, vi } from 'vitest'
import CommitmentPanel from './CommitmentPanel.vue'
import { mutateCommitment, useOwnerCommitments, type CommitmentItem } from './commitmentApi'

vi.mock('./commitmentApi', () => ({
  mutateCommitment: vi.fn(),
  useOwnerCommitments: vi.fn(),
}))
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
  const row = view.findAll('.domain-split')[1]!
  expect(row.text()).toContain('<b>Reminder</b>')
  expect(row.find('b').exists()).toBe(false)
  expect(row.findAll('button')).toHaveLength(1)
  await row.get('button').trigger('click')
  await flushPromises()
  expect(mutateCommitment).toHaveBeenCalledWith(pending, { type: 'cancel' })
})

test('unknown outcomes offer evidence-based reconciliation without retry', async () => {
  const unknown = { ...pending, status: 'unknown', allowedActions: ['reconcile'] } satisfies CommitmentItem
  const view = mountPanel([unknown])
  const row = view.findAll('.domain-split')[1]!
  expect(row.findAll('button')).toHaveLength(1)
  await row.get('button').trigger('click')
  await view.get('input').setValue('a'.repeat(64))
  await view.get('select').setValue('failed')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(mutateCommitment).toHaveBeenCalledWith(unknown, { type: 'reconcile', outcome: 'failed', evidenceSha256: 'a'.repeat(64) })
})
