import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const ASSETS_DIR = 'dist/assets'
const JS_EXTENSION = '.js'
const WORKER_URL_PATTERN =
  /new Worker\(\s*new URL\(\s*['"`](?:\.\/|\/?assets\/)([^'"`#?]+\.js)['"`]/g
const BARE_EXPORT_PATTERN = /^export\s*(?:\{|\*)/m

const DISPLAY_WORKER_PREFIX = 'service-worker-'
const PROGRAM_WORKER_PREFIX = 'worker-'
const GRAPHICS_CHUNK = /^\.\/calls-[\w-]+\.js$/

const EXPECTED_WORKER_PREFIXES = [
  'compositor-worker-',
  'disk-worker-',
  DISPLAY_WORKER_PREFIX,
  'runner-',
  'support-',
  PROGRAM_WORKER_PREFIX,
] as const

const transpiler = new Bun.Transpiler({ loader: 'js' })

function readAssetScripts(): Map<string, string> {
  const files = readdirSync(ASSETS_DIR)
    .filter((name) => name.endsWith(JS_EXTENSION))
    .toSorted()
  const sources = new Map<string, string>()
  for (const file of files) {
    sources.set(file, readFileSync(join(ASSETS_DIR, file), 'utf8'))
  }
  return sources
}

function collectWorkerUrls(source: string, discovered: Set<string>): void {
  for (const match of source.matchAll(WORKER_URL_PATTERN)) {
    const target = match[1]
    if (target) discovered.add(target)
  }
}

function discoverWorkerEntries(scripts: ReadonlyMap<string, string>): string[] {
  const discovered = new Set<string>()
  for (const source of scripts.values()) {
    collectWorkerUrls(source, discovered)
  }
  return Array.from(discovered).toSorted()
}

function stripSpecifierQuery(specifier: string): string {
  const queryIndex = specifier.search(/[?#]/)
  if (queryIndex < 0) return specifier
  return specifier.slice(0, queryIndex)
}

function hasAnyExportClause(source: string): boolean {
  if (transpiler.scan(source).exports.length > 0) return true
  return BARE_EXPORT_PATTERN.test(transpiler.transformSync(source))
}

function collectChunkBackImports(
  file: string,
  source: string,
  workerEntries: ReadonlySet<string>,
  violations: string[],
): void {
  for (const entry of transpiler.scan(source).imports) {
    const target = basename(stripSpecifierQuery(entry.path))
    if (!workerEntries.has(target)) continue
    violations.push(`${file} imports ${target} (${entry.kind})`)
  }
}

function findWorkerBackImports(
  scripts: ReadonlyMap<string, string>,
  workerEntries: ReadonlySet<string>,
): string[] {
  const violations: string[] = []
  for (const [file, source] of scripts) {
    collectChunkBackImports(file, source, workerEntries, violations)
  }
  return violations
}

test('only the display service and the program Worker can load more scripts', () => {
  const scripts = readAssetScripts()
  const split = discoverWorkerEntries(scripts).filter(
    (entry) => transpiler.scan(scripts.get(entry) ?? '').imports.length > 0,
  )

  expect(split).toEqual([
    expect.stringMatching(new RegExp(`^${DISPLAY_WORKER_PREFIX}`)),
    expect.stringMatching(new RegExp(`^${PROGRAM_WORKER_PREFIX}`)),
  ])
  const program = scripts.get(split[1]!)!
  const { imports } = transpiler.scan(program)
  expect(imports).toEqual([{ kind: 'dynamic-import', path: expect.stringMatching(GRAPHICS_CHUNK) }])
  const graphics = scripts.get(basename(imports[0]!.path))
  expect(graphics).toBeDefined()
  const client = transpiler.scan(graphics!)
  expect(client.imports).toEqual([])
  expect(client.exports.toSorted()).toEqual(['append', 'close', 'completions', 'open', 'payload'])
})

test('emitted worker entries emit zero export clauses and are never imported by other chunks', () => {
  const scripts = readAssetScripts()
  const workerEntries = discoverWorkerEntries(scripts)
  const workerEntrySet = new Set(workerEntries)

  for (const prefix of EXPECTED_WORKER_PREFIXES) {
    expect(
      workerEntries.some((entry) => entry.startsWith(prefix)),
      `missing emitted worker entry matching ${prefix}* in ${ASSETS_DIR}`,
    ).toBe(true)
  }

  const exportingWorkers: string[] = []
  for (const entry of workerEntries) {
    const source = scripts.get(entry)
    expect(source, `worker entry ${entry} missing from ${ASSETS_DIR}`).toBeDefined()
    if (source && hasAnyExportClause(source)) {
      exportingWorkers.push(entry)
    }
  }

  expect(exportingWorkers).toEqual([])
  expect(findWorkerBackImports(scripts, workerEntrySet)).toEqual([])
})
