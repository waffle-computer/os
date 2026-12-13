import { base, basePackages } from '@waffle-os/base'
import { diffutils } from '@waffle-os/diffutils'
import { jq } from '@waffle-os/jq'
import { createPythonPackage } from '@waffle-os/python'
import type { Runtime, SpawnCommandOptions } from '@waffle-os/runtime'
import type { ProgramPackage } from '@waffle-os/runtime/programs'
import { tar } from '@waffle-os/tar'
import { PYTHON_MANIFEST } from './assets'
import { HOME } from './storage'

const SEPARATOR = ':'
const FILE = 'file'

export type CaptureOptions = Pick<SpawnCommandOptions, 'stdin' | 'deadlineMs'>

function candidates(name: string, path: string, cwd: string) {
  if (name.startsWith('/')) return [name]
  if (name.includes('/')) return [`${cwd}/${name}`]
  return path.split(SEPARATOR).map((directory) => {
    const prefix = directory.startsWith('/') ? directory : `${cwd}/${directory}`
    return `${prefix.replace(/\/+$/, '')}/${name}`
  })
}

async function spawnCaptured(
  runtime: Runtime,
  path: string,
  args: readonly string[],
  options: SpawnCommandOptions,
  signal: AbortSignal,
) {
  const command = runtime.spawn(path, args, options)
  const stop = () => {
    void command.kill()
  }
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  try {
    return await command.result
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

export async function registerPrograms(runtime: Runtime) {
  const python = createPythonPackage(runtime, { payloadUrl: `/${PYTHON_MANIFEST}` })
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

  async function run(
    name: string,
    args: readonly string[],
    options: CaptureOptions,
    signal: AbortSignal,
  ) {
    for (const path of candidates(name, defaults.env.PATH, defaults.cwd)) {
      if (!name.includes('/') && (await runtime.filesystem.resolvePath(path))?.kind !== FILE)
        continue
      signal.throwIfAborted()
      return spawnCaptured(runtime, path, args, { ...defaults, ...options }, signal)
    }
    throw new Error(`Command not found: ${name}`)
  }

  return { defaults, list, install, run }
}
export type ProgramImage = Awaited<ReturnType<typeof registerPrograms>>
