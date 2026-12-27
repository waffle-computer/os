import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cacheControl } from './scripts/preview-server.ts'
import { HOST_INTERFACE, RELEASE_TAG, SELECTED_FAMILIES } from './scripts/release-pin.ts'
import { updateRecovery } from './scripts/update.ts'
import { programImage } from './scripts/program-assets.ts'
import { PRESENTATION_ENTRY } from './scripts/bundle-graph.ts'
import solid from '@solidjs/vite-plugin'
import tailwind from '@tailwindcss/vite'
import { waffle } from '@waffle-os/runtime/vite'
import { defineConfig, type Connect, type Plugin } from 'vite'

const HTTP_ERROR = 400
const CACHE_CONTROL = 'Cache-Control'
const FIRMWARE_MODULE = 'virtual:waffle-firmware'
const RUNTIME_PACKAGE = '@waffle-os/runtime'
const GHOSTTY_PACKAGE = 'ghostty-webgpu'
const INLINE_STYLES = {
  'wos-tokens': 'src/tokens.css',
  'wos-actions': 'src/bootloader/wos/critical-actions.css',
} as const
const NON_PAGE = /\/(?:tests|desktop-preview|node_modules\/(?:react|react-dom|vue|svelte))\//
const PRESENTATION =
  /\/(?:src\/desktop|node_modules\/(?:@solidjs|solid-js|@kobalte|@lucide\/solid))\//

/** Only the page's dynamic presentation import may reach the desktop and Solid. */
function checkPageImports(): Plugin {
  return {
    name: 'check-page-imports',
    generateBundle() {
      const modules = Array.from(this.getModuleIds())
      const entry = modules.find((id) => id.endsWith('/src/main.ts'))
      if (!entry) return
      const unexpected = modules.find((id) => NON_PAGE.test(id))
      if (unexpected) this.error('Unexpected page dependency: ' + unexpected)
      const page = new Set([entry])
      for (const id of page) {
        if (PRESENTATION.test(id)) this.error('Desktop dependency outside its target: ' + id)
        const info = this.getModuleInfo(id)
        if (!info) continue
        for (const path of info.importedIds) page.add(path)
        for (const path of info.dynamicallyImportedIds) {
          if (id !== entry || !path.endsWith(PRESENTATION_ENTRY)) page.add(path)
        }
      }
    },
  }
}

function readJsonVersion(path: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : undefined
  } catch {
    return undefined
  }
}

function readRootDependencyVersion(name: string): string {
  const parsed = JSON.parse(readFileSync('package.json', 'utf8')) as {
    dependencies?: Record<string, string>
  }
  return parsed.dependencies?.[name] ?? 'unknown'
}

function installedVersion(name: string): string {
  return (
    readJsonVersion(join('node_modules', name, 'package.json')) ?? readRootDependencyVersion(name)
  )
}

function firmwareInfo(): Plugin {
  return {
    name: 'waffle-firmware-info',
    resolveId(id) {
      if (id === FIRMWARE_MODULE) return '\0' + FIRMWARE_MODULE
    },
    load(id) {
      if (id !== '\0' + FIRMWARE_MODULE) return
      const payload = {
        runtimeVersion: installedVersion(RUNTIME_PACKAGE),
        ghosttyVersion: installedVersion(GHOSTTY_PACKAGE),
        releaseTag: RELEASE_TAG,
        hostInterface: HOST_INTERFACE,
        familyCount: SELECTED_FAMILIES.length,
      }
      return `export default Object.freeze(${JSON.stringify(payload)})`
    },
  }
}

const inlineStyles: Plugin = {
  name: 'waffle-inline-styles',
  transformIndexHtml: {
    order: 'pre',
    handler(html) {
      let page = html
      for (const [id, file] of Object.entries(INLINE_STYLES)) {
        page = page.replace(`<!--${id}-->`, () => {
          const css = readFileSync(file, 'utf8').trim()
          return `<style id="${id}">\n${css}\n    </style>`
        })
      }
      return page
    },
  },
}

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
  plugins: [
    waffle({ excludeOptimizeDeps: ['ghostty-webgpu'] }),
    solid({ diagnostics: false }),
    tailwind(),
    inlineStyles,
    firmwareInfo(),
    programImage(),
    updateRecovery(),
    checkPageImports(),
    {
      name: 'waffle-site-servers',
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
