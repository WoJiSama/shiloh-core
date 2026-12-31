<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onBeforeUnmount, ref } from 'vue'
import { NConfigProvider, NDialogProvider, NMessageProvider, NNotificationProvider, NGlobalStyle, darkTheme, zhCN, enUS, dateZhCN, dateEnUS } from 'naive-ui'
import { useUiPreferences } from './shared-ui'
import { naiveThemeOverrides } from './lib/theme'
import { announceSessionChange,sessionChangeKey } from './lib/consoleSession'
import { api, ApiError, authState, clearToken, resetSession, type AuthState } from './lib/api'
import AuthPage from './pages/AuthPage.vue'
import PageState from './components/PageState.vue'
import ConfigRestartBanner from './components/ConfigRestartBanner.vue'
import ConfirmDialogHost from './components/ConfirmDialogHost.vue'
import { workspace } from './lib/workspace'
const AppShell = defineAsyncComponent(() => import('./components/AppShell.vue'))
const loading = ref(true),
  error = ref(''),
  tokenSessionDenied = ref(false)
const {locale,theme:appearance,setTheme,t} = useUiPreferences()
const theme = computed(() => appearance.value === 'dark' ? darkTheme : null)
const overrides = computed(() => naiveThemeOverrides(appearance.value))
const canEnterShell = computed(() =>
  Boolean(authState.value?.username) ||
  Boolean(authState.value?.tokenWorks && authState.value?.hasUser && !tokenSessionDenied.value)
)
let generation=0
async function boot() {
  const attempt=++generation
  loading.value = true
  error.value = ''
  tokenSessionDenied.value = false
  try {
    const state=await api<AuthState>('/api/auth/state')
    if (generation!==attempt) return
    resetSession(state.identity)
    authState.value=state
    if (canEnterShell.value) {
      try {
        await workspace.load()
        if (workspace.mode.value === 'legacy') await api('/api/config-state').catch(() => {})
      } catch (e) {
        if (!authState.value?.username && authState.value?.tokenWorks && e instanceof ApiError && e.status === 403) {
          tokenSessionDenied.value = true
          clearToken()
          authState.value = { ...authState.value, tokenWorks: false, via: undefined }
          return
        }
        throw e
      }
    }
  } catch (e) {
    if (generation===attempt) error.value = t('public.unavailable')
  } finally {
    if (generation===attempt) loading.value = false
  }
}
function expired() {
  generation++
  loading.value=false
  resetSession()
  workspace.reset()
  if (authState.value) authState.value = { ...authState.value, username: null, tokenWorks: false, identity:undefined }
}
function changed() {
  announceSessionChange()
  void boot()
}
function loggedOut() {
  expired()
  announceSessionChange()
}
function onStorage(event:StorageEvent) {
  if (event.key!==sessionChangeKey) return
  expired()
  void boot()
}
async function checkIdentity() {
  if (loading.value || !authState.value?.identity) return
  const previous=authState.value.identity.sessionEpoch
  const state=await api<AuthState>('/api/auth/state').catch(()=>undefined)
  if (state && previous===authState.value?.identity?.sessionEpoch && previous!==state.identity?.sessionEpoch) {
    expired()
    void boot()
  }
}
function toggleTheme() { setTheme(appearance.value === 'dark' ? 'light' : 'dark') }
onMounted(() => {
  document.documentElement.dataset.theme = appearance.value
  boot()
  window.addEventListener('storage',onStorage)
  window.addEventListener('focus',checkIdentity)
  window.addEventListener('console:unauthorized', expired)
})
onBeforeUnmount(() => {
  window.removeEventListener('storage',onStorage)
  window.removeEventListener('focus',checkIdentity)
  window.removeEventListener('console:unauthorized', expired)
})
</script>
<template>
  <NConfigProvider
    :theme="theme"
    :theme-overrides="overrides"
    :locale="locale === 'zh-CN' ? zhCN : enUS"
    :date-locale="locale === 'zh-CN' ? dateZhCN : dateEnUS"
    ><NGlobalStyle /><NMessageProvider
      ><NNotificationProvider
        ><NDialogProvider>
          <ConfigRestartBanner v-if="loading || error || workspace.mode.value !== 'standalone'" />
          <div v-if="loading || error" class="boot-state">
            <PageState :loading="loading" :error="error" @retry="boot" />
          </div>
          <AppShell
            v-else-if="canEnterShell"
            :appearance="appearance"
            @theme="toggleTheme"
            :key="authState?.identity?.sessionEpoch"
            @logout="loggedOut"
          />
          <AuthPage
            v-else
            :setup-ticket-required="authState?.setupTicketRequired === true"
            :setup="!authState?.hasUser"
            @authenticated="changed"
            @registered="changed"
          />
          <ConfirmDialogHost />
        </NDialogProvider></NNotificationProvider></NMessageProvider
  ></NConfigProvider>
</template>
