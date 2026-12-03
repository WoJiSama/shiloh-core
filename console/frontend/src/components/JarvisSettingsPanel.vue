<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import {
  NAlert,
  NButton,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NSelect,
  NSpin,
  NSwitch
} from 'naive-ui'
import { ApiError } from '../lib/api'
import {
  fetchJarvisSettings,
  saveJarvisSettings,
  testJarvisMobilePush,
  type GeofenceZone,
  type JarvisSettingsData,
  type JarvisSettingsSnapshot,
  type MobilePushDeliveryReceipt
} from '../lib/jarvisPhase5Api'
import { errorText } from '../lib/operations'

type Editable<T> = { -readonly [K in keyof T]: T[K] }
type NumberFields<T> = { -readonly [K in keyof T]: T[K] extends number ? T[K] | null : T[K] }
type ZoneDraft = NumberFields<GeofenceZone> & { rowKey: number }
type ChannelDraft = Editable<JarvisSettingsData['pushChannels'][number]> & { rowKey: number }

interface SettingsDraft {
  quietHours: NumberFields<JarvisSettingsData['quietHours']>
  voice: Omit<Editable<JarvisSettingsData['voice']>, 'wakeWords'> & { wakeWords: string }
  zones: ZoneDraft[]
  pushChannels: ChannelDraft[]
  personaExtensions: Editable<JarvisSettingsData['personaExtensions']>
  qqOwnerMemorySync: boolean
}

const personaOptions = [
  { key: 'mood', label: '情绪底色' },
  { key: 'rhythm', label: '作息节律' },
  { key: 'lifeInterests', label: '生活兴趣' }
] as const
const zoneKinds: { value: GeofenceZone['kind']; label: string }[] = [
  { value: 'home', label: '家' },
  { value: 'work', label: '工作地点' },
  { value: 'commute', label: '通勤' },
  { value: 'custom', label: '自定义' }
]
const channelKinds: ChannelDraft['channel'][] = [
  'webhook',
  'bark',
  'ntfy',
  'apns',
  'fcm',
  'web_push'
]
const channelOptions = channelKinds.map((value) => ({ value, label: value }))

const draft = ref<SettingsDraft>()
const version = ref(0)
const loading = ref(false)
const saving = ref(false)
const testingPush = ref(false)
const busy = computed(() => loading.value || saving.value || testingPush.value)
const conflict = ref(false)
const problem = ref('')
const saved = ref(false)
const pushReceipts = shallowRef<readonly MobilePushDeliveryReceipt[]>()
const pushError = ref('')
let loadController: AbortController | undefined
let nextRowKey = 0
let leaving = false

function applySnapshot(snapshot: JarvisSettingsSnapshot) {
  version.value = snapshot.version
  draft.value = {
    quietHours: { ...snapshot.quietHours },
    voice: { ...snapshot.voice, wakeWords: snapshot.voice.wakeWords.join('\n') },
    zones: snapshot.zones.map((zone) => ({ ...zone, rowKey: ++nextRowKey })),
    pushChannels: snapshot.pushChannels.map((channel) => ({ ...channel, rowKey: ++nextRowKey })),
    personaExtensions: { ...snapshot.personaExtensions },
    qqOwnerMemorySync: snapshot.qqOwnerMemorySync
  }
}

function addZone() {
  draft.value?.zones.push({
    rowKey: ++nextRowKey,
    id: '',
    name: '',
    kind: 'custom',
    latitude: null,
    longitude: null,
    radiusMeters: 100
  })
}

function addChannel() {
  draft.value?.pushChannels.push({
    rowKey: ++nextRowKey,
    id: '',
    name: '',
    channel: 'webhook',
    targetId: '',
    url: '',
    enabled: true
  })
}

function numberField(value: number | null, label: string) {
  if (value === null || !Number.isFinite(value)) throw new Error(`请填写${label}`)
  return value
}

function envName(value: string | undefined, label: string) {
  const name = value?.trim()
  if (name && !/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`${label}需要填写环境变量名`)
  return name || undefined
}

function endpoint(value: string, label: string) {
  const url = value.trim()
  try {
    const parsed = new URL(url)
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password)
      return url
  } catch {
    // A missing or malformed URL uses the same field message.
  }
  throw new Error(`${label}需要填写 HTTP 或 HTTPS 地址，凭据使用环境变量`)
}

function settingsFrom(form: SettingsDraft): JarvisSettingsData {
  const { quietHours, voice, zones, pushChannels, personaExtensions, qqOwnerMemorySync } = form
  const sleepFrom = numberField(quietHours.sleepFrom, '起始小时')
  const sleepTo = numberField(quietHours.sleepTo, '结束小时')
  if (quietHours.enabled && sleepFrom === sleepTo % 24) {
    throw new Error('安静时段的起始和结束时间需要不同')
  }
  const zoneIds = new Set<string>()
  const channelIds = new Set<string>()
  return {
    quietHours: {
      enabled: quietHours.enabled,
      sleepFrom,
      sleepTo,
      timezoneOffsetHours: numberField(quietHours.timezoneOffsetHours, '时区偏移')
    },
    voice: {
      enabled: voice.enabled,
      apiUrl: voice.apiUrl?.trim() ? endpoint(voice.apiUrl, '语音接口') : undefined,
      apiKeyEnv: envName(voice.apiKeyEnv, '语音密钥'),
      asrModel: voice.asrModel?.trim() || undefined,
      ttsModel: voice.ttsModel?.trim() || undefined,
      ttsVoice: voice.ttsVoice?.trim() || undefined,
      ttsFormat: voice.ttsFormat,
      wakeWords: voice.wakeWords
        .split('\n')
        .map((word) => word.trim())
        .filter(Boolean),
      requireWakeWord: voice.requireWakeWord,
      bargeInEnabled: voice.bargeInEnabled
    },
    zones: zones.map((zone) => {
      const id = zone.id.trim()
      const name = zone.name.trim()
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) || zoneIds.has(id)) {
        throw new Error('围栏 ID 须唯一，以字母或数字开头，可包含点、下划线和连字符')
      }
      if (!name) throw new Error('请填写围栏名称')
      zoneIds.add(id)
      return {
        id,
        name,
        kind: zone.kind,
        latitude: numberField(zone.latitude, '围栏纬度'),
        longitude: numberField(zone.longitude, '围栏经度'),
        radiusMeters: numberField(zone.radiusMeters, '围栏半径'),
        exitHysteresisMeters: zone.exitHysteresisMeters
      }
    }),
    pushChannels: pushChannels.map((item) => {
      const id = item.id.trim()
      const name = item.name.trim()
      if (!id || channelIds.has(id)) throw new Error('请为每个推送渠道填写唯一的 ID')
      if (!name) throw new Error('请填写推送渠道名称')
      channelIds.add(id)
      return {
        id,
        name,
        channel: item.channel,
        targetId: item.targetId || id,
        url: endpoint(item.url, '推送渠道'),
        headerName: item.headerName,
        tokenEnv: envName(item.tokenEnv, '推送 Token'),
        enabled: item.enabled
      }
    }),
    personaExtensions: { ...personaExtensions },
    qqOwnerMemorySync
  }
}

async function load() {
  if (busy.value) return
  const controller = new AbortController()
  loadController = controller
  loading.value = true
  saved.value = false
  problem.value = ''
  try {
    const snapshot = await fetchJarvisSettings({ signal: controller.signal })
    if (controller.signal.aborted) return
    applySnapshot(snapshot)
    conflict.value = false
  } catch (cause) {
    if (!controller.signal.aborted) problem.value = errorText(cause)
  } finally {
    loadController = undefined
    loading.value = false
  }
}

async function save() {
  if (!draft.value || busy.value || conflict.value) return
  saving.value = true
  saved.value = false
  problem.value = ''
  try {
    const snapshot = await saveJarvisSettings({
      expectedVersion: version.value,
      settings: settingsFrom(draft.value)
    })
    if (leaving) return
    applySnapshot(snapshot)
    saved.value = true
  } catch (cause) {
    if (leaving) return
    if (
      cause instanceof ApiError &&
      (cause.status === 409 || cause.details.error === 'version_conflict')
    ) {
      conflict.value = true
    } else {
      problem.value = errorText(cause)
    }
  } finally {
    saving.value = false
  }
}

async function sendTestPush() {
  if (busy.value) return
  testingPush.value = true
  pushReceipts.value = undefined
  pushError.value = ''
  try {
    const receipts = await testJarvisMobilePush({
      title: '贾维斯测试推送',
      body: '这是一条推送渠道测试消息。',
      severity: 'info'
    })
    if (!leaving) pushReceipts.value = receipts
  } catch (cause) {
    if (!leaving) pushError.value = errorText(cause)
  } finally {
    testingPush.value = false
  }
}

function receiptStatus(receipt: MobilePushDeliveryReceipt) {
  if (receipt.delivered) return '已送达'
  if (receipt.deferredForQuietHours) return '安静时段内已延后'
  if (receipt.deduplicated) return '重复推送已跳过'
  return receipt.error || '发送失败'
}

onMounted(load)
onBeforeUnmount(() => {
  leaving = true
  loadController?.abort()
})
</script>

<template>
  <NForm
    class="jarvis-settings"
    size="small"
    :show-feedback="false"
    :disabled="busy"
    @submit.prevent="save"
  >
    <NSpin v-if="loading && !draft" size="small" class="settings-loading" />
    <template v-if="draft">
      <section class="settings-section" aria-labelledby="quiet-hours-title">
        <h3 id="quiet-hours-title">安静时段</h3>
        <NFormItem label="启用安静时段">
          <NSwitch v-model:value="draft.quietHours.enabled" aria-label="启用安静时段" />
        </NFormItem>
        <div class="settings-grid hours-grid">
          <NFormItem label="起始小时">
            <NInputNumber
              v-model:value="draft.quietHours.sleepFrom"
              :min="0"
              :max="23"
              :validator="Number.isInteger"
              :input-props="{ 'aria-label': '起始小时' }"
            />
          </NFormItem>
          <NFormItem label="结束小时">
            <NInputNumber
              v-model:value="draft.quietHours.sleepTo"
              :min="0"
              :max="24"
              :validator="Number.isInteger"
              :input-props="{ 'aria-label': '结束小时' }"
            />
          </NFormItem>
          <NFormItem label="时区偏移（小时）">
            <NInputNumber
              v-model:value="draft.quietHours.timezoneOffsetHours"
              :step="0.25"
              :input-props="{ 'aria-label': '时区偏移（小时）' }"
            />
          </NFormItem>
        </div>
      </section>

      <section class="settings-section" aria-labelledby="persona-title">
        <h3 id="persona-title">人格扩展（正事自动让路）</h3>
        <div class="settings-grid">
          <NFormItem v-for="item in personaOptions" :key="item.key" :label="item.label">
            <NSwitch v-model:value="draft.personaExtensions[item.key]" :aria-label="item.label" />
          </NFormItem>
          <NFormItem label="QQ 主人私聊记忆同步">
            <NSwitch v-model:value="draft.qqOwnerMemorySync" aria-label="QQ 主人私聊记忆同步" />
          </NFormItem>
        </div>
      </section>

      <section class="settings-section" aria-labelledby="voice-settings-title">
        <h3 id="voice-settings-title">全双工语音设置</h3>
        <NFormItem label="启用全双工语音">
          <NSwitch v-model:value="draft.voice.enabled" aria-label="启用全双工语音" />
        </NFormItem>
        <NFormItem label="语音接口地址">
          <NInput
            v-model:value="draft.voice.apiUrl"
            :input-props="{ 'aria-label': '语音接口地址' }"
          />
        </NFormItem>
        <NFormItem label="语音密钥环境变量名">
          <NInput
            v-model:value="draft.voice.apiKeyEnv"
            placeholder="例如 JARVIS_VOICE_API_KEY"
            :input-props="{
              'aria-label': '语音密钥环境变量名',
              autocomplete: 'off',
              spellcheck: false
            }"
          />
        </NFormItem>
        <small class="muted">请填写服务端环境变量名。设置仅保存变量名。</small>
        <div class="settings-grid">
          <NFormItem label="ASR 模型">
            <NInput
              v-model:value="draft.voice.asrModel"
              :input-props="{ 'aria-label': 'ASR 模型' }"
            />
          </NFormItem>
          <NFormItem label="TTS 模型">
            <NInput
              v-model:value="draft.voice.ttsModel"
              :input-props="{ 'aria-label': 'TTS 模型' }"
            />
          </NFormItem>
        </div>
        <NFormItem label="TTS 音色">
          <NInput
            v-model:value="draft.voice.ttsVoice"
            :input-props="{ 'aria-label': 'TTS 音色' }"
          />
        </NFormItem>
        <NFormItem label="唤醒词">
          <NInput
            v-model:value="draft.voice.wakeWords"
            type="textarea"
            placeholder="每行一个唤醒词"
            :autosize="{ minRows: 2, maxRows: 5 }"
            :input-props="{ 'aria-label': '唤醒词' }"
          />
        </NFormItem>
        <div class="settings-grid">
          <NFormItem label="强制唤醒词">
            <NSwitch v-model:value="draft.voice.requireWakeWord" aria-label="强制唤醒词" />
          </NFormItem>
          <NFormItem label="启用打断">
            <NSwitch v-model:value="draft.voice.bargeInEnabled" aria-label="启用打断" />
          </NFormItem>
        </div>
      </section>

      <section class="settings-section" aria-labelledby="zones-title">
        <header class="settings-heading">
          <h3 id="zones-title">地理围栏</h3>
          <NButton size="small" secondary :disabled="busy" @click="addZone">新增围栏</NButton>
        </header>
        <p v-if="!draft.zones.length" class="muted">暂无围栏</p>
        <div v-for="(zone, index) in draft.zones" :key="zone.rowKey" class="settings-entry">
          <div class="settings-grid">
            <NFormItem label="围栏 ID">
              <NInput
                v-model:value="zone.id"
                :maxlength="64"
                :input-props="{ 'aria-label': '围栏 ID' }"
              />
            </NFormItem>
            <NFormItem label="名称">
              <NInput
                v-model:value="zone.name"
                :maxlength="80"
                :input-props="{ 'aria-label': '围栏名称' }"
              />
            </NFormItem>
            <NFormItem label="类型">
              <NSelect v-model:value="zone.kind" :options="zoneKinds" aria-label="围栏类型" />
            </NFormItem>
            <NFormItem label="半径（米）">
              <NInputNumber
                v-model:value="zone.radiusMeters"
                :min="20"
                :max="50000"
                :input-props="{ 'aria-label': '半径（米）' }"
              />
            </NFormItem>
            <NFormItem label="纬度">
              <NInputNumber
                v-model:value="zone.latitude"
                :min="-90"
                :max="90"
                :show-button="false"
                :input-props="{ 'aria-label': '纬度' }"
              />
            </NFormItem>
            <NFormItem label="经度">
              <NInputNumber
                v-model:value="zone.longitude"
                :min="-180"
                :max="180"
                :show-button="false"
                :input-props="{ 'aria-label': '经度' }"
              />
            </NFormItem>
          </div>
          <NButton
            size="tiny"
            secondary
            type="error"
            :disabled="busy"
            @click="draft.zones.splice(index, 1)"
            >删除围栏</NButton
          >
        </div>
      </section>

      <section class="settings-section" aria-labelledby="push-channels-title">
        <header class="settings-heading">
          <h3 id="push-channels-title">手机推送渠道</h3>
          <NButton size="small" secondary :disabled="busy" @click="addChannel">新增渠道</NButton>
        </header>
        <p v-if="!draft.pushChannels.length" class="muted">暂无推送渠道</p>
        <div
          v-for="(channel, index) in draft.pushChannels"
          :key="channel.rowKey"
          class="settings-entry"
        >
          <div class="settings-grid">
            <NFormItem label="渠道 ID">
              <NInput v-model:value="channel.id" :input-props="{ 'aria-label': '渠道 ID' }" />
            </NFormItem>
            <NFormItem label="名称">
              <NInput v-model:value="channel.name" :input-props="{ 'aria-label': '渠道名称' }" />
            </NFormItem>
            <NFormItem label="类型">
              <NSelect
                v-model:value="channel.channel"
                :options="channelOptions"
                aria-label="渠道类型"
              />
            </NFormItem>
            <NFormItem label="启用渠道">
              <NSwitch v-model:value="channel.enabled" aria-label="启用渠道" />
            </NFormItem>
          </div>
          <NFormItem label="推送 URL">
            <NInput v-model:value="channel.url" :input-props="{ 'aria-label': '推送 URL' }" />
          </NFormItem>
          <NFormItem label="Token 环境变量名">
            <NInput
              v-model:value="channel.tokenEnv"
              placeholder="例如 JARVIS_PUSH_TOKEN"
              :input-props="{
                'aria-label': 'Token 环境变量名',
                autocomplete: 'off',
                spellcheck: false
              }"
            />
          </NFormItem>
          <NButton
            size="tiny"
            secondary
            type="error"
            :disabled="busy"
            @click="draft.pushChannels.splice(index, 1)"
            >删除渠道</NButton
          >
        </div>
        <div class="settings-heading">
          <small class="muted">测试使用已保存的推送渠道。</small>
          <NButton
            size="small"
            secondary
            :loading="testingPush"
            :disabled="busy"
            @click="sendTestPush"
            >发送测试推送</NButton
          >
        </div>
        <NAlert v-if="pushError" type="error">{{ pushError }}</NAlert>
        <div v-if="pushReceipts" role="status">
          <small v-if="!pushReceipts.length" class="muted">没有渠道返回测试回执。</small>
          <ul v-else class="push-receipts">
            <li v-for="(receipt, index) in pushReceipts" :key="index">
              {{ receipt.channel }} · {{ receipt.targetId }} · {{ receiptStatus(receipt) }}
            </li>
          </ul>
        </div>
      </section>
    </template>

    <div class="settings-footer">
      <NAlert v-if="conflict" type="warning"
        >设置版本已更新。请重新加载最新设置，再重新应用你的修改。</NAlert
      >
      <NAlert v-if="problem" type="error">{{ problem }}</NAlert>
      <div class="settings-actions">
        <NButton
          v-if="draft"
          attr-type="submit"
          type="primary"
          :loading="saving"
          :disabled="busy || conflict"
          >保存设置</NButton
        >
        <NButton secondary :loading="loading" :disabled="busy" @click="load">重新加载</NButton>
        <small v-if="saved" class="muted" role="status">已保存</small>
      </div>
    </div>
  </NForm>
</template>

<style scoped>
.jarvis-settings,
.settings-section,
.settings-entry,
.settings-footer {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.jarvis-settings {
  padding-top: 6px;
}
.settings-section {
  padding: 4px 0 14px;
  border-bottom: 1px solid var(--c-border);
}
.settings-section h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.settings-section p {
  margin: 0;
}
.settings-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.hours-grid {
  grid-template-columns: repeat(auto-fit, minmax(100px, 1fr));
}
.settings-grid :deep(.n-input-number) {
  width: 100%;
}
.settings-heading,
.settings-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.settings-heading {
  justify-content: space-between;
}
.settings-entry {
  justify-items: start;
  padding: 10px;
  border: 1px solid var(--c-border);
  border-radius: 8px;
  background: var(--c-soft);
}
.settings-entry > :is(.settings-grid, .n-form-item) {
  width: 100%;
}
.settings-loading {
  justify-self: center;
}
.push-receipts {
  margin: 0;
  padding-left: 18px;
  overflow-wrap: anywhere;
}
</style>
