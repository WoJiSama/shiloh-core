<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowUpRight, CheckCircle2, ClipboardList, Monitor, Plus, Radio, Sparkles, Workflow } from 'lucide-vue-next'
import type { CenterTask } from '../../lib/taskCenterApi'
import type { DeviceNodesSnapshot } from '../../lib/deviceNodes'
import { formatRelativeTime, QuotaRing, useUiPreferences } from '../../shared-ui'
import { publicError, taskStatus, useDomainResource } from '../resource'
import { matchesFilter, poolPath, poolTag, quotaTiles, tileQuota, type Pool } from '../models/pool'
import '../domain.css'

const { locale, t } = useUiPreferences()
const { data: work, error: workError, loading: workLoading } = useDomainResource<{ tasks: CenterTask[] }>('/api/task-center', 'task-center')
const { data: devices, error: devicesError, loading: devicesLoading } = useDomainResource<DeviceNodesSnapshot>('/api/device-nodes', 'device-nodes')
const { data: pool, error: poolError } = useDomainResource<Pool>(poolPath, poolTag)
const { data: decisions, error: decisionsError } = useDomainResource<{ approvals: { id: string; status: string; title: string; createdAt: number }[] }>(
  '/api/jarvis/approvals', 'conversation-approvals')
const conversationApprovals = computed(() => decisions.value?.approvals.filter(item => item.status === 'awaiting_approval') ?? [])
const tasks = computed(() => work.value?.tasks ?? [])
const approvals = computed(() => tasks.value.filter((task) => task.status === 'pending'))
const running = computed(() => tasks.value.filter((task) => task.status === 'queued' || task.status === 'running'))
const unfinished = computed(() => tasks.value.filter((task) => ['pending', 'queued', 'running', 'failed', 'unknown'].includes(task.status)))
const online = computed(() => devices.value?.nodes.filter((node) => node.online).length)
const deviceCount = computed(() => devices.value?.nodes.length ?? 0)
const poolEntryCount = computed(() => pool.value?.entries.length ?? 0)
const modelReady = computed(() => pool.value?.chatReady ?? Boolean(pool.value?.hasPrivateChat || poolEntryCount.value))
const ONBOARDING_STORAGE_KEY = 'hespera.overview.onboardingDismissed'
function readOnboardingDismissed() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(ONBOARDING_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}
const onboardingDismissed = ref(readOnboardingDismissed())
function dismissOnboarding() {
  onboardingDismissed.value = true
  try {
    localStorage.setItem(ONBOARDING_STORAGE_KEY, '1')
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}
const showOnboarding = computed(() =>
  !onboardingDismissed.value && Boolean(
    pool.value && !modelReady.value &&
    work.value && tasks.value.length === 0 &&
    devices.value && deviceCount.value === 0
  )
)
function taskTitle(task: CenterTask) {
  const prompt = task.job?.prompt?.trim()
  if (prompt) return prompt.length > 48 ? `${prompt.slice(0, 48)}…` : prompt
  if (task.event?.ruleId) return task.event.ruleId
  if (task.branch?.node) return task.branch.node
  if (task.job?.capability) return task.job.capability
  return task.workspaceId || task.taskId.slice(0, 8)
}
function tileCount(id: (typeof quotaTiles)[number]['id']) {
  return pool.value ? pool.value.entries.filter((entry) => matchesFilter(entry, id)).length : 0
}
const stats = computed(() => [
  { label: t('overview.active'), icon: Radio, count: work.value && running.value.length, to: { path: '/tasks', query: { view: 'all' } }, tone: 'brand' },
  { label: t('overview.approvals'), icon: ClipboardList, count: work.value && decisions.value && approvals.value.length + conversationApprovals.value.length, to: { path: '/tasks', query: { view: 'approvals' } }, tone: 'warn' },
  { label: t('overview.devices'), icon: Monitor, count: online.value, to: '/devices', tone: 'ok' },
])
const sections = computed(() => [
  {
    id: 'openWork' as const,
    label: t('overview.openWork'),
    linkLabel: t('overview.openWorkLink'),
    list: unfinished.value,
    to: '/tasks',
    icon: CheckCircle2,
    emptyText: t('overview.emptyOpenWork'),
    primary: { label: t('overview.workspaceLink'), to: '/workspace' },
    secondary: { label: t('overview.viewSessions'), to: '/sessions' },
  },
  {
    id: 'active' as const,
    label: t('overview.active'),
    linkLabel: t('overview.activeTasksLink'),
    list: running.value,
    to: '/tasks',
    icon: Radio,
    emptyText: t('overview.emptyActive'),
    primary: { label: t('overview.newWorkflow'), to: { path: '/tasks', query: { view: 'workflows' } } },
    secondary: { label: t('overview.newTask'), to: '/tasks' },
  },
  {
    id: 'approvals' as const,
    label: t('overview.approvals'),
    linkLabel: t('overview.approvalsLink'),
    conversations: conversationApprovals.value,
    list: approvals.value,
    to: { path: '/tasks', query: { view: 'approvals' } },
    icon: ClipboardList,
    emptyText: t('overview.emptyApprovals'),
    primary: { label: t('overview.viewRules'), to: { path: '/tasks', query: { view: 'rules' } } },
  },
])
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.overview') }}</h1><p>{{ t('overview.description') }}</p></div>
      <div class="domain-actions">
        <RouterLink class="domain-button" :to="{ path: '/devices', query: { add: '1' } }"><Plus :size="15" />{{ t('overview.addDevice') }}</RouterLink>
        <RouterLink class="domain-button" data-tone="brand" to="/workspace">{{ t('overview.workspaceLink') }}<ArrowUpRight :size="15" /></RouterLink>
      </div>
    </header>
    <div class="domain-metrics">
      <RouterLink v-for="stat in stats" :key="stat.label" :to="stat.to" class="sh-card domain-section overview-link">
        <div class="domain-row domain-split"><span class="domain-badge stat-icon" :data-tone="stat.tone"><component :is="stat.icon" :size="17" /></span><ArrowUpRight :size="14" /></div>
        <div class="domain-muted">{{ stat.label }}</div>
        <strong class="stat-value domain-numeric">{{ stat.count ?? '—' }}</strong>
      </RouterLink>
    </div>
    <div class="domain-columns-even">
      <article v-for="section in sections" :key="section.label" class="sh-card domain-section">
        <header class="domain-header">
          <h2 class="domain-row"><component :is="section.icon" :size="16" />{{ section.label }}</h2>
          <RouterLink class="domain-button" :to="section.to" :aria-label="section.linkLabel"><ArrowUpRight :size="14" /></RouterLink>
        </header>
        <p v-if="workError" class="domain-error" role="alert">{{ publicError(locale, workError) }}</p>
        <p v-else-if="workLoading && !work" role="status" class="domain-muted">{{ t('common.loading') }}</p>
        <p v-else-if="section.conversations && decisionsError" class="domain-error" role="alert">{{ publicError(locale, decisionsError) }}</p>
        <div v-else-if="!section.list.length && !section.conversations?.length" class="domain-empty-box">
          <p>{{ section.emptyText }}</p>
          <div class="domain-actions">
            <RouterLink class="domain-button" :to="section.primary.to">{{ section.primary.label }}</RouterLink>
            <RouterLink v-if="section.secondary" class="domain-button" :to="section.secondary.to">{{ section.secondary.label }}</RouterLink>
          </div>
        </div>
        <RouterLink v-for="item in section.conversations?.slice(0, 5)" :key="'conversation:' + item.id" :to="section.to" class="domain-row overview-link overview-item">
          <span class="domain-truncate">{{ item.title }}</span>
        </RouterLink>
        <RouterLink v-for="task in section.list.slice(0, 5 - Math.min(5, section.conversations?.length ?? 0))" :key="task.taskId" :to="{ path: '/tasks', query: { task: task.taskId } }" class="domain-row domain-split overview-link overview-item">
          <span class="domain-truncate">{{ taskTitle(task) }}<span class="domain-muted"> · {{ formatRelativeTime(locale, task.createdAt) }}</span></span>
          <span class="domain-badge" :data-tone="task.status === 'failed' ? 'err' : 'brand'">{{ t(taskStatus(task.status)) }}</span>
        </RouterLink>
      </article>
      <article class="sh-card domain-section">
        <header class="domain-header">
          <h2 class="domain-row"><Monitor :size="16" />{{ t('overview.devices') }}</h2>
          <RouterLink class="domain-button" to="/devices" :aria-label="t('overview.devicesLink')"><ArrowUpRight :size="14" /></RouterLink>
        </header>
        <p v-if="devicesError" class="domain-error" role="alert">{{ publicError(locale, devicesError) }}</p>
        <p v-else-if="devicesLoading && !devices" role="status" class="domain-muted">{{ t('common.loading') }}</p>
        <div v-else-if="!devices?.nodes.length" class="domain-empty-box">
          <p>{{ t('overview.emptyDevices') }}</p>
          <div class="domain-actions">
            <RouterLink class="domain-button" data-tone="brand" :to="{ path: '/devices', query: { add: '1' } }"><Plus :size="14" />{{ t('overview.addDevice') }}</RouterLink>
            <RouterLink class="domain-button" to="/devices/access">{{ t('overview.deviceAccess') }}</RouterLink>
          </div>
        </div>
        <div v-for="device in devices?.nodes.slice(0, 5)" :key="device.deviceId" class="domain-row domain-split overview-item">
          <div class="domain-truncate">{{ device.name }}<span class="domain-muted"> · {{ device.platform }}</span></div>
          <span class="domain-badge" :data-tone="device.online ? 'ok' : undefined">{{ t(device.online ? 'common.online' : 'common.offline') }}</span>
        </div>
      </article>
    </div>
    <article class="sh-card domain-section">
      <header class="domain-header"><h2>{{ t('overview.remaining') }}</h2><RouterLink class="domain-button" to="/models">{{ t('overview.modelsLink') }}<ArrowUpRight :size="14" /></RouterLink></header>
      <p v-if="poolError" class="domain-error" role="alert">{{ publicError(locale, poolError) }}</p>
      <div v-if="pool?.managedBy === 'platform'" class="domain-stack">
        <p>{{ t(pool.chatReady ? pool.privateSelected ? 'models.privateChatReady' : 'models.publicChatReady' :
          pool.privateSelected ? 'models.privateChatUnavailable' : 'models.chatUnavailable') }}</p>
        <p v-if="pool.dailyBudgets && !pool.privateSelected" class="domain-muted">
          {{ t('models.sharedCallsRemaining', { count: pool.dailyBudgets.publicRemaining }) }}
        </p>
      </div>
      <div v-else class="domain-metrics">
        <RouterLink v-for="tile in quotaTiles" :key="tile.id" :to="{ path: '/models', query: { provider: tile.id } }" class="domain-row overview-link overview-ring">
          <QuotaRing :value="tileQuota(pool, tile.id)" :label="t(tile.label)" :tone="tile.tone" />
          <div class="ring-meta">
            <strong>{{ t(tile.label) }}</strong>
            <span v-if="pool" class="domain-muted">{{ tileCount(tile.id) > 0 ? t('overview.configuredCount', { count: tileCount(tile.id) }) : t('overview.setupHint') }}</span>
          </div>
        </RouterLink>
      </div>
    </article>
    <article v-if="showOnboarding" class="sh-card domain-section onboarding-card">
      <header class="domain-header">
        <div>
          <h2 class="domain-row"><Sparkles :size="16" />{{ t('overview.getStarted') }}</h2>
          <p class="domain-muted">{{ t('overview.getStartedDesc') }}</p>
        </div>
        <button type="button" class="domain-button" data-testid="dismiss-onboarding" @click="dismissOnboarding">{{ t('overview.dismissOnboarding') }}</button>
      </header>
      <div class="onboarding-steps">
        <div class="onboarding-step">
          <div class="domain-row domain-split">
            <h3>{{ t('overview.stepModelsTitle') }}</h3>
            <span class="domain-badge" :data-tone="modelReady ? 'ok' : 'warn'">
              {{ modelReady ? t('models.configured') : t('overview.stepPending') }}
            </span>
          </div>
          <p class="domain-muted">{{ t('overview.stepModelsDesc') }}</p>
          <div class="domain-actions">
            <RouterLink class="domain-button" :data-tone="!modelReady ? 'brand' : undefined" to="/models">{{ t('overview.modelsLink') }}<ArrowUpRight :size="14" /></RouterLink>
          </div>
        </div>
        <div class="onboarding-step">
          <div class="domain-row domain-split">
            <h3>{{ t('overview.stepWorkTitle') }}</h3>
            <span class="domain-badge" :data-tone="tasks.length > 0 ? 'ok' : undefined">{{ t(tasks.length > 0 ? 'overview.stepDone' : 'overview.stepPending') }}</span>
          </div>
          <p class="domain-muted">{{ t('overview.stepWorkDesc') }}</p>
          <div class="domain-actions">
            <RouterLink class="domain-button" :data-tone="poolEntryCount > 0 && tasks.length === 0 ? 'brand' : undefined" to="/workspace">{{ t('overview.workspaceLink') }}</RouterLink>
            <RouterLink class="domain-button" :to="{ path: '/tasks', query: { view: 'workflows' } }"><Workflow :size="14" />{{ t('overview.newWorkflow') }}</RouterLink>
          </div>
        </div>
        <div class="onboarding-step">
          <div class="domain-row domain-split">
            <h3>{{ t('overview.stepDeviceTitle') }}</h3>
            <span class="domain-badge" :data-tone="deviceCount > 0 ? 'ok' : undefined">{{ t(deviceCount > 0 ? 'overview.stepDone' : 'overview.stepOptional') }}</span>
          </div>
          <p class="domain-muted">{{ t('overview.stepDeviceDesc') }}</p>
          <div class="domain-actions">
            <RouterLink class="domain-button" :to="{ path: '/devices', query: { add: '1' } }"><Plus :size="14" />{{ t('overview.addDevice') }}</RouterLink>
          </div>
        </div>
      </div>
    </article>
  </section>
</template>

<style scoped>
.overview-link { color: inherit; text-decoration: none; }
.overview-link:hover { border-color: var(--sh-brand-border); }
.overview-link:focus-visible { outline: 2px solid var(--sh-brand); outline-offset: 2px; }
.stat-icon { padding: 7px; border-radius: 8px; }
.stat-value { font-size: 27px; line-height: 1; }
.overview-ring, .overview-item { padding: 10px; border: 1px solid var(--sh-border); border-radius: 8px; }
.ring-meta { display: grid; gap: 2px; min-width: 0; }
.onboarding-card { background: linear-gradient(180deg, var(--sh-brand-soft) 0%, var(--sh-card) 100%); border-color: var(--sh-brand-border); }
.onboarding-steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.onboarding-step { display: grid; gap: 10px; align-content: space-between; padding: 12px; border: 1px solid var(--sh-border); border-radius: 10px; background: var(--sh-card); }
@media (max-width: 960px) { .onboarding-steps { grid-template-columns: minmax(0, 1fr); } }
</style>
