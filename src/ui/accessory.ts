import { touchKeyText } from '../terminal/key-input'
import { LayerKind, MAIN_OUTPUT, type CardFooter, type WmFrame } from '../wm'
import { Controls } from './shell/controls'

export interface TouchKeysView {
  /** A fresh detached illustration for a terminal card, with no live controls. */
  picture?(): HTMLElement | null
  dispose(): void
}

export type TouchKeysBuilder = (context: {
  readonly slot: HTMLElement
  readonly signal: AbortSignal
  readonly bind: {
    /** Physical code plus the layout character for printable keys. */
    key(
      button: HTMLButtonElement,
      code: string,
      options?: { readonly text?: string; readonly control?: boolean },
    ): () => void
    control(button: HTMLButtonElement): () => void
  }
}) => TouchKeysView

/** What the touch keys type into: a terminal's view, or what stands in for it while it opens. */
export interface KeyTarget {
  /** Stable while the early field hands typing to its live view. */
  readonly mount: HTMLElement
  /** The console reuses its mount when another attachment takes over. */
  readonly grant?: object
  focus(): void
  readonly keys: {
    press(code: string, control?: boolean, text?: string): unknown
    readonly controlArmed: boolean
    toggleControl(): void
  }
}

const PRIMARY_BUTTON = 0

/** Observe releases only while this button has a press, including releases outside it. */
function trackPress(button: HTMLButtonElement, current: () => symbol | undefined) {
  const doc = button.ownerDocument
  const held = new Map<number, symbol>()
  const released = new Map<number, { owner: symbol; touch: boolean }>()
  let overlap = false

  function awaitingTap(otherThan?: symbol): boolean {
    for (const up of released.values()) {
      if (up.touch && up.owner !== otherThan) return true
    }
    return false
  }

  function discardStaleTaps(owner: symbol) {
    for (const [id, up] of released) {
      if (up.touch && up.owner !== owner) released.delete(id)
    }
  }

  function takeRelease(id: number, owner: symbol, mouse: boolean): boolean {
    const up = released.get(id)!
    // A mouse ID can also name WebKit's compatibility click for another finger.
    if (overlap && mouse && awaitingTap()) {
      if (!up.touch) released.delete(id)
      discardStaleTaps(owner)
      return false
    }
    released.delete(id)
    return up.owner === owner
  }

  function stopTracking() {
    doc.removeEventListener('pointerup', finish, true)
    doc.removeEventListener('pointercancel', finish, true)
  }

  function finish(event: PointerEvent) {
    const owner = held.get(event.pointerId)
    if (!owner) return
    held.delete(event.pointerId)
    if (!held.size) stopTracking()
    if (event.type === 'pointercancel' || event.button !== PRIMARY_BUTTON) return
    if (!event.composedPath().includes(button)) return
    released.set(event.pointerId, { owner, touch: event.pointerType === 'touch' })
  }

  function down(event: PointerEvent) {
    if (event.button !== PRIMARY_BUTTON) return
    event.preventDefault()
    const target = current()
    if (!target) return
    if (held.size) {
      overlap = true
      released.delete(event.pointerId)
    } else {
      // A previous shell's tap can arrive after the next press with a mouse ID.
      overlap = awaitingTap(target)
      released.clear()
      if (overlap && event.pointerType === 'mouse') return
      doc.addEventListener('pointerup', finish, true)
      doc.addEventListener('pointercancel', finish, true)
    }
    held.set(event.pointerId, target)
  }

  function accepts(event: MouseEvent, owner: symbol) {
    if (event.button !== PRIMARY_BUTTON) return false
    const type = 'pointerType' in event ? event.pointerType : undefined
    if (!event.detail && !type) return true
    const id =
      'pointerId' in event && typeof event.pointerId === 'number' ? event.pointerId : undefined
    const mouse = !type || type === 'mouse'
    if (id !== undefined && released.has(id)) return takeRelease(id, owner, mouse)
    // WebKit reports a tap as a mouse click. Only infer the source for a solitary release.
    if (held.size) return false
    if (overlap) {
      if (mouse && released.size === 1) discardStaleTaps(owner)
      return false
    }
    const up = released.values().next().value
    if (!up || (id !== undefined && !(up.touch && type === 'mouse'))) return false
    released.clear()
    return up.owner === owner
  }

  button.addEventListener('pointerdown', down)
  return {
    accepts,
    dispose() {
      button.removeEventListener('pointerdown', down)
      if (held.size) stopTracking()
    },
  }
}

/** `data-keys` on `<main>`: whether the row takes its place at the bottom of the screen. */
const KeysState = {
  Shown: 'shown',
  Hidden: 'hidden',
} as const

/** On the row: cards draw it where they are, so it is not drawn here. */
const COVERED = 'data-covered'
const COARSE_POINTER_QUERY = '(any-pointer: coarse)'
const TOUCH_POINTER_TYPE = 'touch'

export interface TouchKeysMountOptions {
  /** Defer mounting until a coarse pointer is available or used. */
  readonly defer?: boolean
}

/**
 * The touch-key row under the stage (coarse pointers only, by the stylesheet). It shows while the
 * frame has a terminal to type into, and stays in place but out of reach while the overview
 * covers the windows, so opening the overview never resizes them. The overview's cards show it
 * under their terminals, where it moves with them. The console may open over the overview: the row
 * is then in use for it, in its own place over the cards. It also stays while `held`: an app in
 * front is about to say whether the on-screen keyboard is for it, which resizes the windows as
 * well, and both belong in one resize.
 */
export class TouchKeys implements CardFooter {
  readonly #row: HTMLElement
  readonly #main: HTMLElement
  readonly #ctrl = new Set<HTMLButtonElement>()
  #owners = new WeakMap<object, symbol>()
  #part?: TouchKeysView
  #armed = false
  #available = false
  /** Cards draw the row. */
  #onCards = false
  /** The console is open over the windows, and the row types into it. */
  #underConsole = false

  constructor(
    row: HTMLElement,
    main: HTMLElement,
    private readonly target: () => KeyTarget | undefined,
    private readonly signal: AbortSignal,
    private readonly fail: (error: unknown) => void,
  ) {
    this.#row = row
    this.#main = main
  }

  mount(build: TouchKeysBuilder, options?: TouchKeysMountOptions): void {
    this.signal.throwIfAborted()
    if (!options?.defer) {
      this.#mountNow(build)
      return
    }
    const media = this.#row.ownerDocument.defaultView?.matchMedia?.(COARSE_POINTER_QUERY)
    if (media?.matches) {
      this.#mountNow(build)
      return
    }
    this.#deferMount(build, media)
  }

  #deferMount(build: TouchKeysBuilder, media: MediaQueryList | undefined): void {
    const { signal } = this
    const wake = new AbortController()
    const stop = () => wake.abort()
    signal.addEventListener('abort', stop, { once: true })
    const activate = () => {
      if (signal.aborted || this.#part) return
      stop()
      signal.removeEventListener('abort', stop)
      try {
        this.#mountNow(build)
      } catch (error) {
        if (!signal.aborted) this.fail(error)
      }
    }
    media?.addEventListener?.(
      'change',
      () => {
        if (media.matches) activate()
      },
      { signal: wake.signal },
    )
    this.#main.addEventListener(
      'pointerdown',
      (event: PointerEvent) => {
        if (event.pointerType === TOUCH_POINTER_TYPE) activate()
      },
      { capture: true, passive: true, signal: wake.signal },
    )
  }

  #mountNow(build: TouchKeysBuilder): void {
    const { signal } = this
    const controls = new Controls(this.#row, signal, undefined, () => Boolean(this.#current()))
    const part = build({
      slot: controls.slot,
      signal,
      bind: {
        key: (button, code, { control = false, text = '' } = {}) => {
          const character = touchKeyText(code, control, text)
          return this.#bind(controls, button, (target) =>
            target.keys.press(code, control, character),
          )
        },
        control: (button) =>
          this.#bind(controls, button, (target) => target.keys.toggleControl(), true),
      },
    })
    if (signal.aborted) {
      part.dispose()
      signal.throwIfAborted()
    }
    this.#part = part
    signal.addEventListener('abort', () => part.dispose(), { once: true })
  }

  #current(): KeyTarget | undefined {
    if (!this.#available || this.signal.aborted || this.#row.inert || this.#row.hidden) return
    if (this.#row.hasAttribute(COVERED)) return
    return this.target()
  }

  /** The console mount survives a reboot. Keep old pointers identifiable until their clicks arrive. */
  endBoot(): void {
    this.#owners = new WeakMap()
  }

  #owner({ mount, grant }: KeyTarget): symbol {
    const identity = grant ?? mount
    const owner = this.#owners.get(identity)
    if (owner) return owner
    const fresh = Symbol()
    this.#owners.set(identity, fresh)
    return fresh
  }

  #bind(
    controls: Controls<undefined>,
    button: HTMLButtonElement,
    send: (target: KeyTarget) => void,
    latch = false,
  ): () => void {
    let press: ReturnType<typeof trackPress>
    const activate = (_: undefined, bound: () => boolean, event: MouseEvent) => {
      const target = this.#current()
      if (!target) return
      const owner = this.#owner(target)
      if (!press.accepts(event, owner)) return
      target.focus()
      if (!bound() || this.#current() !== target || !controls.slot.contains(button)) return
      if (this.#owner(target) === owner) send(target)
    }
    return controls.add(button, activate, undefined, () => {
      press = trackPress(button, () => {
        const target = this.#current()
        return target && this.#owner(target)
      })
      if (!latch) return press.dispose
      const unwatch = this.#watchControl(button)
      return () => {
        press.dispose()
        unwatch()
      }
    })
  }

  #watchControl(button: HTMLButtonElement) {
    const previous = button.ariaPressed
    this.#ctrl.add(button)
    button.ariaPressed = String(this.#armed)
    return () => {
      this.#ctrl.delete(button)
      button.ariaPressed = previous
    }
  }

  syncControl(): void {
    const armed = this.target()?.keys.controlArmed ?? false
    if (this.#armed === armed) return
    this.#armed = armed
    for (const button of this.#ctrl) button.ariaPressed = String(armed)
  }

  height(): number {
    if (this.#row.hidden) return 0
    return this.#row.getBoundingClientRect().height
  }

  picture(): HTMLElement | null {
    if (this.signal.aborted || !this.#part?.picture || !this.#row.offsetHeight) return null
    try {
      const picture = this.#part.picture()
      if (!picture || this.signal.aborted) return null
      if (
        picture.isConnected ||
        picture.parentNode ||
        picture === this.#row ||
        picture.contains(this.#row)
      )
        throw new Error('The touch row picture must be a separate element')
      picture.inert = true
      return picture
    } catch (error) {
      if (!this.signal.aborted) this.fail(error)
      return null
    }
  }

  cover(covered: boolean): void {
    this.#onCards = covered
    this.#drawCovered()
  }

  render(frame: WmFrame, held: boolean): void {
    const local = !frame.focusedId || frame.windows.get(frame.focusedId)?.output === MAIN_OUTPUT
    this.#available = local && frame.keysVisible
    this.syncControl()
    const shown = this.#available || (local && held && !this.#row.hidden)
    if (this.#row.hidden === shown) this.#row.hidden = !shown
    const state = shown ? KeysState.Shown : KeysState.Hidden
    if (this.#main.dataset.keys !== state) this.#main.dataset.keys = state
    const kinds = new Set(frame.layers.map((layer) => layer.kind))
    this.#underConsole = kinds.has(LayerKind.ConsolePanel)
    const suspended = kinds.has(LayerKind.Overview) && !this.#underConsole
    if (this.#row.inert !== suspended) this.#row.inert = suspended
    this.#drawCovered()
  }

  /** The row gives way to the cards' pictures of it, unless it is in use for the console. */
  #drawCovered(): void {
    this.#row.toggleAttribute(COVERED, this.#onCards && !this.#underConsole)
  }
}
