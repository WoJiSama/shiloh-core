<script setup lang="ts">
import { computed, defineAsyncComponent, inject, onMounted, onBeforeUnmount, ref } from 'vue'
import { routerKey } from 'vue-router'
import { NConfigProvider, NDialogProvider, NMessageProvider, NNotificationProvider, NGlobalStyle, darkTheme, zhCN, enUS, dateZhCN, dateEnUS } from 'naive-ui'
import { useUiPreferences } from './shared-ui'
import { naiveThemeOverrides } from './lib/theme'
import { announceSessionChange,sessionChangeKey } from './lib/consoleSession'
import { recheckConsoleSession } from './lib/transportFetch'
import { useConsolePrivateRoute } from './lib/consolePrivateRoute'
import { clearJarvisChatUser, jarvisChatUserKey, reconcileJarvisChatUser } from './lib/jarvisChatStorage'
import { api, ApiError, authState, clearToken, resetSession, type AuthState } from './lib/api'
import AuthPage from './pages/AuthPage.vue'
import PageState from './components/PageState.vue'
import ConfigRestartBanner from './components/ConfigRestartBanner.vue'
import ConfirmDialogHost from './components/ConfirmDialogHost.vue'
import { workspace } from './lib/workspace'
const AppShell = defineAsyncComponent(() => import('./components/AppShell.vue'))
const reconcileRoute = useConsolePrivateRoute(inject(routerKey, null))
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
async function boot(verified?: AuthState, previous = authState.value) {
  const attempt=++generation
  loading.value = true
  error.value = ''
  tokenSessionDenied.value = false
  try {
    const state=verified ?? await api<AuthState>('/api/auth/state', { cache: 'no-store' })
    if (generation!==attempt) return
    if (typeof state.hasUser !== 'boolean' || typeof state.tokenWorks !== 'boolean' ||
        (state.username !== null && !state.username)) throw new Error('Invalid console state')
    const changedUser = !!jarvisChatUserKey(previous) && jarvisChatUserKey(previous) !== jarvisChatUserKey(state)
    if (changedUser) clearJarvisChatUser(previous)
    const clearRoute = reconcileJarvisChatUser(state) || changedUser || !state.username
    resetSession(state.identity, changedUser)
    workspace.reset()
    authState.value=state
    await reconcileRoute(!!state.username, clearRoute, () => attempt === generation)
    if (generation!==attempt) return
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
  const attempt = ++generation
  loading.value=false
  error.value=''
  clearJarvisChatUser(authState.value)
  resetSession(undefined, true)
  workspace.reset()
  if (authState.value) authState.value = { hasUser: authState.value.hasUser, username: null, tokenWorks: false }
  void reconcileRoute(false, true, () => attempt === generation)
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
  const previous = authState.value
  resetSession(undefined, true)
  workspace.reset()
  // Drop live drafts and streams even if the other tab's new identity cannot be read yet.
  authState.value = null
  void boot(undefined, previous)
}
function checkIdentity() {
  if (loading.value || !authState.value?.identity) return
  void recheckConsoleSession()
}
function sessionUpdated(event: Event) {
  void boot((event as CustomEvent<AuthState>).detail)
}
function toggleTheme() { setTheme(appearance.value === 'dark' ? 'light' : 'dark') }
onMounted(() => {
  document.documentElement.dataset.theme = appearance.value
  boot()
  window.addEventListener('storage',onStorage)
  window.addEventListener('focus',checkIdentity)
  window.addEventListener('online',checkIdentity)
  window.addEventListener('console:session-updated', sessionUpdated)
  window.addEventListener('console:unauthorized', expired)
})
onBeforeUnmount(() => {
  generation++
  window.removeEventListener('storage',onStorage)
  window.removeEventListener('focus',checkIdentity)
  window.removeEventListener('online',checkIdentity)
  window.removeEventListener('console:session-updated', sessionUpdated)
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
            <PageState :loading="loading" :error="error" @retry="boot()" />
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
