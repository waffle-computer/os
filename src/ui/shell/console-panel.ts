import type { View } from '../../terminal/terminal'
import { LayerKind, type LayerEntry } from '../../wm'
import type { ShellWm } from './wm'

/** Where `/dev/console` is drawn in Desktop mode. */
export const ConsolePlacement = {
  /** No shell is live: the console fills the stage under the top bar. */
  Stage: 'stage',
  /** A shell is live: the console lives in a drop-down panel above the windows. */
  Panel: 'panel',
} as const

export type ConsolePlacementValue = (typeof ConsolePlacement)[keyof typeof ConsolePlacement]

export const CONSOLE_PANEL_LAYER = 'console-panel'

const PANEL_LAYER: LayerEntry = {
  id: CONSOLE_PANEL_LAYER,
  kind: LayerKind.ConsolePanel,
  parentId: null,
  connectionGen: null,
  holdsFocus: true,
  dismissOnEscape: true,
  dismissOnOutside: true,
}

const OPEN_ATTRIBUTE = 'data-open'

/** Focusable elements, HTML or SVG, can give their focus back. */
function canBlur(el: Element): el is HTMLElement | SVGElement {
  return 'blur' in el
}

/**
 * Desktop mode's `/dev/console` placement. One element holds the console view in every
 * placement, so Ghostty's grid and scrollback never move between nodes; the open panel is a
 * focus-holding layer that `Escape`, an outside press or the toggle closes.
 */
export class ConsolePanel {
  readonly #root: HTMLElement
  readonly #wm: ShellWm
  readonly #view: View
  readonly #signal: AbortSignal
  /** The panel opened or closed, so another shell is in front. */
  readonly #changed: () => void
  #placement: ConsolePlacementValue = ConsolePlacement.Stage

  constructor(
    root: HTMLElement,
    wm: ShellWm,
    view: View,
    signal: AbortSignal,
    changed: () => void,
  ) {
    this.#root = root
    this.#wm = wm
    this.#view = view
    this.#signal = signal
    this.#changed = changed
    wm.views.registerLayerElement(CONSOLE_PANEL_LAYER, root, signal)
    this.#place(ConsolePlacement.Stage)
  }

  get open(): boolean {
    return this.#wm.isOpen(CONSOLE_PANEL_LAYER)
  }

  /**
   * Presses on `el` count as inside the panel, so they never dismiss it: its toggle, which would
   * open it again, and the touch keys, which type into it.
   */
  registerControl(el: HTMLElement): void {
    this.#wm.views.registerLayerElement(CONSOLE_PANEL_LAYER, el, this.#signal)
  }

  toStage(): void {
    this.hide()
    this.#place(ConsolePlacement.Stage)
  }

  /** The console leaves the stage; until its panel opens, no key may reach it. */
  toPanel(): void {
    this.#place(ConsolePlacement.Panel)
    this.#releaseFocus()
  }

  toggle(): void {
    if (this.open) this.hide()
    else this.show()
  }

  show(): void {
    if (this.#placement !== ConsolePlacement.Panel || this.open) return
    this.#wm.openLayer(PANEL_LAYER)
    this.#root.setAttribute(OPEN_ATTRIBUTE, '')
    this.#view.focus()
    this.#changed()
  }

  hide(): void {
    if (!this.open) return
    this.#wm.closeLayer(CONSOLE_PANEL_LAYER)
    this.dismissed()
  }

  /** The panel's layer closed (`Escape`, outside press, or `hide()`). */
  dismissed(): void {
    this.#root.removeAttribute(OPEN_ATTRIBUTE)
    this.#releaseFocus()
    this.#changed()
  }

  /** With no window to return to, keys must not keep reaching the hidden console. */
  #releaseFocus(): void {
    const active = this.#root.ownerDocument.activeElement
    if (active && this.#root.contains(active) && canBlur(active)) active.blur()
  }

  #place(placement: ConsolePlacementValue): void {
    this.#placement = placement
    if (this.#root.dataset.placement !== placement) this.#root.dataset.placement = placement
  }
}
