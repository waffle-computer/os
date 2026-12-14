import { PYTHON_STDLIB } from '@waffle-os/python/archive'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const python = 'node_modules/@waffle-os/python/assets'
test('one hashed archive preserves the packaged bytes', () => {
  const names = readdirSync('dist/assets').filter((name) => /^python-stdlib-.*\.tgz$/.test(name))
  expect(names).toHaveLength(1)
  const bytes = readFileSync(join('dist/assets', names[0]!))
  expect(bytes.length).toBe(PYTHON_STDLIB.compressedBytes)
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(PYTHON_STDLIB.sha256)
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

test('Ghostty and both canvas compositors ship as intact same-origin Wasm assets', () => {
  const files = readdirSync('dist/assets')
  for (const name of ['ghostty-vt', 'bridge', 'canvas-compose', 'canvas-compose-scalar']) {
    const expected = readFileSync(join('node_modules/ghostty-webgpu', name + '.wasm'))
    expect(
      files.some(
        (file) =>
          file.startsWith(name + '-') &&
          file.endsWith('.wasm') &&
          readFileSync(join('dist/assets', file)).equals(expected),
      ),
      name,
    ).toBe(true)
  }
  expect(
    files.some((file) => file.startsWith('jetbrains-mono-latin-') && file.endsWith('.woff2')),
  ).toBe(true)
})
