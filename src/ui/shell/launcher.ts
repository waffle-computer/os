import type { CommandHandler, KeymapEntry } from '@shaulavo/hotkeys'
import {
  CardLook,
  LAYOUT_CYCLE,
  LayerKind,
  LayoutMode,
  type CardLookValue,
  type LayerEntry,
  type LayoutModeValue,
} from '../../wm'
import { bindModeLayer } from './ui'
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
  CardLook: 'card-look',
  Reboot: 'reboot',
  PowerOff: 'power-off',
} as const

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

const OPEN_ATTRIBUTE = 'data-open'

export interface LauncherActions {
  newTerminal(): void
  toggleConsole(): void
  setLayout(layout: LayoutModeValue): void
  setCardLook(look: CardLookValue): void
  reboot(): void
  powerOff(): void
  /** The launcher closed; the top bar's button follows it. */
  openChanged(open: boolean): void
}

/**
 * Desktop mode's launcher: one menu under the top bar's "Waffle OS" button for new terminals,
 * the console, how windows are laid out and power. It is a focus-holding layer, so `Escape` and outside
 * presses close it through the window manager like every other transient surface.
 */
export class Launcher {
  readonly element: HTMLElement
  readonly #wm: ShellWm
  readonly layer: LayerEntry
  readonly #actions: LauncherActions
  readonly #items: HTMLButtonElement[] = []
  readonly #live: HTMLButtonElement[] = []
  /** Window layouts are for a desktop, and the window picker's looks for a phone. */
  readonly #layouts: HTMLElement
  readonly #cardLooks: HTMLElement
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

    const group = (label: string) => {
      const el = doc.createElement('div')
      el.className = 'wos-launcher-group'
      el.setAttribute('role', 'group')
      el.setAttribute('aria-label', label)
      return el
    }

    menu.append(
      item(LauncherItem.NewTerminal, 'New terminal', () => actions.newTerminal(), true),
      item(LauncherItem.Console, 'Console', () => actions.toggleConsole(), false),
      separator(),
    )
    const layouts = group('Window layout')
    for (const layout of LAYOUT_CYCLE) {
      const el = item(
        LauncherItem.Layout,
        LAYOUT_LABELS[layout],
        () => actions.setLayout(layout),
        false,
      )
      el.dataset.layout = layout
      el.setAttribute('role', 'menuitemradio')
      layouts.append(el)
    }
    const cardLooks = group(CARD_LOOKS_TITLE)
    const title = doc.createElement('div')
    title.className = 'wos-launcher-title'
    title.setAttribute('aria-hidden', 'true')
    title.textContent = CARD_LOOKS_TITLE
    cardLooks.append(title)
    for (const look of Object.values(CardLook)) {
      const label = CARD_LOOK_LABELS[look]
      const el = item(LauncherItem.CardLook, label, () => actions.setCardLook(look), false)
      el.dataset.cardLook = look
      el.setAttribute('role', 'menuitemradio')
      cardLooks.append(el)
    }
    menu.append(
      layouts,
      cardLooks,
      separator(),
      item(LauncherItem.Reboot, 'Reboot', () => actions.reboot(), true),
      item(LauncherItem.PowerOff, 'Power off', () => actions.powerOff(), true),
    )
    this.#bindKeys(menu, signal)
    wm.views.registerLayerElement(LAUNCHER_LAYER, menu, signal)

    signal.addEventListener('abort', () => menu.remove(), { once: true })
    this.layer = bindModeLayer(wm, LAUNCHER, signal)
    this.element = menu
    this.#layouts = layouts
    this.#cardLooks = cardLooks
    this.setPhone(false)
    this.setLive(false)
  }

  get open(): boolean {
    return !this.#signal.aborted && this.#wm.isOpen(LAUNCHER_LAYER)
  }

  /** Presses on `el` (the top bar's button) count as inside the launcher. */
  registerToggle(el: HTMLElement): void {
    this.#wm.views.registerLayerElement(LAUNCHER_LAYER, el, this.#signal)
  }

  /** Items that need a live shell are disabled while none runs. */
  setLive(live: boolean): void {
    for (const el of this.#live) el.disabled = !live
  }

  /** A phone shows one window at a time: how they are laid out is how its picker looks. */
  setPhone(phone: boolean): void {
    this.#layouts.hidden = phone
    this.#cardLooks.hidden = !phone
  }

  toggle(): void {
    if (this.open) this.hide()
    else this.show()
  }

  show(): void {
    if (this.#signal.aborted || this.open) return
    this.#wm.openLayer(this.layer)
    if (this.#signal.aborted) return
    this.element.hidden = false
    // Opening is a separate style change from un-hiding, so the entrance transition runs.
    this.element.getBoundingClientRect()
    this.element.setAttribute(OPEN_ATTRIBUTE, '')
    this.#actions.openChanged(true)
    if (!this.#signal.aborted) this.#enabled()[0]?.focus()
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
    if (this.#signal.aborted) return
    this.element.removeAttribute(OPEN_ATTRIBUTE)
    this.element.hidden = true
    this.#actions.openChanged(false)
    const active = this.element.ownerDocument.activeElement
    this.#items.find((item) => item === active)?.blur()
  }

  setLayout(layout: LayoutModeValue): void {
    for (const el of this.#items) {
      if (el.dataset.item !== LauncherItem.Layout) continue
      el.setAttribute('aria-checked', String(el.dataset.layout === layout))
    }
  }

  setCardLook(look: CardLookValue): void {
    for (const el of this.#items) {
      if (el.dataset.item !== LauncherItem.CardLook) continue
      el.setAttribute('aria-checked', String(el.dataset.cardLook === look))
    }
  }

  #run(action: () => void): void {
    // Close first, so the action's own focus (a new window, the console) wins.
    this.hide()
    if (!this.#signal.aborted) action()
  }

  #enabled(): readonly HTMLButtonElement[] {
    return this.#items.filter((el) => !el.disabled && !el.parentElement?.hidden)
  }

  /** Arrow keys, Home and End move between items while focus is in the menu. */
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
    if (!this.open) return false
    const items = this.#enabled()
    if (items.length === 0) return false
    const index = items.indexOf(target as HTMLButtonElement)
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
