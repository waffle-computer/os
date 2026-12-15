import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createFloatingWindowManager, WindowKind, WindowTree } from '../../../src/wm'
import { FakeDocument, FakeEvent } from './fake-dom'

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
