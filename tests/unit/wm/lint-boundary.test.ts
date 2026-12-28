import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { violations } from './imports'

const REPO = resolve(import.meta.dir, '../../..')
const COPIED = ['standards.json', 'package.json', 'tsconfig.json', '.gitignore']

/** Only catches a hang. Starting the linter takes seconds on a busy machine. */
const LINT_HANG_CAP_MS = 60_000

/** One fixture per `src/wm` depth: `[specifier, banned]` imports and globals it uses. */
const FIXTURES: Record<string, { imports: [string, boolean][]; globals: [string, boolean][] }> = {
  'src/wm/core.ts': {
    imports: [['./engine/model', false]],
    globals: [
      ['window', true],
      ['document', true],
    ],
  },
  'src/wm/index.ts': {
    imports: [
      ['../option-key', false],
      ['../shortcuts', true],
      ['../ui/page', true],
      ['ghostty-webgpu', true],
    ],
    globals: [],
  },
  'src/wm/input.ts': {
    imports: [
      ['../option-key', false],
      ['../shortcuts', true],
      ['../session/session', true],
      ['@waffle-os/runtime', true],
    ],
    globals: [],
  },
  'src/wm/sensors/shortcuts.ts': {
    imports: [
      ['../../shortcuts', false],
      ['../../option-key', true],
      ['../../ui/console', true],
      ['@ghostty-webgpu/core', true],
      ['@shaulavo/hotkeys', false],
    ],
    globals: [],
  },
  'src/wm/fixture.ts': {
    imports: [
      ['./contract', false],
      ['./engine/engine', false],
      ['../option-key', true],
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
      ['../../shortcuts', true],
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
  }, LINT_HANG_CAP_MS)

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

describe('public WM entries', () => {
  test.each([
    ['src/wm/index.ts', "export * from '../option-key'", true],
    ['src/wm/input.ts', "import { isCharacter } from '../option-key'", true],
    ['src/wm/sensors/shortcuts.ts', "export type { HostedKeys } from '../../shortcuts'", true],
    ['src/wm/sensors/shortcuts.ts', "import '../../option-key'", false],
    ['src/wm/sensors/keyboard.ts', "export * from '../../shortcuts'", false],
    ['src/wm/view/views.ts', "void import('../../option-key')", false],
    ['src/wm/core.ts', "export * from './engine/engine'", true],
    ['src/wm/core.ts', "export type { HostedKeys } from './sensors/shortcuts'", false],
    ['src/wm/contract.ts', "import './wm.css'", false],
    ['src/wm/engine/probe.ts', "import './theme.css'", false],
    ['src/wm/engine/probe.ts', "import type { Document } from '../index'", false],
    ['src/wm/engine/probe.ts', "void import('../view/frames')", false],
    ['src/wm/engine/probe.ts', "export * from '../contract'", true],
    ['src/ui/shell/probe.ts', "import '../../wm/core'", true],
    ['src/compositor/probe.ts', "import type { Size } from '../wm/engine/geometry'", false],
    ['tests/consumers/probe.ts', "import type { PromptBuilder } from '../../src/ui'", true],
    ['tests/consumers/probe.ts', "import { createShellHost } from '../../src/ui/host'", true],
    ['tests/consumers/probe.ts', "import '../../src/ui/page-host'", false],
    ['tests/consumers/probe.ts', "import { defaultTopBar } from '../../src/ui/defaults'", true],
    [
      'tests/consumers/probe.ts',
      "import { defaultPrompts } from '../../src/ui/shared-defaults'",
      true,
    ],
    ['tests/consumers/probe.ts', "import '../../src/ui/shell.css'", true],
    ['tests/consumers/probe.ts', "import '../../src/ui/defaults.css'", true],
    ['tests/consumers/probe.ts', "import '../../src/style.css'", false],
    ['tests/consumers/probe.ts', "import '../../src/ui/shell/private.css'", false],
    ['tests/consumers/probe.ts', "void import('../../src/ui/private.css?inline')", false],
    ['tests/consumers/probe.ts', "import '../../src/ui/confirm-bar'", false],
    ['tests/consumers/probe.ts', "type X = import('../../src/ui/recovery').Recovery", false],
    ['tests/consumers/probe.ts', "import '../../src/wm/wm.css'", true],
    ['tests/consumers/probe.ts', "import '../../src/wm/defaults.css'", true],
    ['tests/consumers/probe.ts', "import {defaultFrame} from '../../src/wm/defaults'", true],
    ['tests/consumers/probe.ts', "import '../../src/wm/view/default-hint'", false],
    ['tests/consumers/probe.ts', "import type { WmFrame } from '../../src/wm'", true],
    ['tests/consumers/probe.ts', "type X = import('../../src/wm/engine/frame').WmFrame", false],
    ['tests/consumers/probe.ts', "void import('../../src/wm/../ui/desktop.ts')", false],
    ['tests/consumers/probe.ts', 'void import(chunk)', false],
    ['tests/consumers/probe.ts', "export { screen } from '../e2e/workspace'", false],
    ['tests/consumers/probe.ts', "const x = require('../../src/session/browser')", false],
    ['tests/consumers/probe.ts', "export * from './tabs'", true],
    ['tests/consumers/solid.ts', "import { render } from '@solidjs/web'", true],
    ['tests/consumers/solid.ts', "import { onSettled } from 'solid-js'", true],
    ['tests/consumers/solid.ts', "import type { ShellHost } from '../../src/ui'", true],
    ['tests/consumers/solid.ts', "import '../../src/ui/shell/private.css'", false],
    ['tests/consumers/solid.ts', "void import('solid-js/web')", false],
    ['tests/consumers/probe.ts', "void import('@solidjs/web')", false],
    ['src/ui/desktop.ts', "import type { Accessor } from 'solid-js'", false],
    ['tests/unit/desktop/probe.ts', "import { createRoot } from 'solid-js'", false],
    ['src/desktop/test.tsx', "import { createSignal } from 'solid-js'", true],
    ['src/desktop/test.tsx', "import { X } from '@lucide/solid'", false],
    ['src/desktop/test.tsx', "import type { LucideIcon } from '@lucide/solid'", true],
    ['src/desktop/test.tsx', "import X from '@lucide/solid/icons/x'", true],
    ['src/desktop/test.tsx', "import { X } from '@lucide/solid/icons/index'", false],
    ['desktop-preview/main.tsx', "export { FileText } from '@lucide/solid/icons'", false],
    ['desktop-preview/main.tsx', "void import('@lucide/solid')", false],
    ['desktop-preview/main.tsx', "import { render } from '@solidjs/web'", true],
    ['desktop-preview/files-consumer.tsx', "import '@solidjs/diagnostics/browser'", true],
    ['desktop-preview/main.ts', "import '@solidjs/diagnostics/browser'", false],
    ['tests/desktop/solid.dev.ts', "import '@solidjs/diagnostics/playwright'", true],
    ['tests/desktop/solid.dev.ts', "import '@solidjs/diagnostics/browser'", false],
    ['src/desktop/host.ts', "import '@solidjs/diagnostics'", false],
    ['src/main.ts', "void import('@solidjs/web')", false],
    ['src/ui/probe.ts', "export * from '@solidjs/web/storage'", false],
    ['tests/e2e/probe.ts', "import '../../src/ui/controller.ts?raw'", false],
    ['tests/e2e/probe.ts', 'void import(url)', false],
    ['tests/unit/probe.ts', "void import(join(stage, 'server.ts'))", true],
    ['tests/unit/probe.ts', "void import('../../src/ui/controller')", false],
    ['src/main.ts', "void import('./ui/page')", true],
    ['src/main.ts', "void import('./ui/console')", true],
    ['src/main.ts', "void import('./ui/desktop')", true],
    ['src/main.ts', "import { desktopTarget } from './ui/desktop'", false],
    ['src/main.ts', "export { consoleTarget } from './ui/console'", false],
    ['src/ui/page.ts', "export { visibleLines } from './controller'", true],
    ['src/ui/page.ts', "export { desktopSnapshot } from './desktop'", false],
    ['src/ui/page.ts', "export * from './desktop'", false],
    ['src/ui/desktop.ts', "import './controller'", false],
    ['src/ui/console.ts', "void import('./desktop')", false],
    ['src/ui/console.ts', "export * from './desktop'", false],
    ['src/ui/page.ts', "void import('./console')", false],
    ['src/ui/page-host.ts', "export * from './page'", false],
    ['tests/unit/probe.ts', "void import('../../src/ui/console')", false],
    ['tests/unit/probe.ts', "export * from '../../src/ui/desktop'", false],
    [
      'tests/unit/page-host-startup.test.ts',
      "import { desktopTarget } from '../../src/ui/desktop'",
      true,
    ],
    [
      'tests/unit/page-host-shutdown.test.ts',
      "import { consoleTarget } from '../../src/ui/console'",
      true,
    ],
    ['tests/unit/page-host-shutdown.test.ts', "void import('../../src/ui/desktop')", false],
    ['src/main.ts', "void import('./desktop/host')", true],
    ['src/bootloader/menu.ts', "void import('../desktop/host')", false],
    ['src/ui/page-host.ts', "import '../desktop/host'", false],
    ['src/ui/session-start.ts', "void import('../session/browser')", true],
    ['src/ui/desktop.ts', "void import('../session/browser')", false],
    ['src/ui/session-start.ts', "void import('./controller')", false],
    ['tests/e2e/update-servers.ts', "function serve() { import(join(root, 'server.ts')) }", true],
    ['tests/e2e/update-servers.ts', 'function serve() { import(url) }', false],
    ['tests/e2e/update-servers.ts', "function other() { import(join(root, 'server.ts')) }", false],
    ['tests/e2e/probe.ts', "function serve() { import(join(root, 'server.ts')) }", false],
  ] as const)('%s checks %s', (path, text, allowed) => {
    expect(violations(path, text).length === 0).toBe(allowed)
  })

  test('only the desktop and workspace drivers import built page chunks by URL', () => {
    const rejected: string[] = []
    const sources = new Bun.Glob('{src,tests,desktop-preview}/**/*.{ts,tsx}')
    for (const file of sources.scanSync(REPO)) {
      const text = readFileSync(join(REPO, file), 'utf8')
      for (const spec of violations(file, text)) rejected.push(`${file}: ${spec}`)
    }
    expect(rejected.toSorted()).toEqual([
      'tests/e2e/desktop.ts: computed import in loadDesktopModule',
      'tests/e2e/workspace.ts: computed import in current',
      'tests/e2e/workspace.ts: computed import in visibleLines',
    ])
  })
})
