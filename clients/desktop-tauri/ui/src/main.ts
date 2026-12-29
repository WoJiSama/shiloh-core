import { createApp } from 'vue'
import App from './App.vue'
import CaptureRegion from './CaptureRegion.vue'
import Commander from './Commander.vue'
import Pet from './Pet.vue'
import '../../../../packages/console/src/shared-ui/tokens.css'
import './style.css'
import './companion.css'

const view = new URLSearchParams(window.location.search).get('view')
const root = view === 'pet' ? Pet : view === 'commander' ? Commander : view === 'capture' ? CaptureRegion : App
createApp(root).mount('#app')
