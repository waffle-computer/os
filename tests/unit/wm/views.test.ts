import { describe, expect, test } from 'bun:test'
import { LayoutMode, MAIN_OUTPUT, WindowStateFlag, WmCommandKind } from '../../../src/wm'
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
    h.engine.run([
      { kind: WmCommandKind.EndInteraction },
      { kind: WmCommandKind.Focus, id: 'wl-2' },
    ])
    h.clock.tick()
    expect(h.frameOf('wl-2').classList.contains('is-focused')).toBe(true)
    expect(first.classList.contains('is-focused')).toBe(false)
    expect(h.layoutApplied).toBe(applied + 1)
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
