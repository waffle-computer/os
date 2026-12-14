import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { buildImage } from './manifest.ts'
import {
  fetchVerifiedBytes,
  fetchVerifiedCatalog,
  selectFamilies,
  type CatalogArtifact,
  type ProgramReleaseCatalog,
} from './release-pin.ts'

const MODULE = 'virtual:waffle-image'
const NOTICE_PATTERN = /(?:-NOTICES\.txt|-license-[A-Za-z0-9._+-]+\.txt)$/

const RUNTIME_NOTICES = [['@waffle-os/runtime/LICENSE', 'notices/runtime/LICENSE']] as const

const TERMINAL_NOTICES = [
  'ghostty-webgpu/LICENSE',
  'ghostty-webgpu/THIRD_PARTY_NOTICES.md',
  '@ghostty-webgpu/line-editor/LICENSE',
  '@fontsource-variable/jetbrains-mono/LICENSE',
  'unbash/LICENSE',
] as const

async function fetchVerifiedNotice(
  assetBase: string,
  familyName: string,
  artifact: CatalogArtifact,
): Promise<readonly [string, Uint8Array]> {
  const url = assetBase + artifact.filename
  const bytes = await fetchVerifiedBytes(url, artifact.sha256, artifact.bytes)
  assert.equal(bytes.byteLength, artifact.bytes, `Byte length mismatch for ${url}`)
  return [`notices/${familyName}/${artifact.filename}`, bytes]
}

async function programAssets(catalog: ProgramReleaseCatalog): Promise<Map<string, Uint8Array>> {
  const jobs: Promise<readonly [string, Uint8Array]>[] = []
  for (const family of selectFamilies(catalog)) {
    for (const artifact of family.artifacts) {
      if (!NOTICE_PATTERN.test(artifact.filename)) continue
      jobs.push(fetchVerifiedNotice(catalog.assetBase, family.name, artifact))
    }
  }
  const assets = new Map<string, Uint8Array>(await Promise.all(jobs))
  for (const [sourcePath, fileName] of RUNTIME_NOTICES) {
    assets.set(fileName, readFileSync(join('node_modules', sourcePath)))
  }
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
