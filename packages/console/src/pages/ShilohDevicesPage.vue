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
import { capability, workspace } from '../lib/workspace'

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
    if (!revoked) throw new Error('设备已断开或已吊销')
    const remaining =
      devices.data.value?.filter(
        (item) => item.deviceId !== device.deviceId || item.connectedAt !== device.connectedAt
      ) ?? null
    devices.reset()
    devices.data.value = remaining
    message.success('已吊销设备')
  } catch (cause) {
    message.error(errorText(cause))
  } finally {
    revoking.delete(device.deviceId)
    void devices.refresh()
  }
}

async function copyPairingCode(code: string) {
  const ok = await copyText(code)
  if (ok) message.success('已复制配对码')
  else message.error('无法复制配对码，可选中后手动复制。')
}
</script>

<template>
  <div class="page-stack">
    <PageHeader
      :title="showLegacyPanel ? '设备管理' : '设备接入与传输'"
      :description="
        showLegacyPanel
          ? '管理配对设备、OTA 升级与跨设备任务。'
          : '发放一次性设备邀请、管理节点接入与跨设备文件 / 剪贴板互传。'
      "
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
