<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter, RouterView } from 'vue-router'
import { NButton, NInput, NModal, NDrawer, NDrawerContent, NAlert, useMessage } from 'naive-ui'
import {
  House, PanelsTopLeft, ListTodo, Radio, Monitor, Boxes, Puzzle, Settings, Languages, MessagesSquare,
  Search,
  Menu,
  Moon,
  Sun,
  LogOut,
  KeyRound,
  ChevronRight,
  ArrowUpRight,
  X
} from 'lucide-vue-next'
import { api, authState, clearToken } from '../lib/api'
import { useOpsResource } from '../lib/operations'
import {
  identities,
  refreshIdentities,
  clearIdentities,
  botLabel,
  groupLabel
} from '../lib/identities'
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
const build = __CONSOLE_BUILD__
const emit = defineEmits<{ theme: []; logout: [] }>()
const route = useRoute(),
  router = useRouter(),
  message = useMessage()
installUnsavedDialog()

const menuOpen = ref(false),
  menuReady = ref(false),
  searchOpen = ref(false),
  query = ref(''),
  searchInput = ref<InstanceType<typeof NInput> | null>(null)
const accounts = ref<any[]>([]),
  passwordOpen = ref(false),
  passwordBusy = ref(false),
  oldPassword = ref(''),
  newPassword = ref(''),
  passwordError = ref('')
const icons = {overview: House, workspace: PanelsTopLeft, tasks: ListTodo, sessions: Radio, devices: Monitor, models: Boxes, plugins: Puzzle, settings: Settings}
const domains = computed(() => (Object.keys(icons) as (keyof typeof icons)[]).map(id => ({
  path: '/' + id, label: t(`nav.${id}`), icon: icons[id], hint: 'Shiloh'
})))
const extras = computed(() => ([
  ['/shiloh','chatTools'], ['/personas','profiles'], ['/manage/tasks','automation'], ['/manage/devices','access'],
  ['/manage/models','integration'], ['/manage/plugins','extension'], ['/memory','history'], ['/channels','connections'],
  ['/manage/overview','storage']
] as const).map(([path,key])=>({path, label:t(`shell.${key}`), icon: ArrowUpRight, hint:t('shell.more')})))
const active = computed(() => [...domains.value,...extras.value,...(compatible ? pages : [])].find(item =>
  item.path === (route.path === '/' && !compatible ? '/overview' : route.path)))
const shortcuts = computed(() => compatible ? [...domains.value,...pages.map(page=>({...page,hint:page.group}))] : [...domains.value,...extras.value])
const results = computed(() => {
  const choices = [
    ...shortcuts.value,
    ...accounts.value
      .filter((item) => item.account)
      .map((item) => ({
        path: `/bot/${item.account}`,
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
    document.title = `${active.value?.label || 'Shiloh'} · Shiloh`
  },
  { immediate: true }
)
onMounted(() => window.addEventListener('keydown', keydown))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', keydown)
  clearIdentities()
})
</script>
<template>
  <div class="console-shell sh-console">
    <aside class="desktop-sidebar">
      <RouterLink to="/" class="brand"><span class="brand-mark"><Boxes :size="23"/></span>Shiloh</RouterLink>
      <nav class="navigation" :aria-label="t('shell.menu')">
        <RouterLink v-for="item in domains" :key="item.path" :to="item.path" class="nav-item" :class="{active:active?.path===item.path}">
          <component :is="item.icon" :size="18"/>{{ item.label }}
        </RouterLink>
      </nav>
      <div class="sidebar-user">
        <span class="avatar">{{(authState?.username || 'S').slice(0,1).toUpperCase()}}</span>
        <div><strong>{{authState?.username || t('shell.token')}}</strong><small>{{t('shell.owner')}}</small></div>
        <NButton quaternary circle :aria-label="t('shell.logout')" @click="logout"><LogOut :size="17"/></NButton>
      </div>
      <small class="build-info">Shiloh · {{build.revision}}</small>
    </aside>
    <div class="workspace">
      <header class="workspace-topbar">
        <NButton quaternary circle class="mobile-menu-button" :aria-label="t('shell.menu')" @click="menuOpen=true"><Menu :size="20"/></NButton>
        <div class="breadcrumbs"><span>Shiloh</span><ChevronRight :size="14"/><strong>{{active?.label}}</strong></div>
        <div class="topbar-tools">
          <button class="search-trigger" :aria-label="t('shell.search')" @click="search"><Search :size="16"/><span>{{t('shell.search')}}</span><kbd>⌘ K</kbd></button>
          <button class="language" data-language :aria-label="t('shell.language')" @click="setLocale(locale==='en-US'?'zh-CN':'en-US')"><Languages :size="16"/>{{locale==='zh-CN'?'EN':'中文'}}</button>
          <NButton data-theme-toggle quaternary circle :aria-label="t('shell.theme')" @click="emit('theme')"><Sun v-if="appearance==='dark'" :size="18"/><Moon v-else :size="18"/></NButton>
          <NButton v-if="authState?.username" quaternary circle :aria-label="t('shell.changePassword')" @click="passwordOpen=true"><KeyRound :size="17"/></NButton>
        </div>
      </header>
      <ConfigRestartBanner v-if="!compatible" />
      <main class="workspace-content" id="main-content" :data-domain="active?.path">
        <RouterView v-slot="{ Component, route: current }"><component :is="Component" :key="current.path"/></RouterView>
      </main>
    </div>
    <NDrawer v-model:show="menuOpen" placement="left" :width="260" @after-enter="menuReady = menuOpen" @after-leave="menuReady = false">
      <NDrawerContent title="Shiloh" closable>
        <nav class="navigation" :class="{ 'drawer-navigation-entering': !menuReady }" :aria-label="t('shell.menu')">
          <RouterLink v-for="item in shortcuts" :key="item.path" :to="item.path" class="nav-item" @click="menuOpen=false">
            <component :is="item.icon" :size="18"/>{{item.label}}
          </RouterLink>
        </nav>
        <NButton @click="logout">{{t('shell.logout')}}</NButton>
      </NDrawerContent>
    </NDrawer>
    <NModal
      v-model:show="searchOpen"
      preset="card"
      :title="t('shell.search')"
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
        <button v-for="result in results" :key="result.path" @click="choose(result.path)">
          <component :is="result.icon" :size="17" /><span
            >{{ result.label }}<small>{{ result.hint }}</small></span
          ><ArrowUpRight :size="15" />
        </button>
        <p v-if="!results.length" class="muted">{{t('common.noResults')}}</p>
      </div></NModal
    >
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
.sh-console { --sidebar-w: 222px; background: var(--sh-bg); color:var(--sh-text); }
.desktop-sidebar,.workspace-topbar { background:var(--sh-sidebar); }
.language { display:inline-flex;gap:5px;align-items:center;background:transparent;border:none;color:var(--sh-text-2);font-weight:600;cursor:pointer;white-space:nowrap; }
.sh-console .brand-mark { background:var(--sh-brand);color:white }
.sh-console .nav-item {gap:12px; min-height:43px;margin-bottom:4px;color:var(--sh-text-2)}
.sh-console .nav-item.active {background:var(--sh-brand-soft);color:var(--sh-brand);font-weight:600}
.workspace-content {min-width:0}
.drawer-navigation-entering { visibility: hidden; }
@media (max-width:540px){ .language svg,.breadcrumbs{display:none} .topbar-tools {gap:3px; margin-left:auto} }
</style>
