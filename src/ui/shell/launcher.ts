import {
  LAYOUT_CYCLE,
  LayerKind,
  LayoutMode,
  type LayerEntry,
  type LayoutModeValue,
} from '../../wm'
import type { ShellWm } from './wm'

export const LAUNCHER_LAYER = 'launcher'

const LAUNCHER: LayerEntry = {
  id: LAUNCHER_LAYER,
  kind: LayerKind.Launcher,
  parentId: null,
  connectionGen: null,
  holdsFocus: true,
  dismissOnEscape: true,
  dismissOnOutside: true,
}

export const LauncherItem = {
  NewTerminal: 'new-terminal',
  Console: 'console',
  Layout: 'layout',
  Reboot: 'reboot',
  PowerOff: 'power-off',
} as const

const LAYOUT_LABELS: Readonly<Record<LayoutModeValue, string>> = {
  [LayoutMode.Floating]: 'Floating windows',
  [LayoutMode.Scrolling]: 'Scrolling columns',
  [LayoutMode.Tiling]: 'Tiled windows',
}

const NavKey = {
  Down: 'ArrowDown',
  Up: 'ArrowUp',
  Home: 'Home',
  End: 'End',
} as const

const OPEN_ATTRIBUTE = 'data-open'

export interface LauncherActions {
  newTerminal(): void
  toggleConsole(): void
  setLayout(layout: LayoutModeValue): void
  reboot(): void
  powerOff(): void
  /** The launcher closed; the top bar's button follows it. */
  openChanged(open: boolean): void
}

/**
 * Desktop mode's launcher: one menu under the top bar's "Waffle OS" button for new terminals,
 * the console, the layout and power. It is a focus-holding layer, so `Escape` and outside
 * presses close it through the window manager like every other transient surface.
 */
export class Launcher {
  readonly element: HTMLElement
  readonly #wm: ShellWm
  readonly #actions: LauncherActions
  readonly #items: HTMLButtonElement[] = []
  readonly #live: HTMLButtonElement[] = []
  readonly #signal: AbortSignal

  constructor(doc: Document, wm: ShellWm, actions: LauncherActions, signal: AbortSignal) {
    this.#wm = wm
    this.#actions = actions
    this.#signal = signal
    const menu = doc.createElement('div')
    menu.className = 'wos-launcher'
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', 'Waffle OS')
    menu.hidden = true

    const item = (id: string, label: string, run: () => void, live: boolean) => {
      const el = doc.createElement('button')
      el.type = 'button'
      el.className = 'wos-launcher-item'
      el.setAttribute('role', 'menuitem')
      el.tabIndex = -1
      el.dataset.item = id
      el.textContent = label
      el.addEventListener('click', () => this.#run(run), { signal })
      this.#items.push(el)
      if (live) this.#live.push(el)
      return el
    }
    const separator = () => {
      const el = doc.createElement('div')
      el.className = 'wos-launcher-sep'
      el.setAttribute('role', 'separator')
      return el
    }

    menu.append(
      item(LauncherItem.NewTerminal, 'New terminal', () => actions.newTerminal(), true),
      item(LauncherItem.Console, 'Console', () => actions.toggleConsole(), false),
      separator(),
    )
    for (const layout of LAYOUT_CYCLE) {
      const el = item(
        LauncherItem.Layout,
        LAYOUT_LABELS[layout],
        () => actions.setLayout(layout),
        false,
      )
      el.dataset.layout = layout
      el.setAttribute('role', 'menuitemradio')
      menu.append(el)
    }
    menu.append(
      separator(),
      item(LauncherItem.Reboot, 'Reboot', () => actions.reboot(), true),
      item(LauncherItem.PowerOff, 'Power off', () => actions.powerOff(), true),
    )
    menu.addEventListener('keydown', (event) => this.#onKeyDown(event), { signal })
    wm.views.registerLayerElement(LAUNCHER_LAYER, menu, signal)

    this.element = menu
    this.setLive(false)
  }

  get open(): boolean {
    return this.#wm.isOpen(LAUNCHER_LAYER)
  }

  /** Presses on `el` (the top bar's button) count as inside the launcher. */
  registerToggle(el: HTMLElement): void {
    this.#wm.views.registerLayerElement(LAUNCHER_LAYER, el, this.#signal)
  }

  /** Items that need a live shell are disabled while none runs. */
  setLive(live: boolean): void {
    for (const el of this.#live) el.disabled = !live
  }

  toggle(): void {
    if (this.open) this.hide()
    else this.show()
  }

  show(): void {
    if (this.open) return
    this.#wm.openLayer(LAUNCHER)
    this.element.hidden = false
    // Opening is a separate style change from un-hiding, so the entrance transition runs.
    this.element.getBoundingClientRect()
    this.element.setAttribute(OPEN_ATTRIBUTE, '')
    this.#actions.openChanged(true)
    this.#enabled()[0]?.focus()
  }

  hide(): void {
    if (!this.open) return
    this.#wm.closeLayer(LAUNCHER_LAYER)
    this.dismissed()
  }

  /**
   * The launcher's layer closed (`Escape`, outside press, or `hide()`). The window manager has
   * already focused the window that was focused when it opened; with none, focus leaves the menu.
   */
  dismissed(): void {
    this.element.removeAttribute(OPEN_ATTRIBUTE)
    this.element.hidden = true
    this.#actions.openChanged(false)
    const active = this.element.ownerDocument.activeElement
    if (active instanceof HTMLElement && this.element.contains(active)) active.blur()
  }

  setLayout(layout: LayoutModeValue): void {
    for (const el of this.#items) {
      if (el.dataset.item !== LauncherItem.Layout) continue
      el.setAttribute('aria-checked', String(el.dataset.layout === layout))
    }
  }

  #run(action: () => void): void {
    // Close first, so the action's own focus (a new window, the console) wins.
    this.hide()
    action()
  }

  #enabled(): readonly HTMLButtonElement[] {
    return this.#items.filter((el) => !el.disabled)
  }

  #onKeyDown(event: KeyboardEvent): void {
    const items = this.#enabled()
    if (items.length === 0) return
    const index = items.indexOf(event.target as HTMLButtonElement)
    const next = this.#target(event.key, index, items.length)
    if (next === null) return
    event.preventDefault()
    items[next]?.focus()
  }

  #target(key: string, index: number, count: number): number | null {
    if (key === NavKey.Down) return (index + 1) % count
    if (key === NavKey.Up) return (index - 1 + count) % count
    if (key === NavKey.Home) return 0
    if (key === NavKey.End) return count - 1
    return null
  }
}
