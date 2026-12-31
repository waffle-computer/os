import { describe, expect, test } from 'bun:test'
import { WindowKind, WmCommandKind } from '../../../src/wm'
import { FakeEvent } from './fake-dom'
import { clearLog, createViews, rectOf } from './harness'

function createHarness() {
  const h = createViews()
  const t1 = h.mount({
    kind: WmCommandKind.AddWindow,
    id: 'terminal-1',
    windowKind: WindowKind.Terminal,
    title: 'tty1',
    focus: true,
  })
  const t2 = h.mount({
    kind: WmCommandKind.AddWindow,
    id: 'terminal-2',
    windowKind: WindowKind.Terminal,
    title: 'tty2',
    focus: false,
  })
  const wl = h.mount({
    kind: WmCommandKind.AddWindow,
    id: 'wl-1',
    windowKind: WindowKind.Wayland,
    title: 'app',
    focus: false,
  })
  clearLog(h.log)
  return {
    h,
    mount1: t1.mount,
    canvas1: t1.canvas,
    canvas2: t2.canvas,
    wlCanvas: wl.canvas,
  }
}

describe('Window frame pointer and touch focus routing', () => {
  test('does not focus a terminal synchronously on touch pointerdown so touch taps stay owned by the terminal', () => {
    const { h, canvas1, canvas2 } = createHarness()

    // Touch pointerdown on the focused terminal canvas must not refresh focus.
    canvas1.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
    expect(h.log.focusRefreshed).toEqual([])
    expect(h.log.focusChanged).toEqual([])

    // Touch pointerdown on an unfocused terminal canvas must not steal focus before pointerup.
    canvas2.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
    expect(h.log.focusChanged).toEqual([])
    expect(h.engine.focusedId).toBe('terminal-1')

    // When the terminal focuses its own textarea on pointerup (focusin), WM focus follows.
    canvas2.dispatchEvent(new FakeEvent('focusin', { bubbles: true }))
    expect(h.engine.focusedId).toBe('terminal-2')
    expect(h.log.focusChanged).toEqual(['terminal-2'])

    // A further focusin inside the focused terminal does not refresh again.
    canvas2.dispatchEvent(new FakeEvent('focusin', { bubbles: true }))
    expect(h.log.focusRefreshed).toEqual([])
  })

  test('keeps desktop mouse/pen focus on title bars and resize handles while ignoring the close button', () => {
    const { h } = createHarness()
    const bar1 = h.part('terminal-1', 'wos-win-bar')
    const handle1 = h.part('terminal-1', 'wos-resize-se')
    const close2 = h.part('terminal-2', 'wos-win-close')

    // Mouse pointerdown on the focused terminal's title bar refreshes focus and prevents default.
    const barDown = new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0 })
    bar1.dispatchEvent(barDown)
    expect(barDown.defaultPrevented).toBe(true)
    expect(h.log.focusRefreshed).toEqual(['terminal-1'])
    bar1.dispatchEvent(new FakeEvent('pointerup', { pointerType: 'mouse' }))

    const barMouseDown = new FakeEvent('mousedown')
    bar1.dispatchEvent(barMouseDown)
    expect(barMouseDown.defaultPrevented).toBe(true)

    // Mouse pointerdown on a resize handle refreshes focus and prevents default.
    const handleDown = new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0 })
    handle1.dispatchEvent(handleDown)
    expect(handleDown.defaultPrevented).toBe(true)
    expect(h.log.focusRefreshed).toEqual(['terminal-1', 'terminal-1'])
    handle1.dispatchEvent(new FakeEvent('pointerup', { pointerType: 'mouse' }))

    // Clicking an unfocused window's close button does not steal focus before closing it.
    close2.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0 }))
    close2.dispatchEvent(new FakeEvent('focusin', { bubbles: true }))
    expect(h.log.focusChanged).toEqual([])
    expect(h.engine.focusedId).toBe('terminal-1')

    close2.dispatchEvent(new FakeEvent('click'))
    expect(h.log.closes).toEqual(['terminal-2'])
  })

  test('prevents blur on terminal padding mousedown, focuses padding on click, and handles title-bar touch pointerup', () => {
    const { h, mount1, canvas1 } = createHarness()
    const bar2 = h.part('terminal-2', 'wos-win-bar')

    // Compatibility mousedown on terminal mount padding must not blur the active input.
    const padMouseDown = new FakeEvent('mousedown')
    mount1.dispatchEvent(padMouseDown)
    expect(padMouseDown.defaultPrevented).toBe(true)

    // Canvas mousedown is left to the terminal itself.
    const canvasMouseDown = new FakeEvent('mousedown')
    canvas1.dispatchEvent(canvasMouseDown)
    expect(canvasMouseDown.defaultPrevented).toBe(false)

    // Tapping terminal padding focuses through click.
    mount1.dispatchEvent(new FakeEvent('click'))
    expect(h.log.focusRefreshed).toEqual(['terminal-1'])

    // A touch tap on an unfocused terminal's title bar switches focus on pointerup.
    bar2.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
    expect(h.engine.focusedId).toBe('terminal-1')
    bar2.dispatchEvent(new FakeEvent('pointerup', { pointerType: 'touch' }))
    expect(h.engine.focusedId).toBe('terminal-2')
  })

  test.each(['touch', 'pen', 'mouse'])(
    'resizing a terminal by its grip with %s selects it for the close shortcut',
    (pointerType) => {
      const { h } = createHarness()
      const grip = h.part('terminal-2', 'wos-resize-nw')
      const { width } = rectOf(h, 'terminal-2')!
      const at = (clientX: number, buttons: number) => ({ pointerType, clientX, buttons })
      grip.dispatchEvent(new FakeEvent('pointerdown', at(300, 1)))
      expect(h.engine.focusedId).toBe('terminal-2')
      grip.dispatchEvent(new FakeEvent('pointermove', at(270, 1)))
      grip.dispatchEvent(new FakeEvent('pointerup', at(240, 0)))
      expect(rectOf(h, 'terminal-2')!.width).toBe(width + 60)
      expect(h.log.focusChanged).toEqual(['terminal-2'])

      const chord = { key: 'Q', code: 'KeyQ', altKey: true, shiftKey: true }
      h.doc.body.dispatchEvent(new FakeEvent('keydown', chord))
      expect(h.log.closes).toEqual(['terminal-2'])
    },
  )

  test('focuses Wayland windows on pointerdown for every pointer type and raises them', () => {
    const { h, wlCanvas } = createHarness()
    wlCanvas.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
    expect(h.engine.focusedId).toBe('wl-1')
    const frame = h.frameOf('wl-1')
    const zIndexes = ['terminal-1', 'terminal-2'].map((id) => Number(h.frameOf(id).style.zIndex))
    expect(Number(frame.style.zIndex)).toBeGreaterThan(Math.max(...zIndexes))
  })

  test('raises every window it focuses on click', () => {
    const h = createViews()
    for (const id of ['terminal-1', 'terminal-2', 'terminal-3']) {
      h.mount({ kind: WmCommandKind.AddWindow, id, windowKind: WindowKind.Terminal })
    }
    const z = (id: string) => Number(h.frameOf(id).style.zIndex)
    const others = (id: string) =>
      ['terminal-1', 'terminal-2', 'terminal-3'].filter((other) => other !== id)
    for (const id of ['terminal-1', 'terminal-3', 'terminal-2', 'terminal-1']) {
      h.part(id, 'wos-win-bar').dispatchEvent(
        new FakeEvent('pointerdown', { pointerType: 'mouse' }),
      )
      expect(h.engine.focusedId).toBe(id)
      for (const other of others(id)) expect(z(id)).toBeGreaterThan(z(other))
    }
  })
})
