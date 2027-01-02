<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { useRoute } from 'vue-router'
import { Activity, Bell, BookOpen, Plus, ShieldAlert } from 'lucide-vue-next'
import { ApiError, authState } from '../../lib/api'
import { randomUuid } from '../../lib/browserCrypto'
import { confirmAction } from '../../lib/confirmDialog'
import type { DeviceNodesSnapshot } from '../../lib/deviceNodes'
import { capability, workspace as consoleWorkspace } from '../../lib/workspace'
import { formatDate, RawContent, useUiPreferences } from '../../shared-ui'
import { post, publicError, useDomainResource } from '../resource'
import '../domain.css'

type NoticeKind = 'approval' | 'failure' | 'service' | 'switch' | 'morning'
type SettingsSection = 'notifications' | 'transport' | 'experience' | 'maintenance'
interface Notices {
  alerts: boolean
  accountSwitch: 'auto_quiet' | 'auto_notify' | 'ask'
  morningBrief: boolean
  morningTime: string
  revision: number
  items: { kind: NoticeKind; at: number; count: number }[]
}
type Bucket = 'global_pref' | 'env_stack' | 'repo_lesson' | 'cold_archive'
interface Entry { id: string; summary: string; bucket: Bucket; source?: string; criteria?: { path?: string }; mergeWith?: string[] }
interface Experience { entries: Entry[]; drafts: Entry[] }

const route = useRoute()
const { locale, t } = useUiPreferences()
const activeSection = ref<SettingsSection>('notifications')
const canManageHost = computed(() => authState.value?.identity?.capabilities.includes('host.manage') ?? true)
interface Evaluation { report: null | { k: number; 'pass@k': number; 'pass^k': number; must_pass: { passed: boolean }[]; vetoed: boolean } }
const { data: evaluation, error: evaluationError, loading: evaluationLoading } = useDomainResource<Evaluation>('/api/evaluations', 'evaluations')
const canObserve = computed(() => capability('observe.read').status === 'available')
const score = (value: number) => new Intl.NumberFormat(locale.value, {style:'percent',maximumFractionDigits:1}).format(value)
const { data: notices, error: noticeError, loading: noticeLoading } = useDomainResource<Notices>('/api/notifications', 'notifications')
const { data: workspace } = useDomainResource<{
  roles: { personaId: string; name: string }[]
  sessions: { personaId: string; sessionId: string; title: string }[]
}>('/api/workspace-sessions', 'workspace-sessions')
const experienceSessionId = ref('')
const experiencePath = computed(() => {
  const session = workspace.value?.sessions.find((item) => item.sessionId === experienceSessionId.value)
  return '/api/experience' + (session ? '?' + new URLSearchParams({ sessionId: session.sessionId, personaId: session.personaId }) : '')
})
const { data: experience, error: experienceError, loading: experienceLoading } = useDomainResource<Experience>(experiencePath, 'experience')
const { data: devices } = useDomainResource<DeviceNodesSnapshot>('/api/device-nodes', 'device-nodes')
interface TransportSettings { allowInsecureHttp: boolean; publicOrigin: string; revision: number; envManaged?: boolean }
const { data: transport, error: transportError } = canManageHost.value
  ? useDomainResource<TransportSettings>('/api/platform/transport', 'platform-transport')
  : { data: shallowRef<TransportSettings>(), error: shallowRef<unknown>() }
const transportForm = reactive({ allowInsecureHttp: false, publicOrigin: '', revision: 0 })
const transportSaved = ref(false)
const browserIsSecure = globalThis.isSecureContext !== false
const currentBrowserOrigin = typeof location !== 'undefined' && /^https?:/i.test(location.origin) ? location.origin : ''
const visibleTransportError = computed(() =>
  transportError.value && !(transportError.value instanceof ApiError && transportError.value.status === 404)
    ? transportError.value
    : undefined
)
const showTransportSection = computed(() => canManageHost.value && Boolean(transport.value || visibleTransportError.value))
const experienceCount = computed(() => (experience.value?.entries.length ?? 0) + (experience.value?.drafts.length ?? 0))

watch(() => route.hash, (hash) => {
  if (hash === '#transport-security' && canManageHost.value) activeSection.value = 'transport'
  else if (hash === '#backup-and-recovery') activeSection.value = 'maintenance'
}, { immediate: true })

watch(showTransportSection, (visible) => {
  if (!visible && activeSection.value === 'transport') activeSection.value = 'notifications'
})

const caddyIpSnippet = computed(() => {
  const ip = locale.value === 'zh-CN' ? '你的服务器IP' : 'YOUR_SERVER_IP'
  return `{
  auto_https disable_redirects
  default_sni ${ip}
}
${ip} {
  tls {
    issuer acme {
      dir https://acme-v02.api.letsencrypt.org/directory
      profile shortlived
      disable_http_challenge
    }
  }
  reverse_proxy 127.0.0.1:8787
}`
})
const caddyDomainSnippet = `hespera.example.com {
  reverse_proxy 127.0.0.1:8787
}`
watch(transport, (value) => {
  if (!value) return
  Object.assign(transportForm, {
    allowInsecureHttp: value.allowInsecureHttp,
    publicOrigin: value.publicOrigin,
    revision: value.revision,
  })
}, { immediate: true })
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
const actionNotice = ref('')
const draftDialog = ref<HTMLDialogElement>()
const draftDialogOpen = ref(false)
const remedies = reactive<Record<string, string>>(Object.create(null))
const mergeTargets = reactive<Record<string, string>>(Object.create(null))
const promotionTargets = reactive<Record<string, string>>(Object.create(null))
const onlineDevices = computed(() => devices.value?.nodes.filter((item) => item.online) ?? [])
watch([experience, onlineDevices], ([exp, online]) => {
  if (online.length !== 1 || !exp) return
  const onlyId = online[0]!.deviceId
  for (const entry of exp.entries) {
    if (entry.bucket === 'global_pref' && !promotionTargets[entry.id]) {
      promotionTargets[entry.id] = onlyId
    }
  }
}, { immediate: true })
watch(notices, (value) => {
  if (!value) return
  const { items: _, ...settings } = value
  Object.assign(noticeForm, settings)
}, { immediate: true })

function openDraftDialog() {
  actionError.value = undefined
  draftDialogOpen.value = true
  draftDialog.value?.showModal()
}

function closeDraftDialog() {
  draftDialog.value?.close()
  draftDialogOpen.value = false
  actionError.value = undefined
}

function onDraftDialogClose() {
  draftDialogOpen.value = false
  actionError.value = undefined
}

async function perform(work: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  actionError.value = undefined
  actionNotice.value = ''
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
    await post(experiencePath.value, {
      action: 'save', proposal: { bucket, summary, criteria, ...(bucket !== 'global_pref' && error ? { error } : {}) },
    }, ['experience'])
    closeDraftDialog()
    Object.assign(entryForm, { summary: '', bucket: 'global_pref', repositoryId: '', path: '', keywords: '', major: '', environmentName: '', environmentValue: '', error: '' })
    actionNotice.value = t('settings.experienceSaved')
  })
}

function decide(entry: Entry, approve: boolean) {
  return perform(async () => {
    const mergeId = mergeTargets[entry.id]
    await post(experiencePath.value, { action: 'decision', id: entry.id, approve, ...(approve && entry.source === 'repeated_error' ? { remedy: remedies[entry.id] } : {}), ...(approve && mergeId ? { mergeId } : {}) }, ['experience'])
    delete remedies[entry.id]
    delete mergeTargets[entry.id]
    actionNotice.value = t(approve ? 'settings.experienceApproved' : 'settings.experienceRejected')
  })
}

async function saveTransport() {
  if (!canManageHost.value || !transport.value) return
  const enablingHttp = transportForm.allowInsecureHttp && !transport.value.allowInsecureHttp
  if (
    enablingHttp &&
    !(await confirmAction({
      title: t('settings.transportTitle'),
      message: t('settings.transportConfirmHttp'),
      confirmText: t('common.confirm'),
      cancelText: t('common.cancel'),
      danger: true,
    }))
  ) return
  transportSaved.value = false
  return perform(async () => {
    const saved = await post<TransportSettings>('/api/platform/transport', {
      allowInsecureHttp: transportForm.allowInsecureHttp,
      publicOrigin: transportForm.publicOrigin.trim(),
      expectedRevision: transportForm.revision,
      ...(enablingHttp ? { confirmInsecureHttp: true } : {}),
    }, ['platform-transport', 'enrollment', 'device-nodes'])
    transport.value = saved
    await consoleWorkspace.load().catch(() => {})
    transportSaved.value = true
  })
}

function fillCurrentOrigin() {
  if (!currentBrowserOrigin) return
  transportForm.publicOrigin = currentBrowserOrigin
}

function feedback(entry: Entry, helpful: boolean) {
  return perform(async () => {
    await post(experiencePath.value, { action: 'feedback', id: entry.id, executionId: randomUuid(), helpful }, ['experience'])
    actionNotice.value = t('settings.feedbackSaved')
  })
}
async function promote(entry: Entry) {
  const deviceId = promotionTargets[entry.id]
  if (
    !deviceId ||
    !(await confirmAction({
      title: t('settings.promote'),
      message: t('settings.promoteConfirm'),
      confirmText: t('common.confirm'),
      cancelText: t('common.cancel'),
    }))
  ) return
  return perform(async () => {
    await post(experiencePath.value, { action: 'promote', id: entry.id, deviceId }, ['experience'])
    actionNotice.value = t('settings.promoteSaved')
  })
}
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.settings') }}</h1><p>{{ t('settings.description') }}</p></div>
    </header>
    <p v-if="actionError && !draftDialogOpen" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
    <p v-if="actionNotice && !draftDialogOpen" class="domain-notice" role="status">{{ actionNotice }}</p>

    <div class="wb-settings-grid">
      <nav class="wb-settings-nav" role="tablist" :aria-label="t('nav.settings')">
        <button type="button" role="tab" :aria-selected="activeSection === 'notifications'" @click="activeSection = 'notifications'">
          <span class="settings-nav-label"><Bell :size="15" />{{ t('settings.notifications') }}</span>
        </button>
        <button
          v-if="showTransportSection"
          type="button"
          role="tab"
          :aria-selected="activeSection === 'transport'"
          @click="activeSection = 'transport'"
        >
          <span class="settings-nav-label"><ShieldAlert :size="15" />{{ t('settings.transportTitle') }}</span>
          <span class="wb-dot" :data-tone="browserIsSecure ? 'ok' : 'warn'" aria-hidden="true" />
        </button>
        <button type="button" role="tab" :aria-selected="activeSection === 'experience'" @click="activeSection = 'experience'">
          <span class="settings-nav-label"><BookOpen :size="15" />{{ t('settings.experience') }}</span>
          <span v-if="experienceCount" class="wb-tab-count">{{ experienceCount }}</span>
        </button>
        <button type="button" role="tab" :aria-selected="activeSection === 'maintenance'" @click="activeSection = 'maintenance'">
          <span class="settings-nav-label"><Activity :size="15" />{{ t('settings.maintenance') }}</span>
        </button>
      </nav>

      <div class="settings-panels domain-stack">
        <article v-show="activeSection === 'notifications'" class="sh-card domain-section">
          <h2 class="domain-row"><Bell :size="16" />{{ t('settings.notifications') }}</h2>
          <p v-if="noticeError" class="domain-error" role="alert">{{ publicError(locale, noticeError) }}</p>
          <p v-else-if="noticeLoading && !notices" class="domain-muted" role="status">{{ t('common.loading') }}</p>
          <form v-if="notices" class="domain-stack settings-form" @submit.prevent="saveNotices">
            <label class="settings-check"><input v-model="noticeForm.alerts" type="checkbox" /> <span>{{ t('settings.alerts') }}</span></label>
            <label class="domain-field">{{ t('models.policy') }}
              <select v-model="noticeForm.accountSwitch" class="domain-input settings-select">
                <option value="auto_quiet">{{ t('models.quiet') }}</option>
                <option value="auto_notify">{{ t('models.notify') }}</option>
                <option value="ask">{{ t('models.ask') }}</option>
              </select>
            </label>
            <label class="settings-check"><input v-model="noticeForm.morningBrief" type="checkbox" /> <span>{{ t('settings.morning') }}</span></label>
            <label v-if="noticeForm.morningBrief" class="domain-field">{{ t('settings.time') }}
              <input v-model="noticeForm.morningTime" class="domain-input settings-time" type="time" required />
            </label>
            <div class="domain-actions">
              <button type="submit" class="domain-button" data-tone="brand" :disabled="busy">{{ t('common.save') }}</button>
              <p v-if="noticeSaved" class="domain-muted" role="status">{{ t('settings.saved') }}</p>
            </div>
          </form>
          <template v-if="notices?.items.length">
            <h3 class="wb-section-title">{{ t('settings.recent') }}</h3>
            <div class="wb-table-wrap">
              <table class="wb-table">
                <tbody>
                  <tr v-for="(item, index) in notices.items.slice(0, 10)" :key="index">
                    <td>{{ t(noticeLabels[item.kind]) }}</td>
                    <td class="domain-muted">{{ formatDate(locale, item.at) }}</td>
                    <td class="num">{{ item.count }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
        </article>

        <article
          v-if="showTransportSection"
          v-show="activeSection === 'transport'"
          id="transport-security"
          class="sh-card domain-section"
        >
          <div class="domain-row domain-split">
            <h2 class="domain-row"><ShieldAlert :size="16" />{{ t('settings.transportTitle') }}</h2>
            <span class="domain-badge" :data-tone="browserIsSecure ? 'ok' : 'warn'">
              {{ t(browserIsSecure ? 'settings.transportSecureNow' : 'settings.transportInsecureNow') }}
            </span>
          </div>
          <p class="domain-muted">{{ t('settings.transportSummary') }}</p>
          <p v-if="visibleTransportError" class="domain-error" role="alert">{{ publicError(locale, visibleTransportError) }}</p>
          <form v-if="transport" class="domain-stack settings-form" @submit.prevent="saveTransport">
            <label class="transport-toggle">
              <input v-model="transportForm.allowInsecureHttp" type="checkbox" :disabled="busy" />
              <span>{{ t('settings.transportAllowHttp') }}</span>
            </label>
            <p class="domain-muted">{{ t('settings.transportAllowHttpHint') }}</p>
            <label class="domain-field">
              {{ t('settings.transportOrigin') }}
              <div class="domain-actions">
                <input
                  v-model="transportForm.publicOrigin"
                  class="domain-input transport-origin-input"
                  :placeholder="t('settings.transportOriginPlaceholder')"
                  :disabled="busy"
                  spellcheck="false"
                />
                <button v-if="currentBrowserOrigin" type="button" class="domain-button" :disabled="busy" @click="fillCurrentOrigin">
                  {{ t('settings.transportUseCurrent') }}
                </button>
              </div>
            </label>
            <div class="domain-actions">
              <button type="submit" class="domain-button" data-tone="brand" :disabled="busy">{{ t('common.save') }}</button>
              <p v-if="transportSaved" class="domain-muted" role="status">{{ t('settings.saved') }}</p>
            </div>
          </form>
          <details class="https-guide" :open="!browserIsSecure && !transport?.publicOrigin">
            <summary>{{ t('settings.httpsGuideSummary') }}</summary>
            <div class="domain-stack https-guide-body">
              <p class="domain-muted">{{ t('settings.httpsGuideIntro') }}</p>
              <h3>{{ t('settings.httpsGuideIpTitle') }}</h3>
              <p class="domain-muted">{{ t('settings.httpsGuideIpDesc') }}</p>
              <RawContent :text="caddyIpSnippet" />
              <h3>{{ t('settings.httpsGuideDomainTitle') }}</h3>
              <p class="domain-muted">{{ t('settings.httpsGuideDomainDesc') }}</p>
              <RawContent :text="caddyDomainSnippet" />
              <h3>{{ t('settings.httpsGuideTunnelTitle') }}</h3>
              <p class="domain-muted">{{ t('settings.httpsGuideTunnelDesc') }}</p>
            </div>
          </details>
        </article>

        <article v-show="activeSection === 'experience'" class="domain-stack">
          <div class="wb-toolbar">
            <div class="domain-row">
              <h2 class="wb-section-title"><BookOpen :size="15" />{{ t('settings.experience') }}</h2>
              <label v-if="workspace?.sessions.length" class="settings-scope">
                <span class="domain-muted">{{ t('settings.experienceScope') }}</span>
                <select v-model="experienceSessionId" class="domain-input settings-scope-select" :disabled="busy">
                  <option value="">{{ t('settings.defaultExperience') }}</option>
                  <optgroup v-for="role in workspace.roles" :key="role.personaId" :label="role.name">
                    <option v-for="session in workspace.sessions.filter((item) => item.personaId === role.personaId)" :key="session.sessionId" :value="session.sessionId">{{ session.title }}</option>
                  </optgroup>
                </select>
              </label>
            </div>
            <button v-if="experience" type="button" class="domain-button" data-tone="brand" @click="openDraftDialog">
              <Plus :size="14" />{{ t('settings.addExperience') }}
            </button>
          </div>

          <p v-if="experienceError" class="domain-error" role="alert">{{ publicError(locale, experienceError) }}</p>
          <p v-else-if="experienceLoading && !experience" class="domain-muted" role="status">{{ t('common.loading') }}</p>
          <p v-else-if="!experience?.entries.length && !experience?.drafts.length" class="domain-empty-box">{{ t('common.empty') }}</p>

          <template v-if="experience?.drafts.length">
            <h3 class="wb-section-title">{{ t('settings.drafts') }} ({{ experience.drafts.length }})</h3>
            <div class="wb-card-grid">
              <div v-for="draft in experience.drafts" :key="draft.id" class="wb-tile" data-tone="warn">
                <div class="wb-tile-head">
                  <span class="domain-badge" data-tone="warn">{{ t(bucketLabels[draft.bucket]) }}</span>
                </div>
                <label v-if="draft.source === 'repeated_error'" class="domain-field">{{ t('settings.remedy') }}
                  <RawContent :text="draft.criteria?.path || ''" />
                  <input v-model="remedies[draft.id]" class="domain-input" maxlength="1200">
                </label>
                <RawContent v-else :text="draft.summary" />
                <label v-if="draft.mergeWith?.length" class="domain-field">{{ t('settings.merge') }}
                  <select v-model="mergeTargets[draft.id]" class="domain-input">
                    <option :value="undefined">{{ t('settings.noMerge') }}</option>
                    <option v-for="target in experience?.entries.filter((entry) => draft.mergeWith?.includes(entry.id))" :key="target.id" :value="target.id">{{ target.summary }}</option>
                  </select>
                </label>
                <div class="wb-tile-foot">
                  <div class="domain-actions">
                    <button type="button" class="domain-button" data-tone="brand" :disabled="busy || (draft.source === 'repeated_error' && !remedies[draft.id]?.trim())" @click="decide(draft, true)">{{ t('common.approve') }}</button>
                    <button type="button" class="wb-ghost-btn" :disabled="busy" @click="decide(draft, false)">{{ t('common.reject') }}</button>
                  </div>
                </div>
              </div>
            </div>
          </template>

          <div v-if="experience?.entries.length" class="wb-card-grid">
            <div v-for="entry in experience.entries" :key="entry.id" class="wb-tile">
              <div class="wb-tile-head">
                <span class="domain-badge">{{ t(bucketLabels[entry.bucket]) }}</span>
              </div>
              <RawContent :text="entry.summary" />
              <div class="wb-tile-foot">
                <div v-if="entry.bucket !== 'cold_archive'" class="domain-actions">
                  <button
                    v-for="helpful in [true, false]"
                    :key="String(helpful)"
                    type="button"
                    class="wb-ghost-btn"
                    :disabled="busy"
                    @click="feedback(entry, helpful)"
                  >
                    {{ t(helpful ? 'settings.helpful' : 'settings.unhelpful') }}
                  </button>
                </div>
                <form v-if="entry.bucket === 'global_pref' && onlineDevices.length" class="domain-actions" @submit.prevent="promote(entry)">
                  <label class="settings-promote-field">
                    <span class="domain-muted">{{ t('models.device') }}</span>
                    <select v-model="promotionTargets[entry.id]" class="domain-input settings-promote-select" required>
                      <option disabled value="">{{ t('settings.selectDevice') }}</option>
                      <option v-for="node in onlineDevices" :key="node.deviceId" :value="node.deviceId">{{ node.name }}</option>
                    </select>
                  </label>
                  <button type="submit" class="wb-ghost-btn" data-tone="brand" :disabled="busy || !promotionTargets[entry.id]">{{ t('settings.promote') }}</button>
                </form>
              </div>
            </div>
          </div>
        </article>

        <div v-show="activeSection === 'maintenance'" class="domain-stack">
          <article class="sh-card domain-section">
            <div class="domain-row domain-split">
              <h2>{{ t('settings.assessment') }}</h2>
              <RouterLink :to="{ path: '/tasks/automation', query: { tab: 'evaluation' } }" class="domain-button">{{ t('settings.openEvaluation') }}</RouterLink>
            </div>
            <p v-if="evaluationError" role="alert" class="domain-error">{{ publicError(locale, evaluationError) }}</p>
            <div v-else-if="evaluation?.report" class="domain-stack">
              <div class="wb-kpi-grid settings-eval-kpis">
                <div class="wb-kpi">
                  <span class="wb-kpi-label">{{ t('settings.passRate', { k: evaluation.report.k }) }}</span>
                  <span class="wb-kpi-value">{{ score(evaluation.report['pass@k']) }}</span>
                </div>
                <div class="wb-kpi">
                  <span class="wb-kpi-label">{{ t('settings.consistentPassRate', { k: evaluation.report.k }) }}</span>
                  <span class="wb-kpi-value">{{ score(evaluation.report['pass^k']) }}</span>
                </div>
                <div class="wb-kpi" :data-tone="evaluation.report.vetoed ? 'err' : 'ok'">
                  <span class="wb-kpi-label">{{ t('settings.mustPass') }}</span>
                  <span class="wb-kpi-value">{{ evaluation.report.must_pass.filter(item => item.passed).length }} / {{ evaluation.report.must_pass.length }}</span>
                </div>
              </div>
              <p class="settings-sr-summary">
                {{ t('settings.mustPass') }} · {{ evaluation.report.must_pass.filter(item => item.passed).length }} / {{ evaluation.report.must_pass.length }}
              </p>
              <p v-if="evaluation.report.vetoed" class="domain-error">{{ t('settings.veto') }}</p>
              <details class="domain-details">
                <summary>{{ t('settings.evalTechnicalDetails') }}</summary>
                <div class="domain-stack eval-tech-body">
                  <p class="domain-muted">pass@{{ evaluation.report.k }} · {{ score(evaluation.report['pass@k']) }}</p>
                  <p class="domain-muted">pass^{{ evaluation.report.k }} · {{ score(evaluation.report['pass^k']) }}</p>
                </div>
              </details>
            </div>
            <p v-else-if="evaluationLoading" role="status" class="domain-muted">{{ t('common.loading') }}</p>
            <p v-else class="domain-muted">{{ t('settings.evaluationMissing') }}</p>
          </article>

          <article class="sh-card domain-section">
            <h2>{{ t('settings.maintenance') }}</h2>
            <div class="domain-actions">
              <RouterLink v-if="canManageHost" to="/system" class="domain-button">{{ t('settings.systemStatus') }}</RouterLink>
              <RouterLink v-if="canObserve" to="/observe" class="domain-button">{{ t('settings.activity') }}</RouterLink>
            </div>
            <details v-if="canManageHost" id="backup-and-recovery" class="domain-details">
              <summary>{{ t('settings.backups') }}</summary>
              <div class="domain-stack eval-tech-body">
                <p>{{ t('settings.backupOffline') }}</p>
                <code class="domain-wrap">node scripts/recover-platform.mjs backup --offline --file &lt;shiloh-platform.sqlite&gt; --snapshot &lt;backup.json&gt;</code>
                <code class="domain-wrap">node scripts/recover-platform.mjs verify --snapshot &lt;backup.json&gt;</code>
                <code class="domain-wrap">node scripts/recover-platform.mjs restore --offline --snapshot &lt;backup.json&gt; --file &lt;new-isolated.sqlite&gt;</code>
                <p>{{ t('settings.backupAdditional') }}</p>
              </div>
            </details>
          </article>
        </div>
      </div>
    </div>

    <dialog ref="draftDialog" class="sh-card domain-dialog experience-dialog" :aria-label="t('settings.addExperience')" @close="onDraftDialogClose">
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
          <button type="button" class="domain-button" @click="closeDraftDialog">{{ t('common.cancel') }}</button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.settings-nav-label { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.settings-panels { min-width: 0; }
.settings-form { max-width: 540px; }
.settings-check { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }
.settings-check input, .transport-toggle input { accent-color: var(--sh-brand); }
.settings-select { max-width: 300px; }
.settings-time { max-width: 160px; }
.settings-scope { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; }
.settings-scope-select { min-height: 30px; padding: 3px 8px; font-size: 12.5px; width: auto; }
.settings-promote-field { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; }
.settings-promote-select { min-height: 28px; padding: 2px 8px; font-size: 12px; width: auto; max-width: 150px; }
.settings-eval-kpis { grid-template-columns: repeat(auto-fit, minmax(min(160px, 100%), 1fr)); }
.settings-sr-summary { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.transport-toggle { display: flex; align-items: center; gap: 8px; font-weight: 550; cursor: pointer; font-size: 13px; }
.transport-origin-input { flex: 1; min-width: min(240px, 100%); }
.https-guide { border: 1px solid var(--sh-border); border-radius: 8px; padding: 10px 12px; background: var(--sh-subtle); }
.https-guide summary { cursor: pointer; font-weight: 600; font-size: 13px; }
.https-guide-body { margin-top: 10px; }
.eval-tech-body { margin-top: 8px; }
.experience-dialog { width: min(450px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); padding: 0; color: var(--sh-text); }
.experience-dialog::backdrop { background: rgb(15 23 42 / 55%); }
</style>
