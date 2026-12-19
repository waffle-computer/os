import { posix } from 'node:path'
import { parseSync, Visitor, type Expression } from 'oxc-parser'

const CORE = /^src\/wm\/(?:core|contract|engine\/[\w-]+)$/
const WM = 'src/wm'
const CONSUMERS = 'tests/consumers/'
const PUBLIC = new Set([WM, 'src/wm/core', 'src/wm/wm.css'])
const PAGE = 'src/ui/desktop'
const CHUNKS = new Set([PAGE, 'src/session/browser', 'src/ui/controller'])
const DYNAMIC = '<computed import>'

/** Includes erased imports and re-exports, which are absent from the built graph. */
function imports(file: string, text: string): string[] {
  const result: string[] = []
  const record = (source: Expression) => {
    if (source.type === 'Literal' && typeof source.value === 'string') {
      result.push(source.value)
      return
    }
    result.push(DYNAMIC)
  }
  const parsed = parseSync(file, text)
  if (parsed.errors.length) throw new Error(`${file}: ${parsed.errors[0]!.message}`)
  new Visitor({
    ImportDeclaration: ({ source }) => record(source),
    ExportNamedDeclaration: ({ source }) => {
      if (source) record(source)
    },
    ExportAllDeclaration: ({ source }) => record(source),
    ImportExpression: ({ source }) => record(source),
    TSImportType: ({ source }) => record(source),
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
  return path.replace(/\.[jt]s$/, '').replace(/\/index$/, '')
}

function allowed(file: string, spec: string): boolean {
  const target = pathOf(file, spec)
  if (file.startsWith(CONSUMERS)) {
    return spec.startsWith('.') && (target.startsWith(CONSUMERS) || PUBLIC.has(target))
  }
  if (CORE.test(file.replace(/\.ts$/, ''))) return CORE.test(target) && spec.startsWith('.')
  if (file.startsWith(WM + '/')) return target.startsWith(WM + '/') || spec === '@shaulavo/hotkeys'
  if (CHUNKS.has(target))
    return file === PAGE + '.ts' || (target === PAGE && file === 'src/main.ts')
  if (target.startsWith(WM + '/')) return PUBLIC.has(target)
  return spec !== DYNAMIC
}

export function violations(file: string, text: string): string[] {
  return imports(file, text).filter((spec) => !allowed(file, spec))
}
