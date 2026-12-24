<script setup lang="ts">
import { ref } from 'vue'
import { NAlert, NButton, NEmpty, NSpin, NTag } from 'naive-ui'
import { fetchJarvisJournal, generateJarvisJournal } from '../lib/jarvisPhase9Api'
import { errorText, useOpsResource } from '../lib/operations'

const limit = 30
const { data, loading, error, refresh } = useOpsResource((signal) =>
  fetchJarvisJournal(limit, { signal })
)
const generating = ref(false)
const generationError = ref('')
const notice = ref('')

async function generate() {
  if (generating.value || loading.value) return
  generating.value = true
  generationError.value = notice.value = ''
  try {
    const { entry } = await generateJarvisJournal()
    if (entry) {
      const earlier = data.value?.entries.filter((item) => item.dayKey !== entry.dayKey) ?? []
      data.value = { entries: [entry, ...earlier].slice(0, limit) }
    } else {
      notice.value = '今天还没有可用于生成日记的记录。'
    }
  } catch (cause) {
    generationError.value = errorText(cause)
  } finally {
    generating.value = false
  }
}
</script>

<template>
  <section class="panel journal-panel" aria-label="晚间日记">
    <header class="panel-heading">
      <h2>晚间日记</h2>
      <NButton
        size="small"
        type="primary"
        :loading="generating"
        :disabled="loading"
        @click="generate"
      >
        立即生成今日日记
      </NButton>
    </header>
    <NAlert v-if="error" type="error">
      {{ error }}
      <NButton size="tiny" text :disabled="loading || generating" @click="refresh">重试</NButton>
    </NAlert>
    <NAlert v-if="generationError" type="error">{{ generationError }}</NAlert>
    <NAlert v-if="notice" type="info">{{ notice }}</NAlert>
    <NSpin v-if="loading && !data" size="small" aria-label="正在加载日记" />
    <NEmpty v-else-if="!error && !data?.entries.length" description="暂无晚间日记" />
    <article v-for="entry in data?.entries" :key="entry.id" class="journal-entry">
      <header>
        <time :datetime="entry.dayKey" class="tabular">{{ entry.dayKey }}</time>
        <NTag v-if="entry.mood" size="small" :bordered="false" type="info">{{ entry.mood }}</NTag>
      </header>
      <p>{{ entry.entryText }}</p>
    </article>
  </section>
</template>

<style scoped>
.journal-panel {
  display: grid;
  gap: var(--sp-4);
}
.journal-entry {
  padding: var(--sp-4);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  overflow-wrap: anywhere;
}
.journal-entry header {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  font-weight: 600;
}
.journal-entry p {
  margin: var(--sp-2) 0 0;
  line-height: 1.75;
  white-space: pre-wrap;
}
</style>
