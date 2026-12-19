import image from 'virtual:waffle-image'
import { createRuntime, probeRuntimeSupport } from '@waffle-os/runtime'
import { joinWorkspace, workspaces } from '@waffle-os/runtime/workspaces'
import { Session } from './session'
import { siteData } from './site-data'

export const session = new Session({
  image,
  createRuntime,
  probeRuntimeSupport,
  eraseCorrupt: (name) => workspaces.eraseCorrupt(name),
  joinWorkspace,
  site: siteData({
    storage: navigator.storage,
    locks: navigator.locks,
    localStorage: () => localStorage,
    fetch: (path, init) => fetch(path, init),
    reload: () => location.reload(),
  }),
})
