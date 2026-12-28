<script setup lang="ts">
import { computed } from 'vue'
import { formatNumber } from './format'
import { useUiPreferences } from './preferences'

const props = withDefaults(defineProps<{
  value: number | null
  label: string
  size?: number
  tone?: 'brand' | 'ok' | 'warn' | 'err' | 'purple'
}>(), { size: 56, tone: 'brand' })

const { locale, t } = useUiPreferences()
const value = computed(() => props.value !== null && Number.isFinite(props.value)
  ? Math.min(100, Math.max(0, props.value))
  : null)
const percent = computed(() => value.value === null ? '—' : formatNumber(locale.value, value.value / 100, {
  style: 'percent',
  maximumFractionDigits: 0,
}))
</script>

<template>
  <svg
    :width="size" :height="size" viewBox="0 0 64 64" role="img"
    :aria-label="`${label}: ${value === null ? t('common.unknown') : percent}`"
    :style="{ '--ring-color': `var(--sh-${tone})` }"
  >
    <circle
      cx="32" cy="32" r="27" pathLength="100" fill="none" stroke-width="4"
      stroke="var(--sh-ring-track)" :stroke-dasharray="value === null ? '4 3' : undefined"
    />
    <circle
      v-if="value !== null && value > 0"
      cx="32" cy="32" r="27" pathLength="100" fill="none" stroke-width="4"
      stroke="var(--ring-color)" stroke-linecap="round" transform="rotate(-90 32 32)"
      :stroke-dasharray="value === 100 ? undefined : `${value} 100`"
    />
    <text x="32" y="32" dominant-baseline="central" text-anchor="middle" aria-hidden="true">{{ percent }}</text>
  </svg>
</template>

<style scoped>
svg { flex-shrink: 0; vertical-align: middle; }
text {
  fill: var(--sh-text);
  font: 650 15px var(--sh-font);
  font-variant-numeric: tabular-nums;
}
</style>
