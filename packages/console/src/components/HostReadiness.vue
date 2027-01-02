<script setup lang="ts">
import { computed, watch } from 'vue'
import { api } from '../lib/api'
import { useOpsResource } from '../lib/operations'
import { useShilohText } from '../lib/shilohI18n'
import { capability, workspace } from '../lib/workspace'

const state = useOpsResource((signal) => capability('host.readiness').status !== 'available' ? Promise.resolve(null) : api<{ ready: boolean; accounts: {
  connectionId: string; state: 'ready' | 'recovering' | 'disconnected'
}[] }>('/api/host/readiness', { signal }))
const { isEn } = useShilohText()
const labels = computed(() => isEn.value ? {
  ready: 'Ready', recovering: 'Recovering', disconnected: 'QQ disconnected',
  failure: 'Unable to check scheduler status.', running: 'Scheduler running', starting: 'Scheduler starting or waiting for configuration',
} : {
  ready: '就绪', recovering: '正在恢复', disconnected: 'QQ 未连接',
  failure: '暂时无法核对调度状态。', running: '调度已启动', starting: '调度正在初始化或等待加载配置',
})
watch(() => [workspace.data.value?.observedAt, capability('host.readiness').status] as const, ([, status]) => {
  if (status === 'available') void state.refresh()
}, { immediate: true })
</script>

<template>
  <p v-if="state.error.value" class="domain-error" role="alert">{{ labels.failure }}</p>
  <div v-else-if="state.data.value" class="workspace-list-row">
    <span class="row-main">
      <strong>{{ state.data.value.ready ? labels.running : labels.starting }}</strong>
      <small v-for="account in state.data.value.accounts" :key="account.connectionId">
        {{ account.connectionId }} · {{ labels[account.state] }}
      </small>
    </span>
    <span v-if="state.data.value.ready" class="domain-badge" data-tone="ok">{{ labels.ready }}</span>
  </div>
</template>
