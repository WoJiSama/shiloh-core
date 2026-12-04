<script setup lang="ts">
import { NTabPane, NTabs } from 'naive-ui'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import PageHeader from '../components/PageHeader.vue'
import ShilohMemoryPanel from '../components/ShilohMemoryPanel.vue'
import ProjectKnowledge from './ProjectKnowledge.vue'
</script>

<template>
  <div class="page-stack">
    <PageHeader title="记忆与知识" description="检索长期记忆，配置自动沉淀并管理项目知识库。" />
    <NTabs class="domain-tabs" type="line" default-value="memories">
      <NTabPane name="memories" tab="长期记忆" display-directive="show">
        <ShilohMemoryPanel />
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
