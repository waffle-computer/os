import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cacheControl } from './scripts/preview-server.ts'
import { HOST_INTERFACE, RELEASE_TAG, SELECTED_FAMILIES } from './scripts/release-pin.ts'
import { updateRecovery } from './scripts/update.ts'
import { programImage } from './scripts/program-assets.ts'
import { waffle } from '@waffle-os/runtime/vite'
import { defineConfig, type Connect, type Plugin } from 'vite'

const HTTP_ERROR = 400
const CACHE_CONTROL = 'Cache-Control'
const FIRMWARE_MODULE = 'virtual:waffle-firmware'
const RUNTIME_PACKAGE = '@waffle-os/runtime'
const GHOSTTY_PACKAGE = 'ghostty-webgpu'
const TOKENS_FILE = 'src/tokens.css'
const TOKENS_MARKER = '<!--wos-tokens-->'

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

function inlineTokens(): Plugin {
  return {
    name: 'waffle-inline-tokens',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!html.includes(TOKENS_MARKER)) return html
        const css = readFileSync(TOKENS_FILE, 'utf8').trim()
        return html.replace(TOKENS_MARKER, () => `<style id="wos-tokens">\n${css}\n    </style>`)
      },
    },
  }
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
    inlineTokens(),
    firmwareInfo(),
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
      configurePreviewServer({ middlewares }) {
        middlewares.use(previewCache)
      },
    },
  ],
})
