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
import { useShilohText } from '../lib/shilohI18n'
import { RouterLink } from 'vue-router'
import { publicError } from '../domains/resource'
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

const { s, locale, isEn, fmt, formatDateTime } = useShilohText()
const labels = computed(() => isEn.value ? {
  revoke: 'Revoke', revokeTitle: 'Revoke device access?', revokeConfirm: 'Confirm revocation',
  revokeMessage: '{device} will lose access and must pair again to reconnect.',
  linux: 'Linux server', smartHome: 'Smart home', custom: 'Custom',
  queued: 'Queued', running: 'Running', needsApproval: 'Awaiting approval', completed: 'Completed',
  unconfirmed: 'Awaiting verification', failed: 'Failed', downloading: 'Downloading', verifying: 'Verifying',
  applying: 'Installing', restarting: 'Restarting', succeeded: 'Updated', rolledBack: 'Rolled back',
  updateSent: 'Sent the update to {sent} devices.', updatePartial: 'Sent to {sent} devices. Delivery failed for {missed}.',
  updateNotSent: 'No devices received the update request.', notificationTitle: 'Hespera Console',
  notificationMessage: 'This is a test notification.', notificationSent: 'Test notification sent',
  notificationUndelivered: 'The test notification could not be delivered', taskSubmitted: 'Task submitted',
  releaseTitle: 'Hespera node updates', latestVersion: 'Latest version', checkingRelease: 'Checking for updates…',
  noRelease: 'No node updates available.', updateAll: 'Update all outdated devices ({count})',
  confirmAll: 'Confirm batch update', updateAllQuestion: 'Update {count} online devices to {version}.',
  confirmUpdate: 'Confirm update', devices: 'Paired devices', pairNew: 'Pair a device', noDevices: 'No paired devices.',
  online: 'Online', offline: 'Offline', unknownVersion: 'Version unknown', updateAvailable: 'Update available',
  persona: 'Persona', lastSeen: 'Last seen', lastHeartbeat: 'Last heartbeat', capabilities: 'Device capabilities',
  updateDevice: 'Update device', testNotification: 'Send test notification', confirmDevice: 'Confirm device update',
  updateQuestion: 'Update {device} to {version}.', tasks: 'Cross-device tasks', target: 'Target device',
  chooseOnline: 'Choose an online device', noOnline: 'No online devices', taskTitle: 'Task title',
  taskInstruction: 'Task instructions', submitTask: 'Send task', recentTasks: 'Recent tasks',
  tasksUnavailable: 'Cross-device tasks are unavailable.', noTasks: 'No recent tasks.',
  recentUpdates: 'Recent updates', updatesUnavailable: 'Device updates are unavailable.', noUpdates: 'No recent updates.',
  pairingCode: 'One-time pairing code', pairingExpiry: 'Expires {time}', copyCode: 'Copy pairing code',
  deviceId: 'Device ID', deviceIdExample: 'e.g. nas-home', deviceName: 'Device name', nameExample: 'e.g. Home NAS',
  platform: 'Platform', generateCode: 'Generate pairing code',
  devicesError: 'Unable to load paired devices.', releaseError: 'Unable to check for updates.', tasksError: 'Unable to load tasks.',
  updatesError: 'Unable to load update history.',
} : {
  revoke: '吊销', revokeTitle: '确认吊销设备', revokeConfirm: '确认吊销',
  revokeMessage: '吊销后，{device} 将失去访问权限，重新接入时需要再次配对。',
  linux: 'Linux 服务器', smartHome: '智能家居', custom: '自定义',
  queued: '排队中', running: '运行中', needsApproval: '待审批', completed: '已完成',
  unconfirmed: '待核实', failed: '失败', downloading: '下载中', verifying: '校验中',
  applying: '安装中', restarting: '重启中', succeeded: '已升级', rolledBack: '已回滚',
  updateSent: '已向 {sent} 台设备下发升级请求', updatePartial: '已向 {sent} 台设备下发升级请求，{missed} 台未送达',
  updateNotSent: '暂无设备收到升级请求', notificationTitle: 'Hespera 控制台',
  notificationMessage: '这是一条测试气泡。', notificationSent: '已发送测试气泡',
  notificationUndelivered: '测试气泡未送达', taskSubmitted: '任务已提交',
  releaseTitle: 'Hespera 节点更新', latestVersion: '最新版本', checkingRelease: '正在检查节点更新…',
  noRelease: '暂无节点更新包', updateAll: '一键更新全部落后设备 ({count})',
  confirmAll: '确认批量升级', updateAllQuestion: '将 {count} 台在线设备升级至 {version}。',
  confirmUpdate: '确认升级', devices: '设备列表', pairNew: '配对新设备', noDevices: '暂无已配对设备',
  online: '在线', offline: '离线', unknownVersion: '版本未知', updateAvailable: '可升级',
  persona: '人设', lastSeen: '最近在线', lastHeartbeat: '最近心跳', capabilities: '设备能力',
  updateDevice: '一键升级', testNotification: '发送测试气泡', confirmDevice: '确认设备升级',
  updateQuestion: '将 {device} 升级至 {version}。', tasks: '跨设备任务', target: '目标设备',
  chooseOnline: '请选择在线设备', noOnline: '暂无在线设备', taskTitle: '任务标题',
  taskInstruction: '任务指令', submitTask: '下发任务', recentTasks: '最近任务',
  tasksUnavailable: '跨设备任务服务不可用', noTasks: '暂无任务记录',
  recentUpdates: '最近升级记录', updatesUnavailable: '设备升级服务不可用', noUpdates: '暂无升级记录',
  pairingCode: '一次性配对码', pairingExpiry: '{time} 到期', copyCode: '复制配对码',
  deviceId: '设备 ID', deviceIdExample: '例如 nas-home', deviceName: '设备名称', nameExample: '例如 家庭 NAS',
  platform: '平台', generateCode: '生成配对码',
  devicesError: '无法读取已配对设备。', releaseError: '无法检查更新。', tasksError: '无法读取跨设备任务。',
  updatesError: '无法读取升级记录。',
})

function actionError(error: unknown) {
  return isEn.value ? publicError(locale.value, error) : errorText(error)
}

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
        title: labels.value.revokeTitle,
        content: fmt(labels.value.revokeMessage, { device: device.name || device.deviceId }),
        positiveText: labels.value.revokeConfirm,
        negativeText: s.value.common.cancel,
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
        () => labels.value.revoke
      )
  }
})

type StatusTag = { label: string; type: 'default' | 'info' | 'warning' | 'success' | 'error' }
type Feedback = { text: string; type: 'success' | 'warning' | 'error' }
type UpdateConfirmation = { releaseId: string; deviceId?: string }

const platformLabels = computed<Record<DevicePlatformKind, string>>(() => ({
  linux_server: labels.value.linux,
  nas: 'NAS',
  windows_pc: 'Windows',
  macos_pc: 'macOS',
  android: 'Android',
  ios: 'iOS',
  smart_home: labels.value.smartHome,
  custom: labels.value.custom
}))
const platformOptions = computed(() => Object.entries(platformLabels.value).map(([value, label]) => ({ value, label })))
const taskStatuses = computed<Record<CrossDeviceTaskStatus, StatusTag>>(() => ({
  queued: { label: labels.value.queued, type: 'default' },
  running: { label: labels.value.running, type: 'info' },
  awaiting_approval: { label: labels.value.needsApproval, type: 'warning' },
  completed: { label: labels.value.completed, type: 'success' },
  unknown: { label: labels.value.unconfirmed, type: 'warning' },
  failed: { label: labels.value.failed, type: 'error' }
}))
const updateStatuses = computed<Record<DeviceUpdateStatus, StatusTag>>(() => ({
  queued: { label: labels.value.queued, type: 'default' },
  downloading: { label: labels.value.downloading, type: 'info' },
  verifying: { label: labels.value.verifying, type: 'info' },
  applying: { label: labels.value.applying, type: 'info' },
  restarting: { label: labels.value.restarting, type: 'info' },
  succeeded: { label: labels.value.succeeded, type: 'success' },
  rolled_back: { label: labels.value.rolledBack, type: 'warning' },
  unknown: { label: labels.value.unconfirmed, type: 'warning' },
  failed: { label: labels.value.failed, type: 'error' }
}))
const { capabilityName, riskLabel } = usePluginLabels()
const capabilityRiskTypes = {
  L0_READ: 'success',
  L1_SAFE_WRITE: 'info',
  L2_CONFIRM_REQUIRED: 'warning'
} as const
const defaultRisk = 'L2_CONFIRM_REQUIRED'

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
        ? fmt(missed ? labels.value.updatePartial : labels.value.updateSent, { sent, missed })
        : labels.value.updateNotSent
    }
    updateHistory.reset()
  } catch (error) {
    updateFeedback.value = { deviceId, type: 'error', text: actionError(error) }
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
      title: labels.value.notificationTitle,
      message: labels.value.notificationMessage,
      severity: 'info',
      mood: 'neutral'
    })
    notifyFeedback.set(
      deviceId,
      receipt.delivered
        ? { type: 'success', text: labels.value.notificationSent }
        : { type: 'warning', text: labels.value.notificationUndelivered }
    )
  } catch (error) {
    notifyFeedback.set(deviceId, { type: 'error', text: actionError(error) })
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
    pairingError.value = actionError(error)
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
    taskFeedback.value = { type: 'success', text: labels.value.taskSubmitted }
    taskHistory.reset()
  } catch (error) {
    taskFeedback.value = { type: 'error', text: actionError(error) }
  } finally {
    taskBusy.value = false
  }
}
</script>

<template>
  <div class="device-panel">
    <div class="device-column">
      <section class="release-banner wb-tile">
        <h3 class="wb-section-title">{{ labels.releaseTitle }}</h3>
        <p v-if="release">
          {{ labels.latestVersion }} <strong>{{ release.version }}</strong>
        </p>
        <p v-else-if="releaseInfo.loading.value && !releaseInfo.data.value">{{ labels.checkingRelease }}</p>
        <p v-else-if="!releaseInfo.error.value">{{ labels.noRelease }}</p>
        <NAlert v-if="releaseInfo.error.value" type="warning">
          {{ isEn ? labels.releaseError : releaseInfo.error.value }}
        </NAlert>
        <NButton
          v-if="outdatedOnlineIds.size && !confirmingAll"
          type="primary"
          :disabled="updating"
          @click="chooseUpdate()"
        >
          {{ fmt(labels.updateAll, { count: outdatedOnlineIds.size }) }}
        </NButton>
        <div
          v-if="confirmingAll"
          class="update-confirmation"
          role="group"
          :aria-label="labels.confirmAll"
        >
          <p>{{ fmt(labels.updateAllQuestion, { count: outdatedOnlineIds.size, version: release?.version ?? '' }) }}</p>
          <div class="actions">
            <NButton size="small" type="warning" :loading="updating" @click="confirmUpdate"
              >{{ labels.confirmUpdate }}</NButton
            >
            <NButton size="small" :disabled="updating" @click="confirmation = undefined"
              >{{ s.common.cancel }}</NButton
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
          <h3 class="wb-section-title">{{ labels.devices }}</h3>
          <NButton size="small" type="primary" secondary @click="openPairing">{{ labels.pairNew }}</NButton>
        </header>
        <NAlert v-if="devicesError" type="warning">{{ isEn ? labels.devicesError : devicesError }}</NAlert>
        <NSpin v-if="devicesLoading && !devices.length" size="small" />
        <p v-else-if="!devices.length && !devicesError" class="domain-empty">{{ labels.noDevices }}</p>
        <article v-for="device in devices" :key="device.deviceId" class="device-card wb-tile">
          <header class="actions">
            <strong>{{ device.name }}</strong>
            <NTag size="small" round :type="device.online === false ? 'default' : 'success'">
              {{ device.online === false ? labels.offline : labels.online }}
            </NTag>
            <NTag size="small" round>{{ device.version || labels.unknownVersion }}</NTag>
            <NTag
              v-if="isDeviceOutdated(device.version, release?.version)"
              size="small"
              round
              type="warning"
            >
              {{ labels.updateAvailable }}
            </NTag>
            <RouterLink v-if="personaLabel(device.deviceId)" to="/personas" class="device-persona">
              <NTag size="small" :bordered="false" type="info"
                >{{ labels.persona }}{{ isEn ? ' · ' : '：' }}{{ personaLabel(device.deviceId) }}</NTag
              >
            </RouterLink>
          </header>
          <small class="muted"
            >{{ platformLabels[device.platform] }} · <code>{{ device.deviceId }}</code></small
          >
          <small v-if="device.lastSeenAt || device.lastHeartbeatAt" class="muted">
            {{ device.online === false ? labels.lastSeen : labels.lastHeartbeat }}
            {{ formatDateTime(device.lastSeenAt || device.lastHeartbeatAt) }}
          </small>
          <details v-if="device.capabilities.length">
            <summary>{{ labels.capabilities }}</summary>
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
              >{{ labels.updateDevice }}</NButton
            >
            <NButton
              size="small"
              secondary
              :disabled="device.online === false || revokingDeviceIds?.has(device.deviceId)"
              :loading="notifying.has(device.deviceId)"
              @click="sendTestBubble(device.deviceId)"
              >{{ labels.testNotification }}</NButton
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
            :aria-label="labels.confirmDevice"
          >
            <p>{{ fmt(labels.updateQuestion, { device: device.name, version: release?.version ?? '' }) }}</p>
            <div class="actions">
              <NButton
                size="small"
                type="warning"
                :loading="updating"
                :disabled="revokingDeviceIds?.has(device.deviceId)"
                @click="confirmUpdate"
                >{{ labels.confirmUpdate }}</NButton
              >
              <NButton size="small" :disabled="updating" @click="confirmation = undefined"
                >{{ s.common.cancel }}</NButton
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
      <section class="panel-section wb-tile">
        <h3 class="wb-section-title">{{ labels.tasks }}</h3>
        <form class="task-form" @submit.prevent="submitTask">
          <NFormItem :label="labels.target" :show-feedback="false">
            <NSelect
              v-model:value="taskForm.targetDeviceId"
              :options="targetDeviceOptions"
              :disabled="taskBusy || !onlineDevices.length"
              :placeholder="onlineDevices.length ? labels.chooseOnline : labels.noOnline"
              size="small"
              :aria-label="labels.target"
            />
          </NFormItem>
          <label>
            {{ labels.taskTitle }}
            <NInput
              v-model:value="taskForm.title"
              size="small"
              :maxlength="160"
              :disabled="taskBusy"
              :input-props="{ 'aria-label': labels.taskTitle }"
            />
          </label>
          <label>
            {{ labels.taskInstruction }}
            <NInput
              v-model:value="taskForm.instruction"
              type="textarea"
              size="small"
              :rows="3"
              :maxlength="8000"
              :disabled="taskBusy"
              :input-props="{ 'aria-label': labels.taskInstruction }"
            />
          </label>
          <NButton
            size="small"
            type="primary"
            attr-type="submit"
            :loading="taskBusy"
            :disabled="!canSubmitTask"
          >
            {{ labels.submitTask }}
          </NButton>
          <NAlert v-if="taskFeedback" :type="taskFeedback.type">{{ taskFeedback.text }}</NAlert>
        </form>
        <h4>{{ labels.recentTasks }}</h4>
        <NAlert v-if="taskHistory.error.value" type="warning">{{ isEn ? labels.tasksError : taskHistory.error.value }}</NAlert>
        <p v-else-if="taskHistory.data.value?.available === false" class="muted">
          {{ labels.tasksUnavailable }}
        </p>
        <NSpin v-else-if="!taskHistory.data.value && taskHistory.loading.value" size="small" />
        <p v-else-if="!taskHistory.data.value?.tasks.length" class="muted">{{ labels.noTasks }}</p>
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
              {{ formatDateTime(task.updatedAt) }}</small
            >
            <p v-if="task.resultSummary" class="history-detail">{{ task.resultSummary }}</p>
          </li>
        </ul>
      </section>

      <section class="panel-section wb-tile">
        <h3 class="wb-section-title">{{ labels.recentUpdates }}</h3>
        <NAlert v-if="updateHistory.error.value" type="warning">{{
          isEn ? labels.updatesError : updateHistory.error.value
        }}</NAlert>
        <p v-else-if="updateHistory.data.value?.available === false" class="muted">
          {{ labels.updatesUnavailable }}
        </p>
        <NSpin v-else-if="!updateHistory.data.value && updateHistory.loading.value" size="small" />
        <p v-else-if="!updateHistory.data.value?.updates.length" class="muted">{{ labels.noUpdates }}</p>
        <ul v-if="updateHistory.data.value?.updates.length" class="history-list">
          <li v-for="update in updateHistory.data.value.updates" :key="update.updateId">
            <header class="heading-row">
              <strong>{{ deviceNames.get(update.deviceId) ?? update.deviceId }}</strong>
              <NTag round size="small" :type="updateStatuses[update.status].type">{{
                updateStatuses[update.status].label
              }}</NTag>
            </header>
            <small class="muted"
              >{{ update.fromVersion || labels.unknownVersion }} → {{ update.targetVersion }} ·
              {{ formatDateTime(update.updatedAt) }}</small
            >
            <p v-if="update.detail" class="history-detail">{{ update.detail }}</p>
          </li>
        </ul>
      </section>
    </div>

    <NModal
      v-model:show="pairingOpen"
      preset="card"
      :title="labels.pairNew"
      class="pairing-modal"
      :closable="!pairingBusy"
      :close-on-esc="!pairingBusy"
      :mask-closable="!pairingBusy"
    >
      <div v-if="pairingTicket" class="pairing-result">
        <p>{{ labels.pairingCode }}</p>
        <code>{{ pairingTicket.pairingCode }}</code>
        <small class="muted">{{ fmt(labels.pairingExpiry, { time: formatDateTime(pairingTicket.expiresAt) }) }}</small>
        <NButton secondary @click="emit('copyPairingCode', pairingTicket.pairingCode)"
          >{{ labels.copyCode }}</NButton
        >
      </div>
      <form v-else @submit.prevent="pairDevice">
        <NFormItem :label="labels.deviceId">
          <NInput
            v-model:value="pairingForm.deviceId"
            :placeholder="labels.deviceIdExample"
            :input-props="{ 'aria-label': labels.deviceId }"
            :disabled="pairingBusy"
          />
        </NFormItem>
        <NFormItem :label="labels.deviceName">
          <NInput
            v-model:value="pairingForm.name"
            :placeholder="labels.nameExample"
            :input-props="{ 'aria-label': labels.deviceName }"
            :disabled="pairingBusy"
          />
        </NFormItem>
        <NFormItem :label="labels.platform">
          <NSelect
            v-model:value="pairingForm.platform"
            :options="platformOptions"
            :disabled="pairingBusy"
            :aria-label="labels.platform"
          />
        </NFormItem>
        <NAlert v-if="pairingError" type="error">{{ pairingError }}</NAlert>
        <NButton
          type="primary"
          attr-type="submit"
          :disabled="!pairingForm.name.trim() || !pairingForm.deviceId.trim()"
          :loading="pairingBusy"
          >{{ labels.generateCode }}</NButton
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
  grid-template-columns: minmax(0, 1.35fr) minmax(295px, 0.9fr);
  gap: 14px;
  align-items: start;
}
.device-column {
  gap: 14px;
}
.release-banner,
.device-card,
.panel-section {
  padding: 12px 14px;
}
.release-banner {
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
@media (max-width: 800px) {
  .device-panel {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
