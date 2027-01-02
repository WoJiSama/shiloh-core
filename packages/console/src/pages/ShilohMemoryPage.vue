<script setup lang="ts">
import PageHeader from '../components/PageHeader.vue'
import ShilohMemoryPanel from '../components/ShilohMemoryPanel.vue'
import { useShilohText } from '../lib/shilohI18n'
import './workbenchPages.css'

const { s } = useShilohText()
</script>

<template>
  <div class="page-stack workbench-page">
    <PageHeader
      :title="s.pages.memoryTitle"
      :description="s.pages.memoryDesc"
    />
    <ShilohMemoryPanel />
  </div>
</template>
