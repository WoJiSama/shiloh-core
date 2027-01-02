<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ArrowUpRight, Cable } from 'lucide-vue-next'
import { NTabPane, NTabs } from 'naive-ui'
import HostReadiness from '../components/HostReadiness.vue'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import PageHeader from '../components/PageHeader.vue'
import ShilohGroupGovernancePanel from '../components/ShilohGroupGovernancePanel.vue'
import { workspaceFeatureEntries, workspaceFeaturePath, type WorkspaceFeature } from '../lib/navigation'
import { useShilohText } from '../lib/shilohI18n'
import { capability, workspace } from '../lib/workspace'
import { connectionStateLabel, statusLabel } from '../lib/workspaceModel'
import { accountReference, namedId } from '../lib/workspaceNames'
import './workbenchPages.css'

const { s, isEn, fmt, formatCount } = useShilohText()
const data = workspace.data
const entries = workspaceFeatureEntries('/channels').filter(([feature]) => feature !== 'groups')
const tabs = ['overview', 'qq-kernel', 'governance'] as const
const paneLabels = computed(() => ({
  overview: s.value.pages.channelTabOverview,
  'qq-kernel': s.value.pages.channelTabQqKernel,
  governance: s.value.pages.channelTabGovernance,
}))
const route = useRoute()
const router = useRouter()
const activeTab = computed(() => tabs.find((tab) => tab === route.query.tab) ?? 'overview')
const englishFeatures: Partial<Record<WorkspaceFeature, { title: string; description: string }>> = {
  commands: { title: 'Dice', description: 'Configure dice rolls and limits.' },
  games: { title: 'Games', description: 'Manage lateral thinking puzzles, Umamusume, and Delta Force settings.' },
  pipeline: { title: 'Messages & forwarding', description: 'Review message tasks and delivery status.' },
  conversation: { title: 'Conversation settings', description: 'Manage direct messages and when Hespera joins conversations.' },
  'group-admin': { title: 'Group management', description: 'Manage moderation, long messages, and settings for individual groups.' },
}
const englishConnectionStates = { connected: 'Connected', disconnected: 'Disconnected', unknown: 'Status unknown' }
const englishCapabilityStates = {
  available: 'Available', forbidden: 'Access required', unavailable: 'Unavailable', 'restart-required': 'Restart pending',
}
const featureCards = computed(() => entries.map(([feature, item]) => ({
  feature,
  state: capability(item.operation).status,
  copy: (isEn.value ? englishFeatures[feature] : undefined) ?? {
    title: feature === 'conversation' ? s.value.pages.conversationSettings : item.label,
    description: item.hint,
  },
})))

function selectTab(tab: string | number) {
  void router.replace({ query: { ...route.query, tab }, hash: route.hash })
}
</script>

<template>
  <div class="page-stack workbench-page">
    <PageHeader :title="s.pages.channelsTitle" :description="s.pages.channelsDesc" />
    <NTabs class="domain-tabs" type="line" size="small" :tab-style="{ padding: 0 }" :value="activeTab" @update:value="selectTab">
      <NTabPane v-for="tab in tabs" :key="tab" :name="tab" :tab="paneLabels[tab]" display-directive="show:lazy">
        <template #tab>
          <button type="button" class="workbench-tab-label" :aria-current="activeTab === tab || undefined">{{ paneLabels[tab] }}</button>
        </template>
        <div v-if="tab === 'overview'" class="domain-stack">
          <section class="sh-card domain-section connections-section" aria-labelledby="platform-connections-heading">
            <div class="wb-section-head">
              <h2 id="platform-connections-heading" class="wb-section-title"><Cable :size="16" aria-hidden="true" />{{ s.pages.platformConnections }}</h2>
              <RouterLink to="/connections" class="wb-ghost-btn" data-tone="brand">
                {{ s.pages.manageConnections }} <ArrowUpRight :size="15" aria-hidden="true" />
              </RouterLink>
            </div>
            <HostReadiness />
            <RouterLink
              v-for="connection in data?.connections"
              :key="connection.id"
              :to="`/connections/${encodeURIComponent(connection.id)}`"
              class="workspace-list-row"
            >
              <span class="row-main">
                <strong>{{ namedId(connection.id, connection.name) }}</strong>
                <small
                  >{{ accountReference(connection.account) }} ·
                  {{ fmt(s.pages.conversationsSuffix, { count: formatCount(connection.conversationCount) }) }}</small
                >
              </span>
              <span class="domain-badge" :data-tone="connection.state === 'connected' ? 'ok' : connection.state === 'disconnected' ? 'warn' : undefined">
                {{ isEn ? englishConnectionStates[connection.state] : connectionStateLabel(connection.state) }}
              </span>
            </RouterLink>
            <p v-if="!data?.connections.length" class="domain-empty">
              {{ data ? s.pages.noConnections : s.pages.cannotReadConnections }}
            </p>
          </section>
          <div class="wb-card-grid channel-features">
            <RouterLink
              v-for="{ feature, state, copy } in featureCards"
              :key="feature"
              :to="workspaceFeaturePath(feature)"
              class="wb-tile channel-feature"
            >
              <div class="wb-tile-head">
                <h2 class="wb-tile-title">{{ copy.title }}</h2>
                <ArrowUpRight :size="15" aria-hidden="true" />
              </div>
              <p class="wb-tile-body">{{ copy.description }}</p>
              <div class="wb-tile-foot">
                <span class="domain-badge" :data-tone="state === 'available' ? 'ok' : undefined">
                  {{ isEn ? englishCapabilityStates[state] : statusLabel(state) }}
                </span>
              </div>
            </RouterLink>
          </div>
        </div>
        <section v-else-if="tab === 'qq-kernel'" class="sh-card domain-section" :aria-label="paneLabels[tab]">
          <JarvisSettingsPanel section="qq" />
        </section>
        <ShilohGroupGovernancePanel v-else />
      </NTabPane>
    </NTabs>
  </div>
</template>

<style scoped>
.connections-section { gap: 0; }
.connections-section > .wb-section-head { padding-bottom: 8px; }
.connections-section > .workspace-list-row { padding-block: 9px; }
.channel-features { grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); }
.channel-feature { color: var(--sh-text); overflow-wrap: anywhere; text-decoration: none; }
.channel-feature:hover { border-color: var(--sh-brand-border); }
.channel-feature:hover .wb-tile-title { color: var(--sh-brand); }
.channel-feature:focus-visible { outline: 2px solid var(--sh-brand); outline-offset: 2px; }
.channel-feature .wb-tile-head svg { color: var(--sh-text-3); flex: none; }
</style>
