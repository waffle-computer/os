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
  deltaX?: number
  deltaY?: number
  deltaMode?: number
  /** Milliseconds; gestures read their velocity from it. */
  timeStamp?: number
  /** A click's press count: 0 for keyboard and scripted clicks, as `el.click()` makes. */
  detail?: number
  relatedTarget?: FakeElement | null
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
  readonly deltaX: number
  readonly deltaY: number
  readonly deltaMode: number
  readonly timeStamp: number
  readonly detail: number
  readonly relatedTarget: FakeElement | null
  target: FakeElement | FakeWindow | null = null
  defaultPrevented = false
  propagationStopped = false
  immediatePropagationStopped = false
  /** The dispatch path, target first, as `composedPath()` reports it during dispatch. */
  path: readonly unknown[] = []

  constructor(type: string, init: FakeEventInit = {}) {
    this.type = type
    this.pointerType = init.pointerType ?? ''
    this.pointerId = init.pointerId ?? 1
    this.isPrimary = init.isPrimary ?? true
    // A move that no button goes down or comes up with.
    this.button = init.button ?? (type === 'pointermove' ? -1 : 0)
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
    this.deltaX = init.deltaX ?? 0
    this.deltaY = init.deltaY ?? 0
    this.deltaMode = init.deltaMode ?? 0
    this.timeStamp = init.timeStamp ?? 0
    this.detail = init.detail ?? 0
    this.relatedTarget = init.relatedTarget ?? null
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

  stopImmediatePropagation(): void {
    this.propagationStopped = true
    this.immediatePropagationStopped = true
  }

  composedPath(): readonly unknown[] {
    return this.path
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

/** Listener bookkeeping shared by the fake window and elements. */
class FakeTarget {
  protected readonly listeners: ListenerEntry[] = []

  addEventListener(type: string, fn: Listener, options?: ListenerOptions): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const signal = typeof options === 'object' ? options?.signal : undefined
    if (signal?.aborted) return
    const entry: ListenerEntry = { type, capture, fn }
    this.listeners.push(entry)
    signal?.addEventListener('abort', () => this.#drop(entry), { once: true })
  }

  removeEventListener(type: string, fn: Listener, options?: ListenerOptions): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const entry = this.listeners.find(
      (candidate) =>
        candidate.type === type && candidate.fn === fn && candidate.capture === capture,
    )
    if (entry) this.#drop(entry)
  }

  listenerCount(type: string): number {
    return this.listeners.filter((entry) => entry.type === type).length
  }

  #drop(entry: ListenerEntry): void {
    const idx = this.listeners.indexOf(entry)
    if (idx >= 0) this.listeners.splice(idx, 1)
  }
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

/** Browser tests cover what the page does when a window is hidden. */
class FakeMutationObserver {
  observe(): void {}
  disconnect(): void {}
}

/** A `defaultView` with `blur` listeners and a manual timer queue. */
export class FakeWindow extends FakeTarget {
  /** Motion is off unless a test turns it on (before the views are created or after). */
  prefersReducedMotion = true
  readonly MutationObserver = FakeMutationObserver
  readonly #timers = new Map<number, () => void>()
  #nextTimer = 1

  dispatchEvent(event: FakeEvent): boolean {
    event.target = this
    event.path = [this]
    for (const entry of this.listeners.slice()) {
      if (event.immediatePropagationStopped) break
      if (entry.type === event.type) invokeListener(entry.fn, event)
    }
    return !event.defaultPrevented
  }

  /** The styles that the host reads. */
  getComputedStyle(element: FakeElement): Readonly<Record<string, string>> {
    return { visibility: element.isInvisible ? 'hidden' : 'visible' }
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

/** Inline styles as plain fields; custom properties are kept apart. */
class FakeStyle {
  readonly #custom = new Map<string, string>()

  setProperty(name: string, value: string): void {
    this.#custom.set(name, value)
  }

  getPropertyValue(name: string): string {
    return this.#custom.get(name) ?? ''
  }
}

export class FakeElement extends FakeTarget {
  readonly nodeType = 1
  readonly tagName: string
  ownerDocument: FakeDocument
  readonly style = new FakeStyle() as FakeStyle & Record<string, string>
  readonly dataset: Record<string, string> = {}
  readonly attributes = new Map<string, string>()
  readonly classList = new FakeClassList()
  readonly children: FakeElement[] = []
  readonly animations: FakeAnimation[] = []
  parentElement: FakeElement | null = null
  textContent = ''
  hidden = false
  inert = false
  disabled = false
  scrollLeft = 0
  /** Where it starts in the parent, and how wide its own border is there. */
  offsetLeft = 0
  offsetTop = 0
  clientLeft = 0
  clientTop = 0
  /** How the last `scrollTo` asked to scroll. */
  scrollBehavior: string | null = null
  type = ''
  tabIndex = 0
  value = ''
  #className = ''

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super()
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

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const present = force ?? !this.attributes.has(name)
    if (present) this.attributes.set(name, '')
    else this.attributes.delete(name)
    return present
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.remove()
      node.parentElement = this
      this.children.push(node)
    }
  }

  prepend(node: FakeElement): void {
    this.insertBefore(node, this.children[0] ?? null)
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

  get nextElementSibling(): FakeElement | null {
    const siblings = this.parentElement?.children ?? []
    return siblings[siblings.indexOf(this) + 1] ?? null
  }

  /** As in a browser, whatever leaves the document (even to come right back) loses focus. */
  remove(): void {
    if (!this.parentElement) return
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = null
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

  /** In the document: its topmost ancestor is the document element. */
  get isConnected(): boolean {
    return this.#top() === this.ownerDocument.documentElement
  }

  getRootNode(): FakeElement | FakeDocument {
    return this.isConnected ? this.ownerDocument : this.#top()
  }

  #top(): FakeElement {
    return this.parentElement ? this.parentElement.#top() : this
  }

  /** This page draws no images, so a client's cursor keeps the look of the one before. */
  getContext(): null {
    return null
  }

  setPointerCapture(pointerId: number): void {
    this.pointerCaptures.push(pointerId)
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.pointerCaptures.includes(pointerId)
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
    event.path = this.isConnected
      ? (chain as readonly unknown[]).concat([this.ownerDocument, this.ownerDocument.defaultView])
      : chain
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

  /** Finds by tag name only. */
  querySelector(tag: string): FakeElement | null {
    return this.findFirst((el) => el !== this && el.tagName === tag.toUpperCase())
  }

  focus(): void {
    this.ownerDocument.activeElement = this
  }

  click(): void {
    this.dispatchEvent(new FakeEvent('click'))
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

  /** The window manager's style sheet makes `hidden` elements invisible, with all in them. */
  get isInvisible(): boolean {
    return (
      this.hidden ||
      this.style.visibility === 'hidden' ||
      (this.parentElement?.isInvisible ?? false)
    )
  }

  #invoke(event: FakeEvent, capture: boolean): void {
    for (const entry of this.listeners.slice()) {
      if (event.immediatePropagationStopped) return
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

/** A text node, kept among the elements around it. */
class FakeText extends FakeElement {
  constructor(data: string, ownerDocument: FakeDocument) {
    super('#text', ownerDocument)
    this.textContent = data
  }

  get data(): string {
    return this.textContent
  }

  set data(data: string) {
    this.textContent = data
  }

  get length(): number {
    return this.textContent.length
  }

  appendData(data: string): void {
    this.textContent += data
  }

  deleteData(offset: number, count: number): void {
    const { textContent } = this
    this.textContent = textContent.slice(0, offset) + textContent.slice(offset + count)
  }
}

export class FakeDocument {
  readonly nodeType = 9
  readonly documentElement: FakeElement
  readonly body: FakeElement
  readonly defaultView = new FakeWindow()
  activeElement: FakeElement | null = null
  // Engines without Pointer Lock (iOS WebKit) leave this undefined.
  pointerLockElement: FakeElement | null | undefined = null
  visibilityState = 'visible'
  focused = true

  hasFocus(): boolean {
    return this.focused
  }

  constructor() {
    this.documentElement = new FakeElement('html', this)
    this.body = new FakeElement('body', this)
    this.documentElement.append(this.body)
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this)
  }

  createTextNode(data: string): FakeText {
    return new FakeText(data, this)
  }

  adoptNode(node: FakeElement): FakeElement {
    node.remove()
    const adoptTree = (el: FakeElement) => {
      el.ownerDocument = this
      for (const child of el.children) adoptTree(child)
    }
    adoptTree(node)
    return node
  }

  getElementsByClassName(name: string): FakeElement[] {
    const matches: FakeElement[] = []
    const visit = (el: FakeElement) => {
      if (el.classList.contains(name)) matches.push(el)
      for (const child of el.children) visit(child)
    }
    visit(this.documentElement)
    return matches
  }

  /** Document listeners live on `<body>`, which every dispatch in these tests passes. */
  addEventListener(type: string, fn: Listener, options?: ListenerOptions): void {
    this.body.addEventListener(type, fn, options)
  }

  removeEventListener(type: string, fn: Listener, options?: ListenerOptions): void {
    this.body.removeEventListener(type, fn, options)
  }
}
