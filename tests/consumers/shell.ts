import type { DesktopParts } from '../../src/ui/host'
import type { FrameBuilder } from '../../src/wm'
import { modes } from './modes'
import { replaceableShell } from './replaceable-shell'

const labelled: FrameBuilder = ({ bar, window }) => {
  const label = bar.ownerDocument.createElement('strong')
  label.dataset.client = window.id
  bar.append(label)
  return {
    update(current) {
      label.textContent = 'Client · ' + current.label
    },
    dispose: () => label.remove(),
  }
}

export function shell() {
  return replaceableShell<DesktopParts>({
    custom: { ...modes, frame: labelled },
    mixed: { topBar: modes.topBar, emptyHint: modes.emptyHint },
    interrupt: (parts, broken) => ({ ...parts, emptyHint: broken(parts.emptyHint) }),
  })
}
