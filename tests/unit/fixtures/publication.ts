import type { RootedFilesystem } from '@waffle-os/runtime'
import { CONTROL } from '../../../src/session/catalog'
import type { fixture } from '../fixture'

type Filesystem = ReturnType<typeof fixture>['fs']

export function intercept(fs: Filesystem, wrap: (root: RootedFilesystem) => void) {
  const open = fs.root
  fs.root = async (...args) => {
    const root = await open(...args)
    wrap(root)
    return root
  }
}

// Observe the actual end of the journal, even when the link already names the new image.
export function nextSettlement(fs: Filesystem) {
  const settled = Promise.withResolvers<void>()
  intercept(fs, (root) => {
    const unlink = root.unlink.bind(root)
    root.unlink = async (path, options) => {
      const result = await unlink(path, options)
      if (path === CONTROL + '/pending') settled.resolve()
      return result
    }
  })
  return settled.promise
}
