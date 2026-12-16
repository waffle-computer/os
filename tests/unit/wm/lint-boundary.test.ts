import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const REPO = resolve(import.meta.dir, '../../..')
const COPIED = ['standards.json', 'package.json', 'tsconfig.json', '.gitignore']

/** One fixture per `src/wm` depth: `[specifier, banned]` imports and globals it uses. */
const FIXTURES: Record<string, { imports: [string, boolean][]; globals: [string, boolean][] }> = {
  'src/wm/fixture.ts': {
    imports: [
      ['./contract', false],
      ['./engine/engine', false],
      ['../ui/desktop', true],
      ['../compositor/host/deep', true],
      ['@waffle-os/runtime', true],
      ['ghostty-webgpu', true],
    ],
    globals: [['document', false]],
  },
  'src/wm/view/fixture.ts': {
    imports: [
      ['../contract', false],
      ['../engine/engine', false],
      ['../sensors/pointer', false],
      ['../../ui/desktop', true],
      ['../../compositor/host/deep', true],
      ['@waffle-os/runtime', true],
      ['@ghostty-webgpu/core', true],
    ],
    globals: [['window', false]],
  },
  'src/wm/engine/fixture.ts': {
    imports: [
      ['../contract', false],
      ['./model', false],
      ['../view/frames', true],
      ['../view/deep/frames', true],
      ['../sensors/pointer', true],
      ['../sensors/deep/pointer', true],
      ['../../ui/desktop', true],
      ['../../compositor/host/deep', true],
      ['@waffle-os/runtime', true],
      ['ghostty-webgpu/wasm', true],
      ['alien-signals', true],
      ['@preact/signals-core', true],
    ],
    globals: [
      ['window', true],
      ['document', true],
      ['top', true],
      ['requestAnimationFrame', true],
      ['setTimeout', true],
      ['queueMicrotask', false],
    ],
  },
}

const RESTRICTED_IMPORT = /^(\S+?):\d+:\d+: error eslint\(no-restricted-imports\): '([^']+)'/
const RESTRICTED_GLOBAL =
  /^(\S+?):\d+:\d+: error eslint\(no-restricted-globals\): Unexpected use of '([^']+)'/

function fixtureSource(fixture: (typeof FIXTURES)[string]): string {
  const imports = fixture.imports.map(([spec], i) => `import * as m${i} from '${spec}'`)
  const used = fixture.imports.map((_, i) => `m${i}`).concat(fixture.globals.map(([name]) => name))
  return imports.concat(`export const used = [${used.join(', ')}]`, '').join('\n')
}

describe('src/wm lint boundary', () => {
  let dir = ''
  const flagged = new Map<string, Set<string>>()

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'wm-lint-boundary-'))
    for (const file of COPIED) copyFileSync(join(REPO, file), join(dir, file))
    symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'))
    for (const [path, fixture] of Object.entries(FIXTURES)) {
      mkdirSync(join(dir, dirname(path)), { recursive: true })
      writeFileSync(join(dir, path), fixtureSource(fixture))
    }
    Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
    const lint = Bun.spawnSync(
      [join(dir, 'node_modules/.bin/standards'), 'oxlint'].concat(Object.keys(FIXTURES)),
      { cwd: dir, stdout: 'pipe', stderr: 'pipe' },
    )
    const output = `${lint.stdout.toString()}\n${lint.stderr.toString()}`
    for (const line of output.split('\n')) {
      const match = RESTRICTED_IMPORT.exec(line) ?? RESTRICTED_GLOBAL.exec(line)
      if (!match) continue
      const [, file, name] = match
      const names = flagged.get(file!) ?? new Set<string>()
      names.add(name!)
      flagged.set(file!, names)
    }
  })

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  for (const [path, fixture] of Object.entries(FIXTURES)) {
    test(`${path} is held to its layer's imports and globals`, () => {
      const expected = fixture.imports
        .concat(fixture.globals)
        .filter(([, banned]) => banned)
        .map(([name]) => name)
      expect(Array.from(flagged.get(path) ?? []).toSorted()).toEqual(expected.toSorted())
    })
  }

  test('src/wm nests at most one folder deep, so the depth-scoped overrides cover every file', () => {
    const wm = join(REPO, 'src/wm')
    const folders = readdirSync(wm, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    const nested = folders.flatMap((folder) =>
      readdirSync(join(wm, folder.name), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${folder.name}/${entry.name}`),
    )
    expect(nested).toEqual([])
  })
})
