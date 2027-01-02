import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import type { Connect, Plugin, Rolldown } from 'vite'
import { PROGRAM_LICENSES } from './program-contract.ts'
import { BOOT_CRITICAL_FAMILIES } from '../src/session/catalog.ts'
import type { EarlyProgram } from '../src/early/contract.ts'
import { buildPrivateImage } from './private-image.ts'
import { buildImage } from './manifest.ts'
import {
  fetchVerifiedBytes,
  fetchVerifiedCatalog,
  selectFamilies,
  type CatalogArtifact,
  type ProgramReleaseCatalog,
} from './release-pin.ts'

const MODULE = 'virtual:waffle-image'
const NOTICE_PATTERN = /^[a-z0-9-]+-(?:NOTICES|license-[A-Za-z0-9._+-]+)\.txt$/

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
  assets.set('notices/desktop/icons.txt', readFileSync('src/desktop/icons/LICENSE.txt'))
  assets.set('notices/desktop/libraries.txt', libraryNotices(modules))
  return assets
}

async function fetchVerifiedNotice(
  assetBase: string,
  artifact: CatalogArtifact,
): Promise<Uint8Array> {
  const url = assetBase + artifact.filename
  const bytes = await fetchVerifiedBytes(url, artifact.sha256, artifact.bytes)
  assert.equal(bytes.byteLength, artifact.bytes, `Byte length mismatch for ${url}`)
  return bytes
}

/** Use the same verified files for the static build and the development server. */
function programNotices(catalog: ProgramReleaseCatalog) {
  const files = new Map<string, () => Promise<Uint8Array>>()
  const sections = []
  for (const family of selectFamilies(catalog).toSorted((a, b) => a.name.localeCompare(b.name))) {
    const links = []
    for (const artifact of family.artifacts) {
      // Catalog names and these filenames contain only URL and HTML safe characters.
      if (!NOTICE_PATTERN.test(artifact.filename)) continue
      const path = `/notices/${family.name}/${artifact.filename}`
      files.set(path, () => fetchVerifiedNotice(catalog.assetBase, artifact))
      links.push(`<li><a href="${path}">${artifact.filename}</a></li>`)
    }
    sections.push(`<h2>${family.name}</h2><ul>${links.join('')}</ul>`)
  }
  const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Program licenses · Waffle OS</title>
<style>:root{color-scheme:light dark}body{max-width:64ch;margin:2rem auto;padding:0 1rem;font:1rem/1.6 system-ui;overflow-wrap:anywhere}ul{padding-left:1.25rem}</style>
<h1>Program licenses</h1>
${sections.join('\n')}</html>`
  files.set(PROGRAM_LICENSES, async () => new TextEncoder().encode(html))
  return files
}

let cachedCatalog: Promise<ProgramReleaseCatalog> | undefined
const getCatalog = () => (cachedCatalog ??= fetchVerifiedCatalog())
const privateInput = process.env.WAFFLE_PRIVATE_IMAGE
async function buildPrograms() {
  const catalog = await getCatalog()
  if (privateInput) return buildPrivateImage(catalog, privateInput)
  return { image: await buildImage(catalog), assets: new Map<string, Uint8Array>() }
}

let cachedPrograms: ReturnType<typeof buildPrograms> | undefined
const programs = () => (cachedPrograms ??= buildPrograms())

async function serveNotice(path: string, response: ServerResponse, next: Connect.NextFunction) {
  const load = programNotices(await getCatalog()).get(path)
  if (!load) return next()
  const type = path === PROGRAM_LICENSES ? 'text/html' : 'text/plain'
  response.setHeader('Content-Type', type + '; charset=utf-8')
  response.end(await load())
}

/** How many program families a home has. */
export async function familyCount() {
  const { image } = await programs()
  return new Set(image.units.map((unit) => unit.family)).size
}

/** The programs a boot installs before it starts init. */
export async function firstPrograms(): Promise<readonly EarlyProgram[]> {
  const { image } = await programs()
  return image.units
    .filter((unit) => BOOT_CRITICAL_FAMILIES.includes(unit.family))
    .map((unit) => ({ url: image.urls[unit.name]!, sha256: unit.file.sha256 }))
}

export function programImage(): Plugin {
  return {
    name: 'waffle-program-image',
    configResolved(config) {
      if (!privateInput) return
      const output = relative(config.root, resolve(config.root, config.build.outDir))
      assert(
        config.command === 'build' && output.startsWith('..' + sep),
        'WAFFLE_PRIVATE_IMAGE requires a build with --outDir outside the project',
      )
    },
    resolveId(id) {
      if (id === MODULE) return '\0' + MODULE
    },
    async load(id) {
      if (id !== '\0' + MODULE) return
      const { image } = await programs()
      return `export default ${JSON.stringify(image)}`
    },
    configureServer({ middlewares }) {
      middlewares.use((request, response, next) => {
        const path = request.url?.split('?')[0]
        if (!path?.startsWith('/notices/')) return next()
        void serveNotice(path, response, next).catch(next)
      })
    },
    async generateBundle(_, bundle) {
      const assets = pageNotices(shippedModules(bundle))
      for (const [path, bytes] of (await programs()).assets) assets.set(path.slice(1), bytes)
      const notices = programNotices(await getCatalog())
      await Promise.all(
        Array.from(notices, async ([path, load]) => {
          assets.set(path.slice(1), await load())
        }),
      )
      for (const [fileName, source] of assets) {
        this.emitFile({ type: 'asset', fileName, source })
      }
    },
  }
}
