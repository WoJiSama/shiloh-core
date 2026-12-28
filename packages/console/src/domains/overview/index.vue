<script setup lang="ts">
import { computed } from 'vue'
import { ArrowUpRight, CheckCircle2, ClipboardList, Monitor, Radio } from 'lucide-vue-next'
import type { CenterTask } from '../../lib/taskCenterApi'
import type { DeviceNodesSnapshot } from '../../lib/deviceNodes'
import { formatRelativeTime, QuotaRing, useUiPreferences } from '../../shared-ui'
import { publicError, taskStatus, useDomainResource } from '../resource'
import { poolPath, poolTag, quotaTiles, tileQuota, type Pool } from '../models/pool'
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
const stats = computed(() => [
  { label: t('overview.active'), icon: Radio, count: work.value && running.value.length, to: { path: '/tasks', query: { view: 'all' } }, tone: 'brand' },
  { label: t('overview.approvals'), icon: ClipboardList, count: work.value && decisions.value && approvals.value.length + conversationApprovals.value.length, to: { path: '/tasks', query: { view: 'approvals' } }, tone: 'warn' },
  { label: t('overview.devices'), icon: Monitor, count: online.value, to: '/devices', tone: 'ok' },
])
const sections = computed(() => [
  { label: t('overview.openWork'), list: unfinished.value, to: '/tasks', icon: CheckCircle2 },
  { label: t('overview.active'), list: running.value, to: '/tasks', icon: Radio },
  { label: t('overview.approvals'), conversations: conversationApprovals.value, list: approvals.value, to: { path: '/tasks', query: { view: 'approvals' } }, icon: ClipboardList },
])
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.overview') }}</h1><p>{{ t('overview.description') }}</p></div>
      <RouterLink class="domain-button" data-tone="brand" to="/workspace">{{ t('overview.workspaceLink') }}<ArrowUpRight :size="15" /></RouterLink>
    </header>
    <div class="domain-metrics">
      <RouterLink v-for="stat in stats" :key="stat.label" :to="stat.to" class="sh-card domain-section overview-link">
        <div class="domain-row domain-split"><span class="domain-badge stat-icon" :data-tone="stat.tone"><component :is="stat.icon" :size="17" /></span><ArrowUpRight :size="14" /></div>
        <div class="domain-muted">{{ stat.label }}</div>
        <strong class="stat-value domain-numeric">{{ stat.count ?? '—' }}</strong>
      </RouterLink>
    </div>
    <article class="sh-card domain-section">
      <header class="domain-header"><h2>{{ t('overview.remaining') }}</h2><RouterLink class="domain-button" to="/models">{{ t('overview.modelsLink') }}<ArrowUpRight :size="14" /></RouterLink></header>
      <p v-if="poolError" class="domain-error" role="alert">{{ publicError(locale, poolError) }}</p>
      <div class="domain-metrics">
        <RouterLink v-for="tile in quotaTiles" :key="tile.id" :to="{ path: '/models', query: { provider: tile.id } }" class="domain-row overview-link overview-ring">
          <QuotaRing :value="tileQuota(pool, tile.id)" :label="t(tile.label)" :tone="tile.tone" />
          <strong>{{ t(tile.label) }}</strong>
        </RouterLink>
      </div>
    </article>
    <div class="domain-columns-even">
      <article v-for="section in sections" :key="section.label" class="sh-card domain-section">
        <header class="domain-header">
          <h2 class="domain-row"><component :is="section.icon" :size="16" />{{ section.label }}</h2>
          <RouterLink class="domain-button" :to="section.to" :aria-label="t('overview.tasksLink')"><ArrowUpRight :size="14" /></RouterLink>
        </header>
        <p v-if="workError" class="domain-error" role="alert">{{ publicError(locale, workError) }}</p>
        <p v-else-if="workLoading && !work" role="status" class="domain-muted">{{ t('common.loading') }}</p>
        <p v-else-if="section.conversations && decisionsError" class="domain-error" role="alert">{{ publicError(locale, decisionsError) }}</p>
        <p v-else-if="!section.list.length && !section.conversations?.length" class="domain-empty">{{ t('common.empty') }}</p>
        <RouterLink v-for="item in section.conversations?.slice(0, 5)" :key="'conversation:' + item.id" :to="section.to" class="domain-row overview-link overview-item">
          <span class="domain-truncate">{{ item.title }}</span>
        </RouterLink>
        <RouterLink v-for="task in section.list.slice(0, 5 - Math.min(5, section.conversations?.length ?? 0))" :key="task.taskId" :to="{ path: '/tasks', query: { task: task.taskId } }" class="domain-row domain-split overview-link overview-item">
          <span class="domain-truncate">{{ task.workspaceId }}<span class="domain-muted"> · {{ formatRelativeTime(locale, task.createdAt) }}</span></span>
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
        <p v-else-if="!devices?.nodes.length" class="domain-empty">{{ t('common.empty') }}</p>
        <div v-for="device in devices?.nodes.slice(0, 5)" :key="device.deviceId" class="domain-row domain-split overview-item">
          <div class="domain-truncate">{{ device.name }}<span class="domain-muted"> · {{ device.platform }}</span></div>
          <span class="domain-badge" :data-tone="device.online ? 'ok' : undefined">{{ t(device.online ? 'common.online' : 'common.offline') }}</span>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.overview-link { color: inherit; text-decoration: none; }
.overview-link:hover { border-color: var(--sh-brand-border); }
.overview-link:focus-visible { outline: 2px solid var(--sh-brand); outline-offset: 2px; }
.stat-icon { padding: 7px; border-radius: 8px; }
.stat-value { font-size: 27px; line-height: 1; }
.overview-ring, .overview-item { padding: 10px; border: 1px solid var(--sh-border); border-radius: 8px; }
</style>
