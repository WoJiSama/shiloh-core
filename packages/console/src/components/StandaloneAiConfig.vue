<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { NAlert, NButton, NInput, NInputNumber, NSelect, NSpace, NSwitch, NTab, NTabs, NTag } from 'naive-ui'
import { api } from '../lib/api'
import { consoleRestart, type ConfigSaveResult } from '../lib/consoleRestart'
import type { StandaloneAiView, StandaloneModel } from '../lib/standaloneConfig'
import { clone, equal } from '../lib/schemaState'
import { modelGuidance } from '../lib/modelGuidance'
import { useUnsavedGuard } from '../composables/useUnsavedGuard'
import ModelGuidance from './ModelGuidance.vue'
import SaveBar from './SaveBar.vue'

type Draft = Omit<StandaloneModel, 'weight'> & {
  source?: number
  weight: number | null
  apiKey: string
  editEnv: boolean
}
function toDrafts(sections: StandaloneAiView['sections']): Record<string, Draft[]> {
  return Object.fromEntries(
    Object.entries(sections).map(([key, rows]) => [
      key,
      rows.map((row, source) => ({
        ...row,
        source,
        weight: row.weight ?? 1,
        apiKey: '',
        editEnv: false
      }))
    ])
  )
}
const restartBlocked = consoleRestart.blocked
const props = defineProps<{ initial: StandaloneAiView }>()
const view = ref(clone(props.initial))
const live = computed(() => view.value.capabilities?.requiresRestart === false)
const baseline = ref(toDrafts(props.initial.sections))
const drafts = ref(clone(baseline.value))
const active = ref(props.initial.definitions[0]?.configKey || '')
const saving = ref(false),
  error = ref(''),
  saved = ref('')
let request: AbortController | undefined
let probeRequest: AbortController | undefined
const probing = ref(false)
const probeResult = ref<{ index: number; detail: string; ok: boolean }>()
const selected = computed(() =>
  view.value.definitions.find((item) => item.configKey === active.value)
)
const guidance = computed(() => modelGuidance[active.value])
const capabilities = computed(() => selected.value?.capabilities)
const direct = computed(() => capabilities.value?.credentialMode === 'env-or-stored')
const maxProviders = computed(() => capabilities.value?.maxProviders ?? 1)
const maxWeight = computed(() => capabilities.value?.maxWeight ?? 100)
const endpoint = computed(() => capabilities.value?.endpoint)
const baseUrlHint = computed(() => 'https://api.example.com/v1' + (endpoint.value?.suffix ?? ''))
const parameter = computed(() => capabilities.value?.parameter)
const disabledBy = computed(() => capabilities.value?.disabledBy)
const searchModeLabels = { auto: '自动适配', on: '请求启用联网搜索', off: '不附加联网搜索参数' }
const searchModes = computed(() => parameter.value?.key === 'webSearch' ?
  parameter.value.options.map(value => ({ value, label: searchModeLabels[value] })) : [])
const fallback = computed(() => selected.value?.fallbackConfigKey)
const rows = computed(() => drafts.value[active.value] ?? [])
const effective = computed(() => {
  const local = baseline.value[active.value]
  return local?.length || !fallback.value ? local : baseline.value[fallback.value]
})
const totalWeight = computed(() => rows.value.reduce((sum, row) => sum + (row.weight ?? 0), 0))
const dirty = computed(() => (equal(rows.value, baseline.value[active.value]) ? 0 : 1))
useUnsavedGuard(() => !equal(drafts.value, baseline.value) || saving.value)

function sameEndpoint(row: Draft) {
  const old = row.source === undefined ? undefined : effective.value?.[row.source]
  try {
    return (
      !!old &&
      new URL(row.baseUrl).href === new URL(old.baseUrl).href &&
      !row.apiKey.trim() &&
      row.apiKeyEnv === old.apiKeyEnv &&
      !(row.keyStored && row.editEnv)
    )
  } catch {
    return false
  }
}
function validate(row: Draft) {
  if (!row.name.trim() || row.name.length > 200 || /[\r\n\t]/u.test(row.name))
    return '请填写模型名称，最多 200 个字符'
  try {
    const url = new URL(row.baseUrl)
    const rule = endpoint.value
    if (rule && (!url.pathname.endsWith(rule.suffix) || row.baseUrl.length > rule.maxLength))
      return `请填写以 ${rule.suffix} 结尾的完整 API 地址（最多 ${rule.maxLength} 个字符）`
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      row.baseUrl.length > 4096
    )
      return '请使用不含凭据、查询参数和片段的 HTTP 或 HTTPS 地址'
  } catch {
    return '请填写完整的 API 地址'
  }
  if (
    !row.weight ||
    !Number.isInteger(row.weight) ||
    row.weight < 1 ||
    row.weight > maxWeight.value
  )
    return '权重应为 1 至 ' + maxWeight.value + ' 的整数'
  if (direct.value && !row.editEnv) {
    if (row.apiKey.trim())
      return /^[\x21-\x7e]{1,8192}$/u.test(row.apiKey.trim())
        ? ''
        : 'API Key 格式无效，请检查空格或换行'
    if (row.keyStored) return sameEndpoint(row) ? '' : '更换 API 地址后请重新填写 API Key'
    if (!row.apiKeyEnv) return '请填写 API Key 或改用环境变量'
    if (!sameEndpoint(row)) return '更换 API 地址后请填写 API Key，或选择要使用的环境变量'
  }
  return /^\$?[A-Z_][A-Z0-9_]{0,127}$/u.test(row.apiKeyEnv)
    ? ''
    : '请填写有效的环境变量名，密钥请填入 API Key 栏'
}
function payload(row: Draft) {
  const key = parameter.value?.key
  const common = {
    baseUrl: row.baseUrl.trim(),
    name: row.name.trim(),
    ...(key ? { [key]: row[key] } : {}),
    ...(row.weight === 1 ? {} : { weight: row.weight })
  }
  if (direct.value && !row.editEnv) {
    if (row.apiKey.trim()) return { ...common, apiKey: row.apiKey.trim() }
    if (row.keyStored) return { ...common, keepKey: row.source }
  }
  return { ...common, apiKeyEnv: row.apiKeyEnv.replace(/^\$/u, '') }
}
const validation = computed(() => {
  if (!rows.value.length && !fallback.value && !capabilities.value?.removable) return '请至少保留一个渠道'
  const seen = new Set<string>()
  for (const [index, row] of rows.value.entries()) {
    const problem = validate(row)
    if (problem) return '渠道 ' + (index + 1) + ' · ' + problem
    const id = JSON.stringify({
      ...payload(row),
      baseUrl: new URL(row.baseUrl).href,
      weight: undefined
    })
    if (seen.has(id)) return '渠道 ' + (index + 1) + ' 重复，请调整已有渠道的权重'
    seen.add(id)
  }
  return ''
})
function addProvider() {
  const field = parameter.value
  if (rows.value.length < maxProviders.value)
    rows.value.push({
      name: '',
      baseUrl: '',
      apiKeyEnv: '',
      apiKey: '',
      apiKeyConfigured: false,
      ...(field ? { [field.key]: field.initial } : {}),
      weight: 1,
      editEnv: false
    })
}
function changeEndpoint(row: Draft, next: string) {
  let changed = true
  try { changed = new URL(row.baseUrl).href !== new URL(next).href } catch { /* clear on partial edits */ }
  if (changed) {
    row.apiKey = ''
    row.apiKeyEnv = ''
    row.keyStored = false
    row.apiKeyConfigured = false
    delete row.source
  }
  row.baseUrl = next
}
function switchCredential(row: Draft) {
  row.apiKey = ''
  row.apiKeyEnv = row.source === undefined ? '' : effective.value[row.source]?.apiKeyEnv || ''
  row.editEnv = !row.editEnv
}
function configureSeparateModel() {
  drafts.value[active.value] = clone(effective.value).map((row) => ({
    ...row,
    keyStored: false,
    apiKeyConfigured: !!row.apiKeyEnv
  }))
}
function apply(next: StandaloneAiView, submitted = baseline.value) {
  const nextRows = toDrafts(next.sections)
  const local = drafts.value
  drafts.value = Object.fromEntries(
    Object.entries(nextRows).map(([key, items]) => [
      key,
      equal(local[key], submitted[key]) ? clone(items) : clone(local[key] || items)
    ])
  )
  baseline.value = nextRows
  view.value = clone(next)
  if (!next.definitions.some((item) => item.configKey === active.value))
    active.value = next.definitions[0]?.configKey || ''
}
function clearProbe() {
  probeRequest?.abort()
  probeRequest = undefined
  probing.value = false
  probeResult.value = undefined
}
watch(
  [active, rows],
  () => {
    clearProbe()
    saved.value = ''
    error.value = ''
  },
  { deep: true, flush: 'sync' }
)
async function probe(row: Draft, draft: boolean) {
  const index = row.source
  if (
    index === undefined ||
    probing.value ||
    restartBlocked.value ||
    (draft && (!sameEndpoint(row) || validate(row)))
  )
    return
  const controller = new AbortController()
  probeRequest = controller
  probing.value = true
  probeResult.value = undefined
  const label = draft ? '草稿' : '已启用渠道 ' + (index + 1)
  try {
    const response = await api<{
      results: { name: string; ok: boolean; ms: number; detail: string }[]
    }>(draft ? '/api/ai/probe-provider' : '/api/ai/probe', {
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify({
        configKey: active.value,
        ...(index ? { providerIndex: index } : {}),
        ...(draft
          ? {
              provider: {
                baseUrl: row.baseUrl,
                name: row.name.trim(),
                apiKeyEnv: row.apiKeyEnv
              }
            }
          : {})
      })
    })
    if (controller.signal.aborted) return
    const result = response.results[0]
    const detail = result
      ? [
          label,
          result.name,
          result.detail === 'HTTP 429' ? 'HTTP 429（限流或额度不足）' : result.detail,
          result.ms + ' ms'
        ].join(' · ')
      : '未收到测试结果'
    probeResult.value = { index, ok: !!result?.ok, detail }
  } catch (cause: any) {
    if (!controller.signal.aborted)
      probeResult.value = {
        index,
        ok: false,
        detail: label + ' · ' + (cause.message || '测试失败')
      }
  } finally {
    if (probeRequest === controller) {
      probing.value = false
      probeRequest = undefined
    }
  }
}
async function save() {
  if (!dirty.value || saving.value || restartBlocked.value || validation.value) return
  const key = active.value,
    submitted = clone(drafts.value)
  clearProbe()
  saving.value = true
  error.value = ''
  saved.value = ''
  request = new AbortController()
  try {
    const result = await api<ConfigSaveResult<StandaloneAiView>>('/api/ai/config', {
      method: 'PUT',
      body: JSON.stringify({
        configKey: key,
        providers: submitted[key].map(payload),
        revision: view.value.revisions[key]
      }),
      signal: request.signal
    })
    apply(result.view, { ...baseline.value, [key]: submitted[key] })
    saved.value = result.requiresRestart ? '已保存，重启服务后生效' : result.appliedLive ? '已保存，新请求将使用新配置' : '配置没有变化'
  } catch (cause: any) {
    error.value =
      consoleRestart.state.phase === 'uncertain'
        ? '保存结果待核对，请勿重复保存；草稿已保留'
        : cause.status === 400
          ? '保存失败，请检查渠道配置和服务器环境变量是否有效。草稿已保留。'
          : cause.message || '保存失败，草稿已保留'
  } finally {
    saving.value = false
  }
}
watch(
  () => consoleRestart.state.reloadGeneration,
  async () => {
    try {
      apply(await api<StandaloneAiView>('/api/ai/config'))
    } catch (cause: any) {
      error.value = cause.message || '重新读取配置失败'
    }
  }
)
onBeforeUnmount(() => {
  request?.abort()
  clearProbe()
})
</script>
<template>
  <div class="page-stack standalone-ai-config" :inert="restartBlocked || saving">
    <NAlert type="info" :show-icon="false">
      {{
        direct
          ? '可直接填写 API Key，也可引用服务器环境变量。' + (maxProviders > 1 ? '多个渠道按权重分配请求，同一轮对话固定使用一个渠道。' : '此能力使用一个服务地址。')
          : '当前服务仅支持服务器环境变量。'
      }}
    </NAlert>
    <NTabs v-model:value="active" type="line">
      <NTab v-for="item in view.definitions" :key="item.configKey" :name="item.configKey">{{
        item.title
      }}</NTab>
    </NTabs>
    <section v-if="selected" class="panel standalone-model">
      <div class="panel-heading">
        <h2>{{ selected.title }}</h2>
        <div class="channel-actions">
          <NTag v-if="fallback && !rows.length">沿用主对话</NTag>
          <NButton v-if="fallback && rows.length" size="small" @click="drafts[active] = []"
            >改用主对话</NButton
          >
          <NButton v-if="fallback && !rows.length" size="small" @click="configureSeparateModel"
            >配置{{ selected.title }}模型</NButton
          >
          <NButton v-if="!fallback && !rows.length" size="small" @click="addProvider"
            >配置{{ selected.title }}</NButton>
          <NButton v-if="capabilities?.removable && rows.length" size="small" @click="drafts[active] = []"
            >移除配置</NButton>
          <NButton
            v-if="rows.length && maxProviders > 1"
            size="small"
            :disabled="rows.length >= maxProviders"
            @click="addProvider"
            >添加渠道</NButton
          >
        </div>
      </div>
      <ModelGuidance v-if="guidance" id="standalone-model-guidance" :guidance="guidance" />
      <p v-if="!fallback && !rows.length" class="field-help">
        {{ dirty ? '保存后将移除该服务配置。' : '尚未配置此服务。' }}
      </p>
      <p v-if="disabledBy && !view.sections[disabledBy]?.[0]?.enabled" class="field-help">
        向量检索未启用，重排配置暂不生效。
      </p>
      <p v-if="selected.note" class="field-help">{{ selected.note }}</p>
      <p v-if="fallback && effective?.length" class="field-help">
        当前模型 {{ effective.map((row) => row.name).join('、') }}
      </p>
      <p v-if="fallback && dirty && !rows.length" class="field-help">
        {{ live ? '保存后' : '保存并重启后' }}沿用主对话的全部渠道。
      </p>
      <div
        v-for="(row, index) in rows"
        :key="active + '-' + (row.source ?? 'new-' + index)"
        class="channel"
      >
        <div class="panel-heading">
          <div class="channel-actions">
            <strong>渠道 {{ index + 1 }}</strong>
            <NTag v-if="row.apiKey.trim()" size="small" type="info">待保存新密钥</NTag>
            <NTag v-else-if="row.apiKeyConfigured && sameEndpoint(row)" size="small" type="success"
              >凭据已配置</NTag
            >
            <span v-if="rows.length > 1 && row.weight && totalWeight" class="field-help"
              >约 {{ Math.round((row.weight * 1000) / totalWeight) / 10 }}%</span
            >
          </div>
          <NButton
            v-if="rows.length > 1"
            size="small"
            quaternary
            type="error"
            @click="rows.splice(index, 1)"
            >移除</NButton
          >
        </div>
        <div class="field-grid">
          <div v-if="parameter?.key === 'webSearch'" class="form-field">
            <label>联网参数</label>
            <NSelect v-model:value="row.webSearch" :options="searchModes" aria-label="联网参数" />
          </div>
          <div v-if="parameter?.key === 'enabled'" class="form-field">
            <label>启用向量检索</label>
            <NSwitch v-model:value="row.enabled" aria-label="启用向量检索" />
            <span class="field-help">关闭后保留配置，暂停向量和重排请求。v2 仍可按关键词检索。</span>
          </div>
          <div class="form-field">
            <label :for="index ? 'model-' + index : 'standalone-model-name'">模型名称</label>
            <NInput
              v-model:value="row.name"
              :input-props="{
                id: index ? 'model-' + index : 'standalone-model-name',
                'aria-describedby': guidance ? 'standalone-model-guidance' : undefined
              }"
              placeholder="供应商提供的模型 ID"
            />
          </div>
          <div v-if="maxProviders > 1" class="form-field">
            <label :for="'weight-' + index">权重</label>
            <NInputNumber
              v-model:value="row.weight"
              :input-props="{ id: 'weight-' + index }"
              :min="1"
              :max="maxWeight"
              :precision="0"
            />
          </div>
          <div class="form-field">
            <label :for="'model-url-' + index">API 地址</label>
            <NInput
              :value="row.baseUrl"
              @update:value="changeEndpoint(row, $event)"
              :input-props="{ id: 'model-url-' + index }"
              :placeholder="baseUrlHint"
            />
          </div>
          <div v-if="direct && !row.editEnv" class="form-field">
            <div class="credential-label">
              <label :for="'model-key-' + index">API Key</label>
              <NButton text size="tiny" @click="switchCredential(row)"
                >改用环境变量</NButton
              >
            </div>
            <NInput
              v-model:value="row.apiKey"
              type="password"
              :input-props="{ id: 'model-key-' + index, autocomplete: 'new-password' }"
              :placeholder="
                row.keyStored
                  ? '留空保留已保存的密钥'
                  : row.apiKeyEnv
                    ? '留空沿用 ' + row.apiKeyEnv
                    : '输入 API Key'
              "
            />
            <span class="field-help">新密钥优先，服务器加密保存，之后不再显示。</span>
          </div>
          <div v-else class="form-field">
            <div class="credential-label">
              <label :for="'model-env-' + index">凭据环境变量名</label>
              <NButton v-if="direct" text size="tiny" @click="switchCredential(row)"
                >直接填写 API Key</NButton
              >
            </div>
            <NInput
              v-model:value="row.apiKeyEnv"
              :input-props="{ id: 'model-env-' + index }"
              placeholder="MODEL_API_KEY"
            />
            <span class="field-help">仅填写服务器上已设置的环境变量名。</span>
          </div>
        </div>
        <NSpace
          v-if="capabilities?.probe && row.enabled !== false && row.source !== undefined && !restartBlocked"
          align="center"
          class="probe-actions"
        >
          <NButton size="small" :disabled="probing" @click="probe(row, false)"
            >测试已启用的 {{ effective[row.source]?.name }}</NButton
          >
          <NButton
            v-if="sameEndpoint(row) && row.name !== effective[row.source]?.name"
            size="small"
            :disabled="!!validate(row) || probing"
            @click="probe(row, true)"
            >测试草稿模型</NButton
          >
        </NSpace>
        <p v-if="capabilities?.probe && row.enabled !== false && !sameEndpoint(row)" class="field-help">
          新地址或密钥{{ live ? '保存后即可测试' : '保存并重启后可测试' }}。测试结果不影响保存。
        </p>
      </div>
      <NSpace v-if="!rows.length && capabilities?.probe && !dirty" align="center">
        <NButton
          v-for="(row, index) in effective"
          :key="index"
          size="small"
          :disabled="probing"
          @click="probe(row, false)"
          >测试已启用的 {{ row.name }}</NButton
        >
      </NSpace>
      <p v-if="probing" role="status">正在测试…</p>
      <NAlert v-if="probeResult" :type="probeResult.ok ? 'success' : 'error'" role="status">{{
        probeResult.detail
      }}</NAlert>
    </section>
    <NAlert v-if="error" type="error" :show-icon="false">{{ error }}</NAlert>
    <p v-if="dirty && validation" role="status">{{ validation }}</p>
    <SaveBar
      :dirty="dirty"
      :saving="saving"
      :saved="saved"
      :disabled="restartBlocked || !!validation"
      @save="save"
      @discard="drafts[active] = clone(baseline[active])"
    />
  </div>
</template>
<style scoped>
.standalone-model {
  padding: 22px;
}
.channel {
  padding: 18px 0;
}
.channel-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.channel + .channel {
  border-top: 1px solid var(--c-border);
}
.credential-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.probe-actions {
  margin-top: 14px;
}
@media (max-width: 640px) {
  .standalone-ai-config :deep(.save-bar) {
    position: static;
  }
}
</style>
