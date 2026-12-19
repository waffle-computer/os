import { cacheControl, clearSiteData } from './scripts/preview-server.ts'
import { updateRecovery } from './scripts/update.ts'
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

/** Both of Vite's servers answer the request that clears the site's data as the staged one does. */
const clearSiteDataRoute: Connect.NextHandleFunction = (request, response, next) => {
  const path = (request.url ?? '/').split('?', 1)[0]!
  const site = request.headers['sec-fetch-site']
  const answer = clearSiteData(path, request.method, typeof site === 'string' ? site : undefined)
  if (!answer) {
    next()
    return
  }
  response.writeHead(answer.status, Object.fromEntries(answer.headers))
  response.end()
}

export default defineConfig({
  build: { assetsInlineLimit: (path) => (path.endsWith('.wasm') ? false : undefined) },
  plugins: [
    waffle({ excludeOptimizeDeps: ['ghostty-webgpu'] }),
    programImage(),
    updateRecovery(),
    {
      name: 'check-page-imports',
      generateBundle() {
        const modules = Array.from(this.getModuleIds())
        if (!modules.some((id) => id.endsWith('/src/main.ts'))) return
        const unexpected = modules.find((id) =>
          /\/tests\/consumers\/|\/node_modules\/(?:@solidjs|solid-js|react|react-dom|vue|svelte)\//.test(
            id,
          ),
        )
        if (unexpected) this.error(`Unexpected page dependency: ${unexpected}`)
      },
    },
    {
      name: 'waffle-site-servers',
      config(_, { isPreview }) {
        // Missing payloads must not fall back to index.html with a successful status.
        if (isPreview) return { appType: 'mpa' }
      },
      configureServer({ middlewares }) {
        middlewares.use(clearSiteDataRoute)
      },
      configurePreviewServer({ middlewares }) {
        middlewares.use(clearSiteDataRoute)
        middlewares.use(previewCache)
      },
    },
  ],
})
