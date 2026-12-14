import { Errno, type RuntimeFilesystem, type SpawnCommandOptions } from '@waffle-os/runtime'
import { IMAGES, member } from './catalog'
import { errno, Kind } from './disk'
import type { Provisioner } from './provision'
import { DIRECTORY, HOME } from './storage'

export const defaults = {
  cwd: HOME,
  env: {
    HOME,
    TERM: 'xterm-256color',
    PATH: '/usr/bin:/bin',
    XDG_RUNTIME_DIR: '/run/user/1000',
    WAYLAND_DISPLAY: 'wayland-0',
  },
}
const SEPARATOR = ':'
export type CaptureOptions = Pick<SpawnCommandOptions, 'stdin' | 'deadlineMs'> & {
  signal?: AbortSignal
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
export async function lookup(
  fs: RuntimeFilesystem,
  programs: Provisioner,
  name: string,
  path: string | undefined,
  cwd: string,
  signal: AbortSignal,
): Promise<{ selected: Provisioner['record']; path?: string }> {
  const selected = programs.record
  for (const candidate of candidates(name, path, cwd)) {
    signal.throwIfAborted()
    if ((await follow(fs, candidate)) === Kind.File) return { selected, path: candidate }
    const logical = candidate.replace(/\/(?:\.\/)+/g, '/').replace(/\/+/g, '/')
    const unit = programs.image.units.find((unit) => member(unit, logical))
    if (!unit || programs.installed(unit)) continue
    await programs.wait([unit], signal)
    return lookup(fs, programs, name, path, cwd, signal)
  }
  return { selected, path: undefined }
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
