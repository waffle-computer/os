import { basePackages } from '@waffle-os/base'
import { diffutils } from '@waffle-os/diffutils'
import { jq } from '@waffle-os/jq'
import { PYTHON_PATH, PYTHON_PREPARED, pythonWasmUrl } from '@waffle-os/python'
import { PYTHON_STDLIB, pythonStdlibUrl } from '@waffle-os/python/archive'
import { tar } from '@waffle-os/tar'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { relative } from 'node:path'
import { Link, Mode, PYTHON, DIRECTORIES, type Image, type Unit } from '../src/session/catalog.ts'

function digest(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex')
}

function artifact(url: URL, length: number, sha256: string) {
  const bytes = readFileSync(url)
  assert.equal(bytes.length, length, url.href)
  assert.equal(digest(bytes), sha256, url.href)
  return '/' + relative(process.cwd(), fileURLToPath(url))
}

export function manifest(): Image {
  const units: Unit[] = []
  const urls: Record<string, string> = {}
  const families = Array.from(basePackages, (pkg) => pkg.name)
  for (const pkg of [...basePackages, diffutils, jq, tar]) {
    for (const { path, aliases, wasm, prepared } of pkg.programs) {
      assert(wasm && prepared, path)
      const name = path.split('/').at(-1)!
      const links = (aliases ?? []).map((alias) => ({ path: alias, kind: Link.Hard, target: path }))
      units.push({
        name,
        family: pkg.name,
        base: families.includes(pkg.name),
        file: { path, mode: Mode.Executable, ...prepared.output },
        links,
        receipt: prepared,
      })
      urls[name] = artifact(wasm, prepared.output.bytes, prepared.output.sha256)
    }
  }
  const archive = PYTHON_STDLIB
  artifact(pythonStdlibUrl(), archive.compressedBytes, archive.sha256)
  const file = { path: archive.argv0, mode: Mode.Executable, ...PYTHON_PREPARED.output }
  const links = [PYTHON_PATH, '/usr/bin/python3', '/bin/python3'].map((path) => ({
    path,
    kind: Link.Symbolic,
    target: file.path,
  }))
  units.push({ name: PYTHON, family: PYTHON, base: false, file, links, receipt: PYTHON_PREPARED })
  urls[PYTHON] = artifact(pythonWasmUrl(), file.bytes, file.sha256)
  assert.equal(Object.keys(urls).length, units.length)
  const { version, waffleHostInterface: host } = JSON.parse(
    readFileSync('node_modules/@waffle-os/base/package.json', 'utf8'),
  )
  const content = {
    release: 'programs-v' + version,
    host,
    units,
    archive,
    directories: DIRECTORIES,
    dataMode: Mode.Data,
  }
  return { ...content, id: digest(JSON.stringify(content)), urls }
}
if (import.meta.main) console.log(JSON.stringify(manifest()))
