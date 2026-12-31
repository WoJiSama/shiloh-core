<script lang="ts">
let nextIconId = 0
</script>
<script setup lang="ts">
withDefaults(defineProps<{ variant?: 'color' | 'mono' }>(), { variant: 'color' })
const id = `hespera-desktop-mark-${++nextIconId}`
</script>
<template>
  <svg
    v-if="variant === 'mono'"
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 64 64"
    fill="none"
    aria-hidden="true"
    class="hespera-mark-svg hespera-mark-mono"
  >
    <defs>
      <mask :id="`${id}-star-mask`" maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">
        <rect width="64" height="64" fill="#FFFFFF" />
        <g transform="rotate(-26 32 32)">
          <path d="M 58 32 A 26 10 0 0 1 6 32" stroke="#000000" stroke-width="7.4" fill="none" />
        </g>
      </mask>
      <mask :id="`${id}-back-mask`" maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">
        <rect width="64" height="64" fill="#FFFFFF" />
        <path
          d="M 32 8 C 32 24.5, 36.8 32, 50.5 32 C 36.8 32, 32 39.5, 32 56 C 32 39.5, 27.2 32, 13.5 32 C 27.2 32, 32 24.5, 32 8 Z"
          fill="#000000"
          stroke="#000000"
          stroke-width="4.2"
          stroke-linejoin="round"
        />
      </mask>
    </defs>
    <g :mask="`url(#${id}-back-mask)`">
      <g transform="rotate(-26 32 32)">
        <path d="M 6 32 A 26 10 0 0 1 58 32" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" />
      </g>
    </g>
    <path
      d="M 32 9 C 32 25, 36.5 32, 50 32 C 36.5 32, 32 39, 32 55 C 32 39, 27.5 32, 14 32 C 27.5 32, 32 25, 32 9 Z"
      fill="currentColor"
      :mask="`url(#${id}-star-mask)`"
    />
    <g transform="rotate(-26 32 32)">
      <path d="M 58 32 A 26 10 0 0 1 6 32" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" />
      <circle cx="54.8" cy="36.8" r="4.3" fill="currentColor" />
    </g>
  </svg>
  <svg
    v-else
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 64 64"
    fill="none"
    aria-hidden="true"
    class="hespera-mark-svg"
  >
    <defs>
      <radialGradient :id="`${id}-bg`" cx="32%" cy="24%" r="88%">
        <stop offset="0%" stop-color="#1E3368" />
        <stop offset="55%" stop-color="#0B1328" />
        <stop offset="100%" stop-color="#050914" />
      </radialGradient>
      <linearGradient :id="`${id}-star`" x1="20" y1="12" x2="46" y2="52" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#FFFFFF" />
        <stop offset="48%" stop-color="#FDF4DC" />
        <stop offset="100%" stop-color="#F2BD62" />
      </linearGradient>
      <linearGradient :id="`${id}-orbit`" x1="32" y1="22" x2="32" y2="42" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#87A4DB" stop-opacity="0.42" />
        <stop offset="58%" stop-color="#DCE8FF" stop-opacity="0.92" />
        <stop offset="100%" stop-color="#F8D282" stop-opacity="1" />
      </linearGradient>
      <clipPath :id="`${id}-back`"><rect x="0" y="0" width="64" height="32" /></clipPath>
      <clipPath :id="`${id}-front`"><rect x="0" y="32" width="64" height="32" /></clipPath>
    </defs>
    <rect width="64" height="64" rx="14" :fill="`url(#${id}-bg)`" />
    <g transform="rotate(-26 32 32)">
      <ellipse
        cx="32"
        cy="32"
        rx="24.5"
        ry="9.5"
        :stroke="`url(#${id}-orbit)`"
        stroke-width="2.6"
        :clip-path="`url(#${id}-back)`"
      />
    </g>
    <path
      d="M 32 10 C 32 25.5, 36.5 32, 50 32 C 36.5 32, 32 38.5, 32 54 C 32 38.5, 27.5 32, 14 32 C 27.5 32, 32 25.5, 32 10 Z"
      :fill="`url(#${id}-star)`"
    />
    <g transform="rotate(-26 32 32)">
      <ellipse
        cx="32"
        cy="32"
        rx="24.5"
        ry="9.5"
        :stroke="`url(#${id}-orbit)`"
        stroke-width="2.6"
        :clip-path="`url(#${id}-front)`"
      />
      <circle cx="53.6" cy="36.6" r="3.4" fill="#FAD48B" />
      <circle cx="9.8" cy="35.8" r="2.3" fill="#D2E4FF" />
    </g>
  </svg>
</template>
<style scoped>
.hespera-mark-svg {
  display: block;
  width: 100%;
  height: 100%;
}
</style>
