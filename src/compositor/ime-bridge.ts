import { isCharacter, NO_CHARACTER_KEY, TextInputSession } from '../wm'
import type { Rect, TextInputCommitPayload, TextInputStateEvent } from './ports'

export const IME_INPUT_CLASS = 'wos-ime-input'

const DEFAULT_CURSOR_RECT: Rect = { x: 0, y: 0, width: 1, height: 18 }

const ImeDomEvent = {
  Blur: 'blur',
  CompositionStart: 'compositionstart',
  CompositionUpdate: 'compositionupdate',
  CompositionEnd: 'compositionend',
  Input: 'input',
} as const

const ImeInputType = {
  InsertFromPaste: 'insertFromPaste',
  InsertCompositionText: 'insertCompositionText',
} as const

export interface ImeSurfaceIdentity {
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
}

export interface ImeRoute extends ImeSurfaceIdentity {
  readonly focusGen: number
  readonly windowId: string
}

export interface TaggedTextInputState {
  readonly event: TextInputStateEvent
  readonly surfaceIncarnation: number | null
  readonly focusGen: number
}

export interface ImeBridgeCallbacks {
  readonly onCommit: (route: ImeRoute, commit: TextInputCommitPayload) => void
  readonly isDocumentLive: (doc: Document) => boolean
}

function sameRouteSurface(a: ImeSurfaceIdentity, b: ImeSurfaceIdentity): boolean {
  return (
    a.connectionGen === b.connectionGen &&
    a.surfaceId === b.surfaceId &&
    a.surfaceIncarnation === b.surfaceIncarnation
  )
}

function routeKey(route: ImeRoute): string {
  return `${route.connectionGen}:${route.surfaceId}:${route.surfaceIncarnation}:${route.focusGen}`
}

function createImeTextarea(doc: Document): HTMLTextAreaElement {
  const textarea = doc.createElement('textarea')
  textarea.className = IME_INPUT_CLASS
  textarea.setAttribute('aria-label', 'Wayland text input')
  textarea.setAttribute('autocomplete', 'off')
  textarea.setAttribute('autocorrect', 'off')
  textarea.setAttribute('autocapitalize', 'off')
  textarea.setAttribute('spellcheck', 'false')
  textarea.tabIndex = -1
  return textarea
}

/**
 * Document-local Wayland text-input bridge. Rebinds across desktop documents, validates state and
 * commits by connection, target incarnation and focus generation, and retires unfinished preedit
 * before keyboard leave or forced document loss.
 */
export class ImeBridge {
  readonly #callbacks: ImeBridgeCallbacks
  readonly #session = new TextInputSession()
  #textarea: HTMLTextAreaElement | null = null
  #fieldAbort: AbortController | null = null
  #fieldDead = false
  #ownerWindowId: string | null = null
  #suspended = false
  #route: ImeRoute | null = null
  #sessionGen = 0
  #enabled = false
  #composing = false
  /** A dead key was pressed, and the character that it goes with was not. */
  #awaitsCharacter = false
  #suppressNextInput = false
  #suppressTimer: ReturnType<typeof setTimeout> | null = null
  #originX = 0
  #originY = 0
  #cursorRect: Rect = DEFAULT_CURSOR_RECT

  constructor(hostRoot: HTMLElement, callbacks: ImeBridgeCallbacks) {
    this.#callbacks = callbacks
    this.#mountField(hostRoot, null)
  }

  get element(): HTMLTextAreaElement | null {
    return this.isDead ? null : this.#textarea
  }

  get document(): Document | null {
    return this.isDead || !this.#textarea ? null : this.#textarea.ownerDocument
  }

  get isDead(): boolean {
    if (this.#fieldDead || !this.#textarea || !this.#textarea.isConnected) return true
    return !this.#callbacks.isDocumentLive(this.#textarea.ownerDocument)
  }

  isLiveElement(target: EventTarget | null): boolean {
    return target !== null && !this.isDead && target === this.#textarea
  }

  /** Whether `target` is the sole live, interactive IME field owned by `windowId` in `doc`. */
  ownsField(windowId: string, target: EventTarget | null, doc: Document): boolean {
    if (this.#ownerWindowId !== windowId || !this.isLiveElement(target)) return false
    const textarea = this.#textarea
    if (!textarea || textarea.ownerDocument !== doc || textarea.disabled || textarea.inert) {
      return false
    }
    const fields = doc.getElementsByClassName(IME_INPUT_CLASS)
    return fields.length === 1 && fields[0] === textarea
  }

  get enabled(): boolean {
    return this.#enabled && !this.isDead
  }

  enabledFor(target: ImeSurfaceIdentity): boolean {
    return this.enabled && this.#route !== null && sameRouteSurface(this.#route, target)
  }

  /** The page's focus is here, so an on-screen keyboard stays open. */
  get focused(): boolean {
    return (
      !this.isDead &&
      this.#textarea !== null &&
      this.#textarea.ownerDocument.activeElement === this.#textarea
    )
  }

  get composing(): boolean {
    return this.#composing && !this.isDead
  }

  get activeConnectionGen(): number | null {
    return this.#route?.connectionGen ?? null
  }

  /** The browser makes text of this key itself: in an IME, or as an accent and its letter. */
  takesKey({ key, ctrlKey, metaKey }: KeyboardEvent): boolean {
    if (this.composing) return true
    if (!this.enabled || !this.focused || ctrlKey || metaKey) return false
    const isDeadKey = key === NO_CHARACTER_KEY
    const takes = isDeadKey || (this.#awaitsCharacter && isCharacter(key))
    if (takes) this.#awaitsCharacter = isDeadKey
    return takes
  }

  /**
   * Starts a fresh keyboard-focus generation in `hostRoot`'s document. Invalidates old cursor
   * geometry and never revives enablement from an earlier generation.
   */
  beginFocus(route: ImeRoute, hostRoot: HTMLElement): boolean {
    this.#clearActiveState()
    const doc = hostRoot.ownerDocument
    if (!this.#callbacks.isDocumentLive(doc)) {
      this.#route = null
      return false
    }
    this.#ensureField(hostRoot, route.windowId)
    if (this.isDead) {
      this.#route = null
      return false
    }
    this.#route = route
    return true
  }

  /** Retires unfinished preedit through the outgoing route before posting `KeyboardLeave`. */
  leaveFocus(): void {
    this.#retirePreedit()
    this.#clearActiveState()
    this.#route = null
  }

  /** Clears private window ownership when that window retires, unmaps or disconnects. */
  clearOwner(windowId: string): void {
    if (this.#ownerWindowId === windowId) this.#ownerWindowId = null
  }

  /**
   * Retires a bound field when its document closes or hides. Never blurs or removes DOM nodes
   * inside a dying document during `pagehide`.
   */
  retireDocument(doc: Document, hiding = false): void {
    if (this.#textarea?.ownerDocument !== doc) return
    this.#retirePreedit()
    this.#clearActiveState()
    this.#route = null
    this.#retireField(hiding)
  }

  /**
   * Validates connection, target incarnation and focus generation before applying or clearing
   * text-input enablement. Reads the receiving surface origin before positioning and focusing.
   */
  applyState(
    tagged: TaggedTextInputState,
    isWindowFocused: boolean,
    takeFocus = true,
    surfaceHost: HTMLElement | null = null,
  ): boolean {
    const route = this.#route
    if (!route || !isWindowFocused || this.isDead) return false
    const { event, surfaceIncarnation, focusGen } = tagged
    if (event.connectionGen !== route.connectionGen || focusGen !== route.focusGen) return false
    const matchesSurface =
      event.surfaceId === route.surfaceId && surfaceIncarnation === route.surfaceIncarnation
    if (!event.enabled || event.surfaceId === null) {
      if (event.surfaceId !== null && !matchesSurface) return false
      this.#retirePreedit()
      this.#clearActiveState()
      return true
    }
    if (!matchesSurface) return false
    this.#cursorRect = event.cursorRect
    const key = routeKey(route)
    if (this.#session.activeWindowId !== key) {
      this.#sessionGen = this.#session.enter(key)
    }
    this.#enabled = true
    if (surfaceHost) this.#readOrigin(surfaceHost)
    this.#positionTextarea()
    if (takeFocus) this.focus()
    return true
  }

  focus(): void {
    if (this.isDead || !this.#textarea || this.#textarea.disabled) return
    if (!this.focused) this.#textarea.focus({ preventScroll: true })
  }

  syncOrigin(element: HTMLElement, target: ImeSurfaceIdentity): void {
    if (!this.#route || !sameRouteSurface(this.#route, target)) return
    if (!this.#readOrigin(element)) return
    if (this.#enabled) this.#positionTextarea()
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
    this.#suspended = true
    this.#retirePreedit()
    this.#resetComposition()
    if (!this.#textarea || this.isDead) return
    this.#textarea.disabled = true
    if (this.focused) this.#textarea.blur()
  }

  resume(): void {
    this.#suspended = false
    if (!this.#textarea || this.isDead) return
    this.#textarea.disabled = false
  }

  dispose(): void {
    this.leaveFocus()
    this.#retireField(false)
  }

  #readOrigin(element: HTMLElement): boolean {
    if (this.isDead || this.#textarea?.ownerDocument !== element.ownerDocument) return false
    const rect = element.getBoundingClientRect()
    this.#originX = rect.left
    this.#originY = rect.top
    return true
  }

  #ensureField(hostRoot: HTMLElement, windowId: string): void {
    const doc = hostRoot.ownerDocument
    if (!this.isDead && this.#textarea && this.#textarea.ownerDocument === doc) {
      this.#ownerWindowId = windowId
      this.#textarea.disabled = this.#suspended
      return
    }
    this.#retireField(false)
    this.#mountField(hostRoot, windowId)
  }

  #mountField(hostRoot: HTMLElement, windowId: string | null): void {
    const doc = hostRoot.ownerDocument
    if (!this.#callbacks.isDocumentLive(doc)) {
      this.#fieldDead = true
      this.#textarea = null
      this.#ownerWindowId = null
      return
    }
    const textarea = createImeTextarea(doc)
    textarea.disabled = this.#suspended
    hostRoot.append(textarea)
    const abort = new AbortController()
    this.#textarea = textarea
    this.#fieldAbort = abort
    this.#fieldDead = false
    this.#ownerWindowId = windowId
    this.#bindListeners(textarea, abort.signal)
  }

  #retireField(hiding: boolean): void {
    const textarea = this.#textarea
    const abort = this.#fieldAbort
    this.#fieldAbort = null
    this.#fieldDead = true
    this.#textarea = null
    this.#ownerWindowId = null
    abort?.abort()
    if (!textarea) return
    const preserve = hiding || !this.#callbacks.isDocumentLive(textarea.ownerDocument)
    if (!preserve) textarea.remove()
  }

  #clearActiveState(): void {
    this.#enabled = false
    this.#originX = 0
    this.#originY = 0
    this.#cursorRect = DEFAULT_CURSOR_RECT
    this.#resetComposition()
    this.#session.leave()
  }

  #retirePreedit(): void {
    if (!this.#composing || this.#route === null) return
    this.#composing = false
    const clear = this.#session.emitPreedit(this.#sessionGen, '', 0)
    if (clear) this.#callbacks.onCommit(this.#route, clear)
  }

  #resetComposition(): void {
    if (this.#textarea && !this.#fieldDead) this.#textarea.value = ''
    this.#composing = false
    this.#awaitsCharacter = false
    this.#suppressNextInput = false
    if (this.#suppressTimer !== null) {
      clearTimeout(this.#suppressTimer)
      this.#suppressTimer = null
    }
  }

  #positionTextarea(): void {
    if (!this.#textarea || this.isDead) return
    const left = Math.max(0, Math.round(this.#originX + this.#cursorRect.x))
    const top = Math.max(0, Math.round(this.#originY + this.#cursorRect.y))
    this.#textarea.style.left = `${left}px`
    this.#textarea.style.top = `${top}px`
  }

  #bindListeners(textarea: HTMLTextAreaElement, signal: AbortSignal): void {
    textarea.addEventListener(
      ImeDomEvent.Blur,
      () => {
        this.#retirePreedit()
        this.#composing = false
        this.#awaitsCharacter = false
      },
      { signal },
    )
    textarea.addEventListener(
      ImeDomEvent.CompositionStart,
      () => {
        if (textarea.disabled || !this.focused || !this.enabled) return
        this.#composing = true
      },
      { signal },
    )
    textarea.addEventListener(
      ImeDomEvent.CompositionUpdate,
      (event) => this.#onCompositionUpdate(textarea, event),
      { signal },
    )
    textarea.addEventListener(
      ImeDomEvent.CompositionEnd,
      (event) => this.#onCompositionEnd(textarea, event),
      { signal },
    )
    textarea.addEventListener(
      ImeDomEvent.Input,
      (event) => this.#onInput(textarea, event as InputEvent),
      { signal },
    )
  }

  #onCompositionUpdate(textarea: HTMLTextAreaElement, event: CompositionEvent): void {
    if (!this.#composing || !this.focused || !this.enabled || this.#route === null) return
    const text = event.data ?? textarea.value
    const commit = this.#session.emitPreedit(this.#sessionGen, text, text.length)
    if (commit) this.#callbacks.onCommit(this.#route, commit)
  }

  #onCompositionEnd(textarea: HTMLTextAreaElement, event: CompositionEvent): void {
    if (!this.#composing) return
    this.#composing = false
    const text = event.data ?? textarea.value
    textarea.value = ''
    if (!this.focused || !this.enabled || this.#route === null) return
    const commit = this.#session.emitCommit(this.#sessionGen, text)
    if (commit) this.#callbacks.onCommit(this.#route, commit)
  }

  #onInput(textarea: HTMLTextAreaElement, event: InputEvent): void {
    if (textarea.disabled || this.#composing || event.isComposing) return
    if (this.#suppressNextInput) {
      this.#clearSuppressedInput(textarea)
      return
    }
    if (
      event.inputType === ImeInputType.InsertFromPaste ||
      event.inputType === ImeInputType.InsertCompositionText
    ) {
      textarea.value = ''
      return
    }
    const text = event.data ?? textarea.value
    textarea.value = ''
    if (!this.focused || !this.enabled || this.#route === null || text.length === 0) return
    const commit = this.#session.emitCommit(this.#sessionGen, text)
    if (commit) this.#callbacks.onCommit(this.#route, commit)
  }

  #clearSuppressedInput(textarea: HTMLTextAreaElement): void {
    this.#suppressNextInput = false
    if (this.#suppressTimer !== null) {
      clearTimeout(this.#suppressTimer)
      this.#suppressTimer = null
    }
    textarea.value = ''
  }
}
