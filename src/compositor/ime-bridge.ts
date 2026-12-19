import { isCharacter, NO_CHARACTER_KEY, TextInputSession } from '../wm'
import type { Rect, TextInputCommitPayload, TextInputStateEvent } from './ports'

export interface ImeBridgeCallbacks {
  readonly onCommit: (connectionGen: number, commit: TextInputCommitPayload) => void
}

/**
 * The textarea and guest field outlive a presentation. Browser composition belongs to it.
 */
export class ImeBridge {
  readonly #callbacks: ImeBridgeCallbacks
  readonly #session = new TextInputSession()
  readonly #textarea: HTMLTextAreaElement
  readonly #abort = new AbortController()
  #activeConnectionGen: number | null = null
  #activeSurfaceId: number | null = null
  #focusGen = 0
  #enabled = false
  #composing = false
  /** A dead key was pressed, and the character that it goes with was not. */
  #awaitsCharacter = false
  #suppressNextInput = false
  #suppressTimer: ReturnType<typeof setTimeout> | null = null
  #originX = 0
  #originY = 0
  #cursorRect: Rect = { x: 0, y: 0, width: 1, height: 18 }

  constructor(hostRoot: HTMLElement, callbacks: ImeBridgeCallbacks) {
    this.#callbacks = callbacks
    const textarea = hostRoot.ownerDocument.createElement('textarea')
    textarea.className = 'wos-ime-input'
    textarea.setAttribute('aria-label', 'Wayland text input')
    textarea.setAttribute('autocomplete', 'off')
    textarea.setAttribute('autocorrect', 'off')
    textarea.setAttribute('autocapitalize', 'off')
    textarea.setAttribute('spellcheck', 'false')
    textarea.tabIndex = -1
    hostRoot.append(textarea)
    this.#textarea = textarea
    this.#bindListeners(this.#abort.signal)
  }

  get element(): HTMLTextAreaElement {
    return this.#textarea
  }

  get enabled(): boolean {
    return this.#enabled
  }

  /** The page's focus is here, so an on-screen keyboard stays open. */
  get focused(): boolean {
    return this.#textarea.ownerDocument.activeElement === this.#textarea
  }

  get composing(): boolean {
    return this.#composing
  }

  /** The browser makes text of this key itself: in an IME, or as an accent and its letter. */
  takesKey({ key, ctrlKey, metaKey }: KeyboardEvent): boolean {
    if (this.#composing) return true
    if (!this.#enabled || !this.focused || ctrlKey || metaKey) return false
    const isDeadKey = key === NO_CHARACTER_KEY
    const takes = isDeadKey || (this.#awaitsCharacter && isCharacter(key))
    if (takes) this.#awaitsCharacter = isDeadKey
    return takes
  }

  get activeConnectionGen(): number | null {
    return this.#activeConnectionGen
  }

  updateState(event: TextInputStateEvent, isWindowFocused: boolean, takeFocus = true): void {
    if (!event.enabled || event.surfaceId === null) {
      if (this.#activeConnectionGen === event.connectionGen) {
        this.deactivate()
      }
      return
    }
    this.#cursorRect = event.cursorRect
    if (!isWindowFocused) return
    const windowKey = `${event.connectionGen}:${event.surfaceId}`
    if (this.#session.activeWindowId !== windowKey) {
      this.#focusGen = this.#session.enter(windowKey)
    }
    this.#activeConnectionGen = event.connectionGen
    this.#activeSurfaceId = event.surfaceId
    this.#enabled = true
    this.#positionTextarea()
    if (takeFocus) this.focus()
  }

  focus(): void {
    if (!this.focused) this.#textarea.focus({ preventScroll: true })
  }

  updateSurfaceOrigin(connectionGen: number, surfaceId: number, x: number, y: number): void {
    if (this.#activeConnectionGen !== connectionGen || this.#activeSurfaceId !== surfaceId) return
    this.#originX = x
    this.#originY = y
    this.#positionTextarea()
  }

  noteKeyForwarded(): void {
    this.#suppressNextInput = true
    if (this.#suppressTimer !== null) clearTimeout(this.#suppressTimer)
    this.#suppressTimer = setTimeout(() => {
      this.#suppressNextInput = false
      this.#suppressTimer = null
    }, 0)
  }

  /** Clear a live preedit without committing it or disabling the guest field. */
  suspend(): void {
    if (this.#composing && this.#activeConnectionGen !== null) {
      const clear = this.#session.emitPreedit(this.#focusGen, '', 0)
      if (clear) this.#callbacks.onCommit(this.#activeConnectionGen, clear)
    }
    this.#resetComposition()
    this.#textarea.disabled = true
    if (this.focused) this.#textarea.blur()
  }

  resume(): void {
    this.#textarea.disabled = false
  }

  #resetComposition(): void {
    this.#textarea.value = ''
    this.#composing = false
    this.#awaitsCharacter = false
    this.#suppressNextInput = false
    if (this.#suppressTimer !== null) {
      clearTimeout(this.#suppressTimer)
      this.#suppressTimer = null
    }
  }

  deactivate(): void {
    this.#enabled = false
    this.#resetComposition()
    this.#activeConnectionGen = null
    this.#activeSurfaceId = null
    this.#session.leave()
  }

  dispose(): void {
    this.deactivate()
    this.#abort.abort()
    this.#textarea.remove()
  }

  #positionTextarea(): void {
    const left = Math.max(0, Math.round(this.#originX + this.#cursorRect.x))
    const top = Math.max(0, Math.round(this.#originY + this.#cursorRect.y))
    this.#textarea.style.left = `${left}px`
    this.#textarea.style.top = `${top}px`
  }

  #bindListeners(signal: AbortSignal): void {
    this.#textarea.addEventListener(
      'blur',
      () => {
        this.#composing = false
        this.#awaitsCharacter = false
      },
      { signal },
    )
    this.#textarea.addEventListener(
      'compositionstart',
      () => {
        if (this.#textarea.disabled || !this.focused || !this.#enabled) return
        this.#composing = true
      },
      { signal },
    )
    this.#textarea.addEventListener(
      'compositionupdate',
      (event) => {
        if (!this.#composing || !this.focused || this.#activeConnectionGen === null) return
        const text = event.data ?? this.#textarea.value
        const commit = this.#session.emitPreedit(this.#focusGen, text, text.length)
        if (commit) this.#callbacks.onCommit(this.#activeConnectionGen, commit)
      },
      { signal },
    )
    this.#textarea.addEventListener(
      'compositionend',
      (event) => {
        if (!this.#composing) return
        this.#composing = false
        if (!this.focused || !this.#enabled || this.#activeConnectionGen === null) return
        const text = event.data ?? this.#textarea.value
        this.#textarea.value = ''
        const commit = this.#session.emitCommit(this.#focusGen, text)
        if (commit) this.#callbacks.onCommit(this.#activeConnectionGen, commit)
      },
      { signal },
    )
    this.#textarea.addEventListener(
      'input',
      (event) => {
        const inputEvent = event as InputEvent
        if (this.#textarea.disabled || this.#composing || inputEvent.isComposing) return
        if (this.#suppressNextInput) {
          this.#suppressNextInput = false
          if (this.#suppressTimer !== null) {
            clearTimeout(this.#suppressTimer)
            this.#suppressTimer = null
          }
          this.#textarea.value = ''
          return
        }
        if (inputEvent.inputType === 'insertFromPaste') {
          this.#textarea.value = ''
          return
        }
        const text = inputEvent.data ?? this.#textarea.value
        this.#textarea.value = ''
        if (
          !this.focused ||
          !this.#enabled ||
          this.#activeConnectionGen === null ||
          text.length === 0
        )
          return
        const commit = this.#session.emitCommit(this.#focusGen, text)
        if (commit) this.#callbacks.onCommit(this.#activeConnectionGen, commit)
      },
      { signal },
    )
  }
}
