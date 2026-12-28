import { defineConfig } from 'vite'
import { checkDesktopBundle, desktopManifest } from '../../../scripts/desktop-bundle.mjs'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  base: './',
  resolve: { dedupe: ['vue'] },
  plugins: [vue(), {
    name: 'desktop-bundle-boundary',
    generateBundle(_, bundle) {
      const chunks = Object.values(bundle).filter(output => output.type === 'chunk')
      checkDesktopBundle(chunks.flatMap(output => output.moduleIds))
      this.emitFile({ type: 'asset', fileName: 'desktop-modules.json', source: desktopManifest(chunks) })
    },
  }],
})
