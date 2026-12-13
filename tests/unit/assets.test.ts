import { parsePythonPayloadManifest } from '@waffle-os/python/payload'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const python = 'node_modules/@waffle-os/python/assets'
const output = 'dist'
const manifest = 'python-stdlib.json'

function readManifest(directory: string) {
  return parsePythonPayloadManifest(JSON.parse(readFileSync(join(directory, manifest), 'utf8')))
}

test('the build changes only stdlib URLs and emits one verified file per digest', () => {
  const original = readManifest(python)
  const staged = readManifest(output)
  expect(staged.files).toHaveLength(2650)
  expect(staged).toEqual({
    ...original,
    files: original.files.map((file) => ({ ...file, url: `python-blobs/${file.sha256}` })),
  })
  const names = readdirSync(join(output, 'python-blobs'))
  expect(names).toHaveLength(2572)
  expect(names.every((name) => /^[0-9a-f]{64}$/.test(name))).toBe(true)
  for (const file of staged.files) {
    const bytes = readFileSync(join(output, file.url))
    expect(bytes.length).toBe(file.bytes)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256)
  }
})

test('the interpreter and Python notices ship unchanged', () => {
  const wasm = readdirSync('dist/assets').filter((name) => /^python-.*\.wasm$/.test(name))
  expect(wasm).toHaveLength(1)
  expect(
    readFileSync(join('dist/assets', wasm[0]!)).equals(readFileSync(join(python, 'python.wasm'))),
  ).toBe(true)
  for (const file of ['python.NOTICES.txt', 'wasi-libc.NOTICES.txt', 'python-licenses.json']) {
    expect(
      readFileSync(join('dist/notices/python/assets', file)).equals(
        readFileSync(join(python, file)),
      ),
    ).toBe(true)
  }
})
