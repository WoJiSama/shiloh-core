<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ArrowUpRight } from 'lucide-vue-next'
import { NTabPane, NTabs, NTag } from 'naive-ui'
import HostReadiness from '../components/HostReadiness.vue'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import PageHeader from '../components/PageHeader.vue'
import ShilohGroupGovernancePanel from '../components/ShilohGroupGovernancePanel.vue'
import { workspaceFeatureEntries, workspaceFeaturePath } from '../lib/navigation'
import { useShilohText } from '../lib/shilohI18n'
import { capability, workspace } from '../lib/workspace'
import { connectionStateLabel, statusLabel } from '../lib/workspaceModel'
import { accountReference, namedId } from '../lib/workspaceNames'

const { s, fmt } = useShilohText()
const data = workspace.data
const entries = workspaceFeatureEntries('/channels').filter(([feature]) => feature !== 'groups')
const tabs = ['overview', 'qq-kernel', 'governance'] as const
const route = useRoute()
const router = useRouter()
const activeTab = computed(() => tabs.find((tab) => tab === route.query.tab) ?? 'overview')

function selectTab(tab: string | number) {
  void router.replace({ query: { ...route.query, tab }, hash: route.hash })
}
</script>

<template>
  <div class="page-stack">
    <PageHeader :title="s.pages.channelsTitle" :description="s.pages.channelsDesc" />
    <NTabs class="domain-tabs" type="line" :value="activeTab" @update:value="selectTab">
      <NTabPane name="overview" :tab="s.pages.channelTabOverview" display-directive="show:lazy">
        <div class="page-stack">
          <section class="panel">
            <div class="panel-heading">
              <h2>{{ s.pages.platformConnections }}</h2>
              <RouterLink to="/connections" class="panel-link">
                {{ s.pages.manageConnections }} <ArrowUpRight :size="16" aria-hidden="true" />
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
                  {{ fmt(s.pages.conversationsSuffix, { count: connection.conversationCount }) }}</small
                >
              </span>
              <span class="status-label">
                <span class="status-dot" :data-state="connection.state" aria-hidden="true" />
                {{ connectionStateLabel(connection.state) }}
              </span>
            </RouterLink>
            <p v-if="!data?.connections.length" class="empty-note">
              {{ data ? s.pages.noConnections : s.pages.cannotReadConnections }}
            </p>
          </section>
          <div class="resource-grid">
            <RouterLink
              v-for="[feature, item] in entries"
              :key="feature"
              :to="workspaceFeaturePath(feature)"
              class="panel resource-card"
            >
              <div class="panel-heading">
                <h2>{{ feature === 'conversation' ? s.pages.conversationSettings : item.label }}</h2>
                <ArrowUpRight :size="16" aria-hidden="true" />
              </div>
              <p>{{ item.hint }}</p>
              <NTag
                size="small"
                :type="capability(item.operation).status === 'available' ? 'success' : 'default'"
              >
                {{ statusLabel(capability(item.operation).status) }}
              </NTag>
            </RouterLink>
          </div>
        </div>
      </NTabPane>
      <NTabPane name="qq-kernel" :tab="s.pages.channelTabQqKernel" display-directive="show:lazy">
        <section class="panel" :aria-label="s.pages.channelTabQqKernel">
          <JarvisSettingsPanel section="qq" />
        </section>
      </NTabPane>
      <NTabPane name="governance" :tab="s.pages.channelTabGovernance" display-directive="show:lazy">
        <ShilohGroupGovernancePanel />
      </NTabPane>
    </NTabs>
  </div>
</template>
