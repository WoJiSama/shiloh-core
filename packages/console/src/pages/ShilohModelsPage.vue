<script setup lang="ts">
import { ArrowUpRight } from 'lucide-vue-next'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import PageHeader from '../components/PageHeader.vue'
import { workspaceFeatureEntries, workspaceFeaturePath } from '../lib/navigation'

const entries = workspaceFeatureEntries('/models')
</script>

<template>
  <div class="page-stack">
    <PageHeader title="模型与工具" description="管理 AI 模型渠道、生图工具和 MCP 服务。" />
    <div class="workspace-columns">
      <RouterLink
        v-for="[feature, item] in entries"
        :key="feature"
        :to="workspaceFeaturePath(feature)"
        class="panel resource-card"
      >
        <div class="panel-heading">
          <h2>{{ feature === 'ai' ? 'AI 模型渠道' : '生图工作台' }}</h2>
          <ArrowUpRight :size="16" aria-hidden="true" />
        </div>
        <p>{{ item.hint }}</p>
      </RouterLink>
    </div>
    <section class="panel" aria-labelledby="mcp-management-title">
      <h2 id="mcp-management-title">MCP 工具生态管理</h2>
      <JarvisSettingsPanel section="mcp" />
    </section>
  </div>
</template>
