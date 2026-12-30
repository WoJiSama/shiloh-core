<script lang="ts">
let nextIconId = 0
</script>
<script setup lang="ts">
const id = `hespera-desktop-mark-${++nextIconId}`
</script>
<template>
  <svg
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
