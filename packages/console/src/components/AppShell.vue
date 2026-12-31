<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter, RouterView } from 'vue-router'
import { NButton, NInput, NModal, NDrawer, NDrawerContent, NAlert, useMessage } from 'naive-ui'
import { ArrowUpRight, ImagePlus, Check, ChevronDown, ChevronRight, Command, KeyRound, Languages,
  LockKeyhole, LogOut, Menu, MessageSquare, MessagesSquare, Moon, MoreHorizontal, Monitor, PanelLeft,
  Search, Settings, ShieldCheck, Sparkles, Sun, Zap } from 'lucide-vue-next'
import { api, authState, clearToken } from '../lib/api'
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
import { navigationSections, settingsLink, type PluginPage } from '../lib/shellNavigation'
import { post, publicError, useDomainResource } from '../domains/resource'
import { usePluginLabels } from '../lib/pluginLabels'
import type { ExecutionMode } from '../../../core/contracts/workflows.js'
import { pages } from '../lib/navigation'
import { confirmLeave, installUnsavedDialog } from '../composables/useUnsavedGuard'
import ConfigRestartBanner from './ConfigRestartBanner.vue'
import { workspace } from '../lib/workspace'
import { useConsoleEventRefresh } from '../composables/useConsoleEventRefresh'
import { useUiPreferences } from '../shared-ui'
const { locale, setLocale, t } = useUiPreferences()
const compatible = workspace.mode.value === 'legacy'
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
  searchInput = ref<InstanceType<typeof NInput> | null>(null)
const platformToolDialog = ref<InstanceType<typeof PlatformToolDialog>>()
const workflowDraftDialog = ref<InstanceType<typeof WorkflowDraftDialog>>()
const accounts = ref<any[]>([]),
  passwordOpen = ref(false),
  passwordBusy = ref(false),
  oldPassword = ref(''),
  newPassword = ref(''),
  passwordError = ref('')
const extras = computed(() => ([
  ['/workspace/chat','chatTools'], ['/personas','profiles'], ['/tasks/automation','automation'], ['/devices/access','access'],
  ['/models/providers','integration'], ['/plugins/extensions','extension'], ['/memory','history'], ['/channels','connections']
] as const).map(([path,key])=>({path, label:t(`shell.${key}`), icon: ArrowUpRight, hint:t('shell.more')})))
const navLinks = [...navigationSections.flatMap((section) => section.links.flatMap(link => [link, ...(link.children ?? [])])), settingsLink]
const primary = computed(() => [...new Map(navLinks.map(link => [link.to, link])).values()].map(link => ({
  path: link.to, label: t(link.label), icon: link.icon ?? ArrowUpRight, hint: 'Shiloh'
})))
const shortcuts = computed(() => [...primary.value, ...extras.value, ...(compatible ? pages : [])])
const active = computed(() => shortcuts.value.find(item => (route.query.view && item.path === route.path + '?view=' + route.query.view) || item.path === route.fullPath)
  ?? shortcuts.value.find(item => item.path === (route.path === '/' && !compatible ? '/overview' : route.path)))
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
  if (mode === 'fast' && !window.confirm(t('workbench.turboDescription'))) return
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
        hint: '机器人账号',
        icon: MessagesSquare
      })),
    ...identities.value.groups.map((group) => ({
      path: '/groups?group=' + group.id,
      label: groupLabel(group.id),
      hint: '群聊',
      icon: MessagesSquare
    }))
  ]
  const q = query.value.trim().toLowerCase()
  return choices.filter((item) => !q || `${item.label} ${item.hint}`.toLowerCase().includes(q))
})
function search() {
  query.value = ''
  searchOpen.value = true
  if (!compatible) return
  api('/api/overview/accounts')
    .then((data) => {
      accounts.value = data.accounts || []
    })
    .catch(() => {})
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
    clearToken()
    emit('logout')
  } catch (e) {
    message.error((e as Error).message)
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
    clearToken()
    emit('logout')
  } catch (e) {
    passwordError.value = (e as Error).message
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
    document.title = `${active.value?.label || 'Shiloh'} · Shiloh`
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
        <RouterLink to="/overview" class="brand" aria-label="Shiloh"><span class="brand-mark"><HesperaMark /></span><span class="brand-label">Shiloh</span></RouterLink>
        <button class="top-action sidebar-toggle" type="button" :aria-label="t(compact ? 'workbench.expand' : 'workbench.collapse')" @click="compact = !compact"><PanelLeft :size="16" /></button>
      </div>
      <ConsoleSidebar :compact="compact" :badges="badges" :pins="pins" />
      <footer class="sidebar-footer">
        <RouterLink v-if="authState?.identity?.role==='owner'" class="nav-item" to="/members" :title="t('nav.members')" :aria-label="t('nav.members')"><ShieldCheck :size="17" /><span class="brand-label">{{ t('nav.members') }}</span></RouterLink>
        <RouterLink class="nav-item" to="/settings" :title="t('nav.settings')" :aria-label="t('nav.settings')"><Settings :size="17" /><span class="brand-label">{{ t('nav.settings') }}</span></RouterLink>
        <small class="build-info">v3.5.0</small>
      </footer>
    </aside>
    <div class="workspace">
      <header class="workspace-topbar">
        <NButton quaternary circle class="mobile-menu-button" :aria-label="t('shell.menu')" @click="menuOpen=true"><Menu :size="20"/></NButton>
        <div class="breadcrumbs"><span>Shiloh</span><ChevronRight :size="14"/><strong>{{active?.label}}</strong></div>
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
              <ImagePlus :size="17" />{{ locale==='zh-CN' ? '运行工具' : 'Run a tool' }}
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
          <span class="drawer-brand"><span class="brand-mark"><HesperaMark /></span><span>Shiloh</span></span>
        </template>
        <ConsoleSidebar :badges="badges" :pins="pins" @navigate="menuOpen=false" />
        <RouterLink v-if="authState?.identity?.role==='owner'" class="nav-item" to="/members" @click="menuOpen=false"><ShieldCheck :size="17" />{{ t('nav.members') }}</RouterLink>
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
        ><template #prefix><Search :size="16" /></template
      ></NInput>
      <div class="search-results">
        <button v-if="!compatible" type="button" data-testid="command-workflow-draft" @click="searchOpen=false; workflowDraftDialog?.open(query)">
          <Sparkles :size="17" /><span>{{ locale === 'zh-CN' ? '生成工作流草稿' : 'Generate workflow draft' }}</span><ArrowUpRight :size="15" />
        </button>
        <template v-if="!compatible">
          <button type="button" @click="searchOpen=false; platformToolDialog?.open('tools.search',query)">
            <Search :size="17" /><span>{{ locale==='zh-CN' ? '搜索' : 'Search with tools' }}</span><ArrowUpRight :size="15" />
          </button>
          <button type="button" @click="searchOpen=false; platformToolDialog?.open('tools.images.generation',query)">
            <ImagePlus :size="17" /><span>{{ locale==='zh-CN' ? '生成图像' : 'Generate image' }}</span><ArrowUpRight :size="15" />
          </button>
          <button type="button" @click="searchOpen=false; platformToolDialog?.open('tools.images.edit',query)">
            <ImagePlus :size="17" /><span>{{ locale==='zh-CN' ? '编辑图像' : 'Edit image' }}</span><ArrowUpRight :size="15" />
          </button>
        </template>
        <button v-for="result in results" :key="result.path" @click="choose(result.path)">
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
.sh-console { --sidebar-w: 242px; background:var(--sh-bg); color:var(--sh-text); }
.sh-console[data-compact] { --sidebar-w:64px; }
.desktop-sidebar,.workspace-topbar { background:var(--sh-sidebar); }
.desktop-sidebar { padding:12px 10px; overflow:hidden; gap:12px; }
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
.insecure-http-banner { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; padding:8px 16px; background:#fef3c7; color:#78350f; border-bottom:1px solid #f59e0b; font-size:12px; }
.insecure-http-banner a { color:inherit; font-weight:650; text-decoration:underline; white-space:nowrap; }
[data-theme='dark'] .insecure-http-banner { background:#451a03; color:#fde68a; border-bottom-color:#b45309; }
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
@media (max-width:640px) { .breadcrumbs { display:none; } .topbar-tools { margin-left:auto; } .top-action:not(.mode-button) span { display:none; } }
</style>
