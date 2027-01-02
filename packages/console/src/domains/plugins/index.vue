<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Package, Pin, PinOff, Puzzle, RefreshCw } from 'lucide-vue-next'
import { authState } from '../../lib/api'
import type { PluginPage } from '../../lib/shellNavigation'
import { parsePackSchema, type PackInput } from '../../lib/packSchema'
import { usePluginLabels } from '../../lib/pluginLabels'
import { capability } from '../../lib/workspace'
import { RawContent, useUiPreferences } from '../../shared-ui'
import { post, publicError, taskStatus, useDomainResource } from '../resource'
import '../domain.css'

interface Inventory {
  plugins: { id: string; version: string; kind: string; phase?: string; enabled?: boolean; capabilities: string[] }[]
  pages?: PluginPage[]
  packs: { id: string; capabilityId: string; schema: unknown }[]
}
interface Invocation { taskId: string; executionId?: string; status: string; output?: unknown }

const { locale, t } = useUiPreferences()
const canManageHost = computed(() => authState.value?.identity?.capabilities.includes('host.manage'))
function isEnabled(plugin: Inventory['plugins'][number]) {
  return plugin.enabled ?? plugin.phase === 'running'
}
const { pluginName, capabilityName, publicLabel } = usePluginLabels()
const packLabels: Record<string, Record<string, 'pack.inspection.view' | 'pack.inspection.pending' |
  'pack.inspection.online' | 'pack.batchInspection.scope' | 'pack.batchInspection.hub'>> = {
  inspection: {
    view: 'pack.inspection.view',
    'view.execution': 'pack.inspection.pending', 'view.device': 'pack.inspection.online',
    'view.待核实执行': 'pack.inspection.pending', 'view.在线设备': 'pack.inspection.online',
  },
  'batch-inspection': {
    scope: 'pack.batchInspection.scope', 'scope.hub': 'pack.batchInspection.hub',
  },
}
function packLabel(id: string | undefined, key: string, fallback: string): string {
  const labels = id && Object.hasOwn(packLabels, id) ? packLabels[id] : undefined
  return labels && Object.hasOwn(labels, key) ? t(labels[key]) : publicLabel(fallback, t(key.includes('.') ? 'plugins.option' : 'plugins.field'))
}
const { data, error, loading, refresh } = useDomainResource<Inventory>('/api/plugins', 'plugins')
const route = useRoute()
const router = useRouter()
const activeTab = ref('')
const activePage = computed(() => data.value?.pages?.find(page => page.enabled && page.id === route.query.plugin))
watch([activePage, () => route.query.plugin], ([page, key]) => {
  activeTab.value = page?.pluginId ?? (typeof key === 'string' ? key : '')
}, { immediate:true })
function selectPlugin(id: string) {
  const page = data.value?.pages?.find(page => page.enabled && page.pluginId === id)
  activeTab.value = id
  void router.replace({ query: id ? { plugin: page?.id ?? id } : {} })
}
async function pin(page: PluginPage) {
  if (busy.value) return
  busy.value = true
  actionError.value = undefined
  try { await post('/api/platform/pin', { id:page.id, pinned:!page.pinned }, ['plugins']) }
  catch (cause) { actionError.value = cause }
  finally { busy.value = false }
}
async function changePlugin(plugin: Inventory['plugins'][number]) {
  if (!canManageHost.value || busy.value) return
  busy.value = true
  actionError.value = undefined
  try { await post('/api/platform/plugins', { id: plugin.id, enabled: !isEnabled(plugin) }, ['plugins']) }
  catch (cause) { actionError.value = cause }
  finally { busy.value = false }
}
const enabledPlugins = computed(() => (data.value?.plugins ?? []).filter(isEnabled))
const activePlugin = computed(() => enabledPlugins.value.find((item) => item.id === activeTab.value))
watch(enabledPlugins, (plugins) => {
  if (activeTab.value && !plugins.some((item) => item.id === activeTab.value)) activeTab.value = ''
})
const selectedId = ref('')
const pluginPacks = computed(() => {
  const plugin = activePlugin.value
  return plugin ? data.value?.packs.filter((pack) => pack.id === plugin.id && plugin.capabilities.includes(pack.capabilityId)) ?? [] : []
})
const selected = computed(() => pluginPacks.value.find((pack) => pack.capabilityId === selectedId.value) ?? pluginPacks.value[0])
const schema = computed(() => parsePackSchema(selected.value?.schema))
const canRun = computed(() => capability('plugins.invoke').status === 'available')
const builtinSettings = {
  'channel-qq': { to: '/channels?tab=qq-kernel', operation: 'jarvis.settings.read' },
  'channel-dingtalk': { to: '/connections', operation: 'workspace.read' },
  'channel-voice': { to: '/channels', operation: 'jarvis.settings.read' },
  'persona-living': { to: '/personas', operation: 'jarvis.personas.read' },
  'qq-verticals': { to: '/channels?tab=governance', operation: 'workspace.read' },
} as const
const settingsLink = computed(() => {
  const id = activePlugin.value?.id
  if (!id || !Object.hasOwn(builtinSettings, id)) return undefined
  const link = builtinSettings[id as keyof typeof builtinSettings]
  return capability(link.operation).status === 'available' ? link.to : undefined
})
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
        <RouterLink class="domain-button" to="/channels">{{ t('plugins.channels') }}</RouterLink>
        <RouterLink v-if="canManageHost ?? true" class="domain-button" to="/plugins/extensions">{{ t('plugins.manage') }}</RouterLink>
      </div>
    </header>
    <p v-if="error || actionError" class="domain-error" role="alert">{{ publicError(locale, actionError ?? error) }}</p>
    <nav v-if="enabledPlugins.length" class="wb-tabs" role="tablist" :aria-label="t('plugins.dynamicSettings')">
      <button class="wb-tab" type="button" role="tab" :aria-selected="!activeTab" :aria-pressed="!activeTab" @click="selectPlugin('')">{{ t('plugins.inventory') }}</button>
      <button v-for="plugin in enabledPlugins" :key="plugin.id" class="wb-tab" type="button" role="tab" :aria-selected="activeTab === plugin.id" :aria-pressed="activeTab === plugin.id" @click="selectPlugin(plugin.id)">{{ pluginName(plugin.id) }}</button>
    </nav>
    <div :class="activePlugin ? 'wb-bento' : 'plugins-inventory-wrap'">
      <article class="domain-stack">
        <div class="wb-section-head">
          <h2 class="wb-section-title"><Puzzle :size="15" />{{ t('plugins.inventory') }}</h2>
          <span v-if="data?.plugins.length" class="domain-muted domain-numeric">{{ data.plugins.length }}</span>
        </div>
        <p v-if="loading && !data" class="domain-muted" role="status">{{ t('common.loading') }}</p>
        <p v-else-if="!data?.plugins.length" class="domain-empty-box">{{ t('common.empty') }}</p>
        <div v-else class="wb-card-grid">
          <div v-for="plugin in data.plugins" :key="plugin.id" class="wb-tile plugin-row" :class="{ 'is-active': activeTab === plugin.id }">
            <div class="wb-tile-head">
              <div class="wb-tile-title">
                <span class="wb-dot" :data-tone="isEnabled(plugin) ? 'ok' : undefined" aria-hidden="true" />
                <h3 class="domain-wrap">{{ pluginName(plugin.id) }}</h3>
              </div>
              <span class="domain-badge">{{ publicLabel(plugin.version, t('common.unknown')) }}</span>
            </div>
            <p class="domain-muted">{{ t(labelFor(plugin.kind)) }}</p>
            <div class="domain-actions">
              <span v-for="item in plugin.capabilities" :key="item" class="domain-badge">{{ capabilityName(item) }}</span>
            </div>
            <div v-if="canManageHost" class="wb-tile-foot">
              <span class="domain-muted">{{ t(isEnabled(plugin) ? 'plugins.enabled' : 'plugins.disabled') }}</span>
              <button
                class="wb-ghost-btn"
                :data-tone="isEnabled(plugin) ? undefined : 'brand'"
                type="button"
                data-testid="plugin-enable-toggle"
                :disabled="busy"
                @click="changePlugin(plugin)"
              >
                {{ t(isEnabled(plugin) ? 'plugins.disable' : 'plugins.enable') }}
              </button>
            </div>
          </div>
        </div>
      </article>

      <article v-if="activePlugin" class="sh-card domain-section plugin-detail-card">
        <div class="domain-row domain-split">
          <h2 class="domain-row"><Package :size="16" />{{ pluginName(activePlugin.id) }}</h2>
          <span class="domain-badge">{{ publicLabel(activePlugin.version, t('common.unknown')) }}</span>
        </div>
        <p class="domain-muted">{{ t(labelFor(activePlugin.kind)) }}</p>
        <div v-if="activePage || settingsLink" class="domain-actions">
          <button v-if="activePage" class="domain-button" type="button" data-testid="plugin-page-pin" :aria-pressed="activePage.pinned" :disabled="busy" @click="pin(activePage)">
            <PinOff v-if="activePage.pinned" :size="14" /><Pin v-else :size="14" />{{ t(activePage.pinned ? 'workbench.unpin' : 'workbench.pin') }}
          </button>
          <RouterLink v-if="settingsLink" class="domain-button" :to="settingsLink">{{ t('plugins.dynamicSettings') }}</RouterLink>
        </div>
        <p v-if="!pluginPacks.length && !settingsLink" class="domain-empty">{{ t('plugins.readOnly') }}</p>
        <template v-if="pluginPacks.length">
          <label class="domain-field">{{ t('plugins.actions') }}
            <select class="domain-input" :value="selected?.capabilityId" @change="selectedId = ($event.currentTarget as HTMLSelectElement).value">
              <option v-for="pack in pluginPacks" :key="pack.capabilityId" :value="pack.capabilityId">{{ capabilityName(pack.capabilityId, parsePackSchema(pack.schema)?.title) }}</option>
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
          <div v-if="result" class="plugin-output domain-stack" role="status">
            <h3>{{ t('plugins.output') }}</h3>
            <p class="domain-muted">{{ t(taskStatus(result.status)) }} · {{ result.taskId }}</p>
            <RawContent v-if="result.output !== undefined" :text="JSON.stringify(result.output, null, 2)" />
          </div>
        </template>
      </article>
    </div>
  </section>
</template>

<style scoped>
.plugins-inventory-wrap { min-width: 0; }
.plugin-row.is-active { border-color: var(--sh-brand-border); background: color-mix(in srgb, var(--sh-brand-soft) 35%, var(--sh-card)); }
.plugin-row .domain-badge { min-width: 0; overflow-wrap: anywhere; }
.plugin-detail-card { position: sticky; top: calc(var(--topbar-h, 48px) + 16px); }
.plugin-output { padding: 10px 12px; border: 1px solid var(--sh-border); border-radius: 8px; background: var(--sh-subtle); }
</style>
