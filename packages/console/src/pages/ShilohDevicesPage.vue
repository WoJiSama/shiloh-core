<script setup lang="ts">
import { computed, reactive } from 'vue'
import { useMessage } from 'naive-ui'
import TransferPanel from '../components/TransferPanel.vue'
import HubEnrollmentPanel from '../components/HubEnrollmentPanel.vue'
import PageHeader from '../components/PageHeader.vue'
import ShilohDevicePanel from '../components/ShilohDevicePanel.vue'
import { fetchJarvisDevices, revokeJarvisDevice, type JarvisDeviceSummary } from '../lib/jarvisApi'
import { fetchJarvisPersonas, fetchJarvisSettings } from '../lib/jarvisPhase5Api'
import { errorText, useOpsResource } from '../lib/operations'

const devices = useOpsResource((signal) => fetchJarvisDevices({ signal }), 10000)
const settings = useOpsResource((signal) => fetchJarvisSettings({ signal }))
const catalog = useOpsResource((signal) => fetchJarvisPersonas({ signal }))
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
  return personaNames.value.get(id) ?? (id === 'default' ? '希洛' : id)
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
  try {
    await navigator.clipboard.writeText(code)
    message.success('已复制配对码')
  } catch {
    message.error('无法复制配对码，可选中后手动复制。')
  }
}
</script>

<template>
  <div class="page-stack">
    <PageHeader title="设备与任务" description="管理配对设备、OTA 升级与跨设备任务。" />
    <HubEnrollmentPanel @changed="devices.refresh" />
    <TransferPanel />
    <ShilohDevicePanel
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
