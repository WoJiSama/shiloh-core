<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { Package, Puzzle, RefreshCw } from 'lucide-vue-next'
import { parsePackSchema, type PackInput } from '../../lib/packSchema'
import { capability, workspace } from '../../lib/workspace'
import { RawContent, useUiPreferences } from '../../shared-ui'
import { post, publicError, taskStatus, useDomainResource } from '../resource'
import '../domain.css'

interface Inventory {
  plugins: { id: string; version: string; kind: string; capabilities: string[] }[]
  packs: { id: string; capabilityId: string; schema: unknown }[]
}
interface Invocation { taskId: string; executionId?: string; status: string; output?: unknown }

const { locale, t } = useUiPreferences()
const packLabels: Record<string, Record<string, 'pack.inspection.title' | 'pack.inspection.view' | 'pack.inspection.pending' |
  'pack.inspection.online' | 'pack.batchInspection.title' | 'pack.batchInspection.scope' | 'pack.batchInspection.hub'>> = {
  inspection: {
    title: 'pack.inspection.title', view: 'pack.inspection.view',
    'view.待核实执行': 'pack.inspection.pending', 'view.在线设备': 'pack.inspection.online',
  },
  'batch-inspection': {
    title: 'pack.batchInspection.title', scope: 'pack.batchInspection.scope', 'scope.hub': 'pack.batchInspection.hub',
  },
}
function packLabel(id: string | undefined, key: string, fallback: string): string {
  const labels = id && Object.hasOwn(packLabels, id) ? packLabels[id] : undefined
  return labels && Object.hasOwn(labels, key) ? t(labels[key]) : fallback
}
const { data, error, loading, refresh } = useDomainResource<Inventory>('/api/plugins', 'plugins')
const selectedId = ref('')
const selected = computed(() => data.value?.packs.find((pack) => pack.capabilityId === selectedId.value) ?? data.value?.packs[0])
const schema = computed(() => parsePackSchema(selected.value?.schema))
const canRun = computed(() => !workspace.data.value || capability('plugins.invoke').status === 'available')
const fields = reactive<PackInput>(Object.create(null))
const busy = ref(false)
const actionError = shallowRef<unknown>()
const result = shallowRef<Invocation>()

watch(schema, (current) => {
  for (const key of Object.keys(fields)) delete fields[key]
  for (const field of current?.fields ?? []) {
    if (field.component === 'toggle') fields[field.key] = false
  }
  result.value = undefined
  actionError.value = undefined
}, { immediate: true })

function setValue(event: Event, key: string) {
  const input = event.currentTarget as HTMLInputElement
  if (input.type === 'checkbox') fields[key] = input.checked
  else if (input.type === 'number' && input.value !== '') fields[key] = input.valueAsNumber
  else if (input.value === '') delete fields[key]
  else fields[key] = input.value
}
function labelFor(kind: string) {
  if (kind === 'channel') return 'plugins.channel'
  if (kind === 'pack') return 'plugins.pack'
  return 'plugins.service'
}

async function invoke() {
  const pack = selected.value
  if (!pack || !schema.value || !canRun.value || busy.value) return
  busy.value = true
  actionError.value = undefined
  result.value = undefined
  try {
    const response = await post<Invocation>('/api/plugins/invoke', {
      packId: pack.id, capabilityId: pack.capabilityId, input: { ...fields },
    }, ['task-center'])
    if (selected.value?.capabilityId === pack.capabilityId) result.value = response
  } catch (cause) {
    if (selected.value?.capabilityId === pack.capabilityId) actionError.value = cause
  } finally { busy.value = false }
}
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.plugins') }}</h1><p>{{ t('plugins.description') }}</p></div>
      <div class="domain-actions">
        <button class="domain-button" type="button" @click="refresh"><RefreshCw :size="14" />{{ t('common.refresh') }}</button>
        <RouterLink class="domain-button" to="/manage/plugins">{{ t('plugins.manage') }}</RouterLink>
        <RouterLink class="domain-button" to="/channels">{{ t('plugins.channels') }}</RouterLink>
      </div>
    </header>
    <p v-if="error || actionError" class="domain-error" role="alert">{{ publicError(locale, actionError ?? error) }}</p>
    <div class="domain-columns-even">
      <article class="sh-card domain-section">
        <h2 class="domain-row"><Puzzle :size="16" />{{ t('plugins.inventory') }}</h2>
        <p v-if="loading && !data" class="domain-muted" role="status">{{ t('common.loading') }}</p>
        <p v-else-if="!data?.plugins.length" class="domain-empty">{{ t('common.empty') }}</p>
        <div v-for="plugin in data?.plugins" :key="plugin.id" class="plugin-row domain-stack">
          <div class="domain-row domain-split"><h3 class="domain-wrap">{{ plugin.id }}</h3><span class="domain-badge">{{ plugin.version }}</span></div>
          <p class="domain-muted">{{ t(labelFor(plugin.kind)) }}</p>
          <div class="domain-actions"><span v-for="item in plugin.capabilities" :key="item" class="domain-badge">{{ item }}</span></div>
        </div>
      </article>
      <article class="sh-card domain-section">
        <h2 class="domain-row"><Package :size="16" />{{ t('plugins.actions') }}</h2>
        <p v-if="!data?.packs.length" class="domain-empty">{{ t('common.empty') }}</p>
        <template v-else>
          <label class="domain-field">{{ t('plugins.actions') }}
            <select class="domain-input" :value="selected?.capabilityId" @change="selectedId = ($event.currentTarget as HTMLSelectElement).value">
              <option v-for="pack in data.packs" :key="pack.capabilityId" :value="pack.capabilityId">{{ packLabel(pack.id, 'title', parsePackSchema(pack.schema)?.title ?? pack.id) }}</option>
            </select>
          </label>
          <p v-if="!schema" class="domain-muted">{{ t('plugins.noSchema') }}</p>
          <form v-else class="domain-stack" @submit.prevent="invoke">
            <label v-for="field in schema.fields" :key="field.key" class="domain-field">
              {{ packLabel(selected?.id, field.key, field.label) }}
              <textarea v-if="field.component === 'textarea'" class="domain-input" :required="field.required" :value="String(fields[field.key] ?? '')" @input="setValue($event, field.key)" />
              <select v-else-if="field.component === 'select'" class="domain-input" :required="field.required" :value="fields[field.key] ?? ''" @change="setValue($event, field.key)"><option value=""></option><option v-for="option in field.options" :key="option" :value="option">{{ packLabel(selected?.id, field.key + '.' + option, option) }}</option></select>
              <input v-else-if="field.component === 'toggle'" type="checkbox" :checked="Boolean(fields[field.key])" @change="setValue($event, field.key)" />
              <input v-else class="domain-input" :type="field.component === 'number' ? 'number' : 'text'" :required="field.required" :value="String(fields[field.key] ?? '')" @input="setValue($event, field.key)" />
            </label>
            <div><button class="domain-button" data-tone="brand" type="submit" :disabled="busy || !canRun">{{ t('plugins.invoke') }}</button></div>
          </form>
          <div v-if="result" class="plugin-row domain-stack" role="status">
            <h3>{{ t('plugins.output') }}</h3>
            <p>{{ t(taskStatus(result.status)) }} · {{ result.taskId }}</p>
            <RawContent v-if="result.output !== undefined" :text="JSON.stringify(result.output, null, 2)" />
          </div>
        </template>
      </article>
    </div>
  </section>
</template>

<style scoped>
.plugin-row { border: 1px solid var(--sh-border); border-radius: 8px; padding: 10px; }
</style>
