<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onBeforeUnmount, ref } from 'vue'
import { NConfigProvider, NDialogProvider, NMessageProvider, NNotificationProvider, NGlobalStyle, darkTheme, zhCN, enUS, dateZhCN, dateEnUS } from 'naive-ui'
import { useUiPreferences } from './shared-ui'
import { naiveThemeOverrides } from './lib/theme'
import { consoleQueries } from './lib/consoleQueries'
import { api, authState } from './lib/api'
import AuthPage from './pages/AuthPage.vue'
import PageState from './components/PageState.vue'
import ConfigRestartBanner from './components/ConfigRestartBanner.vue'
import { workspace } from './lib/workspace'
const AppShell = defineAsyncComponent(() => import('./components/AppShell.vue'))
const loading = ref(true),
  error = ref('')
const {locale,theme:appearance,setTheme,t} = useUiPreferences()
const theme = computed(() => appearance.value === 'dark' ? darkTheme : null)
const overrides = computed(() => naiveThemeOverrides(appearance.value))
async function boot() {
  loading.value = true
  error.value = ''
  try {
    authState.value = await api('/api/auth/state')
    if (authState.value?.username || authState.value?.tokenWorks) {
      await workspace.load()
      if (workspace.mode.value === 'legacy') await api('/api/config-state').catch(() => {})
    }
  } catch (e) {
    error.value = t('public.unavailable')
  } finally {
    loading.value = false
  }
}
function expired() {
  consoleQueries.clear()
  workspace.reset()
  if (authState.value) authState.value = { ...authState.value, username: null, tokenWorks: false }
}
function toggleTheme() { setTheme(appearance.value === 'dark' ? 'light' : 'dark') }
onMounted(() => {
  document.documentElement.dataset.theme = appearance.value
  boot()
  window.addEventListener('console:unauthorized', expired)
})
onBeforeUnmount(() => window.removeEventListener('console:unauthorized', expired))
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
            v-else-if="authState?.username || authState?.tokenWorks"
            :appearance="appearance"
            @theme="toggleTheme"
            @logout="expired"
          />
          <AuthPage
            v-else
            :setup-ticket-required="authState?.setupTicketRequired === true"
            :setup="!authState?.hasUser"
            @authenticated="boot"
          /> </NDialogProvider></NNotificationProvider></NMessageProvider
  ></NConfigProvider>
</template>
