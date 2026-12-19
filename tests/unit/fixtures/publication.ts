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

// Installation is announced as soon as the link switches. Closing then interrupts cleanup.
export function nextSettlement(fs: Filesystem, ready = () => true) {
  const settled = Promise.withResolvers<void>()
  intercept(fs, (root) => {
    const unlink = root.unlink.bind(root)
    root.unlink = async (path, options) => {
      const result = await unlink(path, options)
      if (path === CONTROL + '/pending' && ready()) settled.resolve()
      return result
    }
  })
  return settled.promise
}
