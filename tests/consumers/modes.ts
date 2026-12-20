import type { DesktopDestination, LauncherBuilder, LauncherModel, ModeParts } from '../../src/ui'
import { CardLook, LayoutMode } from '../../src/wm'

function button(slot: HTMLElement, text: string) {
  const doc = slot.ownerDocument
  const control = doc.createElement('button')
  const label = doc.createElement('span')
  label.textContent = text
  control.append(label)
  slot.append(control)
  return control
}

function editor(slot: HTMLElement, label: string) {
  const field = slot.ownerDocument.createElement('input')
  field.setAttribute('aria-label', label)
  slot.append(field)
  return field
}

function moveButton(slot: HTMLElement, target: DesktopDestination, updates: () => number) {
  const control = button(slot, 'Send to ' + target.name)
  control.onmousedown = (event) => event.preventDefault()
  control.onclick = () => {
    const before = updates()
    target.move()
    slot.dataset.transferUpdates = String(updates() - before)
  }
}

function moveButtons(
  slot: HTMLElement,
  items: readonly DesktopDestination[] | undefined,
  updates: () => number,
) {
  slot.replaceChildren()
  if (!items) return
  for (const target of items) moveButton(slot, target, updates)
}

export const modes: ModeParts = {
  topBar({ slot, bind }) {
    slot.setAttribute('role', 'toolbar')
    slot.setAttribute('aria-label', 'Workspace')
    Object.assign(slot.style, { display: 'flex', height: '32px', flexShrink: '0' })
    const menu = button(slot, 'Apps')
    const moves = slot.ownerDocument.createElement('span')
    slot.append(moves)
    let updates = 0
    let destinations: readonly DesktopDestination[] | undefined
    const note = editor(slot, 'Window note')
    const title = slot.ownerDocument.createElement('strong')
    title.style.margin = 'auto'
    slot.append(title)
    const overview = button(slot, 'Windows')
    const copy = button(slot, 'Allow copy')
    const consoleButton = button(slot, 'Log')
    bind.toggleLauncher(menu)
    bind.toggleOverview(overview)
    bind.toggleConsole(consoleButton)
    bind.confirmClipboard(copy)
    return {
      update(model) {
        updates++
        title.textContent = model.title
        menu.hidden = Boolean(model.secondaryName)
        if (model.destinations !== destinations) {
          destinations = model.destinations
          moveButtons(moves, destinations, () => updates)
        }
        menu.setAttribute('aria-expanded', String(model.launcherOpen))
        consoleButton.setAttribute('aria-pressed', String(model.panelOpen))
        note.hidden = model.phone
        overview.hidden = !model.phone
        copy.hidden = !model.pendingClipboard
      },
      dispose: () => slot.replaceChildren(),
    }
  },
  launcher({ slot, bind }) {
    slot.setAttribute('role', 'menu')
    slot.setAttribute('aria-label', 'Applications')
    Object.assign(slot.style, {
      position: 'absolute',
      top: '32px',
      zIndex: '240',
      background: '#191d24',
      padding: '8px',
    })
    editor(slot, 'Find an app')
    const list = slot.ownerDocument.createElement('div')
    slot.append(list)
    let items: ReturnType<typeof mountItems> | undefined
    return {
      update(model) {
        if (model.launcherOpen) {
          items ??= mountItems(list, bind)
          items.update(model)
          return
        }
        items?.dispose()
        items = undefined
      },
      dispose: () => items?.dispose(),
    }
  },
  emptyHint({ slot, bind }) {
    const start = button(slot, 'Start a shell')
    bind.newTerminal(start)
    return { update() {}, dispose: () => start.remove() }
  },
  consolePanel({ slot, bind }) {
    Object.assign(slot.style, { position: 'absolute', top: '4px', right: '4px', zIndex: '1' })
    const close = button(slot, 'Hide log')
    bind.close(close)
    return { update() {}, dispose: () => close.remove() }
  },
  consoleMode({ slot, bind }) {
    editor(slot, 'Console note')
    const focus = button(slot, 'Type here')
    const text = slot.ownerDocument.createElement('span')
    text.setAttribute('aria-label', 'Console state')
    slot.append(text)
    bind.focusConsole(focus)
    return {
      update(model) {
        text.textContent = model.focused?.label ?? model.status
      },
      dispose: () => slot.replaceChildren(),
    }
  },
}

function mountItems(slot: HTMLElement, bind: Parameters<LauncherBuilder>[0]['bind']) {
  const item = (text: string) => {
    const control = button(slot, text)
    control.setAttribute('role', 'menuitem')
    return control
  }
  const releaseTerminal = bind.newTerminal(item('Open shell'))
  const tile = item('Use tiles')
  const releaseLayout = bind.setLayout(tile, LayoutMode.Tiling)
  const look = item('Spread cards')
  const releaseLook = bind.setCardLook(look, CardLook.SideBySide)
  const desktop = item('Add desktop')
  const releaseDesktop = bind.openDesktop(desktop)
  const releaseLog = bind.toggleConsole(item('Show log'))
  return {
    update(model: LauncherModel) {
      desktop.hidden = model.phone
      tile.hidden = model.phone
      tile.setAttribute('aria-pressed', String(model.layout === LayoutMode.Tiling))
      look.hidden = !model.phone
      look.setAttribute('aria-pressed', String(model.cardLook === CardLook.SideBySide))
    },
    dispose() {
      releaseTerminal()
      releaseLayout()
      releaseLook()
      releaseDesktop()
      releaseLog()
      slot.replaceChildren()
    },
  }
}
