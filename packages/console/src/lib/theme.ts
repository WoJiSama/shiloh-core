import type { GlobalThemeOverrides } from 'naive-ui'
import type { Theme } from '../shared-ui/preferences'

export function naiveThemeOverrides(theme: Theme): GlobalThemeOverrides {
  return {
    common: {
      fontFamily: 'var(--sh-font)',
      fontFamilyMono: 'var(--sh-font-mono)',
      primaryColor: '#2563eb',
      primaryColorHover: theme === 'dark' ? '#3b82f6' : '#1d4ed8',
      primaryColorPressed: '#1e40af',
      primaryColorSuppl: theme === 'dark' ? '#60a5fa' : '#2563eb',
      successColor: theme === 'dark' ? '#34d399' : '#059669',
      warningColor: theme === 'dark' ? '#fbbf24' : '#d97706',
      errorColor: theme === 'dark' ? '#f87171' : '#dc2626',
      bodyColor: 'var(--sh-bg)',
      cardColor: 'var(--sh-card)',
      modalColor: 'var(--sh-card)',
      popoverColor: 'var(--sh-card)',
      borderColor: 'var(--sh-border)',
      dividerColor: 'var(--sh-border)',
      textColor1: 'var(--sh-text)',
      textColor2: 'var(--sh-text-2)',
      textColor3: 'var(--sh-text-3)',
      borderRadius: 'var(--sh-radius-control)',
    },
  }
}
