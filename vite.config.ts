import { cacheControl } from './scripts/preview-server.ts'
import { programImage } from './scripts/program-assets.ts'
import { waffle } from '@waffle-os/runtime/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  build: { assetsInlineLimit: (path) => (path.endsWith('.wasm') ? false : undefined) },
  plugins: [
    waffle({ excludeOptimizeDeps: ['ghostty-webgpu'] }),
    programImage(),
    {
      name: 'waffle-preview-cache',
      configurePreviewServer({ middlewares }) {
        middlewares.use((request, response, next) => {
          response.setHeader('Cache-Control', cacheControl(request.url ?? '/'))
          next()
        })
      },
    },
  ],
})
