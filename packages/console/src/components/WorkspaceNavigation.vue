<script setup lang="ts">
import { RouterLink } from 'vue-router'
import { workspaceNavigationGroups } from '../lib/navigation'

defineProps<{ label: string; currentPath: string; activeSection: string }>()
</script>

<template>
  <nav class="workspace-navigation" :aria-label="label">
    <div
      v-for="section in workspaceNavigationGroups"
      :key="section.group"
      class="workspace-nav-group"
    >
      <h2 class="workspace-nav-heading">{{ section.label }}</h2>
      <ul class="workspace-nav-list">
        <li v-for="item in section.items" :key="item.path">
          <RouterLink
            :to="item.path"
            class="workspace-nav-link"
            :class="{ active: activeSection === item.path }"
            :aria-current="
              currentPath === item.path
                ? 'page'
                : activeSection === item.path
                  ? 'location'
                  : undefined
            "
          >
            <component :is="item.icon" :size="16" aria-hidden="true" />
            <span>{{ item.label }}</span>
          </RouterLink>
        </li>
      </ul>
    </div>
  </nav>
</template>
