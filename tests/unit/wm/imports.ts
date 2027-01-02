import { posix } from 'node:path'
import { parseSync, Visitor, type Expression } from 'oxc-parser'

const CORE = /^src\/wm\/(?:core|contract|engine\/[\w-]+)$/
const WM = 'src/wm'
const CONSUMERS = 'tests/consumers/'
const SOLID = CONSUMERS + 'solid.ts'
const SOLID_PACKAGES = new Set(['solid-js', '@solidjs/web'])
// Vite serves every JSX module in the catalogue. Import @lucide/solid/icons/<name> instead.
const ICON_CATALOGUES = new Set(['@lucide/solid', '@lucide/solid/icons'])
const DIAGNOSTICS_OWNERS = new Map([
  ['@solidjs/diagnostics', 'tests/desktop/solid.dev.ts'],
  ['@solidjs/diagnostics/playwright', 'tests/desktop/solid.dev.ts'],
  ['@solidjs/diagnostics/browser', 'desktop-preview/files-consumer.tsx'],
])
const PUBLIC = new Set([
  WM,
  'src/ui',
  'src/ui/host',
  'src/ui/defaults',
  'src/ui/shared-defaults',
  'src/ui/shell.css',
  'src/ui/defaults.css',
  'src/wm/contract',
  'src/wm/core',
  'src/wm/wm.css',
  'src/wm/defaults',
  'src/wm/defaults.css',
])
const PAGE = 'src/ui/page'
const CONSOLE = 'src/ui/console'
const DESKTOP = 'src/ui/desktop'
const STARTUP_TEST = 'tests/unit/page-host-startup.test.ts'
const TARGET_TESTS = new Map([
  [
    CONSOLE,
    new Set([
      STARTUP_TEST,
      'tests/unit/page-host-shutdown.test.ts',
      'tests/unit/terminals.test.ts',
      'tests/unit/fixtures/console-page.ts',
      'tests/unit/console-early-input.test.ts',
    ]),
  ],
  [
    DESKTOP,
    new Set([
      STARTUP_TEST,
      'tests/unit/desktop-presentation.test.ts',
      'tests/unit/desktop/live-harness.ts',
      'tests/unit/desktop/live.test.ts',
    ]),
  ],
])
const WM_SHARED = new Map([
  ['src/wm/index.ts', '../option-key'],
  ['src/wm/input.ts', '../option-key'],
  ['src/wm/sensors/shortcuts.ts', '../../shortcuts'],
])
const CHUNK_OWNERS = new Map([
  ['src/bootloader/bootloader', 'src/main.ts'],
  ['src/desktop/host', 'src/main.ts'],
  [PAGE, 'src/main.ts'],
  [CONSOLE, 'src/main.ts'],
  [DESKTOP, 'src/main.ts'],
  ['src/session/browser', 'src/ui/session-start.ts'],
])
const DYNAMIC = 'computed import in '

/** Includes erased imports and re-exports, which are absent from the built graph. */
export function violations(file: string, text: string): string[] {
  const result: string[] = []
  const callers: string[] = []
  const record = (source: Expression, typeOnly = false, lazy = false) => {
    const spec =
      source.type === 'Literal' && typeof source.value === 'string'
        ? source.value
        : DYNAMIC + (callers.at(-1) ?? '<module>')
    if (!allowed(file, spec, typeOnly, lazy)) result.push(spec)
  }
  const parsed = parseSync(file, text)
  if (parsed.errors.length) throw new Error(`${file}: ${parsed.errors[0]!.message}`)
  new Visitor({
    FunctionDeclaration: ({ id }) => {
      callers.push(id?.name ?? '<anonymous>')
    },
    'FunctionDeclaration:exit': () => {
      callers.pop()
    },
    ImportDeclaration: ({ source, importKind }) => record(source, importKind === 'type'),
    ExportNamedDeclaration: ({ source, exportKind }) => {
      if (source) record(source, exportKind === 'type')
    },
    ExportAllDeclaration: ({ source, exportKind }) => record(source, exportKind === 'type'),
    ImportExpression: ({ source }) => {
      // The update harness starts the staged server on disk, outside the browser.
      if (
        file === 'tests/e2e/update-servers.ts' &&
        callers.at(-1) === 'serve' &&
        text.slice(source.start, source.end) === "join(root, 'server.ts')"
      )
        return
      record(source, false, true)
    },
    TSImportType: ({ source }) => record(source, true),
    TSExternalModuleReference: ({ expression }) => record(expression),
    CallExpression: ({ callee, arguments: args }) => {
      if (callee.type !== 'Identifier' || callee.name !== 'require') return
      const first = args[0]
      if (first && first.type !== 'SpreadElement') record(first)
    },
  }).visit(parsed.program)
  return result
}

function pathOf(file: string, spec: string): string {
  const path = spec.startsWith('.')
    ? posix.join(posix.dirname(file), spec)
    : spec.replace(/^\//, '')
  return path
    .replace(/[?#].*$/, '')
    .replace(/\.[jt]s$/, '')
    .replace(/\/index$/, '')
}

function allowed(file: string, spec: string, typeOnly: boolean, lazy: boolean): boolean {
  // Unit tests load staged server files from disk. Only browser code loads live page chunks by URL.
  const unit = file.startsWith('tests/unit/')
  if (spec.startsWith(DYNAMIC)) return unit
  const diagnosticsOwner = DIAGNOSTICS_OWNERS.get(spec)
  if (diagnosticsOwner) return file === diagnosticsOwner
  if (SOLID_PACKAGES.has(spec))
    return file === SOLID || file.startsWith('src/desktop/') || file.startsWith('desktop-preview/')
  if (/^(?:solid-js|@solidjs)(?:[/?#]|$)/.test(spec)) return false
  const target = pathOf(file, spec)
  if (!typeOnly && ICON_CATALOGUES.has(target)) return false
  if (file.startsWith(CONSUMERS)) {
    return spec.startsWith('.') && (target.startsWith(CONSUMERS) || PUBLIC.has(target))
  }
  if (CORE.test(file.replace(/\.ts$/, ''))) return CORE.test(target) && spec.startsWith('.')
  if (file.startsWith(WM + '/'))
    return (
      target.startsWith(WM + '/') || spec === '@shaulavo/hotkeys' || WM_SHARED.get(file) === spec
    )
  if (target === 'src/ui/controller') return file === PAGE + '.ts'
  if (TARGET_TESTS.get(target)?.has(file)) return true
  const owner = CHUNK_OWNERS.get(target)
  if (owner) return file === owner && (typeOnly || lazy)
  if (unit) return true
  if (target.startsWith(WM + '/')) return PUBLIC.has(target)
  return true
}
