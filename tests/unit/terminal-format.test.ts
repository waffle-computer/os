import { expect, onTestFinished, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { terminalFormat } from '../../scripts/terminal-format'
import config from '../../vite.config'

const files = {
  'dist/index.js': "export * from './core.js'",
  'dist/core.js': "export * from './nested/binding.js'",
  'dist/nested/binding.js': 'export const binding = 1',
  'assets/vt.wasm': Uint8Array.of(0, 1, 2),
  'assets/bridge.wasm': Uint8Array.of(3, 4, 5),
}

function fixture(reverse = false) {
  const root = mkdtempSync(join(tmpdir(), 'waffle-terminal-format-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const pkg = join(root, 'node_modules/ghostty-webgpu')
  mkdirSync(join(pkg, 'dist/nested'), { recursive: true })
  mkdirSync(join(pkg, 'assets'))
  const manifest = {
    name: 'ghostty-webgpu',
    version: '0.3.49',
    exports: {
      '.': './dist/index.js',
      './core': './dist/core.js',
      './ghostty-vt.wasm': './assets/vt.wasm',
      './bridge.wasm': './assets/bridge.wasm',
    },
  }
  const write = (name: string, value: string | Uint8Array) => writeFileSync(join(pkg, name), value)
  write('package.json', JSON.stringify(manifest))
  const records = Object.entries(files)
  if (reverse) records.reverse()
  for (const [name, value] of records) write(name, value)
  const { resolve } = createRequire(join(root, 'terminal.js'))
  return { write, format: () => terminalFormat(resolve) }
}

test('the browser receives only a reproducible SHA-256 terminal format', () => {
  const format = terminalFormat()
  expect(format).toMatch(/^[0-9a-f]{64}$/)
  expect(config.define?.__WAFFLE_TERMINAL_FORMAT__).toBe(JSON.stringify(format))
})

test('the same artifacts agree across installation paths and creation orders', () => {
  const a = fixture()
  const b = fixture(true)
  b.write('dist/index.d.ts', 'export declare const binding: number')
  expect(b.format()).toBe(a.format())
})

test('at one package version each wrapper module and both exported Wasm files affect the format', () => {
  const { write, format } = fixture()
  const original = format()
  for (const [name, bytes] of Object.entries(files)) {
    write(name, Uint8Array.of(0xff))
    expect(format(), name).not.toBe(original)
    write(name, bytes)
    expect(format(), name).toBe(original)
  }
})
