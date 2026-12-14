import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { buildImage } from './manifest.ts'
import {
  fetchVerifiedBytes,
  fetchVerifiedCatalog,
  selectFamilies,
  type ProgramReleaseCatalog,
} from './release-pin.ts'

const MODULE = 'virtual:waffle-image'
const NOTICE_PATTERN = /(?:-NOTICES\.txt|-license-[A-Za-z0-9._+-]+\.txt)$/

const TERMINAL_NOTICES = [
  'ghostty-webgpu/LICENSE',
  'ghostty-webgpu/THIRD_PARTY_NOTICES.md',
  '@ghostty-webgpu/line-editor/LICENSE',
  '@fontsource-variable/jetbrains-mono/LICENSE',
  'unbash/LICENSE',
] as const

async function programAssets(catalog: ProgramReleaseCatalog): Promise<Map<string, Uint8Array>> {
  const assets = new Map<string, Uint8Array>()
  const jobs: Promise<void>[] = []
  for (const family of selectFamilies(catalog)) {
    for (const artifact of family.artifacts) {
      if (!NOTICE_PATTERN.test(artifact.filename)) continue
      const url = catalog.assetBase + artifact.filename
      jobs.push(
        fetchVerifiedBytes(url, artifact.sha256, artifact.bytes).then((bytes) => {
          assert.equal(bytes.byteLength, artifact.bytes, `Byte length mismatch for ${url}`)
          assets.set(`notices/${family.name}/${artifact.filename}`, bytes)
        }),
      )
    }
  }
  await Promise.all(jobs)
  for (const name of TERMINAL_NOTICES) {
    assets.set(`notices/${name}.txt`, readFileSync(join('node_modules', name)))
  }
  return assets
}

export function programImage(): Plugin {
  let cachedCatalog: Promise<ProgramReleaseCatalog> | undefined
  const getCatalog = () => (cachedCatalog ??= fetchVerifiedCatalog())
  return {
    name: 'waffle-program-image',
    resolveId(id) {
      if (id === MODULE) return '\0' + MODULE
    },
    async load(id) {
      if (id !== '\0' + MODULE) return
      const image = buildImage(await getCatalog())
      return `export default ${JSON.stringify(image)}`
    },
    async generateBundle() {
      for (const [fileName, source] of await programAssets(await getCatalog())) {
        this.emitFile({ type: 'asset', fileName, source })
      }
    },
  }
}
