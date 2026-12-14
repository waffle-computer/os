import { cacheControl } from './scripts/preview-server.ts'
import { programImage } from './scripts/program-assets.ts'
import { waffle } from '@waffle-os/runtime/vite'
import { defineConfig, type Connect } from 'vite'

const HTTP_ERROR = 400
const CACHE_CONTROL = 'Cache-Control'

const previewCache: Connect.NextHandleFunction = (request, response, next) => {
  // Vite's static server copies the existing cache policy into its success headers.
  response.setHeader(CACHE_CONTROL, cacheControl(request.url ?? '/'))
  const writeHead = response.writeHead
  response.writeHead = function (status, ...args) {
    if (status >= HTTP_ERROR) this.removeHeader(CACHE_CONTROL)
    return Reflect.apply(writeHead, this, [status, ...args])
  }
  next()
}

export default defineConfig({
  build: { assetsInlineLimit: (path) => (path.endsWith('.wasm') ? false : undefined) },
  worker: { format: 'es' },
  plugins: [
    waffle({ singleFileWorkers: false, excludeOptimizeDeps: ['ghostty-webgpu'] }),
    programImage(),
    {
      name: 'waffle-preview-cache',
      config(_, { isPreview }) {
        // Missing payloads must not fall back to index.html with a successful status.
        if (isPreview) return { appType: 'mpa' }
      },
      configurePreviewServer({ middlewares }) {
        middlewares.use(previewCache)
      },
    },
  ],
})
