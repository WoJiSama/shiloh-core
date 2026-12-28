<script setup lang="ts">
import { reactive, ref, shallowRef, watch } from 'vue'
import { Bell, BookOpen, Plus } from 'lucide-vue-next'
import type { DeviceNodesSnapshot } from '../../lib/deviceNodes'
import { formatDate, RawContent, useUiPreferences } from '../../shared-ui'
import { post, publicError, useDomainResource } from '../resource'
import '../domain.css'

type NoticeKind = 'approval' | 'failure' | 'service' | 'switch' | 'morning'
interface Notices {
  alerts: boolean
  accountSwitch: 'auto_quiet' | 'auto_notify' | 'ask'
  morningBrief: boolean
  morningTime: string
  revision: number
  items: { kind: NoticeKind; at: number; count: number }[]
}
type Bucket = 'global_pref' | 'env_stack' | 'repo_lesson' | 'cold_archive'
interface Entry { id: string; summary: string; bucket: Bucket; mergeWith?: string[] }
interface Experience { entries: Entry[]; drafts: Entry[] }

const { locale, t } = useUiPreferences()
const { data: notices, error: noticeError, loading: noticeLoading } = useDomainResource<Notices>('/api/notifications', 'notifications')
const { data: experience, error: experienceError, loading: experienceLoading } = useDomainResource<Experience>('/api/experience', 'experience')
const { data: devices } = useDomainResource<DeviceNodesSnapshot>('/api/device-nodes', 'device-nodes')
const noticeForm = reactive({ alerts: false, accountSwitch: 'auto_quiet' as Notices['accountSwitch'], morningBrief: false, morningTime: '08:00', revision: 0 })
const entryForm = reactive({
  summary: '', bucket: 'global_pref' as Exclude<Bucket, 'cold_archive'>, repositoryId: '', path: '', keywords: '',
  major: '' as string | number, environmentName: '', environmentValue: '', error: '',
})
const noticeLabels = {
  approval: 'settings.approval', failure: 'settings.failure', service: 'settings.service', switch: 'settings.switch', morning: 'settings.morning',
} as const
const bucketLabels = { global_pref: 'settings.global', env_stack: 'settings.environment', repo_lesson: 'settings.repo', cold_archive: 'settings.archive' } as const
const noticeSaved = ref(false)
const busy = ref(false)
const actionError = shallowRef<unknown>()
const draftDialog = ref<HTMLDialogElement>()
const mergeTargets = reactive<Record<string, string>>(Object.create(null))
const promotionTargets = reactive<Record<string, string>>(Object.create(null))
watch(notices, (value) => {
  if (!value) return
  const { items: _, ...settings } = value
  Object.assign(noticeForm, settings)
}, { immediate: true })

async function perform(work: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  actionError.value = undefined
  try { await work() }
  catch (cause) { actionError.value = cause }
  finally { busy.value = false }
}

function saveNotices() {
  noticeSaved.value = false
  return perform(async () => {
    await post('/api/notifications', { ...noticeForm }, ['notifications', 'account-pool'])
    noticeSaved.value = true
  })
}

function makeDraft() {
  return perform(async () => {
    const { summary, bucket, repositoryId, path, keywords, major, environmentName, environmentValue, error } = entryForm
    const version = major === '' ? {} : { major: Number(major) }
    const criteria = bucket === 'global_pref' ? {} : bucket === 'env_stack'
      ? { environment: { [environmentName]: environmentValue }, ...version }
      : { repositoryId, path, keywords: keywords.split(',').map((word) => word.trim()).filter(Boolean), ...version }
    await post('/api/experience', {
      action: 'save', proposal: { bucket, summary, criteria, ...(bucket !== 'global_pref' && error ? { error } : {}) },
    }, ['experience'])
    draftDialog.value?.close()
    Object.assign(entryForm, { summary: '', bucket: 'global_pref', repositoryId: '', path: '', keywords: '', major: '', environmentName: '', environmentValue: '', error: '' })
  })
}

function decide(entry: Entry, approve: boolean) {
  return perform(async () => {
    const mergeId = mergeTargets[entry.id]
    await post('/api/experience', { action: 'decision', id: entry.id, approve, ...(approve && mergeId ? { mergeId } : {}) }, ['experience'])
    delete mergeTargets[entry.id]
  })
}

function promote(entry: Entry) {
  const deviceId = promotionTargets[entry.id]
  if (!deviceId || !window.confirm(t('settings.promoteConfirm'))) return
  return perform(async () => { await post('/api/experience', { action: 'promote', id: entry.id, deviceId }, ['experience']) })
}
</script>

<template>
  <section class="domain">
    <header class="domain-header"><div><h1>{{ t('nav.settings') }}</h1><p>{{ t('settings.description') }}</p></div></header>
    <p v-if="actionError && !draftDialog?.open" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
    <div class="domain-columns-even">
      <article class="sh-card domain-section">
        <h2 class="domain-row"><Bell :size="17" />{{ t('settings.notifications') }}</h2>
        <p v-if="noticeError" class="domain-error" role="alert">{{ publicError(locale, noticeError) }}</p>
        <p v-else-if="noticeLoading && !notices" class="domain-muted" role="status">{{ t('common.loading') }}</p>
        <form v-if="notices" class="domain-stack" @submit.prevent="saveNotices">
          <label><input v-model="noticeForm.alerts" type="checkbox" /> {{ t('settings.alerts') }}</label>
          <label class="domain-field">{{ t('models.policy') }}<select v-model="noticeForm.accountSwitch" class="domain-input"><option value="auto_quiet">{{ t('models.quiet') }}</option><option value="auto_notify">{{ t('models.notify') }}</option><option value="ask">{{ t('models.ask') }}</option></select></label>
          <label><input v-model="noticeForm.morningBrief" type="checkbox" /> {{ t('settings.morning') }}</label>
          <label v-if="noticeForm.morningBrief" class="domain-field">{{ t('settings.time') }}<input v-model="noticeForm.morningTime" class="domain-input" type="time" required /></label>
          <div class="domain-actions"><button type="submit" class="domain-button" data-tone="brand" :disabled="busy">{{ t('common.save') }}</button><p v-if="noticeSaved" class="domain-muted" role="status">{{ t('settings.saved') }}</p></div>
        </form>
        <template v-if="notices?.items.length">
          <h3>{{ t('settings.recent') }}</h3>
          <p v-for="(item, index) in notices.items.slice(0, 10)" :key="index" class="domain-muted">{{ t(noticeLabels[item.kind]) }} · {{ formatDate(locale, item.at) }} · {{ item.count }}</p>
        </template>
      </article>
      <article class="sh-card domain-section">
        <h2>{{ t('settings.maintenance') }}</h2>
        <div class="domain-actions">
          <RouterLink to="/manage/settings" class="domain-button">{{ t('settings.backups') }}</RouterLink>
          <RouterLink to="/manage/settings" class="domain-button">{{ t('settings.assessment') }}</RouterLink>
          <RouterLink to="/manage/settings" class="domain-button">{{ t('settings.activity') }}</RouterLink>
        </div>
      </article>
    </div>
    <article class="sh-card domain-section">
      <header class="domain-header">
        <h2 class="domain-row"><BookOpen :size="17" />{{ t('settings.experience') }}</h2>
        <button v-if="experience" type="button" class="domain-button" @click="draftDialog?.showModal()"><Plus :size="14" />{{ t('settings.addExperience') }}</button>
      </header>
      <p v-if="experienceError" class="domain-error" role="alert">{{ publicError(locale, experienceError) }}</p>
      <p v-else-if="experienceLoading && !experience" class="domain-muted" role="status">{{ t('common.loading') }}</p>
      <p v-else-if="!experience?.entries.length && !experience?.drafts.length" class="domain-empty">{{ t('common.empty') }}</p>
      <h3 v-if="experience?.drafts.length">{{ t('settings.drafts') }}</h3>
      <div v-for="draft in experience?.drafts" :key="draft.id" class="experience-row domain-stack">
        <div><span class="domain-badge" data-tone="warn">{{ t(bucketLabels[draft.bucket]) }}</span></div>
        <RawContent :text="draft.summary" />
        <label v-if="draft.mergeWith?.length" class="domain-field">{{ t('settings.merge') }}
          <select v-model="mergeTargets[draft.id]" class="domain-input">
            <option :value="undefined">{{ t('settings.noMerge') }}</option>
            <option v-for="target in experience?.entries.filter((entry) => draft.mergeWith?.includes(entry.id))" :key="target.id" :value="target.id">{{ target.summary }}</option>
          </select>
        </label>
        <div class="domain-actions">
          <button type="button" class="domain-button" data-tone="brand" :disabled="busy" @click="decide(draft, true)">{{ t('common.approve') }}</button>
          <button type="button" class="domain-button" :disabled="busy" @click="decide(draft, false)">{{ t('common.reject') }}</button>
        </div>
      </div>
      <div v-for="entry in experience?.entries" :key="entry.id" class="experience-row domain-stack">
        <div><span class="domain-badge">{{ t(bucketLabels[entry.bucket]) }}</span></div>
        <RawContent :text="entry.summary" />
        <form v-if="entry.bucket === 'global_pref' && devices?.nodes.some((node) => node.online)" class="domain-actions" @submit.prevent="promote(entry)">
          <label class="domain-field">{{ t('models.device') }}<select v-model="promotionTargets[entry.id]" class="domain-input" required><option v-for="node in devices.nodes.filter((item) => item.online)" :key="node.deviceId" :value="node.deviceId">{{ node.name }}</option></select></label>
          <button type="submit" class="domain-button" :disabled="busy || !promotionTargets[entry.id]">{{ t('settings.promote') }}</button>
        </form>
      </div>
    </article>
    <dialog ref="draftDialog" class="sh-card experience-dialog" :aria-label="t('settings.addExperience')">
      <form class="domain-section" @submit.prevent="makeDraft">
        <h2>{{ t('settings.addExperience') }}</h2>
        <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
        <label class="domain-field">{{ t('settings.bucket') }}<select v-model="entryForm.bucket" class="domain-input"><option value="global_pref">{{ t('settings.global') }}</option><option value="env_stack">{{ t('settings.environment') }}</option><option value="repo_lesson">{{ t('settings.repo') }}</option></select></label>
        <label class="domain-field">{{ t('settings.summary') }}<textarea v-model.trim="entryForm.summary" class="domain-input" :maxlength="entryForm.bucket === 'global_pref' ? 160 : 1200" required /></label>
        <template v-if="entryForm.bucket === 'env_stack'">
          <label class="domain-field">{{ t('settings.environmentName') }}<input v-model.trim="entryForm.environmentName" class="domain-input" required /></label>
          <label class="domain-field">{{ t('settings.environmentValue') }}<input v-model.trim="entryForm.environmentValue" class="domain-input" required /></label>
        </template>
        <template v-if="entryForm.bucket === 'repo_lesson'">
          <label class="domain-field">{{ t('tasks.repository') }}<input v-model.trim="entryForm.repositoryId" class="domain-input" required /></label>
          <label class="domain-field">{{ t('settings.path') }}<input v-model.trim="entryForm.path" class="domain-input" required /></label>
          <label class="domain-field">{{ t('settings.keywords') }}<input v-model.trim="entryForm.keywords" class="domain-input" required /></label>
        </template>
        <template v-if="entryForm.bucket !== 'global_pref'">
          <label class="domain-field">{{ t('settings.major') }}<input v-model="entryForm.major" class="domain-input" type="number" min="0" /></label>
          <label class="domain-field">{{ t('settings.signature') }}<textarea v-model.trim="entryForm.error" class="domain-input" maxlength="2048" /></label>
        </template>
        <div class="domain-actions">
          <button type="submit" class="domain-button" data-tone="brand" :disabled="busy">{{ t('common.save') }}</button>
          <button type="button" class="domain-button" @click="draftDialog?.close()">{{ t('common.cancel') }}</button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.experience-row { padding: 10px; border: 1px solid var(--sh-border); border-radius: 8px; }
.experience-dialog { width: min(450px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); padding: 0; color: var(--sh-text); }
.experience-dialog::backdrop { background: rgb(15 23 42 / 55%); }
</style>
