<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NTabPane, NTabs } from 'naive-ui'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import PageHeader from '../components/PageHeader.vue'
import ShilohGoalTrackerPanel from '../components/ShilohGoalTrackerPanel.vue'
import ShilohJournalPanel from '../components/ShilohJournalPanel.vue'
import ShilohMemoryPanel from '../components/ShilohMemoryPanel.vue'
import ShilohOpenLoopsPanel from '../components/ShilohOpenLoopsPanel.vue'
import ShilohReflectionPanel from '../components/ShilohReflectionPanel.vue'
import ProjectKnowledge from './ProjectKnowledge.vue'

const tabs = [
  'memories',
  'goals',
  'reflections',
  'journal',
  'open-loops',
  'consolidation',
  'knowledge'
] as const
const route = useRoute()
const router = useRouter()
const activeTab = computed(() => tabs.find((tab) => tab === route.query.tab) ?? 'memories')

function selectTab(tab: string | number) {
  void router.replace({ query: { ...route.query, tab }, hash: route.hash })
}
</script>

<template>
  <div class="page-stack">
    <PageHeader
      title="记忆与知识"
      description="检索长期记忆，追踪目标，审阅自省报告并管理项目知识库。"
    />
    <NTabs class="domain-tabs" type="line" :value="activeTab" @update:value="selectTab">
      <NTabPane name="memories" tab="长期记忆" display-directive="show:lazy">
        <ShilohMemoryPanel />
      </NTabPane>
      <NTabPane name="goals" tab="主动追踪" display-directive="show:lazy">
        <ShilohGoalTrackerPanel />
      </NTabPane>
      <NTabPane name="reflections" tab="周度自省" display-directive="show:lazy">
        <ShilohReflectionPanel />
      </NTabPane>
      <NTabPane name="journal" tab="晚间日记" display-directive="show:lazy">
        <ShilohJournalPanel />
      </NTabPane>
      <NTabPane name="open-loops" tab="轻挂念" display-directive="show:lazy">
        <ShilohOpenLoopsPanel />
      </NTabPane>
      <NTabPane name="consolidation" tab="自动沉淀策略" display-directive="show:lazy">
        <section class="panel" aria-label="自动沉淀策略">
          <JarvisSettingsPanel section="memory" />
        </section>
      </NTabPane>
      <NTabPane name="knowledge" tab="项目知识库" display-directive="show:lazy">
        <ProjectKnowledge />
      </NTabPane>
    </NTabs>
  </div>
</template>
