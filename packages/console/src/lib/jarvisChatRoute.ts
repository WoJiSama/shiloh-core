import { inject, onMounted, ref, watch } from 'vue'
import { routeLocationKey, routerKey, type LocationQuery } from 'vue-router'
import type { jarvisChatWorkspace } from './jarvisChatState'
import { validChatSessionId } from './jarvisChatStorage'

export function useJarvisChatRoute(path: string, chat: ReturnType<typeof jarvisChatWorkspace>) {
  const route = inject(routeLocationKey, undefined)
  const router = inject(routerKey, undefined)
  function resolveSession(query: LocationQuery | undefined) {
    return validChatSessionId(query?.session) ? query.session : chat.activeSessionId.value
  }
  const selectedSessionId = ref(resolveSession(route?.query))
  function sessionLink(target: string, id = selectedSessionId.value) {
    return { path: target, query: { ...route?.query, session: id } }
  }
  function syncSelection() {
    if (route?.path !== path || chat.signal.aborted) return
    const id = resolveSession(route.query)
    selectedSessionId.value = id
    if (route.query.session !== id) void router?.replace({ ...sessionLink(path, id), hash: route.hash })
  }
  function selectSession(id: string) {
    if (!validChatSessionId(id) || chat.signal.aborted) return
    if (!router || !route) selectedSessionId.value = id
    else if (route.path === path && route.query.session !== id) {
      void router.push({ ...sessionLink(path, id), hash: route.hash })
    }
  }
  watch(() => [route?.path, route?.query.session], syncSelection)
  onMounted(syncSelection)
  return { selectedSessionId, resolveSession, selectSession, sessionLink }
}
