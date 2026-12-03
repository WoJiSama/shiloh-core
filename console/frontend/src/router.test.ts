import { expect, it } from 'vitest'
import JarvisChatPage from './pages/JarvisChatPage.vue'
import { router } from './router'

it('opens the Shiloh chat page and redirects legacy Jarvis links', async () => {
  await router.push('/shiloh')
  expect(window.location.hash).toBe('#/shiloh')
  expect(router.currentRoute.value.matched[0]?.components?.default).toBe(JarvisChatPage)

  await router.push('/jarvis?session=default')
  expect(window.location.hash).toBe('#/shiloh?session=default')
  expect(router.currentRoute.value).toMatchObject({
    path: '/shiloh',
    redirectedFrom: { path: '/jarvis' }
  })
})
