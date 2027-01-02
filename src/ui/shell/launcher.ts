import { Controls } from './controls'
import type { LauncherBuilder, LauncherModel } from './parts'
import { MENU_ITEM_TAB_INDEX, menuKeys } from './menu-navigation'
import { LayerKind, type CardLookValue, type LayerEntry, type LayoutModeValue } from '../../wm'
import { bindModeLayer, localBoot } from './ui'
import type { ShellWm } from './wm'

export { LauncherCommand } from './menu-navigation'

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
  Layout: 'layout',
  OpenDesktop: 'open-desktop',
  CardLook: 'card-look',
  Reboot: 'reboot',
  PowerOff: 'power-off',
} as const

function menuItem(button: HTMLButtonElement) {
  const { tabIndex } = button
  button.tabIndex = MENU_ITEM_TAB_INDEX
  return () => {
    button.tabIndex = tabIndex
  }
}

const OPEN_ATTRIBUTE = 'data-open'

export interface LauncherActions {
  active(): boolean
  newTerminal(): void
  openDesktop(): void
  setLayout(layout: LayoutModeValue): void
  setCardLook(look: CardLookValue): void
  reboot(): void
  powerOff(): void
  /** The top bar follows the launcher. */
  openChanged(open: boolean): void
  fail(error: unknown): void
}

/**
 * Desktop mode's launcher: one menu under the top bar's "Waffle OS" button for new terminals,
 * how windows are laid out and power. It is a focus-holding layer, so `Escape` and outside
 * presses close it through the window manager like every other transient surface.
 */
export class Launcher {
  readonly #parent: HTMLElement
  readonly #wm: ShellWm
  readonly layer: LayerEntry
  readonly #actions: LauncherActions
  readonly #signal: AbortSignal
  readonly #build: LauncherBuilder
  #items?: Controls<LauncherModel>
  #model: LauncherModel

  constructor(
    parent: HTMLElement,
    wm: ShellWm,
    actions: LauncherActions,
    signal: AbortSignal,
    build: LauncherBuilder,
    model: LauncherModel,
  ) {
    signal.throwIfAborted()
    this.#parent = parent
    this.#wm = wm
    this.#actions = actions
    this.#signal = signal
    this.#build = build
    this.#model = model
    this.layer = bindModeLayer(wm, LAUNCHER, signal)
  }

  get element(): HTMLElement | undefined {
    return this.#items?.slot
  }

  update(model: LauncherModel): void {
    this.#model = model
    const items = this.#items
    if (!items) return
    // The focus effect flushes the closed model before it decides where typing goes.
    if (!model.launcherOpen && !items.slot.hidden) this.#releaseFocus()
    items.update(model)
  }

  get open(): boolean {
    return !this.#signal.aborted && this.#wm.isOpen(LAUNCHER_LAYER)
  }

  toggle(): void {
    if (this.open) this.hide()
    else this.show()
  }

  show(): void {
    if (this.#signal.aborted || this.open) return
    const items = this.#ensureMounted()
    if (!items || this.#signal.aborted) return
    this.#wm.openLayer(this.layer)
    if (this.#signal.aborted) return
    const element = items.slot
    element.hidden = false
    // Opening is a separate style change from un-hiding, so the entrance transition runs.
    element.getBoundingClientRect()
    element.setAttribute(OPEN_ATTRIBUTE, '')
    this.#actions.openChanged(true)
    if (this.open) (items.enabled()[0] ?? element).focus()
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
    const element = this.#items?.slot
    if (this.#signal.aborted || !element || element.hidden) return
    element.removeAttribute(OPEN_ATTRIBUTE)
    element.hidden = true
    this.#releaseFocus()
    if (!this.#signal.aborted) this.#actions.openChanged(false)
  }

  #ensureMounted(): Controls<LauncherModel> | undefined {
    if (this.#items) return this.#items
    const mount = new AbortController()
    const stop = () => mount.abort()
    this.#signal.addEventListener('abort', stop, { once: true })
    try {
      const refs = this.#mountControls(mount.signal)
      if (this.#signal.aborted) {
        mount.abort()
        return undefined
      }
      this.#items = refs
      return refs
    } catch (error) {
      this.#signal.removeEventListener('abort', stop)
      mount.abort()
      if (!this.#signal.aborted) this.#actions.fail(error)
      return undefined
    }
  }

  #mountControls(signal: AbortSignal): Controls<LauncherModel> {
    const refs = new Controls(this.#parent, signal, this.#model, this.#actions.active)
    const element = refs.slot
    element.hidden = true
    element.tabIndex = -1
    this.#wm.keys.scope(
      element,
      menuKeys(() => (this.open ? refs.enabled() : [])),
      signal,
    )
    this.#wm.views.registerLayerElement(LAUNCHER_LAYER, element, signal)
    const item = (
      button: HTMLButtonElement,
      run: () => void,
      available?: (state: LauncherModel) => boolean,
    ) =>
      refs.add(
        button,
        () => this.#run(run, available),
        available,
        () => menuItem(button),
      )
    refs.mount(this.#build, {
      newTerminal: (button) =>
        item(button, this.#actions.newTerminal, (state) => state.newTerminalAvailable),
      openDesktop: (button) =>
        item(button, this.#actions.openDesktop, (state) => state.live && !state.phone),
      setLayout: (button, layout) =>
        item(
          button,
          () => this.#actions.setLayout(layout),
          (state) => !state.phone,
        ),
      setCardLook: (button, look) =>
        item(
          button,
          () => this.#actions.setCardLook(look),
          (state) => state.phone,
        ),
      reboot: (button) => item(button, this.#actions.reboot, localBoot),
      powerOff: (button) => item(button, this.#actions.powerOff, localBoot),
    })
    return refs
  }

  #releaseFocus(): void {
    const element = this.#items?.slot
    if (!element) return
    const active = element.ownerDocument.activeElement
    if (active && element.contains(active) && 'blur' in active) (active as HTMLElement).blur()
  }

  #run(action: () => void, available?: (state: LauncherModel) => boolean): void {
    if (!this.open) return
    // The click already passed ref validation. Closing may unmount every menu item.
    this.hide()
    if (this.#signal.aborted || !this.#actions.active()) return
    if (!available || available(this.#model)) action()
  }
}
