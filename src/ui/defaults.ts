import { ShellReadiness } from '../session/shell-startup'
import { defaultWindowParts } from '../wm/defaults'
import type { DesktopParts } from './host'
import { defaultPrompts, defaultTouchKeys } from './shared-defaults'
import { defaultLauncher } from './shell/default-launcher'
import { defaultTopBar } from './shell/top-bar'
import type { EmptyHintBuilder } from './shell/parts'

export { defaultLauncher, defaultTopBar }

const NO_WINDOWS = 'No windows open'

export const defaultEmptyHint: EmptyHintBuilder = ({ slot, bind }) => {
  slot.className = 'wos-desktop-hint'
  const doc = slot.ownerDocument
  const text = doc.createElement('p')
  const open = doc.createElement('button')
  open.type = 'button'
  open.className = 'wos-btn'
  open.textContent = 'New terminal'
  slot.append(text, open)
  bind.newTerminal(open)
  return {
    update({ readiness, status }) {
      const line = readiness === ShellReadiness.Ended ? status : NO_WINDOWS
      if (text.textContent !== line) text.textContent = line
    },
    dispose: () => slot.replaceChildren(),
  }
}

export const defaultParts: DesktopParts = {
  touchKeys: defaultTouchKeys,
  ...defaultWindowParts,
  prompts: defaultPrompts,
  topBar: defaultTopBar,
  launcher: defaultLauncher,
  emptyHint: defaultEmptyHint,
}
