<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { NAlert, NButton } from 'naive-ui'
import { api } from '../lib/api'
import { consoleRestart } from '../lib/consoleRestart'
import HostRestartButton from './HostRestartButton.vue'
const banner = ref<HTMLElement>()
const showBanner = computed(() => consoleRestart.blocked.value && consoleRestart.state.phase !== 'saving')
const checking = ref(false),
  error = ref('')
const visible = ref(false)
let checkRequest: AbortController | undefined
const title = computed(() =>
  consoleRestart.state.recoveryRequired
    ? '配置事务需要离线恢复'
    : consoleRestart.state.phase === 'uncertain'
      ? '保存结果待核对'
      : '配置已保存，需重启服务后生效'
)
async function check(automatic = false) {
  if (document.hidden || checkRequest) return
  const controller = new AbortController()
  checkRequest = controller
  checking.value = true
  if (!automatic) error.value = ''
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)])
    await api('/api/config-state', { signal })
  } catch {
    if (!automatic && !controller.signal.aborted) {
      error.value = '暂时无法核对服务状态，草稿与编辑锁已保留。'
    }
  } finally {
    if (checkRequest === controller) {
      checkRequest = undefined
      checking.value = false
    }
  }
}

function cancelCheck() {
  checkRequest?.abort()
  checkRequest = undefined
  checking.value = false
}

function updateVisibility() {
  visible.value = !document.hidden
  if (!visible.value) cancelCheck()
}

onMounted(() => {
  updateVisibility()
  document.addEventListener('visibilitychange', updateVisibility)
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', updateVisibility)
  cancelCheck()
})

watch(
  () => [consoleRestart.state.phase, consoleRestart.state.recoveryRequired] as const,
  () => {
    error.value = ''
    if (showBanner.value) void nextTick(() => {
      const element = banner.value
      if (element && element.getBoundingClientRect().top < 0) element.scrollIntoView?.({ block: 'start' })
    })
  },
  { immediate: true }
)
watch(
  () => [consoleRestart.state.phase, consoleRestart.state.recoveryRequired, visible.value] as const,
  ([phase, recovery, isVisible], _previous, onCleanup) => {
    if (!isVisible || recovery || (phase !== 'restart-required' && phase !== 'uncertain')) return
    const deadline = Date.now() + 60_000
    const timer = setInterval(() => {
      if (document.hidden) return
      if (Date.now() >= deadline) {
        clearInterval(timer)
        error.value = '服务暂未确认恢复。请检查运行状态，必要时手动重启。草稿已保留。'
        return
      }
      void check(true)
    }, 2_000)
    onCleanup(() => {
      clearInterval(timer)
      cancelCheck()
    })
  }
)
</script>
<template>
  <div v-if="showBanner" ref="banner" class="config-restart-banner" role="status">
    <NAlert type="warning" :title="title" :show-icon="false">
      <p v-if="consoleRestart.state.recoveryRequired">
        配置事务尚未完成，请停止服务并按事务恢复流程离线处理；本页面不提供在线恢复。恢复后启动新进程并检查状态，确认配置完整加载后再继续编辑。草稿会保留。
      </p>
      <p v-else-if="consoleRestart.state.phase === 'uncertain'">
        请勿重复保存。控制台正在核对服务状态，未提交的草稿会保留。
      </p>
      <p v-else>执行已暂停。服务加载新配置后会自动恢复编辑，其他页面的草稿会保留。</p>
      <div class="restart-actions">
        <NButton size="small" :loading="checking" @click="check()">检查服务状态</NButton>
        <HostRestartButton />
      </div>
      <p v-if="error">{{ error }}</p>
    </NAlert>
  </div>
</template>
<style scoped>
.config-restart-banner {
  background: var(--c-bg);
  padding: 12px clamp(12px, 3vw, 32px) 0;
  scroll-margin-top: var(--topbar-h);
  overflow-wrap: anywhere;
}
.restart-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.config-restart-banner p {
  margin: 0 0 8px;
}
</style>
