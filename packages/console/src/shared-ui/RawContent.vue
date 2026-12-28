<script setup lang="ts">
defineProps<{ text: string }>()
</script>

<template>
  <pre class="sh-raw-content" data-shiloh-raw-content>{{ text }}</pre>
</template>

<style scoped>
.sh-raw-content {
  font-family: var(--sh-font-mono);
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
