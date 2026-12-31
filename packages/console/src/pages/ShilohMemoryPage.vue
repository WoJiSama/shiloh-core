<script setup lang="ts">
import PageHeader from '../components/PageHeader.vue'
import ShilohMemoryPanel from '../components/ShilohMemoryPanel.vue'
import { useShilohText } from '../lib/shilohI18n'

const { s } = useShilohText()
</script>

<template>
  <div class="page-stack">
    <PageHeader
      :title="s.pages.memoryTitle"
      :description="s.pages.memoryDesc"
    />
    <ShilohMemoryPanel />
  </div>
</template>
