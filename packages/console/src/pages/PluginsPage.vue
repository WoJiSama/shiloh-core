<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { NAlert, NButton, NCard, NTag } from 'naive-ui'
import { Package, Puzzle, RefreshCw } from 'lucide-vue-next'
import CapabilityGate from '../components/CapabilityGate.vue'
import PackSchemaForm from '../components/PackSchemaForm.vue'
import PageHeader from '../components/PageHeader.vue'
import PageState from '../components/PageState.vue'
import { api } from '../lib/api'
import { errorText, useOpsResource } from '../lib/operations'
import type { PackInput } from '../lib/packSchema'
import { usePluginLabels } from '../lib/pluginLabels'
import { useUiPreferences } from '../shared-ui'
import { capability } from '../lib/workspace'

interface Plugin {
  id: string
  version: string
  kind: string
  phase: string
  capabilities: string[]
}

interface Pack {
  id: string
  capabilityId: string
  schema: unknown
}

interface Inventory {
  plugins: Plugin[]
  packs: Pack[]
}

interface Invocation {
  taskId: string
  executionId?: string
  status: string
  output?: unknown
}

const { pluginName, capabilityName, publicLabel } = usePluginLabels()
const { t } = useUiPreferences()
const canList = computed(() => capability('plugins.list').status === 'available')
const canInvoke = computed(() => capability('plugins.invoke').status === 'available')
const { data, loading, error, refresh, reset } = useOpsResource(async (signal) => {
  if (!canList.value) return null
  const inventory = await api<Inventory>('/api/plugins', { signal })
  if (!Array.isArray(inventory?.plugins) || !Array.isArray(inventory.packs)) {
    throw new Error('插件清单格式无效。')
  }
  return inventory
})
watch(canList, reset)

const selectedId = ref('')
const selected = computed(() => {
  const packs = data.value?.packs ?? []
  return packs.find((pack) => pack.capabilityId === selectedId.value) ?? packs[0]
})
const selectedPackId = computed({
  get: () => selected.value?.capabilityId ?? '',
  set: (id: string) => {
    selectedId.value = id
  }
})
const busy = ref(false)
const invokeError = ref('')
const result = shallowRef<Invocation | null>(null)
const output = computed(() => JSON.stringify(result.value?.output, null, 2))

watch(
  () => selected.value?.capabilityId,
  () => {
    result.value = null
    invokeError.value = ''
  }
)

const statusLabels: ReadonlyMap<string, string> = new Map([
  ['queued', '排队中'],
  ['pending', '待处理'],
  ['awaiting_approval', '等待审批'],
  ['unknown', '待核实'],
  ['running', '执行中'],
  ['completed', '已完成'],
  ['succeeded', '已完成'],
  ['failed', '执行失败'],
  ['cancelled', '已取消']
])

async function invoke(input: PackInput) {
  const pack = selected.value
  if (!pack || busy.value || !canList.value || !canInvoke.value) return
  busy.value = true
  result.value = null
  invokeError.value = ''
  try {
    const response = await api<Invocation>('/api/plugins/invoke', {
      method: 'POST',
      body: JSON.stringify({ packId: pack.id, capabilityId: pack.capabilityId, input })
    })
    if (selected.value?.capabilityId === pack.capabilityId) result.value = response
  } catch (cause) {
    if (selected.value?.capabilityId === pack.capabilityId) invokeError.value = errorText(cause)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <PageHeader title="插件与 Pack" description="查看已注册的插件与能力，并通过 Pack 提交任务。">
    <template v-if="canList" #actions>
      <NButton :loading="loading" :disabled="busy" @click="refresh">
        <template #icon><RefreshCw :size="15" /></template>
        刷新清单
      </NButton>
    </template>
  </PageHeader>
  <CapabilityGate operation="plugins.list">
    <PageState v-if="!data" :loading="loading" :error="error" @retry="refresh" />
    <div v-else class="plugins-grid">
      <NAlert v-if="error" type="warning" title="清单刷新失败" class="plugins-error">
        {{ error }}
      </NAlert>
      <NCard size="small" class="plugins-card">
        <template #header>
          <span class="section-heading"><Puzzle :size="18" aria-hidden="true" /> 插件清单</span>
        </template>
        <p v-if="!data.plugins.length" class="help-text">当前没有已注册的插件。</p>
        <ul v-else class="plugin-list">
          <li v-for="plugin in data.plugins" :key="plugin.id" class="plugin-item">
            <div class="plugin-title">
              <strong>{{ pluginName(plugin.id) }}</strong>
              <NTag size="small" round>{{ publicLabel(plugin.version, t('common.unknown')) }}</NTag>
            </div>
            <dl>
              <div>
                <dt>类型</dt>
                <dd>{{ publicLabel(plugin.kind, t('common.unknown')) }}</dd>
              </div>
              <div>
                <dt>阶段</dt>
                <dd>{{ publicLabel(plugin.phase, t('common.unknown')) }}</dd>
              </div>
            </dl>
            <ul v-if="plugin.capabilities.length" class="capabilities" aria-label="插件能力">
              <li v-for="id in plugin.capabilities" :key="id">
                <code>{{ capabilityName(id) }}</code>
              </li>
            </ul>
            <p v-else class="help-text">暂无已注册能力。</p>
          </li>
        </ul>
      </NCard>
      <NCard size="small" class="plugins-card">
        <template #header>
          <span class="section-heading"><Package :size="18" aria-hidden="true" /> Pack 调用</span>
        </template>
        <p v-if="!selected" class="help-text">当前没有可用的 Pack。</p>
        <div v-else class="pack-detail">
          <label for="plugin-pack-id">选择 Pack</label>
          <select id="plugin-pack-id" v-model="selectedPackId" :disabled="busy">
            <option v-for="pack in data.packs" :key="pack.capabilityId" :value="pack.capabilityId">
              {{ pluginName(pack.id) }} · {{ capabilityName(pack.capabilityId) }}
            </option>
          </select>
          <p class="help-text">
            能力 <code>{{ capabilityName(selected.capabilityId) }}</code>
          </p>
          <CapabilityGate operation="plugins.invoke">
            <PackSchemaForm
              :key="selected.capabilityId"
              :schema="selected.schema"
              :busy="busy"
              @submit="invoke"
            />
            <NAlert
              v-if="invokeError"
              type="error"
              title="调用失败"
              class="pack-feedback"
              role="alert"
            >
              {{ invokeError }}
            </NAlert>
            <section v-if="result" class="pack-feedback" aria-live="polite" aria-label="任务回执">
              <h3>任务回执</h3>
              <dl>
                <div>
                  <dt>状态</dt>
                  <dd>{{ statusLabels.get(result.status) ?? result.status }}</dd>
                </div>
                <div>
                  <dt>任务 ID</dt>
                  <dd>
                    <code>{{ result.taskId }}</code>
                  </dd>
                </div>
                <div v-if="result.executionId">
                  <dt>执行 ID</dt>
                  <dd>
                    <code>{{ result.executionId }}</code>
                  </dd>
                </div>
              </dl>
              <div v-if="output !== undefined" class="pack-output">
                <h4>输出</h4>
                <pre>{{ output }}</pre>
              </div>
            </section>
          </CapabilityGate>
        </div>
      </NCard>
    </div>
  </CapabilityGate>
</template>

<style scoped>
.plugins-grid {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);
  align-items: start;
  gap: 16px;
}
.plugins-card {
  min-width: 0;
  overflow-wrap: anywhere;
}
.plugins-error {
  grid-column: 1 / -1;
}
.section-heading,
.plugin-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.section-heading svg {
  color: var(--c-accent);
}
.plugin-list,
.capabilities {
  list-style: none;
  margin: 0;
  padding: 0;
}
.plugin-item + .plugin-item {
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--c-border);
}
.plugin-item dl,
.pack-feedback dl {
  display: grid;
  gap: 4px;
  margin: 8px 0;
}
dl > div {
  display: grid;
  grid-template-columns: 5em minmax(0, 1fr);
  gap: 8px;
}
dt,
.help-text {
  color: var(--c-muted);
}
dd,
.help-text {
  margin: 0;
}
.capabilities {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.capabilities li {
  padding: 2px 6px;
  border: 1px solid var(--c-border);
  border-radius: var(--radius-sm);
  background: var(--c-soft);
}
.pack-detail {
  display: grid;
  gap: 8px;
}
.pack-detail > label {
  font-weight: 600;
}
.pack-detail > select {
  box-sizing: border-box;
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--c-border-hover);
  border-radius: var(--radius-sm);
  background: var(--c-surface);
  color: var(--c-text);
  font: inherit;
}
.pack-detail > select:focus-visible {
  outline: 2px solid var(--c-accent);
  outline-offset: 1px;
}
.pack-detail > .help-text {
  margin-bottom: 10px;
}
.pack-feedback {
  margin-top: 16px;
}
section.pack-feedback {
  border-top: 1px solid var(--c-border);
  padding-top: 12px;
}
.pack-feedback h3,
.pack-output h4 {
  margin: 0 0 6px;
  font-size: 1rem;
}
.pack-output pre {
  margin: 0;
  max-height: 16rem;
  overflow: auto;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  padding: 10px;
  border-radius: var(--radius-sm);
  background: var(--c-soft);
}
@media (max-width: 760px) {
  .plugins-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
