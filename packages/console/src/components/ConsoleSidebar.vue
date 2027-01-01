<script setup lang="ts">
import { reactive, watch } from 'vue'
import { ChevronDown, Pin } from 'lucide-vue-next'
import { useRoute, useRouter } from 'vue-router'
import type { NavLink } from '../lib/shellNavigation'
import { useUiPreferences } from '../shared-ui'

const props = defineProps<{
  compact?: boolean
  sections: { label: NavLink['label']; links: NavLink[] }[]
  badges: Record<'approvals' | 'sessions', number>
  pins: { id: string; label: string }[]
}>()
const emit = defineEmits<{ navigate: [] }>()
const { t } = useUiPreferences()
const route = useRoute()
const router = useRouter()
const closed = reactive(new Set<string>())
const openGroups = reactive(new Set(['/tasks']))
function toggle(items: Set<string>, id: string) {
  if (items.has(id)) items.delete(id)
  else items.add(id)
}
function current(link: NavLink) {
  const destination = router.resolve(link.to)
  if (route.path === '/' && destination.path === '/overview') return true
  if (route.path !== destination.path || route.path === '/plugins' && route.query.plugin !== undefined) return false
  if (destination.path === '/tasks' && destination.query.view === undefined && route.query.view === 'all') return true
  return destination.query.view === route.query.view
}
function sectionActive(link: NavLink) {
  return current(link) || link.children?.some(current) || route.path.startsWith(link.to + '/')
}
function count(link: NavLink) {
  return link.badge ? props.badges[link.badge] : 0
}
watch([() => route.path, () => props.sections], () => {
  for (const section of props.sections) {
    for (const link of section.links) {
      if (link.children && (sectionActive(link) || link.children.some((child) => router.resolve(child.to).path === route.path))) {
        openGroups.add(link.to)
        closed.delete(section.label)
      }
    }
  }
}, { immediate: true })
</script>

<template>
  <nav class="shell-navigation" :aria-label="t('shell.menu')" :data-compact="compact || undefined">
    <section v-for="section in sections" :key="section.label">
      <button class="section-toggle" type="button" :aria-expanded="!closed.has(section.label)" :title="t(section.label)"
        @click="toggle(closed, section.label)"><span class="nav-label">{{ t(section.label) }}</span><ChevronDown :size="13" /></button>
      <div v-show="!closed.has(section.label)" class="section-links">
        <div v-for="link in section.links" :key="link.to">
          <div class="nav-parent" :class="{ active: sectionActive(link) }">
            <button v-if="link.children && !compact" type="button" class="shell-link branch-toggle"
              :title="t(link.label)" :aria-label="t(link.label)"
              :aria-expanded="openGroups.has(link.to)" @click="toggle(openGroups, link.to)">
              <component :is="link.icon" :size="17" /><span class="nav-label">{{ t(link.label) }}</span>
              <span v-if="count(link)" class="shell-count" :data-type="link.badge">{{ count(link) }}</span>
              <ChevronDown :size="14" class="branch-chevron" />
            </button>
            <RouterLink v-else :to="link.to" :title="t(link.label)" :aria-label="t(link.label)" class="shell-link" @click="emit('navigate')">
              <component :is="link.icon" :size="17" /><span class="nav-label">{{ t(link.label) }}</span>
              <span v-if="count(link)" class="shell-count" :data-type="link.badge">{{ count(link) }}</span>
            </RouterLink>
          </div>
          <div v-if="link.children && !compact" v-show="openGroups.has(link.to)" class="nav-children">
            <RouterLink v-for="child in link.children" :key="child.to" :to="child.to" class="shell-link"
              :class="{ active: current(child) }" @click="emit('navigate')">
              <span>{{ t(child.label) }}</span><span v-if="count(child)" class="shell-count" :data-type="child.badge">{{ count(child) }}</span>
            </RouterLink>
          </div>
        </div>
        <template v-if="section.label === 'workbench.plugins'">
        <RouterLink v-for="pin in pins" :key="pin.id"
          :to="{ path: '/plugins', query: { plugin: pin.id } }" class="shell-link pin-link"
          :class="{ active: route.path === '/plugins' && route.query.plugin === pin.id }" :title="pin.label" @click="emit('navigate')">
          <Pin :size="16" /><span class="nav-label">{{ pin.label }}</span>
        </RouterLink>
        </template>
      </div>
    </section>
  </nav>
</template>

<style scoped>
.shell-navigation { flex:1; min-height:0; overflow-y:auto; overflow-x:hidden; display:grid; align-content:start; gap:10px; scrollbar-width:thin; }
.shell-navigation section { display:grid; gap:4px; }
.section-toggle { display:flex; align-items:center; justify-content:space-between; color:var(--sh-text-2); border:0; background:none; cursor:pointer; padding:5px 8px; font-size:11px; font-weight:650; letter-spacing:.03em; }
.section-toggle[aria-expanded='false'] svg,.branch-toggle[aria-expanded='false'] .branch-chevron { transform:rotate(-90deg); }
.section-links { display:grid; gap:2px; }
.nav-parent { display:flex; align-items:stretch; border-radius:7px; }
.shell-link { color:var(--sh-text-2); padding:7px 9px; min-height:35px; display:flex; align-items:center; gap:9px; font-size:13px; border-radius:7px; flex:1; min-width:0; }
.branch-toggle { width:100%; border:0; background:none; cursor:pointer; font:inherit; text-align:left; }
.branch-chevron { flex:none; margin-left:auto; transition:transform .15s ease; }
.shell-count + .branch-chevron { margin-left:2px; }
.shell-link > svg { flex:none; }
.shell-link > span:first-of-type { overflow:hidden; text-overflow:ellipsis; min-width:0; }
.shell-link:hover,.branch-toggle:hover { background:var(--sh-subtle); color:var(--sh-text); }
.nav-parent.active,.shell-link.active { color:var(--sh-brand); background:var(--sh-brand-soft); }
.nav-parent.active > .shell-link { color:inherit; }
.nav-children { margin:3px 0 4px 17px; padding-left:6px; border-left:1px solid var(--sh-border); }
.nav-children .shell-link { min-height:29px; padding-block:4px; font-size:12px; }
.shell-count { margin-left:auto; background:var(--sh-err-soft); color:var(--sh-err); border:1px solid color-mix(in srgb, var(--sh-err) 35%, transparent); padding:0 5px; border-radius:8px; min-width:16px; text-align:center; font-weight:650; font-size:10px; }
.shell-count[data-type='sessions'] { background:var(--sh-brand-soft); color:var(--sh-brand); border-color:var(--sh-brand-border); }
[data-compact] .nav-label,[data-compact] .shell-count { display:none; }
[data-compact] .section-toggle,[data-compact] .shell-link { justify-content:center; }
</style>
