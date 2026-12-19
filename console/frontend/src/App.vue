<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue'
import {
  NConfigProvider,
  NDialogProvider,
  NMessageProvider,
  NNotificationProvider,
  NGlobalStyle,
  darkTheme,
  zhCN,
  dateZhCN,
  type GlobalThemeOverrides
} from 'naive-ui'
import { api, authState } from './lib/api'
import AppShell from './components/AppShell.vue'
import AuthPage from './pages/AuthPage.vue'
import PageState from './components/PageState.vue'
import ConfigRestartBanner from './components/ConfigRestartBanner.vue'
import { workspace } from './lib/workspace'
const loading = ref(true),
  error = ref('')
let savedAppearance = 'dark'
try {
  savedAppearance = localStorage.getItem('shiloh-console-theme') === 'light' ? 'light' : 'dark'
} catch {}
const appearance = ref(savedAppearance)
const theme = computed(() => (appearance.value === 'dark' ? darkTheme : null))
const sharedTheme = {
  borderRadius: '8px',
  borderRadiusSmall: '6px',
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
}
const darkOverrides: GlobalThemeOverrides = {
  common: {
    ...sharedTheme,
    primaryColor: '#7c9cf5',
    primaryColorHover: '#9ab3ff',
    primaryColorPressed: '#6785db',
    primaryColorSuppl: '#9ab3ff',
    bodyColor: '#0b0d11',
    cardColor: '#151922',
    modalColor: '#151922',
    popoverColor: '#1b202c',
    inputColor: '#11141b',
    tableColor: '#151922',
    borderColor: 'rgba(255, 255, 255, 0.08)',
    dividerColor: 'rgba(255, 255, 255, 0.08)',
    textColorBase: '#e9ecf2',
    textColor1: '#e9ecf2',
    textColor2: '#c4cbd7',
    textColor3: '#9aa4b4'
  }
}
const lightOverrides: GlobalThemeOverrides = {
  common: {
    ...sharedTheme,
    primaryColor: '#3b66d4',
    primaryColorHover: '#416bd5',
    primaryColorPressed: '#2e53b4',
    primaryColorSuppl: '#416bd5',
    bodyColor: '#f6f7f9',
    cardColor: '#ffffff',
    modalColor: '#ffffff',
    popoverColor: '#ffffff',
    inputColor: '#eef1f6',
    tableColor: '#ffffff',
    borderColor: 'rgba(15, 23, 42, 0.09)',
    dividerColor: 'rgba(15, 23, 42, 0.09)',
    textColorBase: '#171d2a',
    textColor1: '#171d2a',
    textColor2: '#384457',
    textColor3: '#596579'
  },
  Tag: {
    textColorSuccess: '#1d674f',
    textColorWarning: '#805318'
  }
}
const overrides = computed(() => (appearance.value === 'dark' ? darkOverrides : lightOverrides))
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
    error.value = (e as Error).message
  } finally {
    loading.value = false
  }
}
function expired() {
  workspace.reset()
  if (authState.value) authState.value = { ...authState.value, username: null, tokenWorks: false }
}
function toggleTheme() {
  appearance.value = appearance.value === 'dark' ? 'light' : 'dark'
  try {
    localStorage.setItem('shiloh-console-theme', appearance.value)
  } catch {}
  document.documentElement.dataset.theme = appearance.value
}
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
    :locale="zhCN"
    :date-locale="dateZhCN"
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
            :setup="!authState?.hasUser"
            @authenticated="boot"
          /> </NDialogProvider></NNotificationProvider></NMessageProvider
  ></NConfigProvider>
</template>
