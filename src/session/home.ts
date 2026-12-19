import {
  Errno,
  type RootedFilesystem,
  type RuntimeFilesystem,
  type VfsPathStat,
} from '@waffle-os/runtime'
import { type HomeDefault, Mode } from './catalog'
import { conflict, encode, errno, Kind, rooted, stat, sync } from './disk'

export const HOME_PARENT = 'home'
const USER = 'user'
export const HOME_ENTRY = HOME_PARENT + '/' + USER

const GUEST = 1000
const PRIVATE_FILE = 0o600
const SUPPORT_MOUNTS = ['dev', 'proc', 'run', 'tmp']
const CONFIG_PATH = /^\.config\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/

function checkWriter(fs: RuntimeFilesystem, signal: AbortSignal) {
  signal.throwIfAborted()
  if (fs.ownershipLost) throw new Error('Lost ownership while creating the home directory.')
}

function guestOwned(entry: VfsPathStat, kind: VfsPathStat['kind'], mode: number) {
  return (
    entry.kind === kind &&
    entry.uid === GUEST &&
    entry.gid === GUEST &&
    (entry.mode & Mode.Permissions) === mode
  )
}

async function blank(root: RootedFilesystem) {
  const entry = await root.stat('.', { follow: false })
  if (!guestOwned(entry, Kind.Directory, Mode.Executable)) return false
  // Count raw entries. An unfamiliar name need not even be valid UTF-8.
  let count = 0
  for await (const page of root.readdir('.')) {
    count += page.length
    if (count > SUPPORT_MOUNTS.length) return false
  }
  if (count !== SUPPORT_MOUNTS.length) return false
  // A real mount refuses a confined walk. A directory or link of the same name is disk state.
  for (const mount of SUPPORT_MOUNTS) {
    try {
      await stat(root, mount)
      return false
    } catch (error) {
      if (errno(error) !== Errno.EXDEV) throw error
    }
  }
  return true
}

async function createDirectory(
  fs: RuntimeFilesystem,
  root: RootedFilesystem,
  path: string,
  mode: number,
  signal: AbortSignal,
) {
  if (await stat(root, path)) throw conflict(path)
  checkWriter(fs, signal)
  await fs.mkdirp('/' + path)
  const created = await root.stat(path, { follow: false })
  if (!guestOwned(created, Kind.Directory, Mode.Executable)) throw conflict(path)
  if (mode === Mode.Executable) return
  checkWriter(fs, signal)
  await root.chmod(path, mode, { ifVersion: created.version })
  if (!guestOwned(await root.stat(path, { follow: false }), Kind.Directory, mode))
    throw conflict(path)
}

async function populate(
  fs: RuntimeFilesystem,
  root: RootedFilesystem,
  draft: string,
  initial: HomeDefault,
  signal: AbortSignal,
) {
  let parent = draft + '/' + USER
  await createDirectory(fs, root, parent, Mode.Executable, signal)
  const parts = initial.path.split('/')
  const file = parts.pop()!
  for (const part of parts) {
    parent += '/' + part
    await createDirectory(fs, root, parent, Mode.Private, signal)
  }
  const path = parent + '/' + file
  const bytes = encode(initial.text)
  checkWriter(fs, signal)
  await fs.writeFile('/' + path, bytes, { mode: PRIVATE_FILE, exclusive: true })
  const entry = await root.stat(path, { follow: false })
  if (!guestOwned(entry, Kind.File, PRIVATE_FILE)) throw conflict(path)
  const saved = await root.readFile(path, { maxBytes: bytes.length })
  if (saved.bytes.length !== bytes.length || !bytes.every((byte, i) => saved.bytes[i] === byte))
    throw conflict(path)
}

/** Called by the exclusive startup writer, before any guest or image installation. */
export async function initializeHome(
  fs: RuntimeFilesystem,
  initial: HomeDefault,
  signal: AbortSignal,
): Promise<boolean> {
  checkWriter(fs, signal)
  const { path, text } = initial
  const published = await rooted(fs, async (root) => {
    if (!(await blank(root))) return false
    if (!CONFIG_PATH.test(path)) throw new Error('Invalid default configuration path.')
    const draft = '.home-' + crypto.randomUUID()
    await createDirectory(fs, root, draft, Mode.Executable, signal)
    try {
      await populate(fs, root, draft, { path, text }, signal)
      checkWriter(fs, signal)
    } catch (error) {
      if (!signal.aborted && !fs.ownershipLost) await root.unlink(draft, { recursive: true })
      throw error
    }
    // From the rename onward a lost answer may mean success. Never undo it on error.
    await root.rename(draft, HOME_PARENT, { noReplace: true })
    checkWriter(fs, signal)
    await sync(root)
    return true
  })
  checkWriter(fs, signal)
  return published
}
