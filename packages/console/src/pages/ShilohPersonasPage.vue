<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NTabPane, NTabs } from 'naive-ui'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import PageHeader from '../components/PageHeader.vue'
import ShilohVibeSamplesPanel from '../components/ShilohVibeSamplesPanel.vue'
import type { JarvisPersonaOption } from '../lib/preferencesApi'
import { useShilohText } from '../lib/shilohI18n'
import ConsoleFeaturePage from './ConsoleFeaturePage.vue'

const { s } = useShilohText()
const route = useRoute()
const router = useRouter()
const tabs = ['bindings', 'catalog', 'vibe'] as const
const tab = computed(() => tabs.find((item) => item === route.query.tab) ?? 'bindings')
function selectTab(tab: string | number) {
  void router.replace({ query: { ...route.query, tab }, hash: route.hash })
}
const editor = ref<InstanceType<typeof JarvisSettingsPanel>>()
const coverage = computed(() => [
  { field: 'devicePersonas', label: s.value.pages.personaDeviceCoverage },
  { field: 'groupPersonas', label: s.value.pages.personaGroupCoverage },
  { field: 'sessionPersonas', label: s.value.pages.personaSessionCoverage }
] as const)

watch(tab, (value) => {
  if (value === 'bindings') void editor.value?.refreshPersonas()
})

function defaultName(id: string, personas: readonly JarvisPersonaOption[]) {
  return personas.find((persona) => persona.id === id)?.name ?? id
}
</script>

<template>
  <div class="page-stack">
    <PageHeader
      :title="s.pages.personasTitle"
      :description="s.pages.personasDesc"
    />
    <NTabs :value="tab" class="domain-tabs" type="line" @update:value="selectTab">
      <NTabPane name="bindings" :tab="s.pages.personaTabBindings" display-directive="show:lazy">
        <section class="panel" :aria-label="s.pages.personaTabBindings">
          <JarvisSettingsPanel ref="editor" section="personas">
            <template #summary="{ bindings, personas, loaded }">
              <dl class="persona-summary">
                <div>
                  <dt>{{ s.pages.personaGlobalDefault }}</dt>
                  <dd>
                    {{
                      loaded ? defaultName(bindings?.defaultPersonaId ?? 'default', personas) : '—'
                    }}
                  </dd>
                </div>
                <div v-for="item in coverage" :key="item.field">
                  <dt>{{ item.label }}</dt>
                  <dd class="tabular">
                    {{ loaded ? Object.keys(bindings?.[item.field] ?? {}).length : '—' }}
                  </dd>
                </div>
              </dl>
            </template>
          </JarvisSettingsPanel>
        </section>
      </NTabPane>
      <NTabPane name="catalog" :tab="s.pages.personaTabCatalog" display-directive="show:lazy">
        <ConsoleFeaturePage feature="persona" :embedded="true" />
      </NTabPane>
      <NTabPane name="vibe" :tab="s.pages.personaTabVibe" display-directive="show:lazy">
        <ShilohVibeSamplesPanel />
      </NTabPane>
    </NTabs>
  </div>
</template>

<style scoped>
.persona-summary {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  margin: 0;
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-surface);
}
.persona-summary > div {
  min-width: 0;
  padding: var(--sp-3) var(--sp-4);
  border-inline-start: 1px solid var(--c-border);
}
.persona-summary > div:first-child {
  border-inline-start: 0;
}
.persona-summary dt {
  color: var(--c-muted);
  font-size: 12px;
}
.persona-summary dd {
  margin: var(--sp-1) 0 0;
  font-size: 18px;
  font-weight: 650;
  overflow-wrap: anywhere;
}
@media (max-width: 768px) {
  .persona-summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .persona-summary > div:nth-child(odd) {
    border-inline-start: 0;
  }
  .persona-summary > div:nth-child(n + 3) {
    border-top: 1px solid var(--c-border);
  }
}
</style>
