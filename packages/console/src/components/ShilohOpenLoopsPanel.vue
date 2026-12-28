<script setup lang="ts">
import { ref } from 'vue'
import { NAlert, NButton, NEmpty, NSpace, NSpin, NTag } from 'naive-ui'
import {
  fetchJarvisOpenLoops,
  setJarvisOpenLoopStatus,
  type OpenLoopStatus
} from '../lib/jarvisPhase9Api'
import { errorText, useOpsResource } from '../lib/operations'

const states = {
  open: { label: '待跟进', type: 'info' },
  mentioned: { label: '已提及', type: 'warning' },
  resolved: { label: '已完成', type: 'success' },
  expired: { label: '已过期', type: 'default' }
} as const satisfies Record<OpenLoopStatus, { label: string; type: string }>
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const { data, loading, error, refresh } = useOpsResource((signal) =>
  fetchJarvisOpenLoops({ signal })
)
const updating = ref<string>()
const actionError = ref('')

async function changeStatus(id: string, status: 'resolved' | 'dismissed') {
  if (updating.value || loading.value) return
  updating.value = id
  actionError.value = ''
  try {
    const { openLoop } = await setJarvisOpenLoopStatus(id, status)
    if (data.value) {
      data.value = {
        openLoops: data.value.openLoops.map((item) => (item.id === id ? openLoop : item))
      }
    }
  } catch (cause) {
    actionError.value = errorText(cause)
  } finally {
    updating.value = undefined
  }
}
</script>

<template>
  <section class="panel open-loops-panel" aria-label="轻挂念">
    <header class="panel-heading">
      <h2>轻挂念</h2>
      <NButton size="small" secondary :loading="loading" :disabled="!!updating" @click="refresh"
        >刷新</NButton
      >
    </header>
    <NAlert v-if="error || actionError" type="error">{{ actionError || error }}</NAlert>
    <NSpin v-if="loading && !data" size="small" aria-label="正在加载轻挂念" />
    <NEmpty v-else-if="!error && !data?.openLoops.length" description="暂无轻挂念" />
    <article v-for="loop in data?.openLoops" :key="loop.id" class="open-loop">
      <header class="panel-heading">
        <h3>{{ loop.topic }}</h3>
        <NTag size="small" :bordered="false" :type="states[loop.status].type">{{
          states[loop.status].label
        }}</NTag>
      </header>
      <p class="muted">
        对象 {{ loop.subjectId }} · 跟进时间 {{ time.format(loop.followUpAfter) }}
      </p>
      <NSpace v-if="loop.status === 'open' || loop.status === 'mentioned'" size="small">
        <NButton
          size="tiny"
          secondary
          :disabled="loading || !!updating"
          @click="changeStatus(loop.id, 'resolved')"
        >
          标记已完成
        </NButton>
        <NButton
          size="tiny"
          quaternary
          :disabled="loading || !!updating"
          @click="changeStatus(loop.id, 'dismissed')"
        >
          忽略
        </NButton>
      </NSpace>
    </article>
  </section>
</template>

<style scoped>
.open-loops-panel,
.open-loop {
  display: grid;
  gap: var(--sp-3);
}
.open-loop {
  padding: var(--sp-4);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  overflow-wrap: anywhere;
}
.open-loop h3,
.open-loop p {
  margin: 0;
}
.open-loop h3 {
  font-size: 14px;
}
</style>
