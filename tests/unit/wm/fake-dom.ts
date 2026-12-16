type ListenerFn = (event: FakeEvent) => void
type Listener = ListenerFn | { handleEvent(event: FakeEvent): void }

interface ListenerEntry {
  readonly type: string
  readonly capture: boolean
  readonly fn: Listener
}

type ListenerOptions = boolean | { capture?: boolean; signal?: AbortSignal; passive?: boolean }

export interface FakeEventInit {
  pointerType?: string
  pointerId?: number
  isPrimary?: boolean
  button?: number
  buttons?: number
  clientX?: number
  clientY?: number
  bubbles?: boolean
  key?: string
  code?: string
  keyCode?: number
  isComposing?: boolean
  repeat?: boolean
  altKey?: boolean
  shiftKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
}

export class FakeEvent {
  readonly type: string
  readonly pointerType: string
  readonly pointerId: number
  readonly isPrimary: boolean
  readonly button: number
  readonly buttons: number
  readonly clientX: number
  readonly clientY: number
  readonly bubbles: boolean
  readonly key: string
  readonly code: string
  readonly keyCode: number
  readonly isComposing: boolean
  readonly repeat: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly timeStamp = 0
  target: FakeElement | FakeWindow | null = null
  defaultPrevented = false
  propagationStopped = false

  constructor(type: string, init: FakeEventInit = {}) {
    this.type = type
    this.pointerType = init.pointerType ?? ''
    this.pointerId = init.pointerId ?? 1
    this.isPrimary = init.isPrimary ?? true
    this.button = init.button ?? 0
    this.buttons = init.buttons ?? 0
    this.clientX = init.clientX ?? 0
    this.clientY = init.clientY ?? 0
    this.bubbles = init.bubbles ?? true
    this.key = init.key ?? ''
    this.code = init.code ?? ''
    this.keyCode = init.keyCode ?? 0
    this.isComposing = init.isComposing ?? false
    this.repeat = init.repeat ?? false
    this.altKey = init.altKey ?? false
    this.shiftKey = init.shiftKey ?? false
    this.ctrlKey = init.ctrlKey ?? false
    this.metaKey = init.metaKey ?? false
  }

  getModifierState(): boolean {
    return false
  }

  preventDefault(): void {
    this.defaultPrevented = true
  }

  stopPropagation(): void {
    this.propagationStopped = true
  }
}

class FakeClassList {
  readonly #tokens = new Set<string>()

  setFromString(value: string): void {
    this.#tokens.clear()
    for (const part of value.split(/\s+/)) {
      if (part) this.#tokens.add(part)
    }
  }

  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.#tokens.has(token)) {
        this.#tokens.delete(token)
        return false
      }
      this.#tokens.add(token)
      return true
    }
    if (force) this.#tokens.add(token)
    else this.#tokens.delete(token)
    return force
  }

  contains(token: string): boolean {
    return this.#tokens.has(token)
  }

  add(token: string): void {
    this.#tokens.add(token)
  }

  remove(token: string): void {
    this.#tokens.delete(token)
  }
}

function invokeListener(fn: Listener, event: FakeEvent): void {
  if (typeof fn === 'function') fn(event)
  else fn.handleEvent(event)
}

function addListener(
  listeners: ListenerEntry[],
  type: string,
  fn: Listener,
  options?: ListenerOptions,
): void {
  const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
  const signal = typeof options === 'object' ? options?.signal : undefined
  if (signal?.aborted) return
  const entry: ListenerEntry = { type, capture, fn }
  listeners.push(entry)
  signal?.addEventListener(
    'abort',
    () => {
      const idx = listeners.indexOf(entry)
      if (idx >= 0) listeners.splice(idx, 1)
    },
    { once: true },
  )
}

/** One Web Animations API animation that the test finishes or cancels by hand. */
export class FakeAnimation {
  readonly keyframes: readonly Record<string, string | number>[]
  readonly options: { readonly duration: number; readonly fill?: string }
  playState: 'running' | 'finished' | 'idle' = 'running'
  onfinish: (() => void) | null = null
  oncancel: (() => void) | null = null

  constructor(
    keyframes: readonly Record<string, string | number>[],
    options: { readonly duration: number; readonly fill?: string },
  ) {
    this.keyframes = keyframes
    this.options = options
  }

  finish(): void {
    this.playState = 'finished'
    this.onfinish?.()
  }

  cancel(): void {
    if (this.playState !== 'running') return
    this.playState = 'idle'
    this.oncancel?.()
  }
}

/** A `defaultView` with `blur` listeners and a manual timer queue. */
export class FakeWindow {
  /** Motion is off unless a test turns it on (before the views are created or after). */
  prefersReducedMotion = true
  readonly #listeners: ListenerEntry[] = []
  readonly #timers = new Map<number, () => void>()
  #nextTimer = 1

  addEventListener(type: string, fn: Listener, options?: ListenerOptions): void {
    addListener(this.#listeners, type, fn, options)
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target = this
    for (const entry of this.#listeners.slice()) {
      if (entry.type === event.type) invokeListener(entry.fn, event)
    }
    return !event.defaultPrevented
  }

  listenerCount(type: string): number {
    return this.#listeners.filter((entry) => entry.type === type).length
  }

  setTimeout(callback: () => void): number {
    const id = this.#nextTimer++
    this.#timers.set(id, callback)
    return id
  }

  clearTimeout(id: number): void {
    this.#timers.delete(id)
  }

  matchMedia(query: string): { readonly matches: boolean } {
    const reduced = () => query.includes('prefers-reduced-motion') && this.prefersReducedMotion
    return {
      get matches() {
        return reduced()
      },
    }
  }

  runTimers(): number {
    const due = Array.from(this.#timers.values())
    this.#timers.clear()
    for (const callback of due) callback()
    return due.length
  }

  get pendingTimers(): number {
    return this.#timers.size
  }
}

export class FakeElement {
  readonly nodeType = 1
  readonly tagName: string
  readonly ownerDocument: FakeDocument
  readonly style: Record<string, string> = {}
  readonly dataset: Record<string, string> = {}
  readonly attributes = new Map<string, string>()
  readonly classList = new FakeClassList()
  readonly children: FakeElement[] = []
  readonly animations: FakeAnimation[] = []
  readonly #listeners: ListenerEntry[] = []
  parentElement: FakeElement | null = null
  textContent = ''
  hidden = false
  scrollLeft = 0
  /** How the last `scrollTo` asked to scroll. */
  scrollBehavior: string | null = null
  type = ''
  tabIndex = 0
  value = ''
  #className = ''

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName.toUpperCase()
    this.ownerDocument = ownerDocument
  }

  get className(): string {
    return this.#className
  }

  set className(value: string) {
    this.#className = value
    this.classList.setFromString(value)
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.remove()
      node.parentElement = this
      this.children.push(node)
    }
  }

  insertBefore(node: FakeElement, ref: FakeElement | null): void {
    node.remove()
    node.parentElement = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx < 0) {
      this.children.push(node)
      return
    }
    this.children.splice(idx, 0, node)
  }

  replaceChildren(): void {
    for (const child of this.children.splice(0)) {
      child.parentElement = null
    }
  }

  remove(): void {
    if (!this.parentElement) return
    const idx = this.parentElement.children.indexOf(this)
    if (idx >= 0) this.parentElement.children.splice(idx, 1)
    this.parentElement = null
  }

  contains(other: unknown): boolean {
    let cur = other instanceof FakeElement ? other : null
    while (cur) {
      if (cur === this) return true
      cur = cur.parentElement
    }
    return false
  }

  readonly pointerCaptures: number[] = []

  scrollTo(options: { readonly left?: number; readonly behavior?: string }): void {
    this.scrollBehavior = options.behavior ?? null
    if (options.left !== undefined) this.scrollLeft = options.left
  }

  animate(
    keyframes: readonly Record<string, string | number>[],
    options: { readonly duration: number; readonly fill?: string },
  ): FakeAnimation {
    const animation = new FakeAnimation(keyframes, options)
    this.animations.push(animation)
    return animation
  }

  addEventListener(type: string, fn: Listener, options?: ListenerOptions): void {
    addListener(this.#listeners, type, fn, options)
  }

  setPointerCapture(pointerId: number): void {
    this.pointerCaptures.push(pointerId)
  }

  releasePointerCapture(pointerId: number): void {
    const idx = this.pointerCaptures.indexOf(pointerId)
    if (idx >= 0) this.pointerCaptures.splice(idx, 1)
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target = this
    const chain: FakeElement[] = [this]
    let cur = this.parentElement
    while (cur) {
      chain.push(cur)
      cur = cur.parentElement
    }
    const capturePath = chain.toReversed()
    for (const node of capturePath) {
      if (event.propagationStopped) break
      node.#invoke(event, true)
    }
    if (!event.propagationStopped) {
      const bubblePath = event.bubbles ? chain : [this]
      for (const node of bubblePath) {
        if (event.propagationStopped) break
        node.#invoke(event, false)
      }
    }
    return !event.defaultPrevented
  }

  findFirst(predicate: (el: FakeElement) => boolean): FakeElement | null {
    if (predicate(this)) return this
    for (const child of this.children) {
      const found = child.findFirst(predicate)
      if (found) return found
    }
    return null
  }

  listenerCount(type: string): number {
    return this.#listeners.filter((entry) => entry.type === type).length
  }

  focus(): void {
    this.ownerDocument.activeElement = this
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null
    }
  }

  getBoundingClientRect(): {
    readonly left: number
    readonly top: number
    readonly width: number
    readonly height: number
  } {
    return { left: 0, top: 0, width: 0, height: 0 }
  }

  #invoke(event: FakeEvent, capture: boolean): void {
    for (const entry of this.#listeners.slice()) {
      if (entry.type === event.type && entry.capture === capture) {
        invokeListener(entry.fn, event)
      }
    }
  }
}

export function stubGlobalWindow(
  stub: Record<string, unknown> = {
    addEventListener: () => {},
    removeEventListener: () => {},
  },
): () => void {
  const prev = Reflect.get(globalThis, 'window')
  Reflect.set(globalThis, 'window', stub)
  return () => {
    if (prev === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Reflect.set(globalThis, 'window', prev)
  }
}

export class FakeDocument {
  readonly body: FakeElement
  readonly defaultView = new FakeWindow()
  activeElement: FakeElement | null = null
  // Engines without Pointer Lock (iOS WebKit) leave this undefined.
  pointerLockElement: FakeElement | null | undefined = null
  visibilityState = 'visible'

  constructor() {
    this.body = new FakeElement('body', this)
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this)
  }

  addEventListener(type: string, fn: Listener, options?: ListenerOptions): void {
    this.body.addEventListener(type, fn, options)
  }
}
