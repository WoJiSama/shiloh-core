import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import ShilohInnerLifeCard from '../components/ShilohInnerLifeCard.vue'
import { fetchInnerLife, type InnerLifeState } from './jarvisInnerLifeApi'

const statePath = '/api/jarvis/inner-life'
const wakeAt = Date.UTC(2026, 11, 24, 10)
const state: InnerLifeState = {
  currentActivity: '整理近期想法',
  currentThought: '<b>等会儿再看看</b>',
  energy: 72,
  mood: { axes: { joy: 8, anger: 1, sorrow: 2, fear: 1 }, updatedAt: wakeAt - 500 },
  recentSlices: [
    { at: wakeAt - 1000, text: '早先的切片' },
    { at: wakeAt - 500, text: '刚记下的一件事' }
  ],
  nextWakeAt: wakeAt,
  lastWakeAt: null,
  updatedAt: wakeAt - 500
}

enableAutoUnmount(afterEach)
afterEach(() => vi.unstubAllGlobals())

it('shows owner state as text and updates the card after a single manual wake', async () => {
  let finishWake!: (response: Response) => void
  const fetchImpl = vi.fn<typeof fetch>(async (path) => {
    if (path === statePath) return Response.json({ state })
    if (path === statePath + '/tick')
      return new Promise((resolve) => {
        finishWake = resolve
      })
    throw new Error(`Unexpected request ${path}`)
  })
  vi.stubGlobal('fetch', fetchImpl)
  const card = mount(ShilohInnerLifeCard)
  await flushPromises()

  expect(fetchImpl).toHaveBeenCalledWith(
    statePath,
    expect.objectContaining({ method: 'GET', cache: 'no-store' })
  )
  expect(card.get('h2').text()).toBe('内在生活')
  expect(card.text()).toContain(state.currentActivity)
  expect(card.text()).toContain(state.currentThought)
  expect(card.find('b').exists()).toBe(false)
  expect(card.get('progress').attributes('value')).toBe('72')
  expect(card.get('.inner-life-mood').text()).toContain('喜 8')
  expect(card.findAll('.inner-life-slices li p').map((slice) => slice.text())).toEqual([
    '刚记下的一件事',
    '早先的切片'
  ])
  expect(card.get('.inner-life-wake time').attributes('datetime')).toBe(
    new Date(wakeAt).toISOString()
  )

  const wake = card.findAll('button').find((button) => button.text() === '立即唤醒')!
  await wake.trigger('click')
  await wake.trigger('click')
  expect(fetchImpl.mock.calls.filter(([path]) => path === statePath + '/tick')).toHaveLength(1)
  expect(fetchImpl).toHaveBeenCalledWith(
    statePath + '/tick',
    expect.objectContaining({ method: 'POST' })
  )
  finishWake(Response.json({ state: { ...state, currentActivity: '中途休息', nextWakeAt: null } }))
  await flushPromises()
  expect(card.text()).toContain('中途休息')
  expect(card.get('.inner-life-wake').text()).toContain('暂未安排')
})

it('allows the first wake with no prior state and retains the empty view on failure', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (path) =>
    path === statePath
      ? Response.json({ state: null })
      : Response.json({ error: 'unavailable' }, { status: 503 })
  )
  vi.stubGlobal('fetch', fetchImpl)
  const card = mount(ShilohInnerLifeCard)
  await flushPromises()
  expect(card.text()).toContain('暂无内在生活记录')
  await card
    .findAll('button')
    .find((button) => button.text() === '立即唤醒')!
    .trigger('click')
  await flushPromises()
  expect(card.text()).toContain('无法完成本次唤醒')
  expect(card.text()).toContain('暂无内在生活记录')
})

it('rejects malformed state before the card formats timestamps', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ state: { ...state, nextWakeAt: 'soon' } }))
  )
  await expect(fetchInnerLife()).rejects.toThrow('内在生活状态响应格式无效')
})
