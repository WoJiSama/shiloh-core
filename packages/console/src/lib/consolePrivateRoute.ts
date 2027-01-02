import { nextTick, onScopeDispose } from 'vue'
import type { RouteLocationNormalized, Router } from 'vue-router'
import { clientId } from './clientId'

const fields = ['session', 'sessionId', 'personaId', 'projectId', 'panel']
const scopeKey = 'shiloh-private-route-scope'

function withoutPrivateFields({ path, query, hash }: RouteLocationNormalized) {
  if (!fields.some(key => Object.hasOwn(query, key))) return
  const clean = { ...query }
  for (const key of fields) delete clean[key]
  return { path, query: clean, hash, replace: true, force: true }
}

/** Tag private history entries with a random tab-local marker, never an account ID or a credential. */
export function useConsolePrivateRoute(router: Router | null) {
  const history = router?.options.history
  let scope = ''
  try { scope = sessionStorage.getItem(scopeKey) || '' } catch { /* In-memory only. */ }

  function fromPreviousLogin(route: RouteLocationNormalized) {
    // The history location has already changed on Back/Forward, but not during an ordinary push.
    return history?.location === route.fullPath && !!history.state?.privateScope && history.state.privateScope !== scope
  }
  function mark(route: RouteLocationNormalized) {
    if (!scope || !history || history.location !== route.fullPath || history.state?.privateScope === scope ||
        !fields.some(key => Object.hasOwn(route.query, key))) return
    history.replace(route.fullPath, { ...history.state, privateScope: scope })
  }
  const before = router?.beforeEach(to => fromPreviousLogin(to) ? withoutPrivateFields(to) : undefined)
  const after = router?.afterEach((to, _from, failure) => { if (!failure) mark(to) })
  onScopeDispose(() => { before?.(); after?.() })

  return async function reconcile(signedIn: boolean, clear: boolean, current: () => boolean) {
    if (!router) return
    if (!signedIn || clear || !scope) {
      scope = signedIn ? clientId() : ''
      try {
        if (scope) sessionStorage.setItem(scopeKey, scope)
        else sessionStorage.removeItem(scopeKey)
      } catch { /* Same-tab navigation still uses the in-memory marker. */ }
    }
    // Let the previous shell unmount its draft guards before replacing the address.
    await nextTick()
    await router.isReady()
    if (!current()) return
    const route = router.currentRoute.value
    const clean = (clear || fromPreviousLogin(route)) && withoutPrivateFields(route)
    if (clean) await router.replace(clean)
    else mark(route)
  }
}
