import { HOME } from '../storage'

export const HOME_PATH = '~'
const PREFIX = HOME_PATH + '/'
const names = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function validName(name: string) {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    name.isWellFormed() &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  )
}

/** Translate shell paths to Files paths. The rooted filesystem still checks each lookup. */
export function homePath(path: string, cwd = HOME): string | undefined {
  if (!path || /^[a-z][a-z\d+.-]*:/i.test(path)) return
  if (path === HOME_PATH || path.startsWith(PREFIX)) path = HOME + path.slice(HOME_PATH.length)
  const absolute = path.startsWith('/') ? path : cwd + '/' + path
  if (absolute === HOME) return HOME_PATH
  if (!absolute.startsWith(HOME + '/')) return
  const parts = [HOME_PATH]
  for (const name of absolute.slice(HOME.length + 1).split('/')) {
    if (!name || name === '.') continue
    if (name === '..' && parts.length === 1) return
    if (name === '..') {
      parts.pop()
      continue
    }
    if (!validName(name)) return
    parts.push(name)
  }
  return parts.join('/')
}

export function child(parent: string, name: string) {
  if (!validName(name) || !name.trim())
    throw new Error('Enter a name without slashes, other than . or ..')
  return parent + '/' + name
}

// Only the session translates display paths into arguments for the confined root.
export function relative(path: string) {
  if (!path.startsWith(PREFIX)) throw new Error('Choose a path inside Home.')
  const value = path.slice(PREFIX.length)
  if (!value.split('/').every(validName)) throw new Error('Invalid path inside Home.')
  return value
}

export function filename(bytes: Uint8Array) {
  try {
    return names.decode(bytes)
  } catch {
    // A replacement character could address a different file.
    return undefined
  }
}
