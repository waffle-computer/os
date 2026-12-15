import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createFloatingWindowManager, WindowKind, WindowTree } from '../../../src/wm'

type Listener = (event: FakeEvent) => void

interface ListenerEntry {
  readonly type: string
  readonly capture: boolean
  readonly fn: Listener
}

class FakeEvent {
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

class FakeElement {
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

  #invoke(event: FakeEvent, capture: boolean): void {
    for (const entry of this.#listeners.slice()) {
      if (entry.type === event.type && entry.capture === capture) {
        entry.fn(event)
      }
    }
  }
}

class FakeDocument {
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this)
  }
}

function createHarness() {
  const doc = new FakeDocument()
  const root = doc.createElement('div')
  const focusChanged: (string | null)[] = []
  const focusRefreshed: string[] = []
  const closeRequested: string[] = []

  const tree = new WindowTree<HTMLElement>({
    onFocusChanged: (id) => focusChanged.push(id),
    onFocusRefreshed: (id) => focusRefreshed.push(id),
    onCloseRequested: (id) => closeRequested.push(id),
  })
  tree.swapManager(createFloatingWindowManager(), root as unknown as HTMLElement)

  const mount1 = doc.createElement('div')
  const canvas1 = doc.createElement('canvas')
  mount1.append(canvas1)
  tree.addWindow({
    id: 'terminal-1',
    kind: WindowKind.Terminal,
    title: 'tty1',
    mount: mount1 as unknown as HTMLElement,
    focus: true,
  })

  const mount2 = doc.createElement('div')
  const canvas2 = doc.createElement('canvas')
  mount2.append(canvas2)
  tree.addWindow({
    id: 'terminal-2',
    kind: WindowKind.Terminal,
    title: 'tty2',
    mount: mount2 as unknown as HTMLElement,
    focus: false,
  })

  const wlMount = doc.createElement('div')
  const wlCanvas = doc.createElement('canvas')
  wlMount.append(wlCanvas)
  tree.addWindow({
    id: 'wl-1',
    kind: WindowKind.Wayland,
    title: 'app',
    mount: wlMount as unknown as HTMLElement,
    focus: false,
  })

  focusChanged.length = 0
  focusRefreshed.length = 0

  const frameOf = (id: string) => root.findFirst((el) => el.dataset.windowId === id)!
  return {
    root,
    tree,
    mount1,
    canvas1,
    mount2,
    canvas2,
    wlCanvas,
    frameOf,
    focusChanged,
    focusRefreshed,
    closeRequested,
  }
}

describe('Window manager pointer and touch focus routing', () => {
  let prevWindow: unknown

  beforeEach(() => {
    prevWindow = Reflect.get(globalThis, 'window')
    Reflect.set(globalThis, 'window', {
      addEventListener: () => {},
      removeEventListener: () => {},
    })
  })

  afterEach(() => {
    if (prevWindow === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Reflect.set(globalThis, 'window', prevWindow)
  })

  test('does not focus a terminal synchronously on touch pointerdown so touch taps stay owned by the terminal', () => {
    const h = createHarness()

    // Touch pointerdown on already-focused terminal canvas must NOT trigger onFocusRefreshed.
    h.canvas1.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
    expect(h.focusRefreshed).toEqual([])
    expect(h.focusChanged).toEqual([])

    // Touch pointerdown on unfocused terminal canvas must NOT steal focus ahead of pointerup.
    h.canvas2.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
    expect(h.focusChanged).toEqual([])
    expect(h.tree.focusedId).toBe('terminal-1')

    // When the terminal focuses its own textarea on pointerup (emitting focusin), WM focus syncs.
    h.canvas2.dispatchEvent(new FakeEvent('focusin', { bubbles: true }))
    expect(h.tree.focusedId).toBe('terminal-2')
    expect(h.focusChanged).toEqual(['terminal-2'])

    // Subsequent focusin inside the already-focused terminal does not double-refresh.
    h.canvas2.dispatchEvent(new FakeEvent('focusin', { bubbles: true }))
    expect(h.focusRefreshed).toEqual([])

    h.tree.dispose()
  })

  test('preserves desktop mouse/pen focus on title bars and resize handles while ignoring close button focus', () => {
    const h = createHarness()
    const frame1 = h.frameOf('terminal-1')
    const bar1 = frame1.findFirst((el) => el.classList.contains('wos-win-bar'))!
    const handle1 = frame1.findFirst((el) => el.classList.contains('wos-resize-se'))!
    const close2 = h
      .frameOf('terminal-2')
      .findFirst((el) => el.classList.contains('wos-win-close'))!

    // Mouse pointerdown on already-focused terminal titlebar refreshes focus and prevents default.
    const barDown = new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0 })
    bar1.dispatchEvent(barDown)
    expect(barDown.defaultPrevented).toBe(true)
    expect(h.focusRefreshed).toEqual(['terminal-1'])

    const barMouseDown = new FakeEvent('mousedown')
    bar1.dispatchEvent(barMouseDown)
    expect(barMouseDown.defaultPrevented).toBe(true)

    // Mouse pointerdown on resize handle refreshes focus and prevents default.
    const handleDown = new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0 })
    handle1.dispatchEvent(handleDown)
    expect(handleDown.defaultPrevented).toBe(true)
    expect(h.focusRefreshed).toEqual(['terminal-1', 'terminal-1'])

    // Clicking an unfocused window's close button must not steal WM focus before closing.
    close2.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0 }))
    close2.dispatchEvent(new FakeEvent('focusin', { bubbles: true }))
    expect(h.focusChanged).toEqual([])
    expect(h.tree.focusedId).toBe('terminal-1')

    close2.dispatchEvent(new FakeEvent('click'))
    expect(h.closeRequested).toEqual(['terminal-2'])

    h.tree.dispose()
  })

  test('prevents blur on terminal padding mousedown, focuses padding on click, and handles titlebar touch pointerup', () => {
    const h = createHarness()
    const frame2 = h.frameOf('terminal-2')
    const bar2 = frame2.findFirst((el) => el.classList.contains('wos-win-bar'))!

    // Compatibility mousedown on terminal mount padding must not blur the active input.
    const padMouseDown = new FakeEvent('mousedown')
    h.mount1.dispatchEvent(padMouseDown)
    expect(padMouseDown.defaultPrevented).toBe(true)

    // Canvas mousedown is left to the terminal itself (not intercepted by body).
    const canvasMouseDown = new FakeEvent('mousedown')
    h.canvas1.dispatchEvent(canvasMouseDown)
    expect(canvasMouseDown.defaultPrevented).toBe(false)

    // Tapping terminal padding focuses via click.
    h.mount1.dispatchEvent(new FakeEvent('click'))
    expect(h.focusRefreshed).toEqual(['terminal-1'])

    // Touch tap on an unfocused terminal's title bar switches focus on pointerup, not pointerdown.
    bar2.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
    expect(h.tree.focusedId).toBe('terminal-1')
    bar2.dispatchEvent(new FakeEvent('pointerup', { pointerType: 'touch' }))
    expect(h.tree.focusedId).toBe('terminal-2')

    // Wayland touch pointerdown still focuses immediately.
    h.wlCanvas.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
    expect(h.tree.focusedId).toBe('wl-1')

    h.tree.dispose()
  })
})
