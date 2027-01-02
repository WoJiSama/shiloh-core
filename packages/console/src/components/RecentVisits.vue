<script setup lang="ts">
import { X } from 'lucide-vue-next'
import { useUiPreferences } from '../shared-ui'
import { recentVisitDestination, type RecentVisit } from './recentVisits'

defineProps<{ visits: readonly RecentVisit[]; current: RecentVisit | undefined }>()
const emit = defineEmits<{ close: [visit: RecentVisit] }>()
const { locale, t } = useUiPreferences()
const label = (visit: RecentVisit) => t(recentVisitDestination(visit).label)
const closeLabel = (visit: RecentVisit) => locale.value === 'en-US'
  ? `Remove ${label(visit)} from recent visits` : `从最近访问中移除${label(visit)}`
</script>

<template>
  <nav v-if="visits.length" class="recent-visits" data-testid="recent-visits"
    :aria-label="locale === 'en-US' ? 'Recent visits' : '最近访问'">
    <ul>
      <li v-for="visit in visits" :key="visit" :class="{ 'is-current': current === visit }">
        <RouterLink :to="recentVisitDestination(visit)" custom v-slot="{ href, navigate }">
          <a :href="href" :aria-current="current === visit ? 'page' : undefined" :title="label(visit)" @click="navigate">{{ label(visit) }}</a>
        </RouterLink>
        <button type="button" class="recent-visit-close" :aria-label="closeLabel(visit)" @click="emit('close', visit)">
          <X :size="12" aria-hidden="true" />
        </button>
      </li>
    </ul>
  </nav>
</template>

<style scoped>
.recent-visits { flex: 1 1 0; min-width: 0; max-width: 52rem; overflow-x: auto; scrollbar-width: none; }
ul { display: flex; align-items: center; gap: 4px; padding: 3px; margin: 0; list-style-type: none; }
li {
  display: flex;
  align-items: center;
  flex: 0 0 max-content;
  max-width: 9.5rem;
  color: var(--sh-text-2);
  border: 1px solid var(--sh-border);
  border-radius: var(--sh-radius-sm);
  background: var(--sh-card);
}
li:hover { background: var(--sh-subtle); }
li.is-current { color: var(--sh-brand); border-color: var(--sh-brand-border); background: var(--sh-brand-soft); }
a { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 3px 4px 3px 8px; color: inherit; font-size: 11.5px; }
.recent-visit-close {
  flex: none;
  display: grid;
  place-items: center;
  width: 21px;
  height: 23px;
  padding: 0;
  color: inherit;
  border: 0;
  border-radius: var(--sh-radius-sm);
  background: transparent;
}
.recent-visit-close:hover { background: var(--sh-hover); }
.recent-visits :is(a, button):focus-visible { outline: 2px solid var(--sh-brand); outline-offset: -2px; }
@media (max-width: 768px) { .recent-visits { display: none; } }
</style>
