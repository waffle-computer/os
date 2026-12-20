import {
  CardLook,
  LAYOUT_CYCLE,
  LayoutMode,
  type CardLookValue,
  type LayoutModeValue,
} from '../../wm'
import { LauncherItem } from './launcher'
import type { LauncherBuilder, LauncherModel } from './parts'

const LAYOUT_LABELS: Readonly<Record<LayoutModeValue, string>> = {
  [LayoutMode.Floating]: 'Floating windows',
  [LayoutMode.Scrolling]: 'Scrolling columns',
  [LayoutMode.Tiling]: 'Tiled windows',
}

const CARD_LOOK_LABELS: Readonly<Record<CardLookValue, string>> = {
  [CardLook.Stacked]: 'Stacked',
  [CardLook.SideBySide]: 'Side by side',
  [CardLook.Overlap]: 'Overlapping',
}

const CARD_LOOKS_TITLE = 'Window picker'

function markChoice<T>(buttons: Map<T, HTMLButtonElement>, selected: T) {
  for (const [value, button] of buttons)
    button.setAttribute('aria-checked', String(value === selected))
}

export const defaultLauncher: LauncherBuilder = ({ slot: menu, bind }) => {
  const doc = menu.ownerDocument
  menu.className = 'wos-launcher'
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', 'Waffle OS')

  const item = (id: string, label: string) => {
    const el = doc.createElement('button')
    el.type = 'button'
    el.className = 'wos-launcher-item'
    el.setAttribute('role', 'menuitem')
    el.dataset.item = id
    el.textContent = label
    return el
  }
  const separator = () => {
    const el = doc.createElement('div')
    el.className = 'wos-launcher-sep'
    el.setAttribute('role', 'separator')
    return el
  }

  const group = (label: string) => {
    const el = doc.createElement('div')
    el.className = 'wos-launcher-group'
    el.setAttribute('role', 'group')
    el.setAttribute('aria-label', label)
    return el
  }

  const terminal = item(LauncherItem.NewTerminal, 'New terminal')
  const consoleButton = item(LauncherItem.Console, 'Console')
  const reboot = item(LauncherItem.Reboot, 'Reboot')
  const powerOff = item(LauncherItem.PowerOff, 'Power off')
  const desktop = item(LauncherItem.OpenDesktop, 'Open desktop')
  const layouts = group('Window layout')
  const cardLooks = group(CARD_LOOKS_TITLE)
  menu.append(
    terminal,
    consoleButton,
    separator(),
    layouts,
    desktop,
    cardLooks,
    separator(),
    reboot,
    powerOff,
  )
  bind.newTerminal(terminal)
  bind.toggleConsole(consoleButton)
  const layoutButtons = new Map<LayoutModeValue, HTMLButtonElement>()
  for (const layout of LAYOUT_CYCLE) {
    const el = item(LauncherItem.Layout, LAYOUT_LABELS[layout])
    el.dataset.layout = layout
    el.setAttribute('role', 'menuitemradio')
    layouts.append(el)
    bind.setLayout(el, layout)
    layoutButtons.set(layout, el)
  }
  bind.openDesktop(desktop)
  const lookButtons = new Map<CardLookValue, HTMLButtonElement>()
  const title = doc.createElement('div')
  title.className = 'wos-launcher-title'
  title.setAttribute('aria-hidden', 'true')
  title.textContent = CARD_LOOKS_TITLE
  cardLooks.append(title)
  for (const look of Object.values(CardLook)) {
    const label = CARD_LOOK_LABELS[look]
    const el = item(LauncherItem.CardLook, label)
    el.dataset.cardLook = look
    el.setAttribute('role', 'menuitemradio')
    cardLooks.append(el)
    bind.setCardLook(el, look)
    lookButtons.set(look, el)
  }

  bind.reboot(reboot)
  bind.powerOff(powerOff)
  let previous: LauncherModel | undefined
  return {
    update(model) {
      const old = previous
      previous = model
      if (old?.phone !== model.phone) {
        layouts.hidden = model.phone
        desktop.hidden = model.phone
        cardLooks.hidden = !model.phone
      }
      if (old?.layout !== model.layout) markChoice(layoutButtons, model.layout)
      if (old?.cardLook !== model.cardLook) markChoice(lookButtons, model.cardLook)
    },
    dispose() {
      menu.replaceChildren()
    },
  }
}
