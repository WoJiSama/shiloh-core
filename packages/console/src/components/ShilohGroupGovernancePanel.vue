<script setup lang="ts">
import { computed, ref } from 'vue'
import { RefreshCw } from 'lucide-vue-next'
import { NAlert, NButton, NTag, NSelect, NPopconfirm } from 'naive-ui'
import {
  fetchJarvisGovernanceStatus,
  resolveJarvisGovernanceChallenge,
  type GroupGovernancePendingVerification,
  type GroupGovernanceChallengeResolution,
  type GroupGovernanceOutcome,
  type GroupGovernanceTrigger
} from '../lib/governanceApi'
import { errorText, useOpsResource } from '../lib/operations'
import { useSafeMessage, useShilohText } from '../lib/shilohI18n'
import JarvisSettingsPanel from './JarvisSettingsPanel.vue'

const { s, fmt, formatDateTimeMedium, formatCount } = useShilohText()
const toast = useSafeMessage()

const outcomeTypes = {
  verified: 'success',
  prompted: 'info',
  warned: 'warning',
  muted: 'warning',
  recalled_and_muted: 'warning',
  allowed: 'success',
  cancelled: 'default',
  timeout_flagged: 'warning',
  dry_run: 'default',
  error: 'error'
} as const satisfies Record<GroupGovernanceOutcome, string>
const moduleKeys = ['joinVerificationEnabled', 'burstEnabled', 'adGuardEnabled'] as const
const triggerKeys: readonly GroupGovernanceTrigger[] = [
  'join_challenge',
  'join_verified',
  'join_timeout',
  'join_resolved',
  'burst_flood',
  'ad_guard'
]
const outcomeKeys: readonly GroupGovernanceOutcome[] = [
  'verified',
  'prompted',
  'warned',
  'muted',
  'recalled_and_muted',
  'allowed',
  'cancelled',
  'timeout_flagged',
  'dry_run',
  'error'
]

const PAGE_SIZE = 20
const selectedGroup = ref<string | null>(null)
const triggerFilter = ref<string | null>(null)
const outcomeFilter = ref<string | null>(null)
const visibleLimit = ref(PAGE_SIZE)
const resolvingIds = ref<Record<string, boolean>>({})
const actionError = ref('')

const { data, loading, error, refresh } = useOpsResource((signal) =>
  fetchJarvisGovernanceStatus({ signal, groupId: selectedGroup.value ?? undefined })
)

const groups = computed(() =>
  (data.value?.groups ?? [])
    .filter(({ enabled }) => enabled)
    .map((group) => ({
      ...group,
      modules: moduleKeys
        .filter((key) => group[key])
        .map((key) => s.value.governance.modules[key])
    }))
)

const selectedOnly = (item: { groupId: string }) =>
  !selectedGroup.value || item.groupId === selectedGroup.value

const filteredEvents = computed(() =>
  (data.value?.events ?? [])
    .filter(selectedOnly)
    .filter((event) => !triggerFilter.value || event.trigger === triggerFilter.value)
    .filter((event) => !outcomeFilter.value || event.outcome === outcomeFilter.value)
    .sort((a, b) => b.occurredAt - a.occurredAt)
)
const events = computed(() => filteredEvents.value.slice(0, visibleLimit.value))
const remainingEvents = computed(() => Math.max(0, filteredEvents.value.length - events.value.length))
const pending = computed(() => (data.value?.pendingVerifications ?? []).filter(selectedOnly))

const groupOptions = computed(() =>
  (data.value?.groups ?? []).map(({ groupId }) => ({
    value: groupId,
    label: fmt(s.value.governance.groupLabel, { id: groupId })
  }))
)
const triggerOptions = computed(() =>
  triggerKeys.map((value) => ({ value, label: s.value.governance.triggers[value] }))
)
const outcomeOptions = computed(() =>
  outcomeKeys.map((value) => ({ value, label: s.value.governance.outcomes[value] }))
)

function selectGroup(groupId: string | null) {
  selectedGroup.value = groupId
  visibleLimit.value = PAGE_SIZE
  actionError.value = ''
  void refresh()
}

function resetPageLimit() {
  visibleLimit.value = PAGE_SIZE
}

function scrollToSettings() {
  const target = document.getElementById('governance-settings-title')
  target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
}

function isResolving(challengeId: string) {
  return Boolean(resolvingIds.value[challengeId])
}

async function resolve(
  item: GroupGovernancePendingVerification,
  action: GroupGovernanceChallengeResolution['action']
) {
  if (isResolving(item.challengeId) || loading.value) return
  resolvingIds.value = { ...resolvingIds.value, [item.challengeId]: true }
  actionError.value = ''
  try {
    const { groupId, userId, challengeId } = item
    await resolveJarvisGovernanceChallenge({ groupId, userId, challengeId, action })
    toast.success(
      action === 'allow'
        ? s.value.governance.allowSuccess
        : s.value.governance.cancelChallengeSuccess
    )
  } catch (cause) {
    actionError.value = errorText(cause)
  } finally {
    await refresh()
    const next = { ...resolvingIds.value }
    delete next[item.challengeId]
    resolvingIds.value = next
  }
}
</script>

<template>
  <div class="page-stack">
    <section class="panel governance-status" aria-labelledby="governance-status-title">
      <div class="panel-heading">
        <div class="toolbar">
          <h2 id="governance-status-title">{{ s.governance.statusTitle }}</h2>
          <NTag v-if="data" size="small" :type="data.enabled ? 'success' : 'default'">
            {{ data.enabled ? s.common.enabled : s.common.disabled }}
          </NTag>
        </div>
        <NButton size="small" secondary :loading="loading" :disabled="loading" @click="refresh">
          <template #icon><RefreshCw :size="14" aria-hidden="true" /></template>
          {{ s.common.refresh }}
        </NButton>
      </div>
      <NAlert v-if="error" type="error" :title="s.governance.loadErrorTitle">{{ error }}</NAlert>
      <p v-if="loading && !data" class="empty-note" role="status">{{ s.governance.loadingStatus }}</p>
      <p v-else-if="data && !data.available" class="empty-note">{{ s.governance.unavailable }}</p>
      <template v-else-if="data">
        <div v-if="groups.length" class="governance-groups">
          <article v-for="group in groups" :key="group.groupId" class="governance-group">
            <div class="panel-heading">
              <h3 class="tabular">{{ fmt(s.governance.groupLabel, { id: group.groupId }) }}</h3>
              <NTag
                size="small"
                :type="!data.enabled ? 'default' : group.dryRun ? 'warning' : 'success'"
              >
                {{
                  !data.enabled
                    ? s.common.stopped
                    : group.dryRun
                      ? s.governance.dryRun
                      : s.governance.active
                }}
              </NTag>
            </div>
            <div v-if="group.modules.length" class="toolbar">
              <NTag v-for="module in group.modules" :key="module" size="small" :bordered="false">
                {{ module }}
              </NTag>
            </div>
            <p v-else class="muted">{{ s.governance.noModules }}</p>
            <dl class="governance-counts tabular">
              <div>
                <dt>{{ s.governance.pendingCount }}</dt>
                <dd>{{ formatCount(group.pendingVerifications) }}</dd>
              </div>
              <div>
                <dt>{{ s.governance.recentTriggers }}</dt>
                <dd>{{ formatCount(group.recentTriggerCount) }}</dd>
              </div>
            </dl>
          </article>
        </div>
        <div v-else class="governance-empty-rules">
          <p class="empty-note">{{ s.governance.emptyRules }}</p>
          <NButton size="small" type="primary" secondary @click="scrollToSettings">
            {{ s.governance.createRuleBtn }}
          </NButton>
        </div>
      </template>
    </section>

    <section class="panel" aria-labelledby="governance-audit-title">
      <div class="panel-heading governance-audit-header">
        <h2 id="governance-audit-title">{{ s.governance.auditTitle }}</h2>
        <div class="governance-filters">
          <NSelect
            class="governance-group-select"
            :value="selectedGroup"
            :options="groupOptions"
            :disabled="loading"
            clearable
            :placeholder="s.governance.allGroups"
            :aria-label="s.governance.groupFilterAria"
            @update:value="selectGroup"
          />
          <NSelect
            v-model:value="triggerFilter"
            class="governance-filter-select"
            :options="triggerOptions"
            clearable
            :placeholder="s.governance.allTriggers"
            :aria-label="s.governance.triggerFilterAria"
            @update:value="resetPageLimit"
          />
          <NSelect
            v-model:value="outcomeFilter"
            class="governance-filter-select"
            :options="outcomeOptions"
            clearable
            :placeholder="s.governance.allOutcomes"
            :aria-label="s.governance.outcomeFilterAria"
            @update:value="resetPageLimit"
          />
        </div>
      </div>
      <h3>{{ s.governance.pendingListTitle }}</h3>
      <NAlert v-if="actionError" type="error">{{ actionError }}</NAlert>
      <ul v-if="pending.length" class="governance-audit">
        <li v-for="item in pending" :key="item.challengeId" class="governance-event">
          <div class="governance-event-heading">
            <div>
              {{ fmt(s.governance.groupLabel, { id: item.groupId }) }} ·
              {{ item.userName || item.userId }}
            </div>
            <time :datetime="new Date(item.expiresAt).toISOString()">
              {{ fmt(s.governance.expiresAt, { time: formatDateTimeMedium(item.expiresAt) }) }}
            </time>
          </div>
          <div class="toolbar">
            <NTag v-if="item.dryRun" size="small" type="warning">{{ s.governance.dryRun }}</NTag>
            <NButton
              size="small"
              secondary
              :loading="isResolving(item.challengeId)"
              :disabled="loading || isResolving(item.challengeId)"
              @click="resolve(item, 'allow')"
            >
              {{ s.governance.allowBtn }}
            </NButton>
            <NPopconfirm
              :positive-text="s.common.confirm"
              :negative-text="s.common.back"
              @positive-click="resolve(item, 'cancel')"
            >
              <template #trigger>
                <NButton
                  size="small"
                  :disabled="loading || isResolving(item.challengeId)"
                >
                  {{ s.governance.cancelChallengeBtn }}
                </NButton>
              </template>
              {{ s.governance.cancelChallengeMessage }}
            </NPopconfirm>
          </div>
        </li>
      </ul>
      <p v-else class="empty-note">{{ s.governance.noPending }}</p>
      <h3>{{ s.governance.auditEventsTitle }}</h3>
      <template v-if="events.length">
        <ol class="governance-audit">
          <li v-for="event in events" :key="event.id" class="governance-event">
            <div class="governance-event-heading">
              <div class="toolbar">
                <NTag size="small" :bordered="false">
                  {{ s.governance.triggers[event.trigger] }}
                </NTag>
                <NTag size="small" :type="outcomeTypes[event.outcome]">
                  {{ s.governance.outcomes[event.outcome] }}
                </NTag>
                <NTag v-if="event.dryRun" size="small" type="warning">
                  {{ s.governance.dryRun }}
                </NTag>
              </div>
              <time class="muted tabular" :datetime="new Date(event.occurredAt).toISOString()">
                {{ formatDateTimeMedium(event.occurredAt) }}
              </time>
            </div>
            <div class="muted tabular">
              {{ fmt(s.governance.groupLabel, { id: event.groupId }) }} ·
              {{ fmt(s.governance.userLabel, { id: event.userId }) }}
            </div>
            <p class="governance-audit-detail">{{ event.detail }}</p>
          </li>
        </ol>
        <div class="governance-audit-footer">
          <small class="muted">
            {{
              fmt(s.governance.showingCount, {
                shown: formatCount(events.length),
                total: formatCount(filteredEvents.length)
              })
            }}
          </small>
          <NButton
            v-if="remainingEvents > 0"
            size="small"
            secondary
            @click="visibleLimit += PAGE_SIZE"
          >
            {{ fmt(s.governance.loadMore, { count: formatCount(remainingEvents) }) }}
          </NButton>
        </div>
      </template>
      <p v-else class="empty-note">
        {{
          !data?.available
            ? loading
              ? s.governance.loadingAudit
              : s.governance.auditUnavailable
            : (data.events.length > 0)
              ? s.governance.noAuditFiltered
              : s.governance.noAudit
        }}
      </p>
    </section>

    <section class="panel" aria-labelledby="governance-settings-title">
      <h2 id="governance-settings-title">{{ s.governance.rulesTitle }}</h2>
      <JarvisSettingsPanel section="governance" @saved="refresh" />
    </section>
  </div>
</template>

<style scoped>
.governance-audit-header {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-3);
  align-items: center;
  justify-content: space-between;
}
.governance-filters {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
}
.governance-group-select,
.governance-filter-select {
  min-width: 150px;
}
.governance-empty-rules {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
}
.governance-groups {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--sp-3);
}
.governance-group {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  padding: var(--sp-3);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-surface);
  overflow-wrap: anywhere;
}
.governance-group .panel-heading {
  margin-bottom: 0;
}
.governance-counts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-3) var(--sp-5);
  margin: auto 0 0;
}
.governance-counts dt {
  color: var(--c-muted);
  font-size: 12px;
}
.governance-counts dd {
  margin: 0;
  font-size: 18px;
  font-weight: 650;
}
.governance-audit {
  margin: var(--sp-2) 0 0;
  padding: 0;
  list-style: none;
}
.governance-event {
  display: grid;
  gap: var(--sp-1);
  padding-block: var(--sp-3);
  border-bottom: 1px solid var(--c-border);
  overflow-wrap: anywhere;
}
.governance-event:last-child {
  padding-bottom: 0;
  border: 0;
}
.governance-event-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
}
.governance-event-heading time {
  font-size: 12px;
}
.governance-audit-detail {
  white-space: pre-wrap;
}
.governance-audit-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  margin-top: var(--sp-3);
}
@media (max-width: 1024px) {
  .governance-groups {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 768px) {
  .governance-groups {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
