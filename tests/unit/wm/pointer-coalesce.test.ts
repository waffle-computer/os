import { describe, expect, test } from 'bun:test'
import {
  LayoutConst,
  ResizeEdge,
  WindowKind,
  WindowStateFlag,
  WmCommandKind,
} from '../../../src/wm'
import { FakeEvent, type FakeElement } from './fake-dom'
import { clearLog, commitSize, createViews, rectOf, type ViewHarness } from './harness'

function createWmHarness() {
  const h = createViews()
  h.mount({
    kind: WmCommandKind.AddWindow,
    id: 'wl-1',
    windowKind: WindowKind.Wayland,
    title: 'demo',
    committed: { width: 400, height: 300 },
    focus: true,
  })
  clearLog(h.log)
  h.layoutApplied = 0
  return { h, bar: h.part('wl-1', 'wos-win-bar'), seHandle: h.part('wl-1', 'wos-resize-se') }
}

function move(h: ViewHarness, x: number, y: number): void {
  h.doc.body.dispatchEvent(
    new FakeEvent('pointermove', { pointerType: 'mouse', clientX: x, clientY: y, buttons: 1 }),
  )
}

function burst(h: ViewHarness, x: number, y: number, count: number, dx: number, dy: number) {
  for (let i = 1; i <= count; i++) move(h, x + i * dx, y + i * dy)
}

function down(target: FakeElement, x: number, y: number, pointerType = 'mouse'): FakeEvent {
  const event = new FakeEvent('pointerdown', { pointerType, button: 0, clientX: x, clientY: y })
  target.dispatchEvent(event)
  return event
}

function up(h: ViewHarness, x = 0, y = 0): void {
  h.doc.body.dispatchEvent(
    new FakeEvent('pointerup', { pointerType: 'mouse', clientX: x, clientY: y }),
  )
}

/** A resize edge of a Wayland window renders the committed size; follow the client like it would. */
function commit(h: ViewHarness, width: number, height: number): void {
  commitSize(h, 'wl-1', width, height)
  h.engine.frame.flush()
}

describe('Pointer sensor rAF coalescing', () => {
  test('coalesces a resize burst into one configure per frame and commits the final size on pointerup', () => {
    const { h, seHandle } = createWmHarness()
    const initial = rectOf(h, 'wl-1')!
    expect(initial.width).toBe(400)
    expect(initial.height).toBe(300 + LayoutConst.TitleBarHeightPx)

    // Resize handles activate immediately: the Resizing configure goes out on pointerdown.
    down(seHandle, 500, 400)
    expect(h.log.configures).toEqual([
      {
        id: 'wl-1',
        width: 400,
        height: 300,
        states: [WindowStateFlag.Activated, WindowStateFlag.Resizing],
        force: false,
      },
    ])
    expect(seHandle.pointerCaptures).toEqual([1])
    clearLog(h.log)

    // 24 moves (+120, +72) before the frame: nothing is configured yet.
    burst(h, 500, 400, 24, 5, 3)
    expect(h.clock.pending).toBe(1)
    expect(h.log.configures).toEqual([])

    // One frame flushes the whole burst as one configure.
    expect(h.clock.tick()).toBe(1)
    expect(h.log.configures).toEqual([
      {
        id: 'wl-1',
        width: 520,
        height: 372,
        states: [WindowStateFlag.Activated, WindowStateFlag.Resizing],
        force: false,
      },
    ])
    clearLog(h.log)

    // 10 more moves (+30, +20) and pointerup before the frame: one final configure.
    burst(h, 620, 472, 10, 3, 2)
    expect(h.clock.pending).toBe(1)
    up(h)
    expect(h.clock.pending).toBe(0)
    expect(seHandle.pointerCaptures).toEqual([])
    expect(h.log.configures).toEqual([
      { id: 'wl-1', width: 550, height: 392, states: [WindowStateFlag.Activated], force: false },
    ])
  })

  test('a move burst is drawn once per frame, and moves the window once, on pointerup', () => {
    const { h, bar } = createWmHarness()
    const start = rectOf(h, 'wl-1')!
    const frame = h.frameOf('wl-1')

    down(bar, 100, 100)
    // Below the activation distance a press stays a click.
    move(h, 105, 105)
    expect(h.held).toBeNull()
    const before = h.layoutApplied

    burst(h, 100, 100, 25, 4, 2)
    expect(h.held).toBe('wl-1')
    expect(h.clock.pending).toBe(1)
    const lifted = frame.style.transform
    burst(h, 100, 100, 25, 4, 2)
    expect(frame.style.transform).toBe(lifted)

    // The frame callback draws the window where the pointer is. Its place has not changed.
    expect(h.clock.tick()).toBe(1)
    expect(frame.style.transform).toBe('translate(100px, 50px) scale(1)')
    expect(rectOf(h, 'wl-1')).toEqual(start)
    expect(h.layoutApplied).toBe(before)

    burst(h, 200, 150, 5, 2, 4)
    expect(h.clock.pending).toBe(1)
    up(h, 210, 170)
    expect(h.clock.pending).toBe(0)
    expect(h.layoutApplied).toBe(before + 1)
    expect(rectOf(h, 'wl-1')).toEqual({ ...start, x: start.x + 110, y: start.y + 70 })
    expect(frame.style.translate).toBe(`${start.x + 110}px ${start.y + 70}px`)
    expect(frame.style.transform).toBe('')
    expect(h.held).toBeNull()

    // The click that ends a drag is swallowed.
    const click = new FakeEvent('click', { detail: 1 })
    bar.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
  })

  test('a keyboard click after a drag that produced no click still goes through', () => {
    const { h, bar } = createWmHarness()
    down(bar, 100, 100)
    burst(h, 100, 100, 25, 4, 2)
    h.clock.tick()
    up(h)
    expect(h.held).toBeNull()

    // No mouse click followed the drag; Enter on a focused title-bar control clicks with detail 0.
    const key = new FakeEvent('click', { detail: 0 })
    bar.dispatchEvent(key)
    expect(key.defaultPrevented).toBe(false)
  })

  test('aborting the views cancels a pending frame and renders nothing afterwards', () => {
    const { h, seHandle } = createWmHarness()
    down(seHandle, 500, 400)
    clearLog(h.log)
    burst(h, 500, 400, 20, 5, 5)
    expect(h.clock.pending).toBe(1)

    h.abort.abort()
    expect(h.clock.pending).toBe(0)
    expect(h.clock.tick()).toBe(0)
    expect(h.log.configures).toEqual([])
  })

  test('pointercancel drops the pending frame and ends the resize at the last applied size', () => {
    const { h, seHandle } = createWmHarness()
    down(seHandle, 500, 400)
    clearLog(h.log)
    burst(h, 500, 400, 6, 10, 5)
    expect(h.clock.pending).toBe(1)

    h.doc.body.dispatchEvent(new FakeEvent('pointercancel', { pointerType: 'mouse' }))
    expect(h.clock.pending).toBe(0)
    expect(h.log.configures).toEqual([
      { id: 'wl-1', width: 400, height: 300, states: [WindowStateFlag.Activated], force: false },
    ])
    clearLog(h.log)

    // Later unrelated moves and pointerup leave the window alone.
    burst(h, 560, 430, 5, 20, 20)
    up(h)
    expect(h.clock.pending).toBe(0)
    expect(h.log.configures).toEqual([])
  })

  test('Escape cancels an active drag through the keyboard router and is consumed', () => {
    const { h, bar } = createWmHarness()
    down(bar, 100, 100)
    burst(h, 100, 100, 3, 10, 0)
    expect(h.held).toBe('wl-1')
    const escape = new FakeEvent('keydown', { key: 'Escape', code: 'Escape' })
    h.doc.body.dispatchEvent(escape)
    expect(escape.defaultPrevented).toBe(true)
    expect(h.held).toBeNull()
    expect(h.clock.pending).toBe(0)
    const escapeUp = new FakeEvent('keyup', { key: 'Escape', code: 'Escape' })
    h.doc.body.dispatchEvent(escapeUp)
    expect(escapeUp.defaultPrevented).toBe(true)
  })

  test('window blur cancels an active resize', () => {
    const { h, seHandle } = createWmHarness()
    down(seHandle, 500, 400)
    expect(h.engine.interacting).toBe(true)
    h.doc.defaultView.dispatchEvent(new FakeEvent('blur'))
    expect(h.engine.interacting).toBe(false)
  })

  test('touch title-bar drags start only after a 250 ms hold within 5 px', () => {
    const { h, bar } = createWmHarness()
    const start = rectOf(h, 'wl-1')!
    down(bar, 100, 100, 'touch')
    // Moving past the tolerance before the hold fires turns the press into a scroll or tap.
    h.doc.body.dispatchEvent(
      new FakeEvent('pointermove', {
        pointerType: 'touch',
        clientX: 110,
        clientY: 100,
        buttons: 1,
      }),
    )
    expect(h.doc.defaultView.pendingTimers).toBe(0)
    expect(h.doc.defaultView.runTimers()).toBe(0)
    expect(h.held).toBeNull()
    up(h)

    down(bar, 100, 100, 'touch')
    h.doc.body.dispatchEvent(
      new FakeEvent('pointermove', {
        pointerType: 'touch',
        clientX: 102,
        clientY: 101,
        buttons: 1,
      }),
    )
    expect(h.doc.defaultView.runTimers()).toBe(1)
    expect(h.held).toBe('wl-1')
    h.doc.body.dispatchEvent(
      new FakeEvent('pointermove', {
        pointerType: 'touch',
        clientX: 152,
        clientY: 131,
        buttons: 1,
      }),
    )
    up(h, 152, 131)
    expect(rectOf(h, 'wl-1')).toMatchObject({ x: start.x + 52, y: start.y + 31 })
  })

  test('adopt() starts a client-requested resize on a pressed pointer and ignores a released one', () => {
    const { h, bar } = createWmHarness()
    expect(h.views.adopt('wl-1', null)).toBe(false)
    const canvas = h.frameOf('wl-1').findFirst((el) => el.tagName === 'CANVAS')!
    down(canvas, 300, 300)
    move(h, 305, 305)
    expect(h.views.adopt('wl-1', ResizeEdge.BottomRight)).toBe(true)
    expect(h.engine.interacting).toBe(true)
    clearLog(h.log)
    burst(h, 305, 305, 4, 10, 5)
    up(h)
    expect(h.engine.interacting).toBe(false)
    expect(h.log.configures.at(-1)).toMatchObject({ width: 440, height: 320 })
    commit(h, 440, 320)

    // Released before the client's request arrived: nothing starts and nothing wedges.
    bar.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse', button: 2 }))
    up(h)
    expect(h.views.adopt('wl-1', null)).toBe(false)
    expect(h.engine.interacting).toBe(false)
  })

  test('an adopted resize released outside the viewport ends on the next buttonless move', () => {
    const h = createViews()
    h.mount({ kind: WmCommandKind.AddWindow, id: 't1', windowKind: WindowKind.Terminal })
    const canvas = h.frameOf('t1').findFirst((el) => el.tagName === 'CANVAS')!
    const start = rectOf(h, 't1')!
    down(canvas, 300, 300)
    move(h, 305, 305)
    expect(h.views.adopt('t1', ResizeEdge.Right)).toBe(true)
    burst(h, 305, 305, 3, 10, 0)
    // No pointerup reaches the document; the pointer comes back with no button held.
    h.doc.body.dispatchEvent(
      new FakeEvent('pointermove', {
        pointerType: 'mouse',
        clientX: 900,
        clientY: 600,
        buttons: 0,
      }),
    )
    expect(h.engine.interacting).toBe(false)
    h.clock.tick()
    // The pending pressed delta landed; the buttonless jump did not.
    expect(rectOf(h, 't1')).toEqual({ ...start, width: start.width + 30 })
    move(h, 950, 650)
    h.clock.tick()
    expect(rectOf(h, 't1')).toEqual({ ...start, width: start.width + 30 })
  })

  // Another button down makes a release a move in Chromium and Firefox, but not in WebKit.
  for (const release of ['pointermove', 'pointerup']) {
    test(`a resize follows the left button alone, where a ${release} lets one of two go`, () => {
      const { h, seHandle } = createWmHarness()
      const send = (type: string, x: number, button: number, buttons: number) => {
        const init = { pointerType: 'mouse', clientX: x, clientY: 400, button, buttons }
        h.doc.body.dispatchEvent(new FakeEvent(type, init))
      }
      down(seHandle, 500, 400)
      send('pointermove', 500, 2, 3)
      send(release, 500, 2, 1)
      expect(h.engine.interacting).toBe(true)
      send('pointermove', 540, -1, 1)
      h.clock.tick()
      expect(h.log.configures.at(-1)!.width).toBe(440)
      send('pointermove', 540, 2, 3)
      send(release, 540, 0, 2)
      expect(h.engine.interacting).toBe(false)
      const { width, states } = h.log.configures.at(-1)!
      expect({ width, states }).toEqual({ width: 440, states: [WindowStateFlag.Activated] })
    })
  }

  test('a second touch does not replace the primary pointer that adopt() follows', () => {
    const { h } = createWmHarness()
    const canvas = h.frameOf('wl-1').findFirst((el) => el.tagName === 'CANVAS')!
    down(canvas, 300, 300, 'touch')
    canvas.dispatchEvent(
      new FakeEvent('pointerdown', {
        pointerType: 'touch',
        pointerId: 2,
        isPrimary: false,
        button: 0,
        clientX: 50,
        clientY: 50,
      }),
    )
    h.doc.body.dispatchEvent(
      new FakeEvent('pointerup', { pointerType: 'touch', pointerId: 2, isPrimary: false }),
    )
    expect(h.views.adopt('wl-1', null)).toBe(true)
  })
})

describe('Pointer sensor under a page Pointer Lock', () => {
  test('chrome presses start no move or resize and adopt() refuses while the pointer is locked', () => {
    const { h, bar, seHandle } = createWmHarness()
    const canvas = h.frameOf('wl-1').findFirst((el) => el.tagName === 'CANVAS')!
    const start = rectOf(h, 'wl-1')!
    h.doc.pointerLockElement = canvas

    down(bar, 100, 100)
    burst(h, 100, 100, 4, 10, 0)
    expect(h.held).toBeNull()
    up(h)
    down(seHandle, 500, 400)
    burst(h, 500, 400, 4, 10, 5)
    expect(h.engine.interacting).toBe(false)
    expect(seHandle.pointerCaptures).toEqual([])
    up(h)

    down(canvas, 300, 300)
    expect(h.views.adopt('wl-1', null)).toBe(false)
    expect(h.views.adopt('wl-1', ResizeEdge.BottomRight)).toBe(false)
    h.clock.tick()
    expect(h.held).toBeNull()
    expect(h.engine.interacting).toBe(false)
    expect(rectOf(h, 'wl-1')).toEqual(start)
  })

  test('a lock that begins during a title-bar drag cancels it at the start position', () => {
    const { h, bar } = createWmHarness()
    const canvas = h.frameOf('wl-1').findFirst((el) => el.tagName === 'CANVAS')!
    const start = rectOf(h, 'wl-1')!
    down(bar, 100, 100)
    burst(h, 100, 100, 4, 10, 0)
    expect(h.held).toBe('wl-1')

    h.doc.pointerLockElement = canvas
    h.doc.body.dispatchEvent(new FakeEvent('pointerlockchange'))
    expect(h.held).toBeNull()
    expect(h.clock.pending).toBe(0)
    move(h, 200, 100)
    h.clock.tick()
    expect(rectOf(h, 'wl-1')).toEqual(start)
  })

  // A lock cleared without `pointerlockchange`, and an engine without Pointer Lock (iOS WebKit).
  test.each([
    ['cleared without pointerlockchange', null],
    ['undefined on an engine without Pointer Lock', undefined],
  ])('pointerLockElement %s never blocks drags or adopt()', (_, unlocked) => {
    const { h, bar } = createWmHarness()
    const canvas = h.frameOf('wl-1').findFirst((el) => el.tagName === 'CANVAS')!
    h.doc.pointerLockElement = canvas
    h.doc.pointerLockElement = unlocked
    down(bar, 100, 100)
    burst(h, 100, 100, 4, 10, 0)
    expect(h.held).toBe('wl-1')
    up(h)
    h.clock.tick()
    down(canvas, 300, 300)
    expect(h.views.adopt('wl-1', null)).toBe(true)
  })
})
