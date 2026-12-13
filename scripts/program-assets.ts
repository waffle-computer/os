import type { PythonPayloadManifest } from '@waffle-os/python/payload'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { PYTHON_MANIFEST } from '../src/session/assets.ts'

const packages = 'node_modules/@waffle-os'
const python = join(packages, 'python/assets')
const MANIFEST_SHA256 = '6606e782ea81915fa85a5c1f25ce61bba750b9320d74419f284d0fc488d07663'

function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

function contentType(name: string) {
  if (name.endsWith('.json')) return 'application/json'
  if (name.endsWith('.txt')) return 'text/plain; charset=utf-8'
  return 'application/octet-stream'
}

function programAssets() {
  const source = readFileSync(join(python, PYTHON_MANIFEST))
  assert.equal(sha256(source), MANIFEST_SHA256, PYTHON_MANIFEST)
  const manifest: PythonPayloadManifest = JSON.parse(source.toString())
  const assets = new Map<string, Buffer>()
  const files = manifest.files.map((file) => {
    const bytes = readFileSync(join(python, file.url))
    assert.equal(bytes.length, file.bytes, file.path)
    assert.equal(sha256(bytes), file.sha256, file.path)
    const url = `python-blobs/${file.sha256}`
    assets.set(url, bytes)
    return { ...file, url }
  })
  assets.set(PYTHON_MANIFEST, Buffer.from(JSON.stringify({ ...manifest, files })))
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
    // Vite already follows the package's default manifest URL. Rewrite that asset in place.
    outputOptions(options) {
      const naming = options.assetFileNames
      return {
        ...options,
        assetFileNames(asset) {
          if (asset.names.includes(PYTHON_MANIFEST)) return PYTHON_MANIFEST
          if (typeof naming === 'function') return naming(asset)
          return naming ?? 'assets/[name]-[hash][extname]'
        },
      }
    },
    generateBundle(_, bundle) {
      const manifest = bundle[PYTHON_MANIFEST]
      assert(manifest?.type === 'asset', 'Missing packaged Python manifest')
      for (const [fileName, source] of programAssets()) {
        if (fileName === PYTHON_MANIFEST) manifest.source = source
        else this.emitFile({ type: 'asset', fileName, source })
      }
    },
    configureServer({ middlewares }) {
      const assets = programAssets()
      middlewares.use((request, response, next) => {
        const name = request.url?.split('?')[0]?.slice(1) ?? ''
        const bytes = assets.get(name)
        if (!bytes) return next()
        response.setHeader('Content-Type', contentType(name))
        response.end(bytes)
      })
    },
  }
}
