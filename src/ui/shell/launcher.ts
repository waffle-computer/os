import { Controls } from './controls'
import type { LauncherBuilder, LauncherModel } from './parts'
import type { CommandHandler, KeymapEntry } from '@shaulavo/hotkeys'
import { LayerKind, type CardLookValue, type LayerEntry, type LayoutModeValue } from '../../wm'
import { bindModeLayer, localBoot } from './ui'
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
  OpenDesktop: 'open-desktop',
  CardLook: 'card-look',
  Reboot: 'reboot',
  PowerOff: 'power-off',
} as const

/** Moves between the launcher's enabled items. */
export const LauncherCommand = {
  Next: 'launcher.next',
  Prev: 'launcher.prev',
  First: 'launcher.first',
  Last: 'launcher.last',
} as const

type LauncherCommandValue = (typeof LauncherCommand)[keyof typeof LauncherCommand]

const LAUNCHER_CONTEXT = 'Launcher'

const LAUNCHER_KEYMAP: readonly KeymapEntry[] = [
  { keys: 'ArrowDown', command: LauncherCommand.Next, context: LAUNCHER_CONTEXT },
  { keys: 'ArrowUp', command: LauncherCommand.Prev, context: LAUNCHER_CONTEXT },
  { keys: 'Home', command: LauncherCommand.First, context: LAUNCHER_CONTEXT },
  { keys: 'End', command: LauncherCommand.Last, context: LAUNCHER_CONTEXT },
]

function menuItem(button: HTMLButtonElement) {
  const { tabIndex } = button
  button.tabIndex = -1
  return () => {
    button.tabIndex = tabIndex
  }
}

const OPEN_ATTRIBUTE = 'data-open'

export interface LauncherActions {
  active(): boolean
  newTerminal(): void
  openDesktop(): void
  toggleConsole(): void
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
 * the console, how windows are laid out and power. It is a focus-holding layer, so `Escape` and outside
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
    this.#bindKeys(element, signal)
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
      toggleConsole: (button) =>
        item(button, this.#actions.toggleConsole, (state) => state.consoleAvailable),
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

  /** Arrow keys, Home and End move between items while a bound button has focus. */
  #bindKeys(menu: HTMLElement, signal: AbortSignal): void {
    const { keys } = this.#wm
    const move =
      (command: LauncherCommandValue): CommandHandler<KeyboardEvent> =>
      (event) =>
        this.#move(command, event.source?.target ?? null)
    keys.scope(
      menu,
      {
        bindings: LAUNCHER_KEYMAP,
        context: LAUNCHER_CONTEXT,
        commands: Object.fromEntries(
          Object.values(LauncherCommand).map((command) => [command, move(command)]),
        ),
      },
      signal,
    )
  }

  #move(command: LauncherCommandValue, target: EventTarget | null): boolean {
    if (!this.open || !this.#items) return false
    const items = this.#items.enabled()
    const index = items.indexOf(target as HTMLButtonElement)
    if (index < 0) return false
    items[this.#target(command, index, items.length)]?.focus()
    return true
  }

  #target(command: LauncherCommandValue, index: number, count: number): number {
    if (command === LauncherCommand.Next) return (index + 1) % count
    if (command === LauncherCommand.Prev) return (index - 1 + count) % count
    if (command === LauncherCommand.First) return 0
    return count - 1
  }
}
