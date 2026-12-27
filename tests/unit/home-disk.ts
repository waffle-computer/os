import {
  Errno,
  VfsErrnoError,
  type RootedFilesystem,
  type RuntimeFilesystem,
  type WriteFileOptions,
} from '@waffle-os/runtime'
import { createTestFilesystem } from '@waffle-os/runtime/testing/filesystem'
import { Mode } from '../../src/session/catalog'
import { encode, rooted } from '../../src/session/disk'

export const mounts = ['dev', 'proc', 'run']
export const initialEntries = mounts.concat('etc', 'home', 'tmp', 'work').toSorted()

async function writeFile(
  root: RootedFilesystem,
  path: string,
  content: Uint8Array | string,
  options?: WriteFileOptions,
) {
  const file = await root.open(path.slice(1), {
    access: 'write',
    create: true,
    exclusive: options?.exclusive,
    truncate: !options?.exclusive,
    mode: options?.mode,
  })
  try {
    await file.write(typeof content === 'string' ? encode(content) : content)
  } finally {
    await file.close()
  }
}

// The disk fixture has no support mounts and creates entries as root. Model those
// two differences here. The browser checks the real mounts, ownership and guest edits.
export async function homeDisk() {
  const disk = await createTestFilesystem({ storage: 'disk' })
  let lost = false
  const fs: Pick<RuntimeFilesystem, 'root' | 'ownershipLost' | 'mkdirp' | 'writeFile'> = {
    get ownershipLost() {
      return lost
    },
    async root(path, options) {
      const root = await disk.root(path, options)
      const read = root.stat.bind(root)
      root.stat = async (entry, opts) => {
        if (mounts.includes(String(entry))) throw new VfsErrnoError(Errno.EXDEV)
        return { ...(await read(entry, opts)), uid: 1000, gid: 1000 }
      }
      return root
    },
    async mkdirp(path) {
      await rooted(disk, (root) =>
        root.mkdir(path.slice(1), { recursive: true, mode: Mode.Executable }),
      )
    },
    writeFile: (path, content, options) =>
      rooted(disk, (root) => writeFile(root, path, content, options)),
  }
  try {
    for (const name of initialEntries) await fs.mkdirp('/' + name)
    await fs.mkdirp('/home/user')
    return {
      fs: fs as RuntimeFilesystem,
      dispose: disk.dispose,
      lose: () => {
        lost = true
      },
    }
  } catch (error) {
    await disk.dispose()
    throw error
  }
}
