import { defineConfig } from 'vite'
import { checkDesktopBundle } from '../../../scripts/desktop-bundle.mjs'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  base: './',
  resolve: { dedupe: ['vue'] },
  plugins: [vue(), {
    name: 'desktop-bundle-boundary',
    generateBundle(_, bundle) {
      checkDesktopBundle(Object.values(bundle).flatMap(output => output.type === 'chunk' ? output.moduleIds : []))
    },
  }],
})
