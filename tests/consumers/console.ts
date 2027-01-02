import type { ConsoleBuilder, ConsoleParts } from '../../src/ui'
import { replaceableShell } from './replaceable-shell'
import { customTouchKeys } from './touch'

const consoleMode: ConsoleBuilder = ({ slot, bind }) => {
  const doc = slot.ownerDocument
  const note = doc.createElement('input')
  note.setAttribute('aria-label', 'Console note')
  const focus = doc.createElement('button')
  focus.textContent = 'Type here'
  const next = doc.createElement('button')
  next.textContent = 'Switch terminal'
  const state = doc.createElement('span')
  state.setAttribute('aria-label', 'Console state')
  slot.append(note, focus, next, state)
  bind.focusConsole(focus)
  bind.nextTerminal(next)
  return {
    update(model) {
      state.textContent = model.status
      next.hidden = !model.canCycle
    },
    dispose: () => slot.replaceChildren(),
  }
}

export function shell() {
  return replaceableShell<ConsoleParts>({
    custom: { consoleMode, touchKeys: customTouchKeys },
    interrupt: (parts, broken) => ({
      ...parts,
      // Let the attachment finish. Fail on the first live status after the held terminal opens.
      consoleMode: broken(parts.consoleMode, (model) => model.live),
    }),
  })
}
