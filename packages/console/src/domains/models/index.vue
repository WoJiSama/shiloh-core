<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ChevronDown, ChevronUp, Plus, RefreshCw } from 'lucide-vue-next'
import { confirmAction } from '../../lib/confirmDialog'
import { consoleTransport } from '../../lib/consoleTransport'
import type { TaskSession } from '../../lib/taskCenterApi'
import { formatDate, formatRelativeTime, QuotaRing, useUiPreferences } from '../../shared-ui'
import { post, publicError, useDomainResource } from '../resource'
import { matchesFilter, poolPath, poolTag, quotaTiles, remaining, scenes, tileQuota, type Entry, type Pool } from './pool'
import PlatformAccountPool from './PlatformAccountPool.vue'
import '../domain.css'

type Filter = typeof quotaTiles[number]['id']
const { locale, t } = useUiPreferences()
const { data, error, loading, refresh } = useDomainResource<Pool>(poolPath, poolTag)
const { data: taskCenter } = useDomainResource<{ sessions: TaskSession[] }>('/api/task-center', 'task-center')
const route = useRoute()
const filter = ref<Filter>()
watch(() => route.query.provider, (provider) => {
  filter.value = quotaTiles.find((tile) => tile.id === (provider === 'agy' ? 'gemini' : provider))?.id
}, { immediate: true })
const dialog = ref<HTMLDialogElement>()
const dialogOpen = ref(false)
const track = ref<'cli' | 'api'>('cli')
const busy = ref(false)
const actionError = shallowRef<unknown>()
const actionNotice = ref('')
const probes = reactive<Record<string, { reachable: boolean; latencyMs: number | null }>>({})
const policy = reactive<Pick<Pool['settings'], 'cliStrategy' | 'apiStrategy' | 'accountSwitch'>>({
  cliStrategy: 'ordered', apiStrategy: 'Balance', accountSwitch: 'auto_quiet',
})
watch(() => data.value?.settings, (settings) => {
  if (settings) Object.assign(policy, {
    cliStrategy: settings.cliStrategy, apiStrategy: settings.apiStrategy, accountSwitch: settings.accountSwitch,
  })
}, { immediate: true })
const form = reactive({ label: '', provider: 'codex', quotaSubjectId: '', deviceId: '', profileId: '', urlEnv: '', keyEnv: '', model: '' })
const accounts = computed(() => (data.value?.entries ?? []).filter((entry) => !filter.value || matchesFilter(entry, filter.value)))
const profileHints = computed(() => (taskCenter.value?.sessions ?? []).filter((item) => item.provider === form.provider && item.deviceId === form.deviceId))
const deviceHints = computed(() => new Set((taskCenter.value?.sessions ?? []).filter((item) => item.provider === form.provider).map((item) => item.deviceId)))

function open(nextTrack: 'cli' | 'api') {
  track.value = nextTrack
  Object.assign(form, { label: '', provider: nextTrack === 'cli' ? 'codex' : '', quotaSubjectId: '', deviceId: '', profileId: '', urlEnv: '', keyEnv: '', model: '' })
  actionError.value = undefined
  dialogOpen.value = true
  dialog.value?.showModal()
}

function closeDialog() {
  dialog.value?.close()
  dialogOpen.value = false
  actionError.value = undefined
}

function onDialogClose() {
  dialogOpen.value = false
  actionError.value = undefined
}

async function perform(work: () => Promise<void>) {
  if (busy.value) return
  actionError.value = undefined
  actionNotice.value = ''
  busy.value = true
  try { await work() }
  catch (cause) { actionError.value = cause }
  finally { busy.value = false }
}

function save(action: object) {
  return post<Pool>(poolPath, action, [poolTag])
}

function add() {
  return perform(async () => {
    const { label, provider, quotaSubjectId, deviceId, profileId, model, keyEnv, urlEnv } = form
    await save(track.value === 'cli' ? { action: 'add_cli', label, provider, quotaSubjectId, deviceId, profileId } :
      { action: 'add_api', label, provider, quotaSubjectId, model, keyEnv, urlEnv })
    filter.value = undefined
    closeDialog()
    actionNotice.value = t('models.saved')
  })
}

async function update(entry: Entry, action: string, params: object = {}) {
  if (
    action === 'remove' &&
    !(await confirmAction({
      title: t('common.remove'),
      message: t('models.confirmRemove'),
      confirmText: t('common.remove'),
      cancelText: t('common.cancel'),
      danger: true,
    }))
  ) return
  return perform(async () => {
    await save({ id: entry.id, action, ...params })
    actionNotice.value = t(action === 'remove' ? 'models.removed' : 'models.saved')
  })
}

function test(entry: Entry) {
  return perform(async () => {
    const result = await consoleTransport.request<{ reachable: boolean; latencyMs: number | null }>(`${poolPath}/${encodeURIComponent(entry.id)}/probe`, { method: 'POST' })
    probes[entry.id] = result
    actionNotice.value = result.reachable ? t('models.probeOk', { latency: result.latencyMs ?? '—' }) : t('models.probeFail')
  })
}

function savePolicy() {
  return perform(async () => {
    await post(poolPath, { action: 'policy', ...policy }, [poolTag, 'notifications'])
    actionNotice.value = t('models.policySaved')
  })
}

function setScene(scene: typeof scenes[number], event: Event) {
  const select = event.currentTarget as HTMLSelectElement
  return perform(async () => {
    try {
      await save({ action: 'scene', scene, id: select.value || null })
      actionNotice.value = t('models.sceneSaved')
    }
    catch (cause) {
      select.value = data.value?.settings.scenes[scene] ?? ''
      throw cause
    }
  })
}
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.models') }}</h1><p>{{ t('models.description') }}</p></div>
      <div v-if="data?.managedBy !== 'platform'" class="domain-actions">
        <button v-if="data" class="domain-button" type="button" @click="open('cli')"><Plus :size="15" />{{ t('models.addCli') }}</button>
        <button v-if="data" class="domain-button" data-tone="brand" type="button" @click="open('api')"><Plus :size="15" />{{ t('models.addApi') }}</button>
      </div>
    </header>
    <div v-if="data?.managedBy !== 'platform'" class="domain-metrics">
      <button v-for="tile in quotaTiles" :key="tile.id" class="domain-list-item quota-filter" type="button" :aria-pressed="filter === tile.id" @click="filter = filter === tile.id ? undefined : tile.id">
        <QuotaRing :value="tileQuota(data, tile.id)" :label="t(tile.label)" :tone="tile.tone" />
        <span><strong>{{ t(tile.label) }}</strong><span class="domain-muted quota-caption">{{ t(tile.id === 'api' && !data?.dailyBudgets ? 'models.monthly' : 'overview.remaining') }}</span></span>
      </button>
    </div>
    <PlatformAccountPool />
    <p v-if="loading && !data" class="domain-muted" role="status">{{ t('common.loading') }}</p>
    <div v-if="error" class="domain-error domain-row domain-split" role="alert">
      {{ publicError(locale, error) }}<button class="domain-button" type="button" @click="refresh"><RefreshCw :size="14" />{{ t('common.retry') }}</button>
    </div>
    <p v-if="actionError && !dialogOpen" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
    <p v-if="actionNotice && !dialogOpen" class="domain-muted" role="status">{{ actionNotice }}</p>
    <template v-if="data && data.managedBy !== 'platform'">
      <article v-for="kind in (['cli', 'api'] as const)" v-show="!filter || (filter === 'api') === (kind === 'api')" :key="kind" class="sh-card domain-section">
        <h2>{{ t(kind === 'cli' ? 'models.cli' : 'models.api') }}</h2>
        <div v-if="!accounts.some((entry) => entry.track === kind)" class="domain-empty-box">
          <p>{{ t(kind === 'cli' ? 'models.emptyCli' : 'models.emptyApi') }}</p>
          <button class="domain-button" data-tone="brand" type="button" @click="open(kind)"><Plus :size="14" />{{ t(kind === 'cli' ? 'models.addCli' : 'models.addApi') }}</button>
        </div>
        <div v-for="entry in accounts.filter((item) => item.track === kind)" :key="entry.id" class="account-row domain-stack">
          <div class="domain-row domain-split">
            <div>
              <h3 class="domain-wrap">{{ entry.label }}</h3>
              <p class="domain-muted domain-wrap">{{ entry.provider }}<template v-if="entry.model"> · {{ entry.model }}</template><template v-if="entry.deviceId"> · {{ entry.deviceId }} / {{ entry.profileId }}</template></p>
            </div>
            <div class="domain-actions">
              <span v-if="data.settings.current === entry.id" class="domain-badge" data-tone="brand">{{ t('models.current') }}</span>
              <span class="domain-badge" :data-tone="entry.enabled ? 'ok' : undefined">{{ t(entry.enabled ? 'common.on' : 'common.off') }}</span>
              <span v-if="kind === 'cli'" class="domain-badge" :data-tone="entry.confirmed ? 'ok' : 'warn'">{{ t(entry.confirmed ? 'models.confirmed' : 'models.unconfirmed') }}</span>
              <span v-else class="domain-badge" :data-tone="entry.configured ? 'ok' : 'warn'">{{ t(entry.configured ? 'models.configured' : 'models.unconfigured') }}</span>
            </div>
          </div>
          <div v-if="kind === 'cli'" class="domain-columns-even">
            <div v-for="period in ['5h', 'weekly']" :key="period" class="domain-stack quota-window">
              <strong>{{ t(period === '5h' ? 'models.fiveHours' : 'models.weekly') }}</strong>
              <template v-for="window in entry.windows.filter((item) => period === 'weekly' ? ['weekly', 'week'].includes(item.windowKind) : item.windowKind === period)" :key="window.windowIdentity + window.modelGroup">
                <progress v-if="remaining(window) !== null" class="domain-progress" :value="remaining(window) ?? 0" max="100" :aria-label="t(period === '5h' ? 'models.fiveHours' : 'models.weekly')" />
                <p v-else class="domain-muted">{{ t('common.unknown') }}</p>
                <p v-if="window.resetAt" class="domain-muted">{{ t('models.reset', { time: formatRelativeTime(locale, window.resetAt) }) }}</p>
                <p v-if="window.cooldownUntil && window.cooldownUntil > Date.now()" class="domain-muted">{{ t('models.remoteCooldown', { time: formatDate(locale, window.cooldownUntil) }) }}</p>
              </template>
              <p v-if="!entry.windows.some((item) => period === 'weekly' ? ['weekly', 'week'].includes(item.windowKind) : item.windowKind === period)" class="domain-muted">{{ t('common.unknown') }}</p>
            </div>
          </div>
          <div v-else class="domain-row"><QuotaRing :value="null" :label="t('models.monthly')" :size="42" /><span class="domain-muted">{{ t('models.monthly') }}</span></div>
          <p v-if="entry.localCooldownUntil && entry.localCooldownUntil > Date.now()" class="domain-muted">{{ t('models.cooldown', { time: formatDate(locale, entry.localCooldownUntil) }) }}</p>
          <p v-if="probes[entry.id]" class="domain-muted" role="status">{{ probes[entry.id].reachable ? t('models.probeOk', { latency: probes[entry.id].latencyMs ?? '—' }) : t('models.probeFail') }}</p>
          <div class="domain-actions">
            <button v-if="kind === 'cli' && data.settings.current !== entry.id" class="domain-button" type="button" :disabled="busy || !entry.enabled" @click="update(entry, 'current')">{{ t('models.makeCurrent') }}</button>
            <button v-if="kind === 'api'" class="domain-button" type="button" :disabled="busy || !entry.enabled || !entry.configured" @click="test(entry)">{{ t('models.probe') }}</button>
            <button class="domain-button" type="button" :disabled="busy" @click="update(entry, 'enable', { enabled: !entry.enabled })">{{ t(entry.enabled ? 'common.off' : 'common.on') }}</button>
            <button class="domain-button" type="button" :disabled="busy" :aria-label="t('models.up')" @click="update(entry, 'move', { direction: -1 })"><ChevronUp :size="14" /></button>
            <button class="domain-button" type="button" :disabled="busy" :aria-label="t('models.down')" @click="update(entry, 'move', { direction: 1 })"><ChevronDown :size="14" /></button>
            <button v-if="entry.localCooldownUntil" class="domain-button" type="button" :disabled="busy" @click="update(entry, 'clear_cooldown')">{{ t('models.clearCool') }}</button>
            <button class="domain-button" data-tone="err" type="button" :disabled="busy" @click="update(entry, 'remove')">{{ t('common.remove') }}</button>
          </div>
        </div>
      </article>
      <div class="domain-columns-even">
        <form class="sh-card domain-section" @submit.prevent="savePolicy">
          <h2>{{ t('models.policy') }}</h2>
          <label class="domain-field">{{ t('models.cli') }}
            <select v-model="policy.cliStrategy" class="domain-input"><option value="ordered">{{ t('models.ordered') }}</option><option value="most_remaining">{{ t('models.remaining') }}</option></select>
          </label>
          <label class="domain-field">{{ t('models.api') }}
            <select v-model="policy.apiStrategy" class="domain-input"><option value="CacheFirst">{{ t('models.cache') }}</option><option value="Balance">{{ t('models.balance') }}</option><option value="PerformanceFirst">{{ t('models.performance') }}</option></select>
          </label>
          <label class="domain-field">{{ t('models.policy') }}
            <select v-model="policy.accountSwitch" class="domain-input"><option value="auto_quiet">{{ t('models.quiet') }}</option><option value="auto_notify">{{ t('models.notify') }}</option><option value="ask">{{ t('models.ask') }}</option></select>
          </label>
          <div><button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button></div>
        </form>
        <article class="sh-card domain-section">
          <h2>{{ t('models.route') }}</h2>
          <label v-for="scene in scenes" :key="scene" class="domain-field">{{ t(`models.${scene}`) }}
            <select class="domain-input" :disabled="busy" :value="data.settings.scenes[scene] ?? ''" @change="setScene(scene, $event)">
              <option value="">{{ t('models.automatic') }}</option>
              <option v-for="entry in data.entries.filter((item) => item.track === 'api')" :key="entry.id" :value="entry.id">{{ entry.label }}</option>
            </select>
          </label>
        </article>
      </div>
      <div class="domain-actions">
        <RouterLink class="domain-button" to="/models/providers">{{ t('models.advanced') }}</RouterLink>
      </div>
    </template>
    <dialog ref="dialog" class="sh-card domain-dialog" :aria-label="t(track === 'cli' ? 'models.addCli' : 'models.addApi')" @close="onDialogClose">
      <form class="domain-section" @submit.prevent="add">
        <h2>{{ t(track === 'cli' ? 'models.addCli' : 'models.addApi') }}</h2>
        <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
        <label class="domain-field">{{ t('models.label') }}<input v-model.trim="form.label" class="domain-input" maxlength="96" required /></label>
        <label class="domain-field">{{ t('models.provider') }}
          <select v-if="track === 'cli'" v-model="form.provider" class="domain-input"><option v-for="provider in ['codex', 'claude', 'agy', 'gemini']" :key="provider">{{ provider }}</option></select>
          <input v-else v-model.trim="form.provider" class="domain-input" maxlength="96" required />
        </label>
        <label class="domain-field">{{ t('models.subject') }}<input v-model.trim="form.quotaSubjectId" class="domain-input" maxlength="96" required /></label>
        <template v-if="track === 'cli'">
          <label class="domain-field">{{ t('models.device') }}<input v-model.trim="form.deviceId" class="domain-input" list="model-device-hints" required /></label>
          <datalist id="model-device-hints"><option v-for="id in deviceHints" :key="id" :value="id" /></datalist>
          <label class="domain-field">{{ t('models.profile') }}<input v-model.trim="form.profileId" class="domain-input" list="model-profile-hints" required /></label>
          <datalist id="model-profile-hints"><option v-for="id in new Set(profileHints.map((item) => item.profileId))" :key="id" :value="id" /></datalist>
        </template>
        <template v-else>
          <label class="domain-field">{{ t('models.urlEnv') }}
            <input v-model.trim="form.urlEnv" class="domain-input" :placeholder="t('models.urlEnvPlaceholder')" pattern="SHILOH_POOL_URL_[A-Z0-9_]{1,64}" required />
            <small class="domain-muted">{{ t('models.urlEnvHint') }}</small>
          </label>
          <label class="domain-field">{{ t('models.keyEnv') }}
            <input v-model.trim="form.keyEnv" class="domain-input" :placeholder="t('models.keyEnvPlaceholder')" pattern="SHILOH_POOL_KEY_[A-Z0-9_]{1,64}" required />
            <small class="domain-muted">{{ t('models.keyEnvHint') }}</small>
          </label>
          <label class="domain-field">{{ t('models.model') }}<input v-model.trim="form.model" class="domain-input" maxlength="128" required /></label>
        </template>
        <div class="domain-actions">
          <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button>
          <button class="domain-button" type="button" @click="closeDialog">{{ t('common.cancel') }}</button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.quota-filter { display: flex; align-items: center; gap: 11px; padding: 12px; }
.quota-caption { display: block; margin-top: 3px; }
.account-row { padding: 12px; border: 1px solid var(--sh-border); border-radius: var(--sh-radius-control); }
.quota-window { padding: 9px; border-radius: var(--sh-radius-control); background: var(--sh-subtle); }
.domain-dialog { width: min(430px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); color: var(--sh-text); padding: 0; }
.domain-dialog::backdrop { background: rgb(15 23 42 / 55%); }
</style>
