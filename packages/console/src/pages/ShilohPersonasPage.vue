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
import './workbenchPages.css'

const { s, formatCount } = useShilohText()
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
  <div class="page-stack workbench-page">
    <PageHeader
      :title="s.pages.personasTitle"
      :description="s.pages.personasDesc"
    />
    <NTabs :value="tab" class="domain-tabs" type="line" size="small" :tab-style="{ padding: 0 }" @update:value="selectTab">
      <NTabPane name="bindings" :tab="s.pages.personaTabBindings" display-directive="show:lazy">
        <template #tab>
          <button type="button" class="workbench-tab-label" :aria-current="tab === 'bindings' || undefined">{{ s.pages.personaTabBindings }}</button>
        </template>
        <section class="sh-card domain-section" :aria-label="s.pages.personaTabBindings">
          <JarvisSettingsPanel ref="editor" section="personas">
            <template #summary="{ bindings, personas, loaded }">
              <dl class="wb-kpi-grid persona-summary">
                <div class="wb-kpi">
                  <dt class="wb-kpi-label">{{ s.pages.personaGlobalDefault }}</dt>
                  <dd class="wb-kpi-value persona-name">
                    {{
                      loaded ? defaultName(bindings?.defaultPersonaId ?? 'default', personas) : '—'
                    }}
                  </dd>
                </div>
                <div v-for="item in coverage" :key="item.field" class="wb-kpi">
                  <dt class="wb-kpi-label">{{ item.label }}</dt>
                  <dd class="wb-kpi-value">
                    {{ loaded ? formatCount(Object.keys(bindings?.[item.field] ?? {}).length) : '—' }}
                  </dd>
                </div>
              </dl>
            </template>
          </JarvisSettingsPanel>
        </section>
      </NTabPane>
      <NTabPane name="catalog" :tab="s.pages.personaTabCatalog" display-directive="show:lazy">
        <template #tab>
          <button type="button" class="workbench-tab-label" :aria-current="tab === 'catalog' || undefined">{{ s.pages.personaTabCatalog }}</button>
        </template>
        <ConsoleFeaturePage feature="persona" :embedded="true" />
      </NTabPane>
      <NTabPane name="vibe" :tab="s.pages.personaTabVibe" display-directive="show:lazy">
        <template #tab>
          <button type="button" class="workbench-tab-label" :aria-current="tab === 'vibe' || undefined">{{ s.pages.personaTabVibe }}</button>
        </template>
        <ShilohVibeSamplesPanel />
      </NTabPane>
    </NTabs>
  </div>
</template>

<style scoped>
.persona-summary {
  margin: 0;
}
.persona-summary dd {
  margin: 0;
}
.persona-summary :is(.wb-kpi-label, .persona-name) {
  overflow-wrap: anywhere;
}
.persona-summary .wb-kpi {
  background: var(--sh-subtle);
}
</style>
