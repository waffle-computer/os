import { base, basePackages } from '@waffle-os/base'
import { diffutils } from '@waffle-os/diffutils'
import { jq } from '@waffle-os/jq'
import { createPythonPackage } from '@waffle-os/python'
import type { Runtime, SpawnCommandOptions } from '@waffle-os/runtime'
import type { ProgramPackage } from '@waffle-os/runtime/programs'
import { tar } from '@waffle-os/tar'
import { PYTHON_MANIFEST } from './assets'
import { awaitResult } from './foreground'
import { HOME } from './storage'

const SEPARATOR = ':'
const FILE = 'file'

export type CaptureOptions = Pick<SpawnCommandOptions, 'stdin' | 'deadlineMs'>

function candidates(name: string, path: string | undefined, cwd: string) {
  if (name.startsWith('/')) return [name]
  if (name.includes('/')) return [`${cwd}/${name}`]
  if (path === undefined) return []
  return path
    .split(SEPARATOR)
    .filter(Boolean)
    .map((directory) => {
      const prefix = directory.startsWith('/') ? directory : `${cwd}/${directory}`
      return `${prefix.replace(/\/+$/, '')}/${name}`
    })
}

async function interpreter(signal: AbortSignal) {
  const url = new URL('../../node_modules/@waffle-os/python/assets/python.wasm', import.meta.url)
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`Python interpreter fetch failed (${response.status})`)
  return new Uint8Array(await response.arrayBuffer())
}

export async function registerPrograms(runtime: Runtime) {
  const downloads = new AbortController()
  const python = createPythonPackage(runtime, {
    payloadUrl: `/${PYTHON_MANIFEST}`,
    source: () => interpreter(downloads.signal),
  })
  const roots: ProgramPackage[] = [base, diffutils, jq, tar, python]
  const { programs } = runtime
  await programs.onDemand(...roots)
  const defaults = {
    cwd: HOME,
    env: { HOME, TERM: 'xterm-256color', PATH: programs.path.join(SEPARATOR) },
  }
  // Waffle checks descriptor identity on preload. Keep the original families, including base's.
  const descriptors = roots.concat(basePackages)
  const packages = new Map(descriptors.map((pkg) => [pkg.name, pkg]))
  const families = descriptors.filter((pkg) => !pkg.packages)

  function packageFor(path: string) {
    return families.find((pkg) => pkg.programs.some((entry) => entry.path === path))?.name
  }

  function list() {
    return programs.status().map(({ name, path, aliases, state, mode }) => ({
      name,
      path,
      aliases,
      state,
      mode,
      package: packageFor(path),
    }))
  }

  async function install(name: string, effectivePath = defaults.env.PATH) {
    const pkg = packages.get(name)
    if (pkg) return programs.preload(pkg)
    for (const path of candidates(name, effectivePath, defaults.cwd)) {
      const handle = programs.get(path)
      if (handle) return handle.preload()
    }
    throw new Error(`Unknown package or program: ${name}`)
  }

  async function resolve(name: string, search: string | undefined, cwd: string) {
    for (const path of candidates(name, search, cwd)) {
      if (name.includes('/') || (await runtime.filesystem.resolvePath(path))?.kind === FILE)
        return path
    }
    return undefined
  }

  async function run(
    name: string,
    args: readonly string[],
    options: CaptureOptions,
    signal: AbortSignal,
  ) {
    const path = await resolve(name, defaults.env.PATH, defaults.cwd)
    signal.throwIfAborted()
    if (!path) throw new Error(`Command not found: ${name}`)
    return awaitResult(runtime.spawn(path, args, { ...defaults, ...options }), signal)
  }

  // Waffle cancels URL loads itself. Python owns a custom source and its stdlib
  // fetches. Start their cancellation when disposal begins, before Waffle joins loads.
  function cancelDownloads() {
    downloads.abort()
    return python.dispose?.()
  }

  return { defaults, list, install, run, resolve, cancelDownloads }
}
export type ProgramImage = Awaited<ReturnType<typeof registerPrograms>>
