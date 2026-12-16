import image from 'virtual:waffle-image'
import { createRuntime, probeRuntimeSupport } from '@waffle-os/runtime'
import { joinWorkspace, workspaces } from '@waffle-os/runtime/workspaces'
import { Session } from './session'

export const session = new Session({
  image,
  createRuntime,
  probeRuntimeSupport,
  requestTakeover: (id, options) => workspaces.requestTakeover(id, options),
  eraseCorrupt: (name) => workspaces.eraseCorrupt(name),
  joinWorkspace,
})
