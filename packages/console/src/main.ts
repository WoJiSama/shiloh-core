import { createApp } from 'vue'
import App from './App.vue'
import { router } from './router'
import './style.css'
import './shared-ui/tokens.css'
import { useUiPreferences } from './shared-ui'
useUiPreferences()
createApp(App).use(router).mount('#app')
