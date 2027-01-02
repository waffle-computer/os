import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin, Rolldown } from 'vite'
import { BOOT_CRITICAL_FAMILIES } from '../src/session/catalog.ts'
import type { EarlyProgram } from '../src/early/contract.ts'
import { buildImage } from './manifest.ts'
import {
  fetchVerifiedBytes,
  fetchVerifiedCatalog,
  homeFamilies,
  selectFamilies,
  type CatalogArtifact,
  type ProgramReleaseCatalog,
} from './release-pin.ts'

const MODULE = 'virtual:waffle-image'
const NOTICE_PATTERN = /(?:-NOTICES\.txt|-license-[A-Za-z0-9._+-]+\.txt)$/

// Keep the existing notice URLs. CSS and fonts need explicit entries even in a JS-free chunk.
const PACKAGE_FILES: readonly (readonly [name: string, source: string, target?: string])[] = [
  ['@waffle-os/runtime', 'LICENSE', 'runtime/LICENSE'],
  ['ghostty-webgpu', 'LICENSE'],
  ['ghostty-webgpu', 'THIRD_PARTY_NOTICES.md'],
  ['@fontsource-variable/jetbrains-mono', 'LICENSE'],
  ['@fontsource-variable/geist', 'LICENSE'],
  ['tailwindcss', 'LICENSE'],
] as const
const SEPARATE = new Set(Array.from(PACKAGE_FILES, ([name]) => name))
const PACKAGE_ROOT = /^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\//
const LICENSE_FILE = /^(?:licen[cs]e|copying)(?:\.(?:md|txt))?$/i

function* shippedModules(bundle: Rolldown.OutputBundle): Iterable<string> {
  for (const output of Object.values(bundle)) {
    if (output.type === 'chunk') yield* output.moduleIds
  }
}

/** Use the installed copy behind each emitted module, including nested dependencies. */
function libraryNotices(modules: Iterable<string>): Buffer {
  const roots = new Map<string, string>()
  for (const id of modules) {
    if (id.startsWith('\0')) continue
    const match = PACKAGE_ROOT.exec(id)
    if (match && !SEPARATE.has(match[2]!)) roots.set(match[1]!, match[2]!)
  }
  const groups = new Map<string, Set<string>>()
  for (const [root, name] of roots) {
    const file = readdirSync(root).find((entry) => LICENSE_FILE.test(entry))
    assert(file, 'Missing license for bundled package ' + name)
    const text = readFileSync(join(root, file), 'utf8')
    const names = groups.get(text) ?? new Set<string>()
    names.add(name)
    groups.set(text, names)
  }
  const sections = Array.from(groups, ([text, names]) => {
    const packages = Array.from(names)
    packages.sort()
    return packages.join(', ') + '\n\n' + text
  })
  sections.sort()
  return Buffer.from(sections.join('\n\n'))
}

export function pageNotices(modules: Iterable<string>): Map<string, Uint8Array> {
  const assets = new Map<string, Uint8Array>()
  for (const [name, source, target] of PACKAGE_FILES) {
    const file = target ?? name + '/' + source + '.txt'
    assets.set('notices/' + file, readFileSync(join('node_modules', name, source)))
  }
  assets.set('notices/desktop/themes.txt', readFileSync('src/desktop/themes/LICENSE.txt'))
  assets.set('notices/desktop/libraries.txt', libraryNotices(modules))
  return assets
}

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

async function programAssets(catalog: ProgramReleaseCatalog, modules: Iterable<string>) {
  const assets = pageNotices(modules)
  const jobs: Promise<readonly [string, Uint8Array]>[] = []
  for (const family of selectFamilies(catalog)) {
    for (const artifact of family.artifacts) {
      if (!NOTICE_PATTERN.test(artifact.filename)) continue
      jobs.push(fetchVerifiedNotice(catalog.assetBase, family.name, artifact))
    }
  }
  for (const [name, bytes] of await Promise.all(jobs)) assets.set(name, bytes)
  return assets
}

let cachedCatalog: Promise<ProgramReleaseCatalog> | undefined
const getCatalog = () => (cachedCatalog ??= fetchVerifiedCatalog())
let cachedImage: ReturnType<typeof buildImage> | undefined
const getImage = () => (cachedImage ??= getCatalog().then((catalog) => buildImage(catalog)))

/** How many program families a home has. */
export const familyCount = async () => homeFamilies(await getCatalog()).length

/** The programs a boot installs before it starts init. */
export async function firstPrograms(): Promise<readonly EarlyProgram[]> {
  const image = await getImage()
  return image.units
    .filter((unit) => BOOT_CRITICAL_FAMILIES.includes(unit.family))
    .map((unit) => ({ url: image.urls[unit.name]!, sha256: unit.file.sha256 }))
}

export function programImage(): Plugin {
  return {
    name: 'waffle-program-image',
    resolveId(id) {
      if (id === MODULE) return '\0' + MODULE
    },
    async load(id) {
      if (id !== '\0' + MODULE) return
      const image = await getImage()
      return `export default ${JSON.stringify(image)}`
    },
    async generateBundle(_, bundle) {
      const assets = await programAssets(await getCatalog(), shippedModules(bundle))
      for (const [fileName, source] of assets) {
        this.emitFile({ type: 'asset', fileName, source })
      }
    },
  }
}
