import type { PickerParts } from './picker'

/** The stack leaves room for a terminal's number or an app's initial. */
function iconText(label: string): string {
  return /\d+$/.exec(label)?.[0] ?? label.trim().charAt(0).toUpperCase()
}

const NEW_TERMINAL_ACTION = 'new-terminal'

export const defaultPicker: PickerParts = {
  card({ icon, name }) {
    return {
      update({ label }) {
        if (name.textContent === label) return
        name.textContent = label
        icon.textContent = iconText(label)
      },
      dispose() {},
    }
  },
  action: {
    label: 'New terminal',
    available: ({ newTerminal }) => newTerminal,
    mount({ button }) {
      button.classList.add('wos-card-new')
      button.dataset.action = NEW_TERMINAL_ACTION
      button.textContent = '+ Term'
      return { update() {}, dispose() {} }
    },
    activate: (actions) => actions.newTerminal(),
  },
}
