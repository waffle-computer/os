import image from 'virtual:waffle-image'
import { createRuntime, probeRuntimeSupport, runtimeAvailability } from '@waffle-os/runtime'
import { joinWorkspace, workspaces } from '@waffle-os/runtime/workspaces'
import { Session } from './session'
import { siteData } from './site-data'

export const session = new Session({
  image,
  createRuntime,
  runtimeAvailability,
  // Startup never reads the WebGPU result, so do not create an adapter and device for it.
  probeRuntimeSupport: () => probeRuntimeSupport({ webgpu: false }),
  eraseCorrupt: (name) => workspaces.eraseCorrupt(name),
  joinWorkspace,
  site: siteData({
    locks: navigator.locks,
    reload: () => location.reload(),
  }),
})
