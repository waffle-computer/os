import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  LayoutMode,
  ResizeEdge,
  MAIN_OUTPUT,
  WindowStateFlag,
  WindowStateKey,
  WmCommandKind,
  type WmCommand,
} from '../../../src/wm'
import { FakeEvent, type FakeElement } from './fake-dom'
import { addTerminal, addWayland, clearLog, createViews } from './harness'

const SIZE = { width: 400, height: 300 }

describe('FrameView', () => {
  test('layout swaps keep mounts, frames and focus; configures are not repeated', () => {
    const h = createViews()
    const term = h.mount(addTerminal('term-1'))
    const wl = h.mount(addWayland('wl-1', SIZE))
    expect(h.engine.focusedId).toBe('wl-1')
    const frames = [h.frameOf('term-1'), h.frameOf('wl-1')]
    const bodies = [h.part('term-1', 'wos-win-body'), h.part('wl-1', 'wos-win-body')]
    expect(term.mount.parentElement).toBe(bodies[0]!)
    expect(wl.mount.parentElement).toBe(bodies[1]!)
    expect(h.log.configures).toEqual([
      { id: 'wl-1', width: 400, height: 300, states: [WindowStateFlag.Activated], force: false },
    ])

    const layer = h.root.children[0]!
    for (const layout of [LayoutMode.Scrolling, LayoutMode.Tiling, LayoutMode.Floating]) {
      h.engine.run([{ kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout }])
      h.clock.tick()
      expect(layer.dataset.wmMode).toBe(layout)
      expect(layer.classList.contains(`wos-wm-${layout}`)).toBe(true)
      expect(h.frameOf('term-1')).toBe(frames[0]!)
      expect(h.frameOf('wl-1')).toBe(frames[1]!)
      expect(term.mount.parentElement).toBe(bodies[0]!)
      expect(wl.mount.parentElement).toBe(bodies[1]!)
      expect(wl.canvas.parentElement).toBe(wl.mount)
      expect(h.engine.focusedId).toBe('wl-1')
    }
    // Back on floating, the window has its old size: no new configure beyond the swaps' own.
    const sizes = h.log.configures.map((c) => `${c.width}x${c.height}`)
    expect(sizes.at(-1)).toBe('400x300')
    clearLog(h.log)
    h.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Floating },
    ])
    expect(h.log.order).toEqual([])
  })

  test('DOM writes wait for the frame callback and only touch what changed', () => {
    const h = createViews()
    h.mount(addWayland('wl-1', SIZE))
    h.mount(addWayland('wl-2', SIZE))
    const first = h.frameOf('wl-1')
    const before = { ...first.style }
    const applied = h.layoutApplied

    h.engine.run([
      { kind: WmCommandKind.BeginMove, id: 'wl-1' },
      { kind: WmCommandKind.PointerDelta, dx: 30, dy: 20 },
    ])
    expect(first.style).toEqual(before)
    expect(h.clock.tick()).toBe(1)
    const rect = h.engine.frame.get().windows.get('wl-1')!.rect
    expect(first.style.translate).toBe(`${rect.x}px ${rect.y}px`)
    expect(first.style.width).toBe(before.width)
    expect(h.layoutApplied).toBe(applied + 1)

    // A focus change rewrites classes and z-order only; it is not a layout change.
    const zIndex = first.style.zIndex
    h.engine.run([
      { kind: WmCommandKind.EndInteraction },
      { kind: WmCommandKind.Focus, id: 'wl-1' },
    ])
    h.clock.tick()
    expect(first.classList.contains('is-focused')).toBe(true)
    expect(h.frameOf('wl-2').classList.contains('is-focused')).toBe(false)
    expect(first.style.zIndex).not.toBe(zIndex)
    expect(h.layoutApplied).toBe(applied + 1)
  })

  test('scroll is written after the columns move, reset when leaving Scrolling, and left alone elsewhere', () => {
    const h = createViews()
    const layer = h.root.children[0]!
    const rightEdge = (el: FakeElement) =>
      Number.parseFloat(el.style.translate ?? '0') + Number.parseFloat(el.style.width ?? '0')
    let scrollLeft = 0
    let writes = 0
    // Clamp like a browser: never past the rightmost frame as it stands when written.
    Object.defineProperty(layer, 'scrollLeft', {
      get: () => scrollLeft,
      set: (value: number) => {
        writes++
        const frames = layer.children.filter((el) => el.tagName === 'SECTION')
        const right = Math.max(0, ...frames.map(rightEdge))
        scrollLeft = Math.max(0, Math.min(value, right - DEFAULT_VIEWPORT.width))
      },
    })
    for (const id of ['wl-1', 'wl-2', 'wl-3', 'wl-4', 'wl-5']) h.mount(addWayland(id, SIZE))
    const applied = h.layoutApplied
    h.engine.run([
      { kind: WmCommandKind.Focus, id: 'wl-3' },
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Scrolling },
    ])
    h.clock.tick()
    const expected = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!
    expect(expected).toBeGreaterThan(0)
    expect(layer.scrollLeft).toBe(expected)
    expect(h.layoutApplied).toBe(applied + 1)

    h.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Floating },
    ])
    h.clock.tick()
    expect(layer.scrollLeft).toBe(0)

    const writesBefore = writes
    h.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
    ])
    h.clock.tick()
    expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.layout).toBe(LayoutMode.Tiling)
    expect(writes).toBe(writesBefore)
  })

  test('clearing a client app id removes the attribute', () => {
    const h = createViews()
    h.mount(addWayland('wl-1', SIZE, { appId: 'org.demo' }))
    expect(h.frameOf('wl-1').dataset.appId).toBe('org.demo')
    h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: 'wl-1', appId: '' }])
    h.clock.tick()
    expect('appId' in h.frameOf('wl-1').dataset).toBe(false)
  })

  test('removing a window removes its frame and leaves the mount to its owner', () => {
    const h = createViews()
    const wl = h.mount(addWayland('wl-1', SIZE))
    const frame = h.frameOf('wl-1')
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'wl-1' }])
    h.clock.tick()
    expect(frame.parentElement).toBeNull()
    expect(wl.mount.parentElement).toBeNull()
    expect(h.root.findFirst((el) => el.dataset.windowId === 'wl-1')).toBeNull()
  })

  test('aborting the output removes the layer and detaches mounts', () => {
    const h = createViews()
    const wl = h.mount(addWayland('wl-1', SIZE))
    h.abort.abort()
    expect(h.root.children).toEqual([])
    expect(wl.mount.parentElement).toBeNull()
  })
})

describe('Window chrome', () => {
  test('title-bar controls maximize, restore, go full screen and close', () => {
    const h = createViews()
    h.mount(addTerminal('term-1'))
    h.mount(addWayland('wl-1', SIZE))
    h.clock.tick()
    expect(h.frameOf('wl-1').findFirst((el) => el.classList.contains('wos-win-fullscreen'))).toBe(
      null,
    )
    const max = h.part('term-1', 'wos-win-max')
    expect(max.attributes.get('aria-pressed')).toBe('false')
    max.dispatchEvent(new FakeEvent('click', { bubbles: true }))
    h.clock.tick()
    expect(h.engine.get('term-1')!.requested.maximized).toBe(true)
    expect(h.frameOf('term-1').classList.contains('is-maximized')).toBe(true)
    expect(max.attributes.get('aria-pressed')).toBe('true')
    expect(max.attributes.get('aria-label')).toBe('Restore (Alt+Shift+M)')

    h.part('term-1', 'wos-win-bar').dispatchEvent(new FakeEvent('dblclick', { bubbles: true }))
    h.clock.tick()
    expect(h.engine.get('term-1')!.requested.maximized).toBe(false)
    expect(max.attributes.get('aria-label')).toBe('Maximize (Alt+Shift+M)')

    h.part('term-1', 'wos-win-fullscreen').dispatchEvent(new FakeEvent('click', { bubbles: true }))
    h.clock.tick()
    expect(h.engine.get('term-1')!.requested.fullscreen).toBe(true)
    expect(h.frameOf('term-1').classList.contains('is-borderless')).toBe(true)

    h.part('wl-1', 'wos-win-close').dispatchEvent(new FakeEvent('click', { bubbles: true }))
    expect(h.log.closes).toEqual(['wl-1'])
  })

  test('maximize and full screen on a window behind another focus and raise it first', () => {
    const h = createViews()
    h.mount(addTerminal('term-1'))
    h.mount(addTerminal('term-2'))
    h.clock.tick()
    expect(h.engine.focusedId).toBe('term-2')
    const z = (id: string) => Number(h.frameOf(id).style.zIndex)
    h.part('term-1', 'wos-win-fullscreen').dispatchEvent(new FakeEvent('click', { bubbles: true }))
    h.clock.tick()
    expect(h.engine.focusedId).toBe('term-1')
    expect(h.engine.get('term-1')!.requested.fullscreen).toBe(true)
    expect(z('term-1')).toBeGreaterThan(z('term-2'))

    h.engine.run([{ kind: WmCommandKind.Focus, id: 'term-2' }])
    h.part('term-1', 'wos-win-fullscreen').dispatchEvent(new FakeEvent('click', { bubbles: true }))
    h.part('term-1', 'wos-win-max').dispatchEvent(new FakeEvent('click', { bubbles: true }))
    h.clock.tick()
    expect(h.engine.focusedId).toBe('term-1')
    expect(h.engine.get('term-1')!.requested.maximized).toBe(true)
    expect(z('term-1')).toBeGreaterThan(z('term-2'))

    // Closing stays a press on the window behind: it never brings it forward first.
    h.part('term-2', 'wos-win-close').dispatchEvent(new FakeEvent('click', { bubbles: true }))
    expect(h.engine.focusedId).toBe('term-1')
    expect(h.log.closes).toEqual(['term-2'])
  })
})

describe('Window motion', () => {
  test('windows fade in on open and out on close, then detach', () => {
    const h = createViews()
    h.doc.defaultView.prefersReducedMotion = false
    h.mount(addTerminal('term-1'))
    const frame = h.frameOf('term-1')
    const [enter] = frame.animations
    expect(enter!.keyframes[0]).toMatchObject({ opacity: 0 })
    expect(enter!.keyframes.at(-1)).toMatchObject({ opacity: 1, transform: 'none' })

    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'term-1' }])
    h.clock.tick()
    // The leaving frame is no longer a window, but stays drawn until its exit finishes.
    expect(h.root.findFirst((el) => el.dataset.windowId === 'term-1')).toBeNull()
    expect(frame.parentElement).not.toBeNull()
    expect(frame.classList.contains('is-leaving')).toBe(true)
    expect(frame.classList.contains('wos-terminal-window')).toBe(false)
    expect(frame.dataset.windowKind).toBeUndefined()
    expect(frame.attributes.get('aria-hidden')).toBe('true')
    const exit = frame.animations.at(-1)!
    expect(exit.keyframes.at(-1)).toMatchObject({ opacity: 0 })
    exit.finish()
    expect(frame.parentElement).toBeNull()
  })

  test('maximize slides with translate only; size changes at once', () => {
    const h = createViews()
    h.doc.defaultView.prefersReducedMotion = false
    h.mount(addTerminal('term-1'))
    h.mount(addTerminal('term-2'))
    const frame = h.frameOf('term-2')
    const before = frame.animations.length
    h.engine.run([
      { kind: WmCommandKind.ToggleState, id: 'term-2', state: WindowStateKey.Maximized },
    ])
    h.clock.tick()
    const slide = frame.animations.slice(before)
    expect(slide).toHaveLength(1)
    for (const keyframe of slide[0]!.keyframes) {
      expect(Object.keys(keyframe)).toEqual(['transform'])
    }
    expect(slide[0]!.keyframes.at(-1)!.transform).toBe('none')
    expect(frame.style.width).toBe(`${DEFAULT_VIEWPORT.width}px`)
  })

  test('a drag cancels a running slide, so the frame follows the pointer at once', () => {
    const h = createViews()
    h.doc.defaultView.prefersReducedMotion = false
    h.mount(addTerminal('term-1'))
    h.mount(addTerminal('term-2'))
    const frame = h.frameOf('term-2')
    const maximize = {
      kind: WmCommandKind.ToggleState,
      id: 'term-2',
      state: WindowStateKey.Maximized,
    } as const
    h.engine.run([maximize])
    h.clock.tick()
    h.engine.run([maximize])
    h.clock.tick()
    const restore = frame.animations.at(-1)!
    expect(restore.playState).toBe('running')
    h.engine.run([{ kind: WmCommandKind.BeginMove, id: 'term-2' }])
    h.engine.run([{ kind: WmCommandKind.PointerDelta, dx: 40, dy: 10 }])
    h.clock.tick()
    expect(restore.playState).toBe('idle')
    expect(frame.animations.at(-1)).toBe(restore)
  })

  test('only a frame being dragged or resized holds a compositor layer', () => {
    const h = createViews()
    h.mount(addTerminal('term-1'))
    h.mount(addTerminal('term-2'))
    h.clock.tick()
    const frame = h.frameOf('term-2')
    const other = h.frameOf('term-1')
    expect(frame.style.willChange ?? '').toBe('')
    const ends: WmCommand[] = [
      { kind: WmCommandKind.EndInteraction },
      { kind: WmCommandKind.CancelInteraction },
    ]
    for (const end of ends) {
      h.engine.run([{ kind: WmCommandKind.BeginMove, id: 'term-2' }])
      h.engine.run([{ kind: WmCommandKind.PointerDelta, dx: 12, dy: 4 }])
      h.clock.tick()
      expect(frame.style.willChange).toBe('translate')
      expect(other.style.willChange ?? '').toBe('')
      h.engine.run([end])
      h.clock.tick()
      expect(frame.style.willChange).toBe('')
    }
    h.engine.run([{ kind: WmCommandKind.BeginResize, id: 'term-2', edge: ResizeEdge.BottomRight }])
    h.clock.tick()
    expect(frame.style.willChange).toBe('translate')
    h.engine.run([{ kind: WmCommandKind.CancelInteraction }])
    h.clock.tick()
    expect(frame.style.willChange).toBe('')
  })

  test('reduced motion animates nothing and detaches closed windows at once', () => {
    const h = createViews()
    h.mount(addTerminal('term-1'))
    const frame = h.frameOf('term-1')
    h.engine.run([
      { kind: WmCommandKind.ToggleState, id: 'term-1', state: WindowStateKey.Maximized },
    ])
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'term-1' }])
    h.clock.tick()
    expect(frame.animations).toEqual([])
    expect(frame.parentElement).toBeNull()
  })
})
