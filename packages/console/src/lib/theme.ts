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
      bodyColor: theme === 'dark' ? '#0b0e14' : '#f8fafc',
      cardColor: theme === 'dark' ? '#131822' : '#ffffff',
      modalColor: theme === 'dark' ? '#131822' : '#ffffff',
      popoverColor: theme === 'dark' ? '#131822' : '#ffffff',
      borderColor: theme === 'dark' ? 'rgba(148, 163, 184, 0.14)' : '#e5e7eb',
      dividerColor: theme === 'dark' ? 'rgba(148, 163, 184, 0.14)' : '#e5e7eb',
      textColor1: theme === 'dark' ? '#f1f5f9' : '#0f172a',
      textColor2: theme === 'dark' ? '#cbd5e1' : '#475569',
      textColor3: theme === 'dark' ? '#94a3b8' : '#64748b',
      borderRadius: '8px',
    },
  }
}
