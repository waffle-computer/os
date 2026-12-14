import { execFileSync } from 'node:child_process'
import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import type { Image } from '../src/session/catalog.ts'

const packages = 'node_modules/@waffle-os'
const MODULE = 'virtual:waffle-image'

function programAssets() {
  const assets = new Map<string, Buffer>()
  const notices = [
    '*/dist/*NOTICES.txt',
    'python/assets/*NOTICES.txt',
    'python/assets/python-licenses.json',
    '*/LICENSE',
    '*/LICENSE.*',
  ]
  for (const name of globSync(notices, { cwd: packages })) {
    assets.set(`notices/${name}`, readFileSync(join(packages, name)))
  }
  const terminalNotices = [
    'ghostty-webgpu/LICENSE',
    'ghostty-webgpu/THIRD_PARTY_NOTICES.md',
    '@ghostty-webgpu/line-editor/LICENSE',
    '@fontsource-variable/jetbrains-mono/LICENSE',
    'unbash/LICENSE',
  ]
  for (const name of terminalNotices) {
    assets.set(`notices/${name}.txt`, readFileSync(join('node_modules', name)))
  }
  return assets
}

export function programImage(): Plugin {
  return {
    name: 'waffle-program-image',
    resolveId(id) {
      if (id === MODULE) return '\0' + MODULE
    },
    load(id) {
      if (id !== '\0' + MODULE) return
      // Read the TypeScript package exports in Bun. Vite owns all asset URLs.
      const image: Image = JSON.parse(
        execFileSync('bun', ['scripts/manifest.ts'], { encoding: 'utf8' }),
      )
      const assets = Object.entries(image.urls)
      return (
        assets
          .map(([, path], i) => `import url${i} from ${JSON.stringify(path + '?url')}`)
          .join('\n') +
        `\nexport default {...${JSON.stringify({ ...image, urls: undefined })},urls:{${assets.map(([key], i) => JSON.stringify(key) + ':url' + i).join(',')}}}`
      )
    },
    generateBundle() {
      for (const [fileName, source] of programAssets())
        this.emitFile({ type: 'asset', fileName, source })
    },
  }
}
