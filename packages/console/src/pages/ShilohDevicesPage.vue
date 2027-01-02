<script setup lang="ts">
import { computed, reactive } from 'vue'
import { useMessage } from 'naive-ui'
import TransferPanel from '../components/TransferPanel.vue'
import HubEnrollmentPanel from '../components/HubEnrollmentPanel.vue'
import PageHeader from '../components/PageHeader.vue'
import ShilohDevicePanel from '../components/ShilohDevicePanel.vue'
import { authState } from '../lib/api'
import { copyText } from '../lib/copyText'
import { fetchJarvisDevices, revokeJarvisDevice, type JarvisDeviceSummary } from '../lib/jarvisApi'
import { fetchJarvisPersonas, fetchJarvisSettings } from '../lib/preferencesApi'
import { errorText, useOpsResource } from '../lib/operations'
import { useShilohText } from '../lib/shilohI18n'
import { capability, workspace } from '../lib/workspace'
import { publicError } from '../domains/resource'
import './workbenchPages.css'

const { isEn, locale } = useShilohText()
const labels = computed(() => isEn.value ? {
  legacyTitle: 'Device management', legacyDescription: 'Manage paired devices, updates, and tasks across devices.',
  title: 'Devices & transfers', description: 'Invite devices and share files or clipboard text with authorized devices.',
  alreadyRevoked: 'The device is disconnected or its access has already been revoked.', revoked: 'Device access revoked',
  copied: 'Pairing code copied', copyFailed: 'Select and copy the pairing code manually.',
} : {
  legacyTitle: '设备管理', legacyDescription: '管理配对设备、升级与跨设备任务。',
  title: '设备接入与传输', description: '邀请设备接入，与已授权的设备共享文件和剪贴板文本。',
  alreadyRevoked: '设备已断开或已吊销', revoked: '已吊销设备', copied: '已复制配对码', copyFailed: '无法复制配对码，可选中后手动复制。',
})
const canUsePersonalDevices = computed(() => authState.value?.identity?.capabilities.includes('personal.devices') ?? true)
const showLegacyPanel = computed(
  () =>
    canUsePersonalDevices.value && (workspace.mode.value !== 'standalone' ||
      capability('jarvis.devices.pair').status === 'available' ||
      capability('jarvis.devices.release.read').status === 'available')
)
const devices = useOpsResource(
  (signal) => (showLegacyPanel.value ? fetchJarvisDevices({ signal }) : Promise.resolve([])),
  10000
)
const settings = useOpsResource((signal) =>
  showLegacyPanel.value ? fetchJarvisSettings({ signal }) : Promise.resolve(null)
)
const catalog = useOpsResource((signal) =>
  showLegacyPanel.value ? fetchJarvisPersonas({ signal }) : Promise.resolve(null)
)
const personaNames = computed(
  () => new Map(catalog.data.value?.personas.map(({ id, name }) => [id, name]))
)
const devicePersonaLabels = computed(() =>
  Object.fromEntries(
    Object.entries(settings.data.value?.personaBindings?.devicePersonas ?? {}).map(
      ([id, personaId]) => [id, personaLabel(personaId)]
    )
  )
)
const defaultPersonaLabel = computed(() => {
  const snapshot = settings.data.value
  return snapshot
    ? personaLabel(snapshot.personaBindings?.defaultPersonaId ?? 'default')
    : undefined
})
const revoking = reactive(new Set<string>())
const message = useMessage()

function personaLabel(id: string) {
  return personaNames.value.get(id) ?? (id === 'default' ? 'Hespera' : id)
}

async function revoke(device: JarvisDeviceSummary) {
  if (revoking.has(device.deviceId)) return
  revoking.add(device.deviceId)
  try {
    const { revoked } = await revokeJarvisDevice(device.deviceId)
    if (!revoked) {
      message.error(labels.value.alreadyRevoked)
      return
    }
    const remaining =
      devices.data.value?.filter(
        (item) => item.deviceId !== device.deviceId || item.connectedAt !== device.connectedAt
      ) ?? null
    devices.reset()
    devices.data.value = remaining
    message.success(labels.value.revoked)
  } catch (cause) {
    message.error(isEn.value ? publicError(locale.value, cause) : errorText(cause))
  } finally {
    revoking.delete(device.deviceId)
    void devices.refresh()
  }
}

async function copyPairingCode(code: string) {
  const ok = await copyText(code)
  if (ok) message.success(labels.value.copied)
  else message.error(labels.value.copyFailed)
}
</script>

<template>
  <div class="page-stack workbench-page">
    <PageHeader
      :title="showLegacyPanel ? labels.legacyTitle : labels.title"
      :description="showLegacyPanel ? labels.legacyDescription : labels.description"
    />
    <HubEnrollmentPanel @changed="devices.refresh" />
    <TransferPanel v-if="canUsePersonalDevices" />
    <ShilohDevicePanel
      v-if="showLegacyPanel"
      :devices="devices.data.value ?? []"
      :devices-loading="devices.loading.value && !devices.data.value"
      :devices-error="devices.error.value"
      :revoking-device-ids="revoking"
      :device-persona-labels="devicePersonaLabels"
      :default-persona-label="defaultPersonaLabel"
      @paired="devices.refresh"
      @revoke="revoke"
      @copy-pairing-code="copyPairingCode"
    />
  </div>
</template>
