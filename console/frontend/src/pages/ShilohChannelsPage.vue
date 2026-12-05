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
import { capability, workspace } from '../lib/workspace'
import { connectionStateLabel, statusLabel } from '../lib/workspaceModel'
import { accountReference, namedId } from '../lib/workspaceNames'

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
    <PageHeader title="渠道与群聊" description="管理 QQ 登录、群聊规则与渠道功能。" />
    <NTabs class="domain-tabs" type="line" :value="activeTab" @update:value="selectTab">
      <NTabPane name="overview" tab="连接与群功能" display-directive="show:lazy">
        <div class="page-stack">
          <section class="panel">
            <div class="panel-heading">
              <h2>平台连接</h2>
              <RouterLink to="/connections" class="panel-link">
                管理连接 <ArrowUpRight :size="16" aria-hidden="true" />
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
                  {{ connection.conversationCount }} 个会话</small
                >
              </span>
              <span class="status-label">
                <span class="status-dot" :data-state="connection.state" aria-hidden="true" />
                {{ connectionStateLabel(connection.state) }}
              </span>
            </RouterLink>
            <p v-if="!data?.connections.length" class="empty-note">
              {{ data ? '尚无平台连接' : '暂时无法读取渠道连接' }}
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
                <h2>{{ feature === 'conversation' ? '对话设置' : item.label }}</h2>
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
      <NTabPane name="qq-kernel" tab="QQ 内核与单群策略" display-directive="show:lazy">
        <section class="panel" aria-label="QQ 内核与单群策略">
          <JarvisSettingsPanel section="qq" />
        </section>
      </NTabPane>
      <NTabPane name="governance" tab="事件驱动群治理" display-directive="show:lazy">
        <ShilohGroupGovernancePanel />
      </NTabPane>
    </NTabs>
  </div>
</template>
