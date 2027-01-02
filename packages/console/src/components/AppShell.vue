<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter, RouterView } from 'vue-router'
import { NButton, NInput, NModal, NDrawer, NDrawerContent, NAlert, useMessage } from 'naive-ui'
import { ArrowUpRight, ImagePlus, Check, ChevronDown, ChevronRight, Command, KeyRound, Languages,
  LockKeyhole, LogOut, Menu, MessageSquare, MessagesSquare, Moon, MoreHorizontal, Monitor, PanelLeft,
  Search, Settings, ShieldCheck, Sparkles, Sun, Zap } from 'lucide-vue-next'
import { api, authState, clearToken } from '../lib/api'
import { consoleSession } from '../lib/consoleSession'
import { confirmAction } from '../lib/confirmDialog'
import { useOpsResource } from '../lib/operations'
import {
  identities,
  refreshIdentities,
  clearIdentities,
  botLabel,
  groupLabel
} from '../lib/identities'
import { workflowDraft } from '../domains/tasks/workflow/workflowDraft'
import WorkflowDraftDialog from '../domains/tasks/workflow/WorkflowDraftDialog.vue'
import PlatformToolDialog from './PlatformToolDialog.vue'
import ConsoleSidebar from './ConsoleSidebar.vue'
import HesperaMark from './HesperaMark.vue'
import RecentVisits from './RecentVisits.vue'
import { recentVisitAllowed, useRecentVisits, type RecentVisit } from './recentVisits'
import { visibleNavigationSections, settingsLink, type PluginPage } from '../lib/shellNavigation'
import { post, publicError, useDomainResource } from '../domains/resource'
import { usePluginLabels } from '../lib/pluginLabels'
import type { ExecutionMode } from '../../../core/contracts/workflows.js'
import { pages } from '../lib/navigation'
import { confirmLeave, installUnsavedDialog } from '../composables/useUnsavedGuard'
import ConfigRestartBanner from './ConfigRestartBanner.vue'
import { capability, workspace } from '../lib/workspace'
import { useConsoleEventRefresh } from '../composables/useConsoleEventRefresh'
import { useUiPreferences } from '../shared-ui'
const { locale, setLocale, t } = useUiPreferences()
const compatible = workspace.mode.value === 'legacy'
const showMembers = computed(() => authState?.value?.identity?.role === 'owner' ||
  workspace.data.value?.capabilities.some(item => item.status === 'available' &&
    ['platform.roles.read', 'platform.clients.read'].includes(item.operation)))
if (compatible) useOpsResource(refreshIdentities, 60000)
else useOpsResource(signal => workspace.load(signal), 30000)
useConsoleEventRefresh()
defineProps<{ appearance: string }>()

const emit = defineEmits<{ theme: []; logout: [] }>()
const route = useRoute(),
  router = useRouter(),
  message = useMessage()
installUnsavedDialog()

const menuOpen = ref(false),
  compact = ref(false),
  searchOpen = ref(false),
  query = ref(''),
  selectedIndex = ref(0),
  searchInput = ref<InstanceType<typeof NInput> | null>(null)
const buildInfo = typeof __CONSOLE_BUILD__ !== 'undefined' ? __CONSOLE_BUILD__.revision : ''
const buildAt = typeof __CONSOLE_BUILD__ !== 'undefined' ? __CONSOLE_BUILD__.at : ''
const platformToolDialog = ref<InstanceType<typeof PlatformToolDialog>>()
const workflowDraftDialog = ref<InstanceType<typeof WorkflowDraftDialog>>()
const accounts = ref<any[]>([]),
  passwordOpen = ref(false),
  passwordBusy = ref(false),
  oldPassword = ref(''),
  newPassword = ref(''),
  passwordError = ref('')
const extras = computed(() => {
  const base: { path: string; label: string; icon: typeof ArrowUpRight; hint: string }[] = ([
    ['/workspace/chat','chatTools'], ['/personas','profiles'], ['/tasks/automation','automation'], ['/devices/access','access'],
    ['/models/providers','integration'], ['/plugins/extensions','extension'], ['/memory','history'], ['/channels','connections']
  ] as const).map(([path,key])=>({path, label:t(`shell.${key}`), icon: ArrowUpRight, hint:t('shell.more')}))
  if (showMembers.value) {
    base.push({ path: '/members', label: t('nav.members'), icon: ShieldCheck, hint: t('shell.more') })
  }
  return base
})
const visibleSections = computed(() => visibleNavigationSections(operation => compatible || capability(operation).status === 'available'))
const navLinks = computed(() => [...visibleSections.value.flatMap((section) => section.links.flatMap(link => [link, ...(link.children ?? [])])), settingsLink])
const primary = computed(() => [...new Map(navLinks.value.map(link => [link.to, link])).values()].map(link => ({
  path: link.to, label: t(link.label), icon: link.icon ?? ArrowUpRight, hint: 'Hespera'
})))
const shortcuts = computed(() => {
  const seen = new Map<string, { path: string; label: string; icon: any; hint: string }>()
  for (const item of [...primary.value, ...extras.value, ...(compatible ? pages : [])]) {
    if (!seen.has(item.path)) seen.set(item.path, item)
  }
  return [...seen.values()]
})
const active = computed(() => shortcuts.value.find(item => (route.query.view && item.path === route.path + '?view=' + route.query.view) || item.path === route.fullPath)
  ?? shortcuts.value.find(item => item.path === (route.path === '/' && !compatible ? '/overview' : route.path)))
const legacyVisits = new Set<RecentVisit>(['/overview', '/workspace', '/tasks', '/sessions', '/devices', '/settings', '/models', '/plugins', '/channels'])
const visitSession = computed(() => {
  const state = authState.value
  if (state?.identity) return consoleSession().key || undefined
  if (state?.username || state?.tokenWorks) return JSON.stringify([state.username, state.via])
})
const visitAccess = computed(() => {
  const legacy = workspace.mode.value === 'legacy'
  const unavailable = !!workspace.error.value
  const operations = new Set(unavailable ? [] : workspace.data.value?.capabilities
    .filter(item => item.status === 'available').map(item => item.operation))
  const canSeeMembers = showMembers.value === true
  return (visit: RecentVisit) => legacy && !unavailable
    ? legacyVisits.has(visit)
    : !!operations.size && (visit === '/members' ? canSeeMembers : recentVisitAllowed(visit, operation => operations.has(operation)))
})
const recentVisits = useRecentVisits(router, visitSession, visitAccess)
const popup = ref<'permission' | 'options'>()
const tools = ref<HTMLElement>()
const modes = [
  { id: 'review', icon: LockKeyhole, label: 'workbench.ask', description: 'workbench.askDescription' },
  { id: 'auto', icon: ShieldCheck, label: 'workbench.auto', description: 'workbench.autoDescription' },
  { id: 'fast', icon: Zap, label: 'workbench.turbo', description: 'workbench.turboDescription' },
] as const
interface Policy { mode: ExecutionMode; revision: number }
const policyTag = 'platform-policy'
const policy = compatible ? undefined : useDomainResource<Policy>('/api/platform/policy', policyTag)
const inbox = compatible ? undefined : useDomainResource<{ pending: unknown[]; sessions: unknown[] }>('/api/platform/inbox', 'platform-inbox')
const taskInbox = compatible ? undefined : useDomainResource<{tasks:{status:string}[]}>('/api/task-center', 'task-center')
const conversationInbox = compatible ? undefined : useDomainResource<{approvals:{status:string}[]}>('/api/jarvis/approvals', 'conversation-approvals')
const pluginInventory = compatible ? undefined : useDomainResource<{ pages?: PluginPage[] }>('/api/plugins', 'plugins')
const { publicLabel } = usePluginLabels()
const pins = computed(() => [...new Map((pluginInventory?.data.value?.pages ?? [])
  .filter(page => page.enabled && page.pinned)
  .map(page => [page.id, { id: page.id, label: publicLabel(page.title[locale.value], t('nav.plugins')) }])).values()])
const badges = computed(() => ({
  approvals: (inbox?.data.value?.pending?.length ?? 0)
    + (taskInbox?.data.value?.tasks?.filter(task=>task.status==='pending').length ?? 0)
    + (conversationInbox?.data.value?.approvals?.filter(item=>item.status==='awaiting_approval').length ?? 0),
  sessions: inbox?.data.value?.sessions?.length ?? 0,
}))
const currentMode = computed(() => modes.find(mode => mode.id === policy?.data.value?.mode) ?? modes[1])
const showInsecureHttpBanner = computed(() =>
  !compatible && workspace.data.value?.allowInsecureHttp === true && globalThis.isSecureContext === false
)
const modeBusy = ref(false)
async function setMode(mode: ExecutionMode) {
  const current = policy?.data.value
  if (!current || !policy || modeBusy.value) return
  if (current.mode === mode) { popup.value = undefined; return }
  if (mode === 'fast' && !(await confirmAction({
    title: t('workbench.turbo'),
    message: t('workbench.turboDescription'),
    confirmText: t('common.confirm'),
    cancelText: t('common.cancel'),
    danger: true,
  }))) return
  modeBusy.value = true
  try {
    policy.data.value = await post<Policy>('/api/platform/policy', {
      mode, expectedRevision: current.revision, ...(mode === 'fast' ? { confirmFast: true } : {}),
    }, [policyTag])
    popup.value = undefined
  } catch (cause) {
    message.error(publicError(locale.value, cause))
    policy.refresh()
  } finally { modeBusy.value = false }
}
function togglePopup(type: NonNullable<typeof popup.value>) {
  popup.value = popup.value === type ? undefined : type
}
function clickAway(event: Event) {
  if (event.target instanceof Node && !tools.value?.contains(event.target)) popup.value = undefined
}
const results = computed(() => {
  const choices = [
    ...shortcuts.value,
    ...accounts.value
      .filter((item) => item.account)
      .map((item) => ({
        path: '/robots',
        label: botLabel(item.account, item.nickname),
        hint: t('shell.robotAccount'),
        icon: MessagesSquare
      })),
    ...identities.value.groups.map((group) => ({
      path: '/groups?group=' + group.id,
      label: groupLabel(group.id),
      hint: t('shell.groupChat'),
      icon: MessagesSquare
    }))
  ]
  const q = query.value.trim().toLowerCase()
  return choices.filter((item) => !q || `${item.label} ${item.hint}`.toLowerCase().includes(q))
})
watch([results, searchOpen], () => {
  selectedIndex.value = 0
})
function search() {
  query.value = ''
  selectedIndex.value = 0
  searchOpen.value = true
  if (!compatible) return
  api('/api/overview/accounts')
    .then((data) => {
      accounts.value = data.accounts || []
    })
    .catch(() => {})
}
function onSearchKeydown(event: KeyboardEvent) {
  const total = results.value.length
  if (!total) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    selectedIndex.value = (selectedIndex.value + 1) % total
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    selectedIndex.value = (selectedIndex.value - 1 + total) % total
  } else if (event.key === 'Enter') {
    const item = results.value[selectedIndex.value]
    if (item) {
      event.preventDefault()
      choose(item.path)
    }
  }
}
function keydown(event: KeyboardEvent) {
  if (event.key === 'Escape') popup.value = undefined
  const editing = (event.target as HTMLElement)?.closest('input,textarea,[contenteditable="true"]')
  if (
    ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') ||
    (event.key === '/' && !editing)
  ) {
    event.preventDefault()
    search()
  }
}
async function logout() {
  if (!(await confirmLeave())) return
  try {
    await api('/api/auth/logout', { method: 'POST' })
    recentVisits.clear()
    clearToken()
    emit('logout')
  } catch (e) {
    message.error(publicError(locale.value, e))
  }
}
async function changePassword() {
  if (passwordBusy.value) return
  passwordError.value = ''
  if (newPassword.value.length < 8) {
    passwordError.value = t('shell.length')
    return
  }
  passwordBusy.value = true
  try {
    await api('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: oldPassword.value, newPassword: newPassword.value })
    })
    passwordOpen.value = false
    oldPassword.value = ''
    newPassword.value = ''
    message.success(t('shell.signInAgain'))
    recentVisits.clear()
    clearToken()
    emit('logout')
  } catch (e) {
    passwordError.value = publicError(locale.value, e)
  } finally {
    passwordBusy.value = false
  }
}
function choose(path: string) {
  searchOpen.value = false
  router.push(path)
}
watch(
  () => [route.fullPath, locale.value],
  () => {
    menuOpen.value = false
    popup.value = undefined
    document.title = `${active.value?.label || 'Hespera'} · Hespera`
  },
  { immediate: true }
)
let polling: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  window.addEventListener('keydown', keydown)
  window.addEventListener('pointerdown', clickAway)
  if (inbox) polling = setInterval(inbox.refresh, 4000)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', keydown)
  window.removeEventListener('pointerdown', clickAway)
  clearInterval(polling)
  workflowDraft.value = undefined
  clearIdentities()
})
</script>
<template>
  <div class="console-shell sh-console" :data-compact="compact || undefined">
    <aside class="desktop-sidebar">
      <div class="sidebar-brand">
        <RouterLink to="/overview" class="brand" aria-label="Hespera"><span class="brand-mark"><HesperaMark /></span><span class="brand-label">Hespera</span></RouterLink>
        <button class="top-action sidebar-toggle" type="button" :aria-label="t(compact ? 'workbench.expand' : 'workbench.collapse')" @click="compact = !compact"><PanelLeft :size="16" /></button>
      </div>
      <ConsoleSidebar :sections="visibleSections" :compact="compact" :badges="badges" :pins="pins" />
      <footer class="sidebar-footer">
        <RouterLink v-if="showMembers" class="nav-item" to="/members" :title="t('nav.members')" :aria-label="t('nav.members')"><ShieldCheck :size="17" /><span class="brand-label">{{ t('nav.members') }}</span></RouterLink>
        <RouterLink class="nav-item" to="/settings" :title="t('nav.settings')" :aria-label="t('nav.settings')"><Settings :size="17" /><span class="brand-label">{{ t('nav.settings') }}</span></RouterLink>
        <small v-if="buildInfo" class="build-info" :title="buildAt">{{ buildInfo }}</small>
      </footer>
    </aside>
    <div class="workspace">
      <header class="workspace-topbar">
        <NButton quaternary circle class="mobile-menu-button" :aria-label="t('shell.menu')" @click="menuOpen=true"><Menu :size="20"/></NButton>
        <div class="breadcrumbs"><span>Hespera</span><ChevronRight :size="14"/><strong>{{active?.label}}</strong></div>
        <RecentVisits :visits="recentVisits.visits.value" :current="recentVisits.current()" @close="recentVisits.close" />
        <div ref="tools" class="topbar-tools">
          <button v-if="policy" type="button" class="top-action mode-button" :data-mode="currentMode.id" :aria-expanded="popup === 'permission'"
            :aria-label="t('workbench.permissions')" @click="togglePopup('permission')">
            <component :is="currentMode.icon" :size="16" /><span>{{ t(currentMode.label) }}</span><ChevronDown :size="13" />
          </button>
          <RouterLink class="top-action" to="/workspace" :aria-label="t('workbench.chat')"><MessageSquare :size="16" /><span>{{ t('workbench.chat') }}</span></RouterLink>
          <button class="top-action" type="button" :aria-label="t('workbench.command')" @click="search"><Command :size="16" /><span>{{ t('workbench.command') }}</span></button>
          <button class="top-action" type="button" :aria-expanded="popup === 'options'" :aria-label="t('workbench.options')" @click="togglePopup('options')"><MoreHorizontal :size="19" /></button>
          <section v-if="popup === 'permission'" class="shell-popover permission-popover" :aria-label="t('workbench.permissions')">
            <h2>{{ t('workbench.permissions') }}</h2>
            <p v-if="policy?.error.value" class="popover-error" role="alert">{{ publicError(locale, policy.error.value) }}</p>
            <button v-for="mode in modes" :key="mode.id" type="button" class="popover-row permission-row" :disabled="modeBusy || !policy?.data.value"
              :aria-pressed="currentMode.id === mode.id" @click="setMode(mode.id)">
              <component :is="mode.icon" :size="17" />
              <span><strong>{{ t(mode.label) }}</strong><small>{{ t(mode.description) }}</small></span>
              <Check v-if="currentMode.id === mode.id" :size="16" />
            </button>
          </section>
          <section v-if="popup === 'options'" class="shell-popover options-popover" :aria-label="t('workbench.options')">
            <button type="button" class="popover-row" data-theme-toggle @click="emit('theme')"><Sun v-if="appearance==='dark'" :size="17"/><Moon v-else :size="17"/>{{ t('shell.theme') }}</button>
            <button type="button" class="popover-row" data-language @click="setLocale(locale==='en-US'?'zh-CN':'en-US')"><Languages :size="17" />{{ t('shell.language') }}<small>{{locale==='zh-CN'?'EN':'中文'}}</small></button>
            <RouterLink v-if="!compatible" class="popover-row" to="/devices#desktop-companion" @click="popup=undefined">
              <Monitor :size="17" />{{ t('workbench.desktopSettings') }}
            </RouterLink>
            <button v-if="!compatible" type="button" class="popover-row" @click="popup=undefined; platformToolDialog?.open('tools.search')">
              <ImagePlus :size="17" />{{ t('shell.runTool') }}
            </button>
            <button v-if="authState?.username" type="button" class="popover-row" @click="popup=undefined; passwordOpen=true"><KeyRound :size="17" />{{t('shell.changePassword')}}</button>
            <button type="button" class="popover-row" @click="logout"><LogOut :size="17" />{{t('shell.logout')}}</button>
          </section>
        </div>
      </header>
      <ConfigRestartBanner v-if="!compatible" />
      <div v-if="showInsecureHttpBanner" class="insecure-http-banner" role="status">
        <span>{{ t('settings.transportBanner') }}</span>
        <RouterLink to="/settings#transport-security">{{ t('settings.transportBannerLink') }}</RouterLink>
      </div>
      <main class="workspace-content" id="main-content" :data-domain="active?.path">
        <RouterView v-slot="{ Component, route: current }"><component :is="Component" :key="current.path"/></RouterView>
      </main>
    </div>
    <NDrawer v-model:show="menuOpen" placement="left" :width="260">
      <NDrawerContent closable>
        <template #header>
          <span class="drawer-brand"><span class="brand-mark"><HesperaMark /></span><span>Hespera</span></span>
        </template>
        <ConsoleSidebar :sections="visibleSections" :badges="badges" :pins="pins" @navigate="menuOpen=false" />
        <RouterLink v-if="showMembers" class="nav-item" to="/members" @click="menuOpen=false"><ShieldCheck :size="17" />{{ t('nav.members') }}</RouterLink>
        <RouterLink class="nav-item" to="/settings" @click="menuOpen=false"><Settings :size="17" />{{ t('nav.settings') }}</RouterLink>
      </NDrawerContent>
    </NDrawer>
    <NModal
      v-model:show="searchOpen"
      preset="card"
      :title="t('workbench.command')"
      class="search-modal"
      @after-enter="searchInput?.focus()"
      ><NInput
        ref="searchInput"
        v-model:value="query"
        :placeholder="t('shell.search')"
        clearable
        @keydown="onSearchKeydown"
        ><template #prefix><Search :size="16" /></template
      ></NInput>
      <div class="search-results" role="listbox">
        <button v-if="!compatible" type="button" data-testid="command-workflow-draft" @click="searchOpen=false; workflowDraftDialog?.open(query)">
          <Sparkles :size="17" /><span>{{ t('shell.workflowDraft') }}</span><ArrowUpRight :size="15" />
        </button>
        <template v-if="!compatible">
          <button type="button" @click="searchOpen=false; platformToolDialog?.open('tools.search',query)">
            <Search :size="17" /><span>{{ t('shell.toolSearch') }}</span><ArrowUpRight :size="15" />
          </button>
          <button type="button" @click="searchOpen=false; platformToolDialog?.open('tools.images.generation',query)">
            <ImagePlus :size="17" /><span>{{ t('shell.genImage') }}</span><ArrowUpRight :size="15" />
          </button>
          <button type="button" @click="searchOpen=false; platformToolDialog?.open('tools.images.edit',query)">
            <ImagePlus :size="17" /><span>{{ t('shell.editImage') }}</span><ArrowUpRight :size="15" />
          </button>
        </template>
        <button
          v-for="(result, index) in results"
          :key="`${result.path}:${result.label}`"
          type="button"
          role="option"
          :aria-selected="index === selectedIndex"
          :class="{ 'is-selected': index === selectedIndex }"
          @mouseenter="selectedIndex = index"
          @click="choose(result.path)"
        >
          <component :is="result.icon" :size="17" /><span
            >{{ result.label }}<small>{{ result.hint }}</small></span
          ><ArrowUpRight :size="15" />
        </button>
        <p v-if="!results.length" class="muted">{{t('common.noResults')}}</p>
      </div></NModal
    >
    <PlatformToolDialog v-if="!compatible" ref="platformToolDialog" />
    <WorkflowDraftDialog v-if="!compatible" ref="workflowDraftDialog" />
    <NModal v-model:show="passwordOpen" preset="card" :title="t('shell.changePassword')" class="dialog-card"
      ><form class="page-stack" @submit.prevent="changePassword">
        <label class="form-field"
          ><span>{{t('shell.oldPassword')}}</span
          ><NInput
            v-model:value="oldPassword"
            type="password"
            autocomplete="current-password" /></label
        ><label class="form-field"
          ><span>{{t('shell.newPassword')}}</span
          ><NInput
            v-model:value="newPassword"
            type="password"
            autocomplete="new-password"
            :placeholder="t('shell.length')" /></label
        ><NAlert v-if="passwordError" type="error">{{ passwordError }}</NAlert
        ><NButton type="primary" attr-type="submit" :loading="passwordBusy">{{t('shell.changePassword')}}</NButton>
      </form></NModal
    >
  </div>
</template>
<style scoped>
.sh-console { --sidebar-w: 214px; background:var(--sh-bg); color:var(--sh-text); }
.sh-console[data-compact] { --sidebar-w:56px; }
.desktop-sidebar,.workspace-topbar { background:var(--sh-sidebar); }
.desktop-sidebar { padding:10px 8px; overflow:hidden; gap:10px; }
.sidebar-brand { display:flex; align-items:center; justify-content:space-between; gap:4px; }
.sh-console .brand { padding:0 4px; }
.sh-console .brand-mark { background:transparent; border:0; padding:0; overflow:hidden; }
.drawer-brand { display:inline-flex; align-items:center; gap:10px; font-weight:650; }
.drawer-brand .brand-mark { width:26px; height:26px; border-radius:7px; }
.sidebar-footer { display:grid; gap:6px; border-top:1px solid var(--sh-border); padding-top:8px; }
.sidebar-footer .build-info { margin:0; text-align:center; font-size:11px; }
[data-compact] .sidebar-brand { flex-direction:column; }
[data-compact] .brand-label { display:none; }
[data-compact] .sidebar-footer .nav-item { justify-content:center; padding:6px 0; }
.workspace-content { min-width:0; }
.breadcrumbs { flex:0 1 auto; max-width:32%; }
.insecure-http-banner { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; padding:8px 16px; background:var(--sh-warn-soft); color:var(--sh-text); border-bottom:1px solid var(--sh-warn); font-size:12px; }
.insecure-http-banner a { color:var(--sh-warn); font-weight:650; text-decoration:underline; white-space:nowrap; }
.search-results button.is-selected { background:var(--sh-brand-soft); outline:1px solid var(--sh-brand-border); }
.topbar-tools { position:relative; gap:5px; }
.top-action { display:inline-flex; align-items:center; gap:6px; min-height:32px; padding:4px 8px; border:1px solid transparent; border-radius:7px; background:transparent; color:var(--sh-text-2); cursor:pointer; white-space:nowrap; font-size:12px; }
.top-action:hover,.top-action[aria-expanded='true'] { background:var(--sh-subtle); color:var(--sh-text); }
.mode-button { color:var(--sh-brand); background:var(--sh-brand-soft); }
.mode-button[data-mode='review'] { color:var(--sh-text-2); background:var(--sh-subtle); }
.mode-button[data-mode='fast'] { color:var(--sh-text); background:var(--sh-brand-soft); border-color:var(--sh-brand); }
.shell-popover { position:absolute; right:0; top:calc(100% + 10px); width:min(350px, calc(100vw - 22px)); z-index:25; background:var(--sh-sidebar); border:1px solid var(--sh-border); border-radius:10px; padding:6px; box-shadow:0 12px 28px rgb(0 0 0 / 22%); }
.shell-popover h2 { margin:3px 8px 6px; font-size:12px; color:var(--sh-text-2); }
.options-popover { width:220px; }
.popover-row { display:flex; align-items:center; text-align:left; gap:9px; width:100%; color:var(--sh-text); background:none; border:0; border-radius:7px; padding:8px; cursor:pointer; }
.popover-row:hover,.popover-row[aria-pressed='true'] { background:var(--sh-brand-soft); }
.popover-row:disabled { cursor:wait; opacity:.65; }
.popover-row > svg { flex:none; }
.popover-row small { display:block; color:var(--sh-text-2); }
.permission-row { align-items:flex-start; font-size:13px; }
.permission-row > span { flex:1; }
.popover-error { padding:0 8px; font-size:12px; }
@media (max-width:768px) { .breadcrumbs { max-width:none; } }
@media (max-width:640px) {
  .topbar-tools { margin-inline-start:auto; gap:3px; }
  .top-action { justify-content:center; min-width:32px; padding-inline:5px; }
  .top-action:not(.mode-button) span { display:none; }
}
@media (max-width:360px) { .mode-button > :is(span, svg:last-child) { display:none; } }
</style>
