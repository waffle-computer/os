import { Errno, type RuntimeFilesystem, type SpawnCommandOptions } from '@waffle-os/runtime'
import { IMAGES, ShellFamily, member, type Unit } from './catalog'
import type { PreviewDemos } from './demos'
import { errno, Kind } from './disk'
import type { Provisioner } from './provision'
import { DIRECTORY, HOME } from './storage'

export const defaults = {
  cwd: HOME,
  env: {
    HOME,
    TERM: 'xterm-256color',
    TERMCAP: 'xterm-256color|xterm:co#80:li#24:am:ce=\\E[K:up=\\E[A:le=^H:cl=\\E[H\\E[2J:',
    SHELL: '/bin/dash',
    PATH: '/usr/bin:/bin',
    XDG_RUNTIME_DIR: '/run/user/1000',
    WAYLAND_DISPLAY: 'wayland-0',
  },
}
const SEPARATOR = ':'
export const SHELL_FAMILIES: ReadonlySet<string> = new Set([ShellFamily.Dash, ShellFamily.Bash])

export function isSystemShellUnit(unit: Unit) {
  return SHELL_FAMILIES.has(unit.family)
}

export type CaptureOptions = Pick<SpawnCommandOptions, 'stdin' | 'deadlineMs'> & {
  signal?: AbortSignal
}

export interface LookupResult {
  readonly selected: Provisioner['record']
  readonly path?: string
  readonly systemShell: boolean
}

function candidates(name: string, path: string | undefined, cwd: string) {
  if (name.startsWith('/')) return [name]
  if (name.includes('/')) return [cwd + '/' + name]
  if (path === undefined) return []
  return path
    .split(SEPARATOR)
    .filter(Boolean)
    .map((directory) => {
      const prefix = directory.startsWith('/') ? directory : cwd + '/' + directory
      return prefix.replace(/\/+$/, '') + '/' + name
    })
}
async function follow(fs: RuntimeFilesystem, path: string) {
  try {
    return (await fs.stat(path, { follow: true }))?.kind
  } catch (error) {
    if (errno(error) === Errno.ENOTDIR || errno(error) === Errno.ELOOP) return
    throw error
  }
}

function normalizeCandidate(candidate: string) {
  return candidate.replace(/\/+/g, '/').replace(/\/(?:\.\/)+/g, '/')
}

function allInstalled(programs: Provisioner) {
  return programs.image.units.every((unit) => programs.installed(unit))
}

function pendingUnits(programs: Provisioner, unit: Unit | undefined, exists: boolean) {
  if (!unit) return undefined
  if (isSystemShellUnit(unit)) {
    if (!exists && programs.installed(unit)) return undefined
    return allInstalled(programs) ? undefined : programs.image.units
  }
  if (exists || programs.installed(unit)) return undefined
  return [unit]
}

function isKnownImageCommand(programs: Provisioner, name: string) {
  return programs.image.units.some(
    (entry) =>
      entry.name === name || member(entry, '/usr/bin/' + name) || member(entry, '/bin/' + name),
  )
}

export async function lookup(
  fs: RuntimeFilesystem,
  programs: Provisioner,
  name: string,
  path: string | undefined,
  cwd: string,
  signal: AbortSignal,
  demos?: PreviewDemos,
): Promise<LookupResult> {
  const selected = programs.record
  const searchPaths = candidates(name, path, cwd)
  let matchedKnownUnit = false
  for (const candidate of searchPaths) {
    signal.throwIfAborted()
    const exists = (await follow(fs, candidate)) === Kind.File
    const unit = programs.image.units.find((entry) => member(entry, normalizeCandidate(candidate)))
    if (unit) matchedKnownUnit = true
    const required = pendingUnits(programs, unit, exists)
    if (required) {
      await programs.wait(required, signal)
      return lookup(fs, programs, name, path, cwd, signal, demos)
    }
    if (exists)
      return {
        selected,
        path: candidate,
        systemShell: unit !== undefined && isSystemShellUnit(unit),
      }
  }
  const canTryDemo =
    demos !== undefined &&
    searchPaths.length > 0 &&
    !name.includes('/') &&
    !matchedKnownUnit &&
    !isKnownImageCommand(programs, name)
  if (canTryDemo) {
    const demoPath = await demos.resolve(fs, name, signal)
    if (demoPath) return { selected, path: demoPath, systemShell: false }
  }
  return { selected, path: undefined, systemShell: false }
}

export async function directory(fs: RuntimeFilesystem, path: string, cwd: string) {
  const parts: string[] = []
  const invalid = () => new Error('Not a directory: ' + path)
  if (!path) throw invalid()
  async function validate() {
    const logical = '/' + parts.join('/')
    if (logical.startsWith('/' + IMAGES + '/') || (await follow(fs, logical)) !== DIRECTORY)
      throw invalid()
    return logical
  }
  const absolute = path.startsWith('/') ? path : cwd + '/' + path
  for (const part of absolute.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      await validate()
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return validate()
}
