type Listener = (event: FakeEvent) => void

interface ListenerEntry {
  readonly type: string
  readonly capture: boolean
  readonly fn: Listener
}

export class FakeEvent {
  readonly type: string
  readonly pointerType: string
  readonly button: number
  readonly clientX: number
  readonly clientY: number
  readonly bubbles: boolean
  target: FakeElement | null = null
  defaultPrevented = false
  propagationStopped = false

  constructor(
    type: string,
    init: {
      pointerType?: string
      button?: number
      clientX?: number
      clientY?: number
      bubbles?: boolean
    } = {},
  ) {
    this.type = type
    this.pointerType = init.pointerType ?? ''
    this.button = init.button ?? 0
    this.clientX = init.clientX ?? 0
    this.clientY = init.clientY ?? 0
    this.bubbles = init.bubbles ?? true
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
  readonly #listeners: ListenerEntry[] = []
  parentElement: FakeElement | null = null
  textContent = ''
  hidden = false
  scrollLeft = 0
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

  addEventListener(
    type: string,
    fn: Listener,
    options?: boolean | { capture?: boolean; signal?: AbortSignal },
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const signal = typeof options === 'object' ? options?.signal : undefined
    if (signal?.aborted) return
    const entry: ListenerEntry = { type, capture, fn }
    this.#listeners.push(entry)
    signal?.addEventListener(
      'abort',
      () => {
        const idx = this.#listeners.indexOf(entry)
        if (idx >= 0) this.#listeners.splice(idx, 1)
      },
      { once: true },
    )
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
        entry.fn(event)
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
  activeElement: FakeElement | null = null

  constructor() {
    this.body = new FakeElement('body', this)
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this)
  }

  addEventListener(
    type: string,
    fn: Listener,
    options?: boolean | { capture?: boolean; signal?: AbortSignal },
  ): void {
    this.body.addEventListener(type, fn, options)
  }
}
