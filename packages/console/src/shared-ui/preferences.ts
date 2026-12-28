import { readonly, ref } from 'vue'
import { translate, type Locale, type MessageArguments, type MessageKey } from './i18n'

export type Theme = 'light' | 'dark'

function loadPreference(key: string): string | null {
  try {
    return globalThis.localStorage.getItem(key)
  } catch {
    return null
  }
}

function savePreference(key: string, value: string): void {
  try {
    globalThis.localStorage.setItem(key, value)
  } catch {
    // Preferences still apply for the current visit when storage is unavailable.
  }
}

const localeKey = 'shiloh-ui-locale'
const themeKey = 'shiloh-ui-theme'
const locale = ref<Locale>(loadPreference(localeKey) === 'en-US' ? 'en-US' : 'zh-CN')
const theme = ref<Theme>((loadPreference(themeKey) ?? loadPreference('shiloh-console-theme')) === 'dark' ? 'dark' : 'light')

function syncDocument() {
  const root = globalThis.document?.documentElement
  if (root) {
    root.lang = locale.value
    root.dataset.theme = theme.value
  }
}

const preferences = {
  locale: readonly(locale),
  theme: readonly(theme),
  setLocale(value: Locale) {
    locale.value = value
    savePreference(localeKey, value)
    syncDocument()
  },
  setTheme(value: Theme) {
    theme.value = value
    savePreference(themeKey, value)
    syncDocument()
  },
  t<Key extends MessageKey>(key: Key, ...args: MessageArguments<Key>) {
    return translate(locale.value, key, ...args)
  },
}

export function useUiPreferences() {
  syncDocument()
  return preferences
}
