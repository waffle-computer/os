import {
  Errno,
  type RootedFilesystem,
  type RuntimeFilesystem,
  type VfsPathStat,
} from '@waffle-os/runtime'
import { CONTROL, type HomeDefault, Mode } from '../catalog'
import { conflict, encode, errno, Kind, rooted, stat, sync } from '../disk'

export const HOME_PARENT = 'home'
const USER = 'user'
export const HOME_ENTRY = HOME_PARENT + '/' + USER

const GUEST = 1000
const BASHRC_PATH = '/.bashrc'
const BASHRC = 'if ! shopt -q login_shell; then . /etc/bashrc; fi\n'
const PRIVATE_FILE = 0o600
const CONFIG = '.config'
const SUPPORT_MOUNTS = ['dev', 'proc', 'run']
const FIRST_ENTRIES = new Set(SUPPORT_MOUNTS.concat('etc', HOME_PARENT, 'tmp', 'usr', 'work'))
const decoder = new TextDecoder()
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
  if (await stat(root, CONTROL)) return false
  if ((await stat(root, HOME_PARENT))?.kind !== Kind.Directory) return false
  const home = await stat(root, HOME_ENTRY)
  if (!home || !guestOwned(home, Kind.Directory, Mode.Executable)) return false
  for await (const page of root.readdir(HOME_ENTRY)) if (page.length) return false
  for await (const page of root.readdir('.')) {
    if (page.some((entry) => !FIRST_ENTRIES.has(decoder.decode(entry.name)))) return false
  }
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
  signal: AbortSignal,
) {
  if (await stat(root, path)) throw conflict(path)
  checkWriter(fs, signal)
  await fs.mkdirp('/' + path)
  const created = await root.stat(path, { follow: false })
  if (!guestOwned(created, Kind.Directory, Mode.Executable)) throw conflict(path)
  checkWriter(fs, signal)
  await root.chmod(path, Mode.Private, { ifVersion: created.version })
  if (!guestOwned(await root.stat(path, { follow: false }), Kind.Directory, Mode.Private))
    throw conflict(path)
}

async function populate(
  fs: RuntimeFilesystem,
  root: RootedFilesystem,
  draft: string,
  initial: HomeDefault,
  signal: AbortSignal,
) {
  let parent = draft
  const parts = initial.path.slice(CONFIG.length + 1).split('/')
  const file = parts.pop()!
  for (const part of parts) {
    parent += '/' + part
    await createDirectory(fs, root, parent, signal)
  }
  await stageFile(fs, root, parent + '/' + file, initial.text, signal)
}

async function stageFile(
  fs: RuntimeFilesystem,
  root: RootedFilesystem,
  path: string,
  text: string,
  signal: AbortSignal,
) {
  const bytes = encode(text)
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
  profile: HomeDefault | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  checkWriter(fs, signal)
  const initial = profile && { path: profile.path, text: profile.text }
  const published = await rooted(fs, async (root) => {
    if (!(await blank(root))) return false
    if (initial && !CONFIG_PATH.test(initial.path))
      throw new Error('Invalid default configuration path.')
    const draft = HOME_ENTRY + '/.config-' + crypto.randomUUID()
    await createDirectory(fs, root, draft, signal)
    try {
      if (initial) await populate(fs, root, draft, initial, signal)
      await stageFile(fs, root, draft + BASHRC_PATH, BASHRC, signal)
      checkWriter(fs, signal)
    } catch (error) {
      if (!signal.aborted && !fs.ownershipLost) await root.unlink(draft, { recursive: true })
      throw error
    }
    // From the rename onward a lost answer may mean success. Never undo it on error.
    await root.rename(draft + BASHRC_PATH, HOME_ENTRY + BASHRC_PATH, { noReplace: true })
    checkWriter(fs, signal)
    if (initial) await root.rename(draft, HOME_ENTRY + '/' + CONFIG, { noReplace: true })
    else await root.rmdir(draft)
    checkWriter(fs, signal)
    await sync(root)
    return true
  })
  checkWriter(fs, signal)
  return published
}
