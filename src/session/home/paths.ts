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
