<script setup lang="ts">
import { computed, defineComponent, h, reactive, ref, shallowRef, watch, type PropType } from 'vue'
import {
  NAlert,
  NButton,
  NDialogProvider,
  NFormItem,
  NInput,
  NModal,
  NSelect,
  NSpin,
  NTag,
  useDialog
} from 'naive-ui'
import { usePluginLabels } from '../lib/pluginLabels'
import { RouterLink } from 'vue-router'
import {
  pairJarvisDevice,
  type DevicePlatformKind,
  type JarvisDevicePairing,
  type JarvisDeviceSummary
} from '../lib/jarvisApi'
import {
  fetchCrossDeviceTasks,
  fetchDeviceUpdates,
  fetchLatestNodeRelease,
  isDeviceOutdated,
  notifyDevice,
  submitCrossDeviceTask,
  triggerDeviceUpdate,
  type CrossDeviceTaskStatus,
  type DeviceUpdateStatus
} from '../lib/deviceControlApi'
import { errorText, useOpsResource } from '../lib/operations'

const props = defineProps<{
  devices: readonly JarvisDeviceSummary[]
  devicesLoading?: boolean
  devicesError?: string
  revokingDeviceIds?: ReadonlySet<string>
  devicePersonaLabels?: Readonly<Record<string, string>>
  defaultPersonaLabel?: string
}>()

const emit = defineEmits<{
  revoke: [device: JarvisDeviceSummary]
  paired: []
  copyPairingCode: [code: string]
}>()

const RevokeButton = defineComponent({
  props: {
    device: { type: Object as PropType<JarvisDeviceSummary>, required: true },
    loading: Boolean
  },
  emits: { revoke: (_device: JarvisDeviceSummary) => true },
  setup(props, { emit }) {
    const dialog = useDialog()
    function confirm() {
      const device = props.device
      dialog.warning({
        title: '确认吊销设备',
        content: `吊销后，${device.name || device.deviceId} 将失去访问权限，重新接入时需要再次配对。`,
        positiveText: '确认吊销',
        negativeText: '取消',
        onPositiveClick: () => emit('revoke', device)
      })
    }
    return () =>
      h(
        NButton,
        {
          size: 'small',
          type: 'error',
          secondary: true,
          loading: props.loading,
          onClick: confirm
        },
        () => '吊销'
      )
  }
})

type StatusTag = { label: string; type: 'default' | 'info' | 'warning' | 'success' | 'error' }
type Feedback = { text: string; type: 'success' | 'warning' | 'error' }
type UpdateConfirmation = { releaseId: string; deviceId?: string }

const platformLabels: Record<DevicePlatformKind, string> = {
  linux_server: 'Linux 服务器',
  nas: 'NAS',
  windows_pc: 'Windows',
  macos_pc: 'macOS',
  android: 'Android',
  ios: 'iOS',
  smart_home: '智能家居',
  custom: '自定义'
}
const platformOptions = Object.entries(platformLabels).map(([value, label]) => ({ value, label }))
const taskStatuses: Record<CrossDeviceTaskStatus, StatusTag> = {
  queued: { label: '排队中', type: 'default' },
  running: { label: '运行中', type: 'info' },
  awaiting_approval: { label: '待审批', type: 'warning' },
  completed: { label: '已完成', type: 'success' },
  unknown: { label: '待核实', type: 'warning' },
  failed: { label: '失败', type: 'error' }
}
const updateStatuses: Record<DeviceUpdateStatus, StatusTag> = {
  queued: { label: '排队中', type: 'default' },
  downloading: { label: '下载中', type: 'info' },
  verifying: { label: '校验中', type: 'info' },
  applying: { label: '安装中', type: 'info' },
  restarting: { label: '重启中', type: 'info' },
  succeeded: { label: '已升级', type: 'success' },
  rolled_back: { label: '已回滚', type: 'warning' },
  unknown: { label: '待核实', type: 'warning' },
  failed: { label: '失败', type: 'error' }
}
const { capabilityName, riskLabel } = usePluginLabels()
const capabilityRiskTypes = {
  L0_READ: 'success',
  L1_SAFE_WRITE: 'info',
  L2_CONFIRM_REQUIRED: 'warning'
} as const
const defaultRisk = 'L2_CONFIRM_REQUIRED'
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

const historyLimit = 10
const refreshInterval = 10000
const releaseInfo = useOpsResource((signal) => fetchLatestNodeRelease({ signal }), refreshInterval)
const taskHistory = useOpsResource(
  (signal) => fetchCrossDeviceTasks(historyLimit, { signal }),
  refreshInterval
)
const updateHistory = useOpsResource(
  (signal) => fetchDeviceUpdates(historyLimit, { signal }),
  refreshInterval
)
const release = computed(() =>
  releaseInfo.data.value?.available ? releaseInfo.data.value.release : null
)
const onlineDevices = computed(() => props.devices.filter((device) => device.online !== false))
const targetDeviceOptions = computed(() =>
  onlineDevices.value.map(({ deviceId, name }) => ({
    value: deviceId,
    label: `${name} · ${deviceId}`
  }))
)
const deviceNames = computed(
  () => new Map(props.devices.map((device) => [device.deviceId, device.name]))
)
const outdatedOnlineIds = computed(
  () =>
    new Set(
      onlineDevices.value
        .filter((device) => isDeviceOutdated(device.version, release.value?.version))
        .map((device) => device.deviceId)
    )
)

const confirmation = ref<UpdateConfirmation>()
const confirmingAll = computed(
  () => confirmation.value && confirmation.value.deviceId === undefined
)
const updating = ref(false)
const updateFeedback = ref<Feedback & { deviceId?: string }>()
const notifying = reactive(new Set<string>())
const notifyFeedback = reactive(new Map<string, Feedback>())

const pairingOpen = ref(false)
const pairingBusy = ref(false)
const pairingError = ref('')
const pairingTicket = shallowRef<JarvisDevicePairing>()
const pairingForm = reactive({
  deviceId: '',
  name: '',
  platform: 'linux_server' as DevicePlatformKind
})

const taskForm = reactive({ targetDeviceId: null as string | null, title: '', instruction: '' })
const taskBusy = ref(false)
const taskFeedback = ref<Feedback>()
const canSubmitTask = computed(
  () =>
    !taskBusy.value &&
    taskHistory.data.value?.available !== false &&
    onlineDevices.value.some((device) => device.deviceId === taskForm.targetDeviceId) &&
    Boolean(taskForm.title.trim() && taskForm.instruction.trim())
)

watch([release, outdatedOnlineIds], () => {
  if (confirmation.value && !canUpdate(confirmation.value)) confirmation.value = undefined
})
watch(onlineDevices, (devices) => {
  if (!devices.some((device) => device.deviceId === taskForm.targetDeviceId)) {
    taskForm.targetDeviceId = null
  }
})
watch(pairingOpen, (open) => {
  if (!open) pairingTicket.value = undefined
})

function canUpdate(target: UpdateConfirmation) {
  return (
    target.releaseId === release.value?.releaseId &&
    (target.deviceId === undefined
      ? outdatedOnlineIds.value.size > 0
      : outdatedOnlineIds.value.has(target.deviceId) &&
        !props.revokingDeviceIds?.has(target.deviceId))
  )
}

function personaLabel(deviceId: string) {
  const labels = props.devicePersonaLabels
  return labels && Object.hasOwn(labels, deviceId) ? labels[deviceId] : props.defaultPersonaLabel
}

function chooseUpdate(deviceId?: string) {
  if (updating.value || !release.value) return
  const target = { releaseId: release.value.releaseId, deviceId }
  if (!canUpdate(target)) return
  updateFeedback.value = undefined
  confirmation.value = target
}

async function confirmUpdate() {
  const target = confirmation.value
  if (!target || updating.value || !canUpdate(target)) return
  const { deviceId } = target
  updating.value = true
  try {
    const { dispatched, skipped } = await triggerDeviceUpdate(
      deviceId === undefined
        ? { allOutdated: true, confirmed: true }
        : { deviceIds: [deviceId], confirmed: true }
    )
    const missed = skipped.filter((device) => device.reason !== 'already_up_to_date').length
    const sent = dispatched.length
    updateFeedback.value = {
      deviceId,
      type: sent && !missed ? 'success' : 'warning',
      text: sent
        ? `已向 ${sent} 台设备下发升级请求${missed ? `，${missed} 台未送达` : ''}`
        : '暂无设备收到升级请求'
    }
    updateHistory.reset()
  } catch (error) {
    updateFeedback.value = { deviceId, type: 'error', text: errorText(error) }
  } finally {
    updating.value = false
    confirmation.value = undefined
  }
}

async function sendTestBubble(deviceId: string) {
  if (
    notifying.has(deviceId) ||
    !onlineDevices.value.some((device) => device.deviceId === deviceId)
  )
    return
  notifying.add(deviceId)
  notifyFeedback.delete(deviceId)
  try {
    const receipt = await notifyDevice(deviceId, {
      title: 'Hespera 控制台',
      message: '这是一条测试气泡。',
      severity: 'info',
      mood: 'neutral'
    })
    notifyFeedback.set(
      deviceId,
      receipt.delivered
        ? { type: 'success', text: '已发送测试气泡' }
        : { type: 'warning', text: '测试气泡未送达' }
    )
  } catch (error) {
    notifyFeedback.set(deviceId, { type: 'error', text: errorText(error) })
  } finally {
    notifying.delete(deviceId)
  }
}

function openPairing() {
  Object.assign(pairingForm, { deviceId: '', name: '', platform: 'linux_server' })
  pairingError.value = ''
  pairingOpen.value = true
}

async function pairDevice() {
  const deviceId = pairingForm.deviceId.trim()
  const name = pairingForm.name.trim()
  if (!deviceId || !name || pairingBusy.value || pairingTicket.value) return
  pairingBusy.value = true
  pairingError.value = ''
  try {
    pairingTicket.value = await pairJarvisDevice({ deviceId, name, platform: pairingForm.platform })
    emit('paired')
  } catch (error) {
    pairingError.value = errorText(error)
  } finally {
    pairingBusy.value = false
  }
}

async function submitTask() {
  const { targetDeviceId } = taskForm
  if (!targetDeviceId || !canSubmitTask.value) return
  taskBusy.value = true
  taskFeedback.value = undefined
  try {
    await submitCrossDeviceTask({
      targetDeviceId,
      title: taskForm.title.trim(),
      instruction: taskForm.instruction.trim()
    })
    taskForm.title = ''
    taskForm.instruction = ''
    taskFeedback.value = { type: 'success', text: '任务已提交' }
    taskHistory.reset()
  } catch (error) {
    taskFeedback.value = { type: 'error', text: errorText(error) }
  } finally {
    taskBusy.value = false
  }
}
</script>

<template>
  <div class="device-panel">
    <div class="device-column">
      <section class="release-banner">
        <h3>shiloh-node 更新</h3>
        <p v-if="release">
          最新版本 <strong>{{ release.version }}</strong>
        </p>
        <p v-else-if="releaseInfo.loading.value && !releaseInfo.data.value">正在检查节点更新…</p>
        <p v-else-if="!releaseInfo.error.value">暂无节点更新包</p>
        <NAlert v-if="releaseInfo.error.value" type="warning">
          {{ releaseInfo.error.value }}
        </NAlert>
        <NButton
          v-if="outdatedOnlineIds.size && !confirmingAll"
          type="primary"
          :disabled="updating"
          @click="chooseUpdate()"
        >
          一键更新全部落后设备 ({{ outdatedOnlineIds.size }})
        </NButton>
        <div
          v-if="confirmingAll"
          class="update-confirmation"
          role="group"
          aria-label="确认批量升级"
        >
          <p>将 {{ outdatedOnlineIds.size }} 台在线设备升级至 {{ release?.version }}。</p>
          <div class="actions">
            <NButton size="small" type="warning" :loading="updating" @click="confirmUpdate"
              >确认升级</NButton
            >
            <NButton size="small" :disabled="updating" @click="confirmation = undefined"
              >取消</NButton
            >
          </div>
        </div>
        <NAlert
          v-if="updateFeedback && updateFeedback.deviceId === undefined"
          :type="updateFeedback.type"
        >
          {{ updateFeedback.text }}
        </NAlert>
      </section>

      <section class="fleet">
        <header class="heading-row">
          <h3>设备列表</h3>
          <NButton size="small" type="primary" secondary @click="openPairing">配对新设备</NButton>
        </header>
        <NAlert v-if="devicesError" type="warning">{{ devicesError }}</NAlert>
        <NSpin v-if="devicesLoading && !devices.length" size="small" />
        <p v-else-if="!devices.length && !devicesError" class="muted">暂无已配对设备</p>
        <article v-for="device in devices" :key="device.deviceId" class="device-card">
          <header class="actions">
            <strong>{{ device.name }}</strong>
            <NTag size="small" round :type="device.online === false ? 'default' : 'success'">
              {{ device.online === false ? '离线' : '在线' }}
            </NTag>
            <NTag size="small" round>{{ device.version || '版本未知' }}</NTag>
            <NTag
              v-if="isDeviceOutdated(device.version, release?.version)"
              size="small"
              round
              type="warning"
            >
              可升级
            </NTag>
            <RouterLink v-if="personaLabel(device.deviceId)" to="/personas" class="device-persona">
              <NTag size="small" :bordered="false" type="info"
                >人设：{{ personaLabel(device.deviceId) }}</NTag
              >
            </RouterLink>
          </header>
          <small class="muted"
            >{{ platformLabels[device.platform] }} · <code>{{ device.deviceId }}</code></small
          >
          <small v-if="device.lastSeenAt || device.lastHeartbeatAt" class="muted">
            {{ device.online === false ? '最近在线' : '最近心跳' }}
            {{ timeFormat.format(device.lastSeenAt || device.lastHeartbeatAt) }}
          </small>
          <details v-if="device.capabilities.length">
            <summary>设备能力</summary>
            <ul class="capabilities">
              <li
                v-for="capability in device.capabilities"
                :key="capability.name"
                :title="capability.description"
              >
                <span>{{ capabilityName(capability.name) }}</span>
                <NTag
                  size="small"
                  :type="capabilityRiskTypes[capability.declaredRiskTier ?? defaultRisk]"
                >
                  {{ riskLabel(capability.declaredRiskTier ?? defaultRisk) }}
                </NTag>
              </li>
            </ul>
          </details>
          <div class="actions">
            <NButton
              v-if="
                outdatedOnlineIds.has(device.deviceId) && confirmation?.deviceId !== device.deviceId
              "
              size="small"
              type="primary"
              secondary
              :disabled="updating || revokingDeviceIds?.has(device.deviceId)"
              @click="chooseUpdate(device.deviceId)"
              >一键升级</NButton
            >
            <NButton
              size="small"
              secondary
              :disabled="device.online === false || revokingDeviceIds?.has(device.deviceId)"
              :loading="notifying.has(device.deviceId)"
              @click="sendTestBubble(device.deviceId)"
              >发送测试气泡</NButton
            >
            <NDialogProvider>
              <RevokeButton
                :device="device"
                :loading="revokingDeviceIds?.has(device.deviceId)"
                @revoke="emit('revoke', $event)"
              />
            </NDialogProvider>
          </div>
          <div
            v-if="confirmation?.deviceId === device.deviceId"
            class="update-confirmation"
            role="group"
            aria-label="确认设备升级"
          >
            <p>将 {{ device.name }} 升级至 {{ release?.version }}。</p>
            <div class="actions">
              <NButton
                size="small"
                type="warning"
                :loading="updating"
                :disabled="revokingDeviceIds?.has(device.deviceId)"
                @click="confirmUpdate"
                >确认升级</NButton
              >
              <NButton size="small" :disabled="updating" @click="confirmation = undefined"
                >取消</NButton
              >
            </div>
          </div>
          <NAlert v-if="updateFeedback?.deviceId === device.deviceId" :type="updateFeedback.type">
            {{ updateFeedback.text }}
          </NAlert>
          <NAlert
            v-if="notifyFeedback.has(device.deviceId)"
            :type="notifyFeedback.get(device.deviceId)?.type"
          >
            {{ notifyFeedback.get(device.deviceId)?.text }}
          </NAlert>
        </article>
      </section>
    </div>

    <div class="device-column">
      <section class="panel-section">
        <h3>跨设备任务</h3>
        <form class="task-form" @submit.prevent="submitTask">
          <NFormItem label="目标设备" :show-feedback="false">
            <NSelect
              v-model:value="taskForm.targetDeviceId"
              :options="targetDeviceOptions"
              :disabled="taskBusy || !onlineDevices.length"
              :placeholder="onlineDevices.length ? '请选择在线设备' : '暂无在线设备'"
              size="small"
              aria-label="目标设备"
            />
          </NFormItem>
          <label>
            任务标题
            <NInput
              v-model:value="taskForm.title"
              size="small"
              :maxlength="160"
              :disabled="taskBusy"
              :input-props="{ 'aria-label': '任务标题' }"
            />
          </label>
          <label>
            任务指令
            <NInput
              v-model:value="taskForm.instruction"
              type="textarea"
              size="small"
              :rows="3"
              :maxlength="8000"
              :disabled="taskBusy"
              :input-props="{ 'aria-label': '任务指令' }"
            />
          </label>
          <NButton
            size="small"
            type="primary"
            attr-type="submit"
            :loading="taskBusy"
            :disabled="!canSubmitTask"
          >
            下发任务
          </NButton>
          <NAlert v-if="taskFeedback" :type="taskFeedback.type">{{ taskFeedback.text }}</NAlert>
        </form>
        <h4>最近任务</h4>
        <NAlert v-if="taskHistory.error.value" type="warning">{{ taskHistory.error.value }}</NAlert>
        <p v-else-if="taskHistory.data.value?.available === false" class="muted">
          跨设备任务服务不可用
        </p>
        <NSpin v-else-if="!taskHistory.data.value && taskHistory.loading.value" size="small" />
        <p v-else-if="!taskHistory.data.value?.tasks.length" class="muted">暂无任务记录</p>
        <ul v-if="taskHistory.data.value?.tasks.length" class="history-list">
          <li v-for="task in taskHistory.data.value.tasks" :key="task.taskId">
            <header class="heading-row">
              <strong>{{ task.title }}</strong>
              <NTag round size="small" :type="taskStatuses[task.status].type">{{
                taskStatuses[task.status].label
              }}</NTag>
            </header>
            <small class="muted"
              >{{ deviceNames.get(task.targetDeviceId) ?? task.targetDeviceId }} ·
              {{ timeFormat.format(task.updatedAt) }}</small
            >
            <p v-if="task.resultSummary" class="history-detail">{{ task.resultSummary }}</p>
          </li>
        </ul>
      </section>

      <section class="panel-section">
        <h3>最近升级记录</h3>
        <NAlert v-if="updateHistory.error.value" type="warning">{{
          updateHistory.error.value
        }}</NAlert>
        <p v-else-if="updateHistory.data.value?.available === false" class="muted">
          设备升级服务不可用
        </p>
        <NSpin v-else-if="!updateHistory.data.value && updateHistory.loading.value" size="small" />
        <p v-else-if="!updateHistory.data.value?.updates.length" class="muted">暂无升级记录</p>
        <ul v-if="updateHistory.data.value?.updates.length" class="history-list">
          <li v-for="update in updateHistory.data.value.updates" :key="update.updateId">
            <header class="heading-row">
              <strong>{{ deviceNames.get(update.deviceId) ?? update.deviceId }}</strong>
              <NTag round size="small" :type="updateStatuses[update.status].type">{{
                updateStatuses[update.status].label
              }}</NTag>
            </header>
            <small class="muted"
              >{{ update.fromVersion || '未知版本' }} → {{ update.targetVersion }} ·
              {{ timeFormat.format(update.updatedAt) }}</small
            >
            <p v-if="update.detail" class="history-detail">{{ update.detail }}</p>
          </li>
        </ul>
      </section>
    </div>

    <NModal
      v-model:show="pairingOpen"
      preset="card"
      title="配对新设备"
      class="pairing-modal"
      :closable="!pairingBusy"
      :close-on-esc="!pairingBusy"
      :mask-closable="!pairingBusy"
    >
      <div v-if="pairingTicket" class="pairing-result">
        <p>一次性配对码</p>
        <code>{{ pairingTicket.pairingCode }}</code>
        <small class="muted">{{ timeFormat.format(pairingTicket.expiresAt) }} 到期</small>
        <NButton secondary @click="emit('copyPairingCode', pairingTicket.pairingCode)"
          >复制配对码</NButton
        >
      </div>
      <form v-else @submit.prevent="pairDevice">
        <NFormItem label="设备 ID">
          <NInput
            v-model:value="pairingForm.deviceId"
            placeholder="例如 nas-home"
            :disabled="pairingBusy"
          />
        </NFormItem>
        <NFormItem label="设备名称">
          <NInput
            v-model:value="pairingForm.name"
            placeholder="例如 家庭 NAS"
            :disabled="pairingBusy"
          />
        </NFormItem>
        <NFormItem label="平台">
          <NSelect
            v-model:value="pairingForm.platform"
            :options="platformOptions"
            :disabled="pairingBusy"
          />
        </NFormItem>
        <NAlert v-if="pairingError" type="error">{{ pairingError }}</NAlert>
        <NButton
          type="primary"
          attr-type="submit"
          :disabled="!pairingForm.name.trim() || !pairingForm.deviceId.trim()"
          :loading="pairingBusy"
          >生成配对码</NButton
        >
      </form>
    </NModal>
  </div>
</template>

<style scoped>
.device-panel,
.device-column,
.fleet,
.panel-section,
.task-form,
.release-banner,
.device-card,
.update-confirmation,
.history-list,
.pairing-result {
  display: grid;
  gap: var(--sp-3);
  min-width: 0;
  overflow-wrap: anywhere;
}
.device-panel {
  grid-template-columns: minmax(0, 1.35fr) minmax(320px, 0.9fr);
  gap: var(--sp-5);
  align-items: start;
}
.device-column {
  gap: var(--sp-5);
}
.release-banner,
.device-card,
.panel-section {
  padding: var(--sp-4);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-panel);
}
.release-banner {
  background: var(--c-selected);
  border-color: var(--c-border-accent);
  justify-items: start;
}
.device-persona {
  display: inline-flex;
  border-radius: var(--radius-sm);
}
.device-persona:hover {
  text-decoration: underline;
}
.heading-row,
.actions,
.capabilities li {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--sp-2);
}
.heading-row,
.capabilities li {
  justify-content: space-between;
}
.task-form > .n-button,
.pairing-result > .n-button {
  justify-self: start;
}
.task-form label {
  display: grid;
  gap: var(--sp-1);
  font-size: 13px;
}
.device-panel h4 {
  margin: var(--sp-3) 0 0;
  font-size: 13px;
}
.capabilities,
.history-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.capabilities li {
  padding-block: var(--sp-1);
}
.history-list li {
  padding-block: var(--sp-2);
  border-top: 1px solid var(--c-border);
}
.history-detail {
  white-space: pre-wrap;
}
.pairing-modal {
  width: min(420px, calc(100vw - 28px));
}
.pairing-modal :is(form > .n-alert, form > .n-button) {
  margin-top: var(--sp-2);
}
.pairing-result code {
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-soft);
  user-select: all;
}
@media (max-width: 1024px) {
  .device-panel {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
