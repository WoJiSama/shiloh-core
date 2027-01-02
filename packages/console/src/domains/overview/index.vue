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
const conversationApprovals = computed(() => decisions.value?.approvals.filter((item) => item.status === 'awaiting_approval') ?? [])
const tasks = computed(() => work.value?.tasks ?? [])
const approvals = computed(() => tasks.value.filter((task) => task.status === 'pending'))
const running = computed(() => tasks.value.filter((task) => task.status === 'queued' || task.status === 'running'))
const unfinished = computed(() => tasks.value.filter((task) => ['pending', 'queued', 'running', 'failed', 'unknown'].includes(task.status)))
const online = computed(() => devices.value?.nodes.filter((node) => node.online).length)
const deviceCount = computed(() => devices.value?.nodes.length ?? 0)
const poolEntryCount = computed(() => pool.value?.entries.length ?? 0)
const modelReady = computed(() => pool.value?.chatReady ?? Boolean(pool.value?.hasPrivateChat || poolEntryCount.value))
const pendingTotal = computed(() =>
  work.value && decisions.value ? approvals.value.length + conversationApprovals.value.length : undefined
)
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
  if (prompt) return prompt.length > 56 ? `${prompt.slice(0, 56)}…` : prompt
  if (task.event?.ruleId) return task.event.ruleId
  if (task.branch?.node) return task.branch.node
  if (task.job?.capability) return task.job.capability
  return task.workspaceId || task.taskId.slice(0, 8)
}
function tileCount(id: (typeof quotaTiles)[number]['id']) {
  return pool.value ? pool.value.entries.filter((entry) => matchesFilter(entry, id)).length : 0
}
const hasApprovals = computed(() => approvals.value.length > 0 || conversationApprovals.value.length > 0)
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.overview') }}</h1><p>{{ t('overview.description') }}</p></div>
      <div class="domain-actions">
        <RouterLink class="domain-button" :to="{ path: '/devices', query: { add: '1' } }"><Plus :size="14" />{{ t('overview.addDevice') }}</RouterLink>
        <RouterLink class="domain-button" :to="{ path: '/tasks', query: { view: 'workflows' } }"><Workflow :size="14" />{{ t('overview.newWorkflow') }}</RouterLink>
        <RouterLink class="domain-button" data-tone="brand" to="/workspace">{{ t('overview.workspaceLink') }}<ArrowUpRight :size="14" /></RouterLink>
      </div>
    </header>

    <div class="wb-kpi-grid">
      <RouterLink :to="{ path: '/tasks', query: { view: 'approvals' } }" class="wb-kpi">
        <span class="wb-kpi-label"><span>{{ t('overview.approvals') }}</span><ClipboardList :size="14" /></span>
        <strong class="wb-kpi-value" :data-tone="(pendingTotal ?? 0) > 0 ? 'warn' : undefined">{{ pendingTotal ?? '—' }}</strong>
        <span class="wb-kpi-sub">{{ t('overview.approvalsLink') }}</span>
      </RouterLink>
      <RouterLink :to="{ path: '/tasks', query: { view: 'all' } }" class="wb-kpi">
        <span class="wb-kpi-label"><span>{{ t('overview.active') }}</span><Radio :size="14" /></span>
        <strong class="wb-kpi-value" :data-tone="running.length > 0 ? 'brand' : undefined">{{ work ? running.length : '—' }}</strong>
        <span class="wb-kpi-sub">{{ t('overview.openWork') }} {{ work ? unfinished.length : '—' }}</span>
      </RouterLink>
      <RouterLink to="/devices" class="wb-kpi">
        <span class="wb-kpi-label"><span>{{ t('overview.devices') }}</span><Monitor :size="14" /></span>
        <strong class="wb-kpi-value" :data-tone="(online ?? 0) > 0 ? 'ok' : undefined">{{ online ?? '—' }} / {{ deviceCount }}</strong>
        <span class="wb-kpi-sub">{{ t('overview.devicesLink') }}</span>
      </RouterLink>
      <RouterLink to="/models" class="wb-kpi">
        <span class="wb-kpi-label"><span>{{ t('overview.remaining') }}</span><Sparkles :size="14" /></span>
        <strong class="wb-kpi-value" :data-tone="modelReady ? 'ok' : 'warn'">
          <template v-if="pool?.managedBy === 'platform' && pool.dailyBudgets && !pool.privateSelected">
            {{ pool.dailyBudgets.publicRemaining }}
          </template>
          <template v-else>{{ modelReady ? t('models.configured') : '—' }}</template>
        </strong>
        <span class="wb-kpi-sub">{{ t('overview.modelsLink') }}</span>
      </RouterLink>
    </div>

    <!-- High-priority Decision Cockpit Row (only prominent when items await decision) -->
    <section v-if="hasApprovals || decisionsError" class="domain-stack">
      <div class="wb-section-head">
        <h2 class="wb-section-title"><ClipboardList :size="14" />{{ t('overview.approvals') }} ({{ pendingTotal ?? 0 }})</h2>
        <RouterLink class="wb-ghost-btn" data-tone="brand" :to="{ path: '/tasks', query: { view: 'approvals' } }">
          {{ t('overview.approvalsLink') }}<ArrowUpRight :size="13" />
        </RouterLink>
      </div>
      <p v-if="decisionsError" class="domain-error" role="alert">{{ publicError(locale, decisionsError) }}</p>
      <div class="wb-card-grid">
        <article v-for="item in conversationApprovals.slice(0, 6)" :key="'conversation:' + item.id" class="wb-tile" data-tone="warn">
          <div class="wb-tile-head">
            <span class="wb-tile-title"><span class="wb-dot" data-tone="warn" /><span class="domain-truncate">{{ item.title }}</span></span>
            <span class="domain-badge" data-tone="warn">{{ t('status.pending') }}</span>
          </div>
          <div class="wb-tile-foot">
            <span class="domain-muted">{{ formatRelativeTime(locale, item.createdAt) }}</span>
            <RouterLink class="wb-ghost-btn" data-tone="brand" :to="{ path: '/tasks', query: { view: 'approvals' } }">{{ t('common.details') }}</RouterLink>
          </div>
        </article>
        <article v-for="task in approvals.slice(0, 6)" :key="task.taskId" class="wb-tile" data-tone="warn">
          <div class="wb-tile-head">
            <span class="wb-tile-title"><span class="wb-dot" data-tone="warn" /><span class="domain-truncate">{{ taskTitle(task) }}</span></span>
            <span class="domain-badge" data-tone="warn">{{ t(taskStatus(task.status)) }}</span>
          </div>
          <div class="wb-tile-body">
            <span>{{ task.workspaceId }} · {{ task.deviceId }}</span>
          </div>
          <div class="wb-tile-foot">
            <span class="domain-muted">{{ formatRelativeTime(locale, task.createdAt) }}</span>
            <RouterLink class="wb-ghost-btn" data-tone="brand" :to="{ path: '/tasks', query: { view: 'approvals', task: task.taskId } }">{{ t('common.details') }}</RouterLink>
          </div>
        </article>
      </div>
    </section>

    <!-- Asymmetric Bento Dashboard (Work Table 1.55fr | Devices & Quota 1fr) -->
    <div class="wb-bento">
      <section class="domain-stack">
        <div class="wb-section-head">
          <h2 class="wb-section-title"><CheckCircle2 :size="14" />{{ t('overview.openWork') }} ({{ unfinished.length }})</h2>
          <div class="domain-actions">
            <RouterLink class="wb-ghost-btn" :to="{ path: '/tasks', query: { view: 'rules' } }">{{ t('overview.viewRules') }}</RouterLink>
            <RouterLink class="wb-ghost-btn" data-tone="brand" to="/tasks">{{ t('overview.openWorkLink') }}<ArrowUpRight :size="13" /></RouterLink>
          </div>
        </div>
        <p v-if="workError" class="domain-error" role="alert">{{ publicError(locale, workError) }}</p>
        <p v-else-if="workLoading && !work" role="status" class="domain-muted">{{ t('common.loading') }}</p>
        <div v-else-if="!unfinished.length" class="domain-empty-box">
          <p class="domain-empty overview-inline-empty">{{ t('overview.emptyOpenWork') }}</p>
          <div class="domain-actions">
            <RouterLink class="domain-button" data-tone="brand" to="/workspace">{{ t('overview.workspaceLink') }}</RouterLink>
            <RouterLink class="domain-button" :to="{ path: '/tasks', query: { view: 'workflows' } }">{{ t('overview.newWorkflow') }}</RouterLink>
            <RouterLink class="domain-button" to="/sessions">{{ t('overview.viewSessions') }}</RouterLink>
          </div>
        </div>
        <div v-else class="wb-table-wrap">
          <table class="wb-table">
            <tbody>
              <tr v-for="task in unfinished.slice(0, 8)" :key="task.taskId">
                <td>
                  <RouterLink class="wb-cell-title overview-row-link" :to="{ path: '/tasks', query: { task: task.taskId } }">
                    {{ taskTitle(task) }}
                  </RouterLink>
                  <span class="wb-cell-sub">{{ task.workspaceId }} · {{ task.deviceId }}</span>
                </td>
                <td class="num domain-muted">{{ formatRelativeTime(locale, task.createdAt) }}</td>
                <td class="col-actions">
                  <span class="domain-badge" :data-tone="task.status === 'failed' ? 'err' : task.status === 'pending' ? 'warn' : 'brand'">
                    {{ t(taskStatus(task.status)) }}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <div class="domain-stack">
        <section class="domain-stack">
          <div class="wb-section-head">
            <h2 class="wb-section-title"><Monitor :size="14" />{{ t('overview.devices') }}</h2>
            <RouterLink class="wb-ghost-btn" data-tone="brand" to="/devices">{{ t('overview.devicesLink') }}<ArrowUpRight :size="13" /></RouterLink>
          </div>
          <p v-if="devicesError" class="domain-error" role="alert">{{ publicError(locale, devicesError) }}</p>
          <p v-else-if="devicesLoading && !devices" role="status" class="domain-muted">{{ t('common.loading') }}</p>
          <div v-else-if="!devices?.nodes.length" class="domain-empty-box">
            <p>{{ t('overview.emptyDevices') }}</p>
            <div class="domain-actions">
              <RouterLink class="domain-button" data-tone="brand" :to="{ path: '/devices', query: { add: '1' } }"><Plus :size="14" />{{ t('overview.addDevice') }}</RouterLink>
              <RouterLink class="domain-button" to="/devices/access">{{ t('overview.deviceAccess') }}</RouterLink>
            </div>
          </div>
          <div v-else class="wb-table-wrap">
            <table class="wb-table">
              <tbody>
                <tr v-for="device in devices.nodes.slice(0, 6)" :key="device.deviceId">
                  <td>
                    <div class="domain-row">
                      <span class="wb-dot" :data-tone="device.online ? 'ok' : undefined" aria-hidden="true" />
                      <span class="wb-cell-title domain-truncate">{{ device.name }}</span>
                    </div>
                    <span class="wb-cell-sub">{{ device.platform }}</span>
                  </td>
                  <td class="col-actions">
                    <span class="domain-badge" :data-tone="device.online ? 'ok' : undefined">{{ t(device.online ? 'common.online' : 'common.offline') }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="domain-stack">
          <div class="wb-section-head">
            <h2 class="wb-section-title">{{ t('overview.remaining') }}</h2>
            <RouterLink class="wb-ghost-btn" data-tone="brand" to="/models">{{ t('overview.modelsLink') }}<ArrowUpRight :size="13" /></RouterLink>
          </div>
          <p v-if="poolError" class="domain-error" role="alert">{{ publicError(locale, poolError) }}</p>
          <div v-if="pool?.managedBy === 'platform'" class="wb-tile">
            <div class="wb-tile-head">
              <span class="wb-tile-title">
                <span class="wb-dot" :data-tone="pool.chatReady ? 'ok' : 'warn'" aria-hidden="true" />
                <span>{{ t(pool.chatReady ? pool.privateSelected ? 'models.privateChatReady' : 'models.publicChatReady' : pool.privateSelected ? 'models.privateChatUnavailable' : 'models.chatUnavailable') }}</span>
              </span>
            </div>
            <p v-if="pool.dailyBudgets && !pool.privateSelected" class="domain-muted">
              {{ t('models.sharedCallsRemaining', { count: pool.dailyBudgets.publicRemaining }) }}
            </p>
          </div>
          <div v-else class="overview-rings-grid">
            <RouterLink v-for="tile in quotaTiles" :key="tile.id" :to="{ path: '/models', query: { provider: tile.id } }" class="wb-tile overview-ring">
              <QuotaRing :value="tileQuota(pool, tile.id)" :label="t(tile.label)" :tone="tile.tone" :size="44" />
              <div class="ring-meta">
                <strong>{{ t(tile.label) }}</strong>
                <span v-if="pool" class="domain-muted">{{ tileCount(tile.id) > 0 ? t('overview.configuredCount', { count: tileCount(tile.id) }) : t('overview.setupHint') }}</span>
              </div>
            </RouterLink>
          </div>
        </section>
      </div>
    </div>

    <article v-if="showOnboarding" class="sh-card domain-section onboarding-card">
      <header class="domain-header">
        <div>
          <h2 class="domain-row"><Sparkles :size="15" />{{ t('overview.getStarted') }}</h2>
          <p class="domain-muted">{{ t('overview.getStartedDesc') }}</p>
        </div>
        <button type="button" class="wb-ghost-btn" data-testid="dismiss-onboarding" @click="dismissOnboarding">{{ t('overview.dismissOnboarding') }}</button>
      </header>
      <div class="onboarding-steps">
        <div class="wb-tile">
          <div class="wb-tile-head">
            <h3>{{ t('overview.stepModelsTitle') }}</h3>
            <span class="domain-badge" :data-tone="modelReady ? 'ok' : 'warn'">{{ modelReady ? t('models.configured') : t('overview.stepPending') }}</span>
          </div>
          <p class="domain-muted">{{ t('overview.stepModelsDesc') }}</p>
          <div class="wb-tile-foot">
            <RouterLink class="wb-ghost-btn" data-tone="brand" to="/models">{{ t('overview.modelsLink') }}<ArrowUpRight :size="13" /></RouterLink>
          </div>
        </div>
        <div class="wb-tile">
          <div class="wb-tile-head">
            <h3>{{ t('overview.stepWorkTitle') }}</h3>
            <span class="domain-badge" :data-tone="tasks.length > 0 ? 'ok' : undefined">{{ t(tasks.length > 0 ? 'overview.stepDone' : 'overview.stepPending') }}</span>
          </div>
          <p class="domain-muted">{{ t('overview.stepWorkDesc') }}</p>
          <div class="wb-tile-foot">
            <RouterLink class="wb-ghost-btn" data-tone="brand" to="/workspace">{{ t('overview.workspaceLink') }}</RouterLink>
            <RouterLink class="wb-ghost-btn" :to="{ path: '/tasks', query: { view: 'workflows' } }">{{ t('overview.newWorkflow') }}</RouterLink>
          </div>
        </div>
        <div class="wb-tile">
          <div class="wb-tile-head">
            <h3>{{ t('overview.stepDeviceTitle') }}</h3>
            <span class="domain-badge" :data-tone="deviceCount > 0 ? 'ok' : undefined">{{ t(deviceCount > 0 ? 'overview.stepDone' : 'overview.stepOptional') }}</span>
          </div>
          <p class="domain-muted">{{ t('overview.stepDeviceDesc') }}</p>
          <div class="wb-tile-foot">
            <RouterLink class="wb-ghost-btn" :to="{ path: '/devices', query: { add: '1' } }"><Plus :size="13" />{{ t('overview.addDevice') }}</RouterLink>
          </div>
        </div>
      </div>
    </article>
  </section>
</template>

<style scoped>
.overview-row-link { color: inherit; text-decoration: none; }
.overview-row-link:hover { color: var(--sh-brand); }
.overview-inline-empty { padding: 0; border: 0; background: transparent; }
.overview-rings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr)); gap: 8px; }
.overview-ring { flex-direction: row; align-items: center; text-decoration: none; color: inherit; padding: 10px 12px; }
.overview-ring:hover { border-color: var(--sh-brand-border); }
.ring-meta { display: grid; gap: 2px; min-width: 0; }
.ring-meta strong { font-size: 13px; }
.onboarding-card { background: linear-gradient(180deg, var(--sh-brand-soft) 0%, var(--sh-card) 100%); border-color: var(--sh-brand-border); }
.onboarding-steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 960px) { .onboarding-steps { grid-template-columns: minmax(0, 1fr); } }
</style>
