<script setup lang="ts">
import PageHeader from '../components/PageHeader.vue'
import ShilohMemoryPanel from '../components/ShilohMemoryPanel.vue'
</script>

<template>
  <div class="page-stack">
    <PageHeader
      title="长期记忆"
      description="检索、审阅与管理长期记忆条目。"
    />
    <ShilohMemoryPanel />
  </div>
</template>
