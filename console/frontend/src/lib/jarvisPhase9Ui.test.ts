import { enableAutoUnmount, flushPromises, mount, type DOMWrapper } from '@vue/test-utils'
import { NAutoComplete, NInputNumber, NSelect } from 'naive-ui'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import ShilohDevicePanel from '../components/ShilohDevicePanel.vue'
import ShilohGoalTrackerPanel from '../components/ShilohGoalTrackerPanel.vue'
import ShilohGroupGovernancePanel from '../components/ShilohGroupGovernancePanel.vue'
import ShilohJournalPanel from '../components/ShilohJournalPanel.vue'
import ShilohOpenLoopsPanel from '../components/ShilohOpenLoopsPanel.vue'
import ShilohReflectionPanel from '../components/ShilohReflectionPanel.vue'
import ShilohTurnTracesPanel from '../components/ShilohTurnTracesPanel.vue'
import ShilohVibeSamplesPanel from '../components/ShilohVibeSamplesPanel.vue'
import ShilohChannelsPage from '../pages/ShilohChannelsPage.vue'
import ShilohMemoryPage from '../pages/ShilohMemoryPage.vue'
import ShilohPersonasPage from '../pages/ShilohPersonasPage.vue'
import WorkspaceOverview from '../pages/WorkspaceOverview.vue'
import { ApiError } from './api'
import type { JarvisSettingsSnapshot } from './jarvisPhase5Api'
import {
  createJarvisGoal,
  fetchJarvisGoals,
  fetchJarvisGovernanceStatus,
  fetchJarvisReflections,
  fetchJarvisVibeSamples,
  resolveJarvisReflectionSuggestion,
  runJarvisGoal,
  runJarvisReflection,
  setJarvisGoalStatus,
  type ButlerReflectionReport,
  type GroupGovernanceAuditEvent,
  type GroupGovernanceRule,
  type ShilohJournalEntry,
  type TrackedGoalDto
} from './jarvisPhase9Api'
import { workspace } from './workspace'
import { parseWorkspace } from './workspaceModel'

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.removeItem('shiloh-console-token')
  workspace.reset()
})

const goal = {
  id: 'goal/一 #',
  title: '追踪新版钉盘',
  objective: '关注新版钉盘的公开发布信息',
  intervalHours: 6,
  status: 'active',
  notifyOnChange: false,
  runCount: 0,
  nextRunAt: 1000,
  createdAt: 800,
  updatedAt: 800
} satisfies TrackedGoalDto
const finding = { ranAt: 1000, changed: true, summary: '找到发布计划' }
const report = {
  id: 'report/一 #',
  kind: 'manual',
  generatedAt: 2000,
  delivered: false,
  suppressedByQuietHours: false,
  summary: '记忆与执行情况\n<img src="/sample.png"><strong>原样显示</strong>',
  memoryHealth: {
    totalActive: 11,
    ownerActive: 8,
    publicActive: 3,
    missingEmbeddingCount: 5,
    duplicateCandidatePairs: 2,
    staleLowConfidenceCount: 1
  },
  executionHealth: {
    windowDays: 7,
    completedCommitments: 6,
    failedCommitments: 2,
    unknownCommitments: 1,
    pendingApprovals: 0,
    recentTasksCompleted: 4,
    recentTasksFailed: 1
  },
  suggestions: [
    {
      id: 'merge/二 ?',
      kind: 'merge_duplicate',
      title: '合并相似偏好',
      detail: '<strong>保留最近确认的偏好</strong>',
      status: 'pending'
    },
    {
      id: 'tip',
      kind: 'workflow_tip',
      title: '汇总跨设备失败',
      detail: '每周检查待核实的执行记录',
      status: 'pending'
    }
  ]
} satisfies ButlerReflectionReport
const rule = {
  groupId: '33001111',
  enabled: true,
  dryRun: true,
  joinVerificationEnabled: true,
  joinTimeoutSeconds: 180,
  burstEnabled: true,
  burstMaxMessages: 6,
  burstWindowSeconds: 10,
  adGuardEnabled: true,
  adKeywords: ['带,逗号的关键词'],
  actionMode: 'warn',
  muteDurationSeconds: 600
} satisfies GroupGovernanceRule
const baseSettings = {
  quietHours: { enabled: true, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 },
  voice: { enabled: false, wakeWords: ['希洛'], requireWakeWord: true, bargeInEnabled: true },
  zones: [],
  pushChannels: [],
  personaExtensions: { mood: true, rhythm: true, lifeInterests: false },
  qqOwnerMemorySync: false
} satisfies Omit<JarvisSettingsSnapshot, 'schema' | 'version' | 'updatedAt'>
const phase9Settings = {
  goalTracking: {
    enabled: true,
    maxRunsPerDay: 8,
    defaultIntervalHours: 24,
    respectQuietHours: false,
    notifyOnFindings: true
  },
  weeklyReflection: {
    enabled: true,
    dayOfWeek: 6,
    hour: 9,
    respectQuietHours: true,
    deliverReport: false
  },
  groupGovernance: { enabled: true, rules: [rule] }
} satisfies Partial<JarvisSettingsSnapshot>

const goalPath = '/api/jarvis/goals/goal%2F%E4%B8%80%20%23'
const reportPath = '/api/jarvis/reflections/report%2F%E4%B8%80%20%23'
const governancePath = '/api/jarvis/governance/status'
const settingsPath = '/api/jarvis/settings'

function mockFetch(handler: (path: string, init?: RequestInit) => Response) {
  const fetchImpl = vi.fn<typeof fetch>(async (path, init) => handler(String(path), init))
  vi.stubGlobal('fetch', fetchImpl)
  return fetchImpl
}

function replySettings(
  settings: Omit<JarvisSettingsSnapshot, 'schema' | 'version' | 'updatedAt'> = baseSettings,
  version = 3
) {
  return Response.json({ settings: { ...settings, schema: 1, version, updatedAt: 800 } })
}

function button(wrapper: Pick<DOMWrapper<Element>, 'findAll'>, label: string) {
  const match = wrapper.findAll('button').find((entry) => entry.text() === label)
  if (!match) throw new Error('Missing button ' + label)
  return match
}

describe('Phase 9 API', () => {
  it('sends GET requests with signals, a console token and the requested report limit', async () => {
    localStorage.setItem('shiloh-console-token', 'phase9-token')
    vi.resetModules()
    const client = await import('./jarvisPhase9Api')
    const lists: Record<string, object> = {
      '/api/jarvis/goals': { goals: [goal], runsToday: 1, maxRunsPerDay: 4 },
      '/api/jarvis/reflections?limit=12': { reports: [report] },
      '/api/jarvis/reflections': { reports: [report] },
      [governancePath]: { available: true, enabled: false, groups: [], events: [] }
    }
    const fetchImpl = mockFetch((path) => {
      expect(lists[path]).toBeDefined()
      return Response.json(lists[path])
    })
    const { signal } = new AbortController()
    await expect(client.fetchJarvisGoals({ signal })).resolves.toEqual(lists['/api/jarvis/goals'])
    await expect(client.fetchJarvisReflections(12, { signal })).resolves.toEqual(
      lists['/api/jarvis/reflections?limit=12']
    )
    await expect(client.fetchJarvisReflections()).resolves.toEqual(lists['/api/jarvis/reflections'])
    await expect(client.fetchJarvisGovernanceStatus({ signal })).resolves.toEqual(
      lists[governancePath]
    )

    expect(fetchImpl.mock.calls.map(([path]) => path)).toEqual(Object.keys(lists))
    for (const [path, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error'
      })
      expect(init?.signal).toBe(path === '/api/jarvis/reflections' ? undefined : signal)
      expect(new Headers(init?.headers).get('x-console-token')).toBe('phase9-token')
    }
  })

  it('sends the mutation payloads as JSON and encodes both report and suggestion IDs', async () => {
    const replies = [
      { ok: true, goal },
      { ok: true, goal, finding },
      { ok: true, goal, finding },
      { ok: true, goal: { ...goal, status: 'paused' } },
      { ok: true, report },
      { ok: true, report },
      { ok: true, report }
    ]
    const fetchImpl = mockFetch(() => Response.json(replies.shift()))
    const input = {
      title: goal.title,
      objective: goal.objective,
      intervalHours: 6,
      notifyOnChange: false
    }
    await expect(createJarvisGoal(input)).resolves.toEqual({ ok: true, goal })
    await expect(runJarvisGoal(goal.id)).resolves.toEqual({ ok: true, goal, finding })
    await expect(runJarvisGoal(goal.id, false)).resolves.toEqual({ ok: true, goal, finding })
    await expect(setJarvisGoalStatus(goal.id, 'paused')).resolves.toMatchObject({
      goal: { status: 'paused' }
    })
    await expect(
      runJarvisReflection({ kind: 'manual', force: true, deliver: false })
    ).resolves.toEqual({ ok: true, report })
    await expect(runJarvisReflection()).resolves.toEqual({ ok: true, report })
    await expect(
      resolveJarvisReflectionSuggestion(report.id, report.suggestions[0].id, 'apply')
    ).resolves.toEqual({ ok: true, report })

    expect(
      fetchImpl.mock.calls.map(([path, init]) => [path, JSON.parse(String(init?.body))])
    ).toEqual([
      ['/api/jarvis/goals', input],
      [goalPath + '/run', { force: true }],
      [goalPath + '/run', { force: false }],
      [goalPath + '/status', { status: 'paused' }],
      ['/api/jarvis/reflections/run', { kind: 'manual', force: true, deliver: false }],
      ['/api/jarvis/reflections/run', {}],
      [reportPath + '/suggestions/merge%2F%E4%BA%8C%20%3F', { action: 'apply' }]
    ])
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error'
      })
      expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    }
  })

  it('retains API errors and falls back to the HTTP status for non-JSON failures', async () => {
    const details = { code: 'conflict', error: '状态已更新' }
    mockFetch((path) =>
      path === governancePath
        ? new Response('unavailable', { status: 503 })
        : Response.json(details, { status: 409 })
    )
    const error = await fetchJarvisGoals().catch((cause) => cause)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 409, message: details.error, details })
    await expect(fetchJarvisGovernanceStatus()).rejects.toMatchObject({
      status: 503,
      message: '请求失败 (503)',
      details: {}
    })
  })
})

it('creates, runs, pauses, resumes and confirms cancellation of a tracked goal', async () => {
  let goals: TrackedGoalDto[] = []
  let runsToday = 1
  const fetchImpl = mockFetch((path, init) => {
    if (path === settingsPath) return replySettings()
    if (path === '/api/jarvis/goals' && init?.method === 'GET') {
      return Response.json({ goals, runsToday, maxRunsPerDay: 4 })
    }
    if (path === '/api/jarvis/goals' && init?.method === 'POST') {
      goals = [goal]
      return Response.json({ ok: true, goal })
    }
    if (path === goalPath + '/run') {
      const updated = { ...goals[0]!, lastFinding: finding, runCount: 1 }
      goals = [updated]
      runsToday++
      return Response.json({ ok: true, goal: updated, finding })
    }
    if (path === goalPath + '/status') {
      const { status } = JSON.parse(String(init?.body))
      const updated = { ...goals[0]!, status }
      goals = [updated]
      return Response.json({ ok: true, goal: updated })
    }
    throw new Error(`Unexpected goal request ${path}`)
  })

  const wrapper = mount(ShilohGoalTrackerPanel)
  await flushPromises()
  expect(wrapper.get('.goal-counters').text()).toContain('1 / 4')
  expect(wrapper.text()).toContain('暂无追踪目标')
  expect(button(wrapper, '创建目标').attributes('disabled')).toBeDefined()
  await wrapper.get('input[aria-label="目标标题"]').setValue(` ${goal.title} `)
  await wrapper.get('textarea[aria-label="追踪说明"]').setValue(goal.objective)
  const interval = wrapper.get('input[aria-label="巡检间隔（小时）"]')
  await interval.setValue('6')
  await interval.trigger('blur')
  await wrapper.get('[role="switch"][aria-label="有变化时通知"]').trigger('click')
  await wrapper.get('form.goal-form').trigger('submit')
  await flushPromises()

  expect(fetchImpl).toHaveBeenCalledWith(
    '/api/jarvis/goals',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        title: goal.title,
        objective: goal.objective,
        intervalHours: 6,
        notifyOnChange: false
      })
    })
  )
  expect(wrapper.get('input[aria-label="目标标题"]').element).toHaveProperty('value', '')
  const card = wrapper.get('.goal-card')
  expect(card.text()).toContain(goal.objective)
  expect(card.text()).toContain('追踪中')

  await button(card, '立即巡检').trigger('click')
  await flushPromises()
  expect(card.text()).toContain('已巡检 1 次 · 每 6 小时')
  expect(card.text()).toContain('有新进展')
  expect(card.text()).toContain(finding.summary)
  expect(card.get('time').attributes('datetime')).toBe(new Date(finding.ranAt).toISOString())
  expect(wrapper.get('.goal-counters').text()).toContain('2 / 4')

  await button(card, '暂停').trigger('click')
  await flushPromises()
  expect(card.text()).toContain('已暂停')
  expect(wrapper.get('.goal-counters').text()).toContain('追踪中 0')
  await button(card, '恢复').trigger('click')
  await flushPromises()
  expect(card.text()).toContain('追踪中')
  await button(card, '取消').trigger('click')
  expect(card.text()).toContain('确认取消此目标？')
  expect(goals[0]?.status).toBe('active')
  await button(card, '保留目标').trigger('click')
  await button(card, '取消').trigger('click')
  await button(card, '确认取消').trigger('click')
  await flushPromises()
  expect(card.text()).toContain('已取消')
  expect(card.findAll('button')).toHaveLength(0)
  expect(
    fetchImpl.mock.calls
      .filter(([path]) => path === goalPath + '/status')
      .map(([, init]) => JSON.parse(String(init?.body)))
  ).toEqual([{ status: 'paused' }, { status: 'active' }, { status: 'cancelled' }])
})

it('generates and switches reports, renders text literally, and resolves pending suggestions', async () => {
  const weeklyReport = {
    ...report,
    id: 'weekly',
    kind: 'weekly',
    generatedAt: 1500,
    summary: '上周的记录',
    suggestions: []
  } satisfies ButlerReflectionReport
  let currentReport: ButlerReflectionReport = report
  const fetchImpl = mockFetch((path, init) => {
    if (path === settingsPath) return replySettings()
    if (path === '/api/jarvis/reflections?limit=12')
      return Response.json({ reports: [weeklyReport] })
    if (path === '/api/jarvis/reflections/run') return Response.json({ ok: true, report })
    const suggestionPrefix = reportPath + '/suggestions/'
    if (path.startsWith(suggestionPrefix)) {
      const suggestionId = decodeURIComponent(path.slice(suggestionPrefix.length))
      const { action } = JSON.parse(String(init?.body))
      currentReport = {
        ...currentReport,
        suggestions: currentReport.suggestions.map((item) =>
          item.id === suggestionId
            ? { ...item, status: action === 'apply' ? 'applied' : 'dismissed' }
            : item
        )
      }
      return Response.json({ ok: true, report: currentReport })
    }
    throw new Error(`Unexpected reflection request ${path}`)
  })
  const wrapper = mount(ShilohReflectionPanel)
  await flushPromises()
  expect(wrapper.get('.reflection-summary').text()).toBe(weeklyReport.summary)
  expect(wrapper.find('[aria-label="选择自省报告"]').exists()).toBe(false)
  await button(wrapper, '立即生成自省报告').trigger('click')
  await flushPromises()

  expect(fetchImpl).toHaveBeenCalledWith(
    '/api/jarvis/reflections/run',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ kind: 'manual', deliver: false, force: true })
    })
  )
  const picker = wrapper.getComponent(NSelect)
  expect(picker.props('value')).toBe(report.id)
  expect(picker.props('options')).toHaveLength(2)
  picker.vm.$emit('update:value', weeklyReport.id)
  await nextTick()
  expect(wrapper.get('.reflection-summary').text()).toBe(weeklyReport.summary)
  picker.vm.$emit('update:value', report.id)
  await nextTick()

  const summary = wrapper.get('.reflection-summary')
  expect(summary.text()).toBe(report.summary)
  expect(summary.find('img, strong').exists()).toBe(false)
  const metrics = wrapper.get('.reflection-metrics')
  expect(metrics.findAll('dt')).toHaveLength(4)
  expect(metrics.text()).toContain('私域 8 · 公开 3')
  expect(metrics.text()).toContain('跨设备任务 4 / 1')
  const [merge, tip] = wrapper.findAll('.reflection-suggestion')
  expect(merge!.text()).toContain('合并重复')
  expect(merge!.text()).toContain('待审阅')
  expect(merge!.get('.reflection-suggestion-detail').text()).toBe(report.suggestions[0].detail)
  expect(merge!.get('.reflection-suggestion-detail').find('strong').exists()).toBe(false)
  await button(merge!, '采纳建议').trigger('click')
  await flushPromises()
  expect(merge!.text()).toContain('已采纳')
  expect(merge!.findAll('button')).toHaveLength(0)
  await button(tip!, '忽略').trigger('click')
  await flushPromises()
  expect(tip!.text()).toContain('已忽略')
  expect(tip!.findAll('button')).toHaveLength(0)
  expect(merge!.text()).toContain('已采纳')
  expect(fetchImpl).toHaveBeenCalledWith(
    reportPath + '/suggestions/merge%2F%E4%BA%8C%20%3F',
    expect.objectContaining({ method: 'POST', body: '{"action":"apply"}' })
  )
  expect(fetchImpl).toHaveBeenCalledWith(
    reportPath + '/suggestions/tip',
    expect.objectContaining({ method: 'POST', body: '{"action":"dismiss"}' })
  )
})

it('renders live governance and the newest 20 audit entries, then refreshes after saving rules', async () => {
  const account = { platform: 'qq', namespace: 'global', id: '1' }
  workspace.data.value = parseWorkspace({
    mode: 'standalone',
    version: 1,
    observedAt: 10,
    revision: 'r1',
    agents: [
      {
        id: 'owner',
        name: '希洛',
        personaId: 'default',
        personaName: '默认',
        conversations: [
          {
            scopeKey: JSON.stringify([
              'owner',
              account.platform,
              account.namespace,
              account.id,
              'group',
              rule.groupId
            ]),
            bindingToken: 'group-token',
            name: '晚间读书',
            binding: {
              source: 'configured',
              id: 'group-binding',
              revision: 'r1',
              agentId: 'owner',
              personaId: 'default',
              connectionId: 'qq',
              target: { kind: 'group', id: rule.groupId, account }
            }
          }
        ]
      }
    ],
    connections: [
      { id: 'qq', account, state: 'connected', conversationCount: 1, capabilities: [] }
    ],
    capabilities: [],
    cognition: { status: 'planned' },
    configState: {
      processEpoch: 'p1',
      loadedRevision: 'r1',
      storedRevision: 'r1',
      requiresRestart: false,
      phase: 'active'
    }
  })
  const events: GroupGovernanceAuditEvent[] = Array.from({ length: 22 }, (_, index) => ({
    id: `event-${index}`,
    groupId: rule.groupId,
    userId: `user-${index}`,
    trigger: index === 21 ? 'ad_guard' : 'burst_flood',
    outcome: index === 21 ? 'dry_run' : 'warned',
    detail: index === 21 ? '<strong>仅记录匹配结果</strong>' : `处置记录 ${index}`,
    dryRun: index === 21,
    occurredAt: 1000 + index * 1000
  }))
  let settings: Omit<JarvisSettingsSnapshot, 'schema' | 'version' | 'updatedAt'> = {
    ...baseSettings,
    ...phase9Settings,
    groupGovernance: { enabled: false, rules: [] }
  }
  const fetchImpl = mockFetch((path, init) => {
    if (path === settingsPath && init?.method === 'PUT') {
      const update = JSON.parse(String(init.body))
      expect(update.expectedVersion).toBe(3)
      settings = update.settings
      return replySettings(settings, 4)
    }
    if (path === settingsPath) return replySettings(settings)
    if (path === governancePath) {
      return Response.json({
        available: true,
        enabled: settings.groupGovernance?.enabled,
        groups: settings.groupGovernance?.rules.map((item) => ({
          ...item,
          pendingVerifications: 2,
          recentTriggerCount: 9
        })),
        events
      })
    }
    throw new Error(`Unexpected governance request ${path}`)
  })
  const wrapper = mount(ShilohGroupGovernancePanel, {
    attachTo: document.body,
    global: { stubs: { teleport: true } }
  })
  await flushPromises()
  expect(wrapper.get('.governance-status').text()).toContain('未启用')
  const audit = wrapper.findAll('.governance-event')
  expect(audit).toHaveLength(20)
  expect(audit[0]!.text()).toContain('广告拦截')
  expect(audit[0]!.text()).toContain('安全演练')
  expect(audit[0]!.text()).toContain('仅记录')
  expect(audit[0]!.text()).toContain('群 33001111 · 用户 user-21')
  expect(audit[0]!.get('time').attributes('datetime')).toBe(new Date(22000).toISOString())
  expect(audit[0]!.get('.governance-audit-detail').text()).toBe(events[21]!.detail)
  expect(audit[0]!.get('.governance-audit-detail').find('strong').exists()).toBe(false)
  expect(audit[19]!.text()).toContain('用户 user-2')
  await wrapper.get('[role="switch"][aria-label="启用事件驱动群治理"]').trigger('click')
  await button(wrapper, '新增群治理规则').trigger('click')
  await button(wrapper, '新增群治理规则').trigger('click')
  await button(wrapper.get('[aria-label="群治理规则 2"]'), '删除规则').trigger('click')
  expect(wrapper.find('[aria-label="群治理规则 2"]').exists()).toBe(false)

  const editor = wrapper.get('[aria-label="群治理规则 1"]')
  expect(wrapper.getComponent(NAutoComplete).props('options')).toContainEqual({
    value: rule.groupId,
    label: rule.groupId,
    displayLabel: '晚间读书（33001111）'
  })
  await editor.get('input[aria-label="群号"]').setValue(rule.groupId)
  expect(editor.get('[role="switch"][aria-label="安全演练模式"]').attributes('aria-checked')).toBe(
    'true'
  )
  for (const label of ['入群验证', '刷屏防护', '广告拦截']) {
    await editor.get(`[role="switch"][aria-label="${label}"]`).trigger('click')
  }
  await editor.get('input[aria-label="广告关键词（逗号分隔）"]').setValue(' 推广，优惠券 ')
  const action = wrapper.getComponent(NSelect)
  expect(action.props('options')?.map((option) => option.value)).toEqual(['warn', 'mute', 'kick'])
  action.vm.$emit('update:value', 'mute')
  await nextTick()
  await wrapper.get('form.jarvis-settings').trigger('submit')
  await flushPromises()

  expect(settings.groupGovernance).toEqual({
    enabled: true,
    rules: [{ ...rule, actionMode: 'mute', adKeywords: ['推广', '优惠券'] }]
  })
  expect(settings.goalTracking).toEqual(phase9Settings.goalTracking)
  expect(settings.weeklyReflection).toEqual(phase9Settings.weeklyReflection)
  expect(wrapper.get('.governance-status').text()).toContain('已启用')
  const group = wrapper.get('.governance-group')
  for (const label of ['33001111', '安全演练', '入群验证', '刷屏防护', '广告拦截']) {
    expect(group.text()).toContain(label)
  }
  expect(group.findAll('dd').map((number) => number.text())).toEqual(['2', '9'])
  expect(wrapper.find('select').exists()).toBe(false)
  expect(fetchImpl.mock.calls.filter(([path]) => path === governancePath)).toHaveLength(2)
  await button(wrapper, '刷新').trigger('click')
  await flushPromises()
  expect(fetchImpl.mock.calls.filter(([path]) => path === governancePath)).toHaveLength(3)
})

describe('Phase 9 settings', () => {
  it('preserves all live Phase 9 settings when a runtime setting is saved', async () => {
    const settings = { ...baseSettings, ...phase9Settings }
    const fetchImpl = mockFetch((path, init) => {
      expect(path).toBe(settingsPath)
      return init?.method === 'PUT'
        ? replySettings(JSON.parse(String(init.body)).settings, 4)
        : replySettings(settings)
    })
    const wrapper = mount(JarvisSettingsPanel, { props: { section: 'runtime' } })
    await flushPromises()
    await wrapper.get('[role="switch"][aria-label="启用安静时段"]').trigger('click')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const [, init] = fetchImpl.mock.calls.find(([, options]) => options?.method === 'PUT')!
    expect(JSON.parse(String(init?.body))).toEqual({
      expectedVersion: 3,
      settings: { ...settings, quietHours: { ...settings.quietHours, enabled: false } }
    })
    expect(wrapper.text()).toContain('已保存')
  })

  it.each([
    {
      section: 'goals',
      path: 'goalTracking',
      label: '启用目标主动追踪',
      value: {
        enabled: true,
        maxRunsPerDay: 4,
        defaultIntervalHours: 12,
        respectQuietHours: true,
        notifyOnFindings: true
      }
    },
    {
      section: 'reflection',
      path: 'weeklyReflection',
      label: '启用周度管家自省',
      value: { enabled: true, dayOfWeek: 0, hour: 20, respectQuietHours: true, deliverReport: true }
    },
    {
      section: 'governance',
      path: 'groupGovernance',
      label: '启用事件驱动群治理',
      value: { enabled: true, rules: [] }
    }
  ] as const)(
    'adds only the mounted $section section to an older snapshot',
    async ({ section, path, label, value }) => {
      const fetchImpl = mockFetch((route, init) => {
        expect(route).toBe(settingsPath)
        return init?.method === 'PUT'
          ? replySettings(JSON.parse(String(init.body)).settings, 4)
          : replySettings()
      })
      const wrapper = mount(JarvisSettingsPanel, { props: { section } })
      await flushPromises()
      await wrapper.get(`[role="switch"][aria-label="${label}"]`).trigger('click')
      await wrapper.get('form').trigger('submit')
      await flushPromises()

      const [, init] = fetchImpl.mock.calls.find(([, options]) => options?.method === 'PUT')!
      expect(JSON.parse(String(init?.body))).toEqual({
        expectedVersion: 3,
        settings: { ...baseSettings, [path]: value }
      })
    }
  )
})

it('uses deep-link tabs and keeps other query parameters when the user switches tabs', async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/memory', component: ShilohMemoryPage },
      { path: '/personas', component: ShilohPersonasPage },
      { path: '/channels', component: ShilohChannelsPage },
      { path: '/:pathMatch(.*)*', component: { template: '<div />' } }
    ]
  })
  await router.push('/memory?tab=goals&source=overview')
  const wrapper = mount(ShilohMemoryPage, {
    global: {
      plugins: [router],
      stubs: {
        ShilohMemoryPanel: true,
        ShilohGoalTrackerPanel: true,
        ShilohReflectionPanel: true,
        ShilohJournalPanel: true,
        ShilohOpenLoopsPanel: true
      }
    }
  })
  expect(wrapper.get('.n-tabs-tab--active').text()).toBe('主动追踪')
  await wrapper.get('.n-tabs-tab[data-name="reflections"]').trigger('click')
  await flushPromises()
  expect(router.currentRoute.value.query).toEqual({ tab: 'reflections', source: 'overview' })
  expect(wrapper.get('.n-tabs-tab--active').text()).toBe('周度自省')
  await router.push('/memory?tab=journal')
  expect(wrapper.get('.n-tabs-tab--active').text()).toBe('晚间日记')
  await router.push('/memory?tab=open-loops')
  expect(wrapper.get('.n-tabs-tab--active').text()).toBe('轻挂念')
  await router.push('/memory?tab=unknown')
  expect(wrapper.get('.n-tabs-tab--active').text()).toBe('长期记忆')

  await router.push('/channels?tab=governance')
  const channels = mount(ShilohChannelsPage, {
    global: {
      plugins: [router],
      stubs: { HostReadiness: true, JarvisSettingsPanel: true, ShilohGroupGovernancePanel: true }
    }
  })
  expect(channels.get('.n-tabs-tab--active').text()).toBe('事件驱动群治理')
  await channels.get('.n-tabs-tab[data-name="qq-kernel"]').trigger('click')
  await flushPromises()
  expect(router.currentRoute.value.query.tab).toBe('qq-kernel')
  await router.push('/channels')
  expect(channels.get('.n-tabs-tab--active').text()).toBe('连接与群功能')

  await router.push('/personas?tab=vibe')
  const personas = mount(ShilohPersonasPage, {
    global: { plugins: [router], stubs: { ShilohVibeSamplesPanel: true } }
  })
  expect(personas.get('.n-tabs-tab--active').text()).toBe('口吻样例')
})

it('links the live goal budget and latest pending suggestions from the overview', async () => {
  mockFetch((path) => {
    if (path === '/api/jarvis/goals') {
      return Response.json({
        goals: [goal, { ...goal, id: 'paused', status: 'paused' }],
        runsToday: 2,
        maxRunsPerDay: 8
      })
    }
    if (path === '/api/jarvis/reflections?limit=1') return Response.json({ reports: [report] })
    return Response.json({ error: 'unavailable' }, { status: 503 })
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }]
  })
  await router.push('/')
  const wrapper = mount(WorkspaceOverview, {
    global: { plugins: [router], stubs: { HostReadiness: true } }
  })
  await flushPromises()
  const goals = wrapper.get('a[href="/memory?tab=goals"]')
  expect(goals.text()).toContain('今日巡检 2 / 8')
  expect(goals.get('strong.tabular').text()).toBe('1')
  const reflections = wrapper.get('a[href="/memory?tab=reflections"]')
  expect(reflections.text()).toContain('待审阅建议')
  expect(reflections.get('strong.tabular').text()).toBe('2')
})

it.each([
  [3, '3'],
  [200, '200+']
])('shows the count for %i memories on the overview', async (count, expected) => {
  const fetchImpl = mockFetch((path) => {
    if (path === '/api/jarvis/memories?limit=200') {
      return Response.json({
        memories: Array.from({ length: count }, (_, id) => ({ id })),
        embeddingConfigured: true
      })
    }
    return Response.json({ error: 'unavailable' }, { status: 503 })
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }]
  })
  await router.push('/')
  const wrapper = mount(WorkspaceOverview, {
    global: { plugins: [router], stubs: { HostReadiness: true } }
  })
  await flushPromises()
  expect(fetchImpl).toHaveBeenCalledWith('/api/jarvis/memories?limit=200', expect.anything())
  expect(wrapper.get('.workspace-metric[href="/memory"] strong').text()).toBe(expected)
})

it('requires explicit confirmation before sending a device revoke event', async () => {
  mockFetch(() => Response.json({ error: 'unavailable' }, { status: 503 }))
  const device = {
    deviceId: 'desktop',
    name: '书房电脑',
    ownerUserId: 'owner',
    platform: 'windows_pc',
    version: '1.0.0',
    connectedAt: 0,
    lastHeartbeatAt: 0,
    online: false,
    capabilities: []
  } as const
  const wrapper = mount(ShilohDevicePanel, {
    props: { devices: [device] },
    global: { stubs: { teleport: true } }
  })
  await flushPromises()
  await button(wrapper, '吊销').trigger('click')
  expect(wrapper.emitted('revoke')).toBeUndefined()
  expect(wrapper.get('[role="dialog"]').text()).toContain('书房电脑')
  await button(wrapper, '取消').trigger('click')
  expect(wrapper.emitted('revoke')).toBeUndefined()
  await button(wrapper, '吊销').trigger('click')
  await button(wrapper, '确认吊销').trigger('click')
  expect(wrapper.emitted('revoke')).toEqual([[device]])
})

const phase9Sources = import.meta.glob<string>(
  [
    '../components/{JarvisSettingsPanel,ShilohGoalTrackerPanel,ShilohReflectionPanel,ShilohGroupGovernancePanel,ShilohJournalPanel,ShilohOpenLoopsPanel,ShilohVibeSamplesPanel,ShilohTurnTracesPanel}.vue',
    '../pages/{ShilohMemoryPage,ShilohChannelsPage,WorkspaceOverview,AuthPage}.vue',
    './jarvisPhase9Api.ts'
  ],
  { eager: true, query: '?raw', import: 'default' }
)

it('edits Phase D settings from the all section and blocks an invalid quiet interval', async () => {
  const fetchImpl = mockFetch((path, init) => {
    if (path !== settingsPath) return Response.json({}, { status: 404 })
    return init?.method === 'PUT'
      ? replySettings(JSON.parse(String(init.body)).settings, 4)
      : replySettings()
  })
  const wrapper = mount(JarvisSettingsPanel)
  await flushPromises()
  const endHour = wrapper
    .findAllComponents(NInputNumber)
    .find((input) => input.props('inputProps')?.['aria-label'] === '结束小时')!
  expect(endHour.props('max')).toBe(23)
  await endHour.setValue(24, 'value')
  expect(wrapper.text()).toContain('须为 0 到 23 的整数')
  await endHour.setValue(23, 'value')
  expect(wrapper.text()).toContain('安静时段的起始和结束时间需要不同')
  await wrapper.get('form').trigger('submit')
  expect(fetchImpl.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false)
  await endHour.setValue(7, 'value')
  for (const label of [
    '启用目标主动追踪',
    '启用周度管家自省',
    '启用事件驱动群治理',
    '自动生成晚间日记'
  ]) {
    await wrapper.get(`[role="switch"][aria-label="${label}"]`).trigger('click')
  }
  await wrapper.get('form').trigger('submit')
  await flushPromises()

  const save = fetchImpl.mock.calls.find(([, options]) => options?.method === 'PUT')![1]
  expect(JSON.parse(String(save?.body)).settings).toMatchObject({
    goalTracking: { enabled: true },
    weeklyReflection: { enabled: true },
    groupGovernance: { enabled: true },
    journal: { enabled: true, hour: 22, deliver: false, respectQuietHours: true }
  })
})

it('generates a journal entry and renders the first-person text as plain text', async () => {
  const entry: ShilohJournalEntry = {
    id: 'today',
    agentId: 'shiloh',
    dayKey: '2026-12-24',
    mood: '平静',
    entryText: '我记下了今天的对话。<b>晚安</b>',
    sourceSummaryJson: '{}',
    createdAt: 100
  }
  const fetchImpl = mockFetch((path) =>
    Response.json(path === '/api/jarvis/journal/generate' ? { ok: true, entry } : { entries: [] })
  )
  const wrapper = mount(ShilohJournalPanel)
  await flushPromises()
  expect(wrapper.text()).toContain('暂无晚间日记')
  await button(wrapper, '立即生成今日日记').trigger('click')
  await flushPromises()
  expect(fetchImpl).toHaveBeenCalledWith(
    '/api/jarvis/journal?limit=30',
    expect.objectContaining({ method: 'GET' })
  )
  expect(fetchImpl).toHaveBeenLastCalledWith(
    '/api/jarvis/journal/generate',
    expect.objectContaining({ method: 'POST', body: '{"force":true}' })
  )
  expect(wrapper.get('.journal-entry p').text()).toBe(entry.entryText)
  expect(wrapper.get('.journal-entry p').find('b').exists()).toBe(false)
})

it('sends open-loop status changes and updates the row returned by the service', async () => {
  const loop = {
    id: 'loop/1',
    topic: '跟进提案',
    subjectId: '群友',
    followUpAfter: 100,
    status: 'mentioned'
  }
  const fetchImpl = mockFetch((path) =>
    Response.json(
      path.endsWith('/status')
        ? { ok: true, openLoop: { ...loop, status: 'expired' } }
        : { openLoops: [loop] }
    )
  )
  const wrapper = mount(ShilohOpenLoopsPanel)
  await flushPromises()
  expect(wrapper.text()).toContain('已提及')
  await button(wrapper, '忽略').trigger('click')
  await flushPromises()
  expect(fetchImpl).toHaveBeenLastCalledWith(
    '/api/jarvis/open-loops/loop%2F1/status',
    expect.objectContaining({ method: 'POST', body: '{"status":"dismissed"}' })
  )
  expect(wrapper.text()).toContain('已过期')
})

it('adds, disables and confirms deletion of a vibe sample, and encodes list filters and delete IDs', async () => {
  const fetchImpl = mockFetch((_path, init) => {
    if (init?.method === 'POST') {
      return Response.json({
        ok: true,
        sample: {
          id: 'sample/1',
          agentId: 'shiloh',
          personaId: 'default',
          scopeKind: 'any',
          note: '',
          enabled: true,
          createdAt: 100,
          ...JSON.parse(String(init.body))
        }
      })
    }
    return Response.json(init?.method === 'DELETE' ? { ok: true } : { samples: [] })
  })
  const wrapper = mount(ShilohVibeSamplesPanel, { global: { stubs: { teleport: true } } })
  await flushPromises()
  await wrapper.get('textarea[aria-label="偏好的说法"]').setValue('今天辛苦了')
  await wrapper.get('textarea[aria-label="需要避免的说法"]').setValue('收到指令')
  await wrapper.get('input[aria-label="场景标签"]').setValue('群聊')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  const toggle = wrapper.get('[role="switch"]')
  expect(toggle.attributes('aria-checked')).toBe('true')
  await toggle.trigger('click')
  await flushPromises()
  expect(toggle.attributes('aria-checked')).toBe('false')
  const update = JSON.parse(String(fetchImpl.mock.lastCall?.[1]?.body))
  expect(update).toMatchObject({
    id: 'sample/1',
    enabled: false,
    scenarioTag: '群聊',
    badExample: '收到指令'
  })
  expect(update).not.toHaveProperty('agentId')
  expect(update).not.toHaveProperty('createdAt')
  await fetchJarvisVibeSamples({ personaId: 'persona#1', enabledOnly: false })
  expect(fetchImpl).toHaveBeenLastCalledWith(
    '/api/jarvis/vibe-samples?personaId=persona%231&enabledOnly=false',
    expect.objectContaining({ method: 'GET' })
  )
  await button(wrapper, '删除').trigger('click')
  expect(fetchImpl.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false)
  await button(wrapper, '确认删除').trigger('click')
  await flushPromises()
  expect(fetchImpl).toHaveBeenLastCalledWith(
    '/api/jarvis/vibe-samples/sample%2F1',
    expect.objectContaining({ method: 'DELETE' })
  )
  expect(wrapper.text()).toContain('暂无口吻样例')
})

it('shows turn latency, cache and tool statistics alongside recent trace rows', async () => {
  const fetchImpl = mockFetch(() =>
    Response.json({
      available: true,
      stats: {
        totalTurns: 3,
        avgDurationMs: 200,
        p50DurationMs: 150,
        p95DurationMs: 300,
        totalInputTokens: 200,
        cacheHitRatio: 0.5,
        topFailedTools: [{ name: 'ping', count: 2 }]
      },
      traces: [
        {
          turnId: 'turn-1',
          status: 'failed',
          platform: 'qq',
          mode: 'public_addressed',
          startedAt: 100,
          rounds: 2,
          toolCallsExecuted: 1,
          toolCalls: [{ name: 'ping' }],
          durationMs: 300
        }
      ]
    })
  )
  const wrapper = mount(ShilohTurnTracesPanel)
  await flushPromises()
  expect(fetchImpl).toHaveBeenCalledWith(
    '/api/jarvis/traces?limit=30&sinceHours=24',
    expect.objectContaining({ method: 'GET' })
  )
  expect(wrapper.text()).toContain('50%')
  expect(wrapper.text()).toContain('ping · 2 次')
  expect(wrapper.get('tbody').text()).toContain('群聊点名')
  expect(wrapper.get('tbody').text()).toContain('300 ms')
})

it.each(Object.entries(phase9Sources))(
  'keeps %s free of raw HTML, native selects and legacy labels',
  (_path, source) => {
    expect(source).not.toMatch(/\bv-html\b|<select\b|bl[-_](?:chat|agent)|贾维斯|机器人控制台/iu)
  }
)
