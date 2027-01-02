import { defaultWindowParts } from '../../../src/wm/defaults'
import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  LayerKind,
  LayoutMode,
  ResizeEdge,
  MAIN_OUTPUT,
  WindowStateFlag,
  WindowStateKey,
  WmCommandKind,
  type WmCommand,
} from '../../../src/wm'
import { FakeEvent, type FakeElement } from './fake-dom'
import {
  addTerminal,
  addWayland,
  clearLog,
  commitSize,
  createViews,
  fakeFooter,
  moveBy,
  rectOf,
  windowLevel,
  windowTop,
} from './harness'

const SIZE = { width: 400, height: 300 }
const FIVE = ['wl-1', 'wl-2', 'wl-3', 'wl-4', 'wl-5'] as const

const fullscreen = (id: string): WmCommand => ({
  kind: WmCommandKind.ToggleState,
  id,
  state: WindowStateKey.Fullscreen,
})

const SLIDE_FROM_RE = /^translate\((-?[\d.]+)px/

/** How far a running slide draws the frame from its base position, like a transform would. */
function slideOffset(el: FakeElement): number {
  const running = el.animations.filter((animation) => animation.playState === 'running')
  const from = String(running.at(-1)?.keyframes[0]?.transform ?? '')
  return Number.parseFloat(SLIDE_FROM_RE.exec(from)?.[1] ?? '0')
}

function rightEdge(el: FakeElement): number {
  const x = Number.parseFloat(el.style.translate ?? '0') + slideOffset(el)
  return x + Number.parseFloat(el.style.width ?? '0')
}

const STRIP_CLASS = 'wos-wm-strip'

/** How far right the layer's content is drawn: its frames, running slides included, and strip. */
function scrollExtent(layer: FakeElement): number {
  const drawn = layer.children.filter(
    (el) => el.tagName === 'SECTION' || el.className === STRIP_CLASS,
  )
  return Math.max(0, ...drawn.map(rightEdge))
}

/**
 * Clamps `layer.scrollLeft` like a browser: never past the content as it is drawn. The clamp
 * applies whenever the content shrinks and sticks once it grows back.
 */
function clampScroll(layer: FakeElement): { readonly writes: number } {
  let scrollLeft = 0
  const counter = { writes: 0 }
  const clamp = (value: number) =>
    Math.max(0, Math.min(value, scrollExtent(layer) - DEFAULT_VIEWPORT.width))
  Object.defineProperty(layer, 'scrollLeft', {
    get: () => (scrollLeft = clamp(scrollLeft)),
    set: (value: number) => {
      counter.writes++
      scrollLeft = clamp(value)
    },
  })
  return counter
}

/** Five Wayland windows over a layer that scrolls like a browser's, with motion on if asked. */
function fiveWindows(motion = false) {
  const h = createViews()
  h.doc.defaultView.prefersReducedMotion = !motion
  const layer = h.root.children[0]!
  const scroll = clampScroll(layer)
  for (const id of FIVE) h.mount(addWayland(id, SIZE))
  return { h, layer, scroll }
}

/** Switches to Scrolling and returns the strip's scroll, which centres the focused column. */
function scrollingLayout(h: ReturnType<typeof createViews>): number {
  h.engine.run([
    { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Scrolling },
  ])
  h.clock.tick()
  const target = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!
  expect(target).toBeGreaterThan(0)
  return target
}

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
    const styles = () => ({ ...(first.style as Record<string, string>) })
    const before = styles()
    const applied = h.layoutApplied

    commitSize(h, 'wl-1', SIZE.width, SIZE.height + 40)
    expect(styles()).toEqual(before)
    expect(h.clock.tick()).toBe(1)
    const rect = h.engine.frame.get().windows.get('wl-1')!.rect
    expect(styles()).toEqual({ ...before, height: `${rect.height}px` })
    expect(h.layoutApplied).toBe(applied + 1)

    // A focus change rewrites classes and z-order only; it is not a layout change.
    const zIndex = windowLevel(first)
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-1' }])
    h.clock.tick()
    expect(first.classList.contains('is-focused')).toBe(true)
    expect(h.frameOf('wl-2').classList.contains('is-focused')).toBe(false)
    expect(windowLevel(first)).not.toBe(zIndex)
    expect(h.layoutApplied).toBe(applied + 1)
  })

  test('scroll is written after the columns move, reset when leaving Scrolling, and left alone elsewhere', () => {
    const { h, layer, scroll } = fiveWindows()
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

    const writesBefore = scroll.writes
    h.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
    ])
    h.clock.tick()
    expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.layout).toBe(LayoutMode.Tiling)
    expect(scroll.writes).toBe(writesBefore)
  })

  test('a filled window pins the Scrolling strip and puts back wherever it was scrolled', () => {
    const { h, layer } = fiveWindows()
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-3' }])
    const target = scrollingLayout(h)
    expect(layer.dataset.wmScroll).toBe('free')

    // The user scrolled away, then fills the focused window: the strip returns under it.
    layer.scrollLeft = 0
    const applied = h.layoutApplied
    h.engine.run([fullscreen('wl-3')])
    h.clock.tick()
    expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft).toBe(target)
    expect(layer.dataset.wmScroll).toBe('pinned')
    expect(layer.scrollLeft).toBe(target)
    expect(h.frameOf('wl-3').style.translate).toBe(`${target}px 0px`)
    expect(h.layoutApplied).toBe(applied + 1)

    // Anything else that scrolls a pinned strip is undone on the next frame.
    layer.scrollLeft = 0
    h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: 'wl-1', title: 'renamed' }])
    h.clock.tick()
    expect(layer.scrollLeft).toBe(target)

    // Once nothing is filled, the strip is the user's to scroll again.
    h.engine.run([fullscreen('wl-3')])
    h.clock.tick()
    expect(layer.dataset.wmScroll).toBe('free')
    layer.scrollLeft = 0
    h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: 'wl-1', title: 'again' }])
    h.clock.tick()
    expect(layer.scrollLeft).toBe(0)
  })

  test('a free strip keeps the user scroll until its target changes or a layer closes', () => {
    const { h, layer } = fiveWindows()
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-3' }])
    const target = scrollingLayout(h)
    const panel: WmCommand = {
      kind: WmCommandKind.OpenLayer,
      layer: {
        id: 'panel',
        kind: LayerKind.Launcher,
        parentId: null,
        connectionGen: null,
        holdsFocus: true,
        dismissOnEscape: true,
        dismissOnOutside: true,
      },
    }
    const userScroll = target - 100
    const expectAt = (left: number) => {
      h.clock.tick()
      expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft).toBe(target)
      expect(layer.scrollLeft).toBe(left)
    }
    layer.scrollLeft = userScroll
    h.mount(addWayland('wl-6', SIZE, { focus: false }))
    expectAt(userScroll)
    h.engine.run([panel])
    expectAt(userScroll)
    h.engine.run([{ kind: WmCommandKind.LayerEscape }])
    expectAt(target)
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-2' }])
    h.clock.tick()
    expect(layer.scrollLeft).toBe(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!)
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

    const title = h.part('term-1', 'wos-win-bar')
    title.dispatchEvent(new FakeEvent('dblclick', { detail: 2 }))
    expect(h.engine.get('term-1')!.requested.maximized).toBe(true)
    for (const detail of [1, 2]) {
      title.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse' }))
      title.dispatchEvent(new FakeEvent('pointerup', { pointerType: 'mouse' }))
      title.dispatchEvent(new FakeEvent('click', { detail }))
    }
    title.dispatchEvent(new FakeEvent('dblclick', { detail: 2 }))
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
    const z = (id: string) => windowLevel(h.frameOf(id))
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
  test('overlays clear a maximized column even while it fades above a shorter stack', () => {
    const h = createViews({ layout: LayoutMode.Scrolling })
    // Only the two foreground clients need mounts. The engine assigns every column a rank.
    h.engine.run(Array.from({ length: 510 }, (_, i) => addTerminal(`column-${i}`)))
    h.mount(addTerminal('next'))
    h.mount(addTerminal('front', { requested: { maximized: true } }))
    const layer = h.root.children[0]!
    const front = h.frameOf('front')
    const rank = h.engine.frame.get().windows.get('front')!.zIndex
    expect(rank).toBeGreaterThan(1003)
    expect(windowLevel(front)).toBe(rank)
    expect(windowTop(layer)).toBe(rank)

    h.doc.defaultView.prefersReducedMotion = false
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'front' }])
    h.clock.tick()
    expect(front.classList.contains('is-leaving')).toBe(true)
    expect(windowLevel(h.frameOf('next'))).toBeLessThan(rank)
    expect(windowTop(layer)).toBeGreaterThanOrEqual(windowLevel(front))
    front.animations.at(-1)!.finish()
    expect(front.parentElement).toBeNull()
  })

  test('windows fade in on open and out on close, then detach', () => {
    const h = createViews()
    h.doc.defaultView.prefersReducedMotion = false
    h.mount(addTerminal('term-1'))
    const frame = h.frameOf('term-1')
    const [opening] = frame.animations
    expect(opening!.keyframes[0]).toMatchObject({ opacity: 0 })
    expect(opening!.keyframes.at(-1)).toEqual({ transform: 'none', opacity: 1 })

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

  test('maximize scales the frame while its client gets the final size at once', () => {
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
    expect(slide[0]!.keyframes[0]!.transform).toContain('scale(')
    for (const keyframe of slide[0]!.keyframes) {
      expect(Object.keys(keyframe)).toEqual(['transform'])
    }
    expect(slide[0]!.keyframes.at(-1)!.transform).toBe('none')
    expect(frame.style.width).toBe(`${DEFAULT_VIEWPORT.width}px`)
  })

  test('switching to Scrolling jumps the strip and slides each column from where it was on screen', () => {
    const { h, layer } = fiveWindows(true)
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-3' }])
    h.clock.tick()
    const rect = () => h.engine.frame.get().windows.get('wl-5')!.rect
    const floating = rect()
    const before = h.frameOf('wl-5').animations.length
    const target = scrollingLayout(h)
    expect(layer.scrollLeft).toBe(target)
    expect(layer.scrollBehavior).toBe('instant')
    const slide = h.frameOf('wl-5').animations.slice(before)
    expect(slide).toHaveLength(1)
    const column = rect()
    const from = { x: floating.x - (column.x - target), y: floating.y - column.y }
    expect(slide[0]!.keyframes[0]!.transform).toBe(`translate(${from.x}px, ${from.y}px)`)
  })

  test('leaving full screen in a scrolled strip keeps the strip under the sliding window', () => {
    const { h, layer } = fiveWindows(true)
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-5' }])
    const target = scrollingLayout(h)
    h.engine.run([fullscreen('wl-5')])
    h.clock.tick()
    expect(layer.scrollLeft).toBe(target)
    const frame = h.frameOf('wl-5')
    const before = frame.animations.length
    h.engine.run([fullscreen('wl-5')])
    h.clock.tick()
    // The window slides back to its column; meanwhile the strip stays where the column is.
    expect(frame.animations.slice(before).some((a) => a.playState === 'running')).toBe(true)
    expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft).toBe(target)
    expect(layer.scrollLeft).toBe(target)
  })

  test('a full screen window does not slide when the strip under it scrolls', () => {
    const { h, layer } = fiveWindows(true)
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-3' }, fullscreen('wl-3')])
    h.clock.tick()
    const frame = h.frameOf('wl-3')
    const before = frame.animations.length
    for (const layout of [LayoutMode.Scrolling, LayoutMode.Tiling, LayoutMode.Floating]) {
      h.engine.run([{ kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout }])
      h.clock.tick()
      const scrollLeft = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft ?? 0
      if (layout === LayoutMode.Scrolling) expect(scrollLeft).toBeGreaterThan(0)
      expect(layer.scrollLeft).toBe(scrollLeft)
      expect(frame.style.translate).toBe(`${scrollLeft}px 0px`)
    }
    expect(frame.animations.length).toBe(before)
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
    h.engine.run([moveBy(h, 'term-2', 40, 10)])
    h.clock.tick()
    expect(restore.playState).toBe('idle')
    expect(frame.animations.at(-1)).toBe(restore)
  })

  test('only a frame being resized holds a compositor layer', () => {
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
    const resize: WmCommand = {
      kind: WmCommandKind.BeginResize,
      id: 'term-2',
      edge: ResizeEdge.BottomRight,
    }
    for (const end of ends) {
      h.engine.run([resize])
      h.engine.run([{ kind: WmCommandKind.PointerDelta, dx: 12, dy: 4 }])
      h.clock.tick()
      expect(frame.style.willChange).toBe('translate')
      expect(other.style.willChange ?? '').toBe('')
      h.engine.run([end])
      h.clock.tick()
      expect(frame.style.willChange).toBe('')
    }
  })

  test('a window closed mid-resize drops its compositor layer while it fades out', () => {
    const h = createViews()
    h.doc.defaultView.prefersReducedMotion = false
    h.mount(addTerminal('term-1'))
    h.mount(addTerminal('term-2'))
    const frame = h.frameOf('term-2')
    h.engine.run([{ kind: WmCommandKind.BeginResize, id: 'term-2', edge: ResizeEdge.Right }])
    h.engine.run([{ kind: WmCommandKind.PointerDelta, dx: 12, dy: 4 }])
    h.clock.tick()
    expect(frame.style.willChange).toBe('translate')
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'term-2' }])
    h.clock.tick()
    expect(frame.classList.contains('is-leaving')).toBe(true)
    expect(frame.parentElement).not.toBeNull()
    expect(frame.style.willChange).toBe('')
    frame.animations.at(-1)!.finish()
    expect(frame.parentElement).toBeNull()
  })

  test('the current presentation can turn off window motion without overriding reduced motion', () => {
    const h = createViews()
    h.presentation.abort()
    let enabled = false
    h.output.present(
      { ...defaultWindowParts, footer: fakeFooter(h), animate: () => enabled },
      h.abort.signal,
    )
    h.doc.defaultView.prefersReducedMotion = false
    h.mount(addTerminal('without'))
    expect(h.frameOf('without').animations).toHaveLength(0)
    enabled = true
    h.mount(addTerminal('with'))
    expect(h.frameOf('with').animations.length).toBeGreaterThan(0)
    h.doc.defaultView.prefersReducedMotion = true
    h.mount(addTerminal('system'))
    expect(h.frameOf('system').animations).toHaveLength(0)
    h.abort.abort()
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

describe('the place of a window', () => {
  /** A strip that scrolls smoothly: it goes where the test moves it, whatever is written to it. */
  function scrollByHand(layer: FakeElement) {
    let scrollLeft = 0
    Object.defineProperty(layer, 'scrollLeft', { get: () => scrollLeft, set: () => {} })
    return (left: number) => {
      scrollLeft = left
      layer.dispatchEvent(new FakeEvent('scroll', { bubbles: false }))
    }
  }

  test('is inside its frame, also before that is drawn', () => {
    const h = createViews()
    const layer = h.root.children[0]!
    layer.getBoundingClientRect = () => ({ left: 10, top: 40, width: 0, height: 0 })
    expect(h.views.placeOf('wl-1')).toBeNull()
    const { mount } = h.mount(addWayland('wl-1', SIZE))
    const frame = h.frameOf('wl-1')
    Object.assign(frame, { clientLeft: 1, clientTop: 1 })
    Object.assign(h.part('wl-1', 'wos-win-body'), {
      offsetLeft: 2,
      offsetTop: 33,
      clientLeft: 1,
      clientTop: 2,
    })
    Object.assign(mount, { offsetLeft: 4, offsetTop: 5 })
    const before = h.views.placeOf('wl-1')
    h.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
    ])
    const { x, y } = rectOf(h, 'wl-1')!
    expect(frame.style.translate).not.toBe(`${x}px ${y}px`)
    const place = { x: 10 + x + 8, y: 40 + y + 41 }
    expect(h.views.placeOf('wl-1')).toEqual({ now: place, atRest: place })
    expect(h.views.placeOf('wl-1')).not.toEqual(before)
  })

  test('is where it slides to', () => {
    const { h } = fiveWindows(true)
    h.engine.run([fullscreen('wl-5')])
    h.clock.tick()
    const frame = h.frameOf('wl-5')
    frame.getBoundingClientRect = () => ({ left: 123, top: 45, width: 0, height: 0 })
    expect(frame.animations.at(-1)!.playState).toBe('running')
    const CORNER = { x: 0, y: 0 }
    expect(h.views.placeOf('wl-5')).toEqual({ now: CORNER, atRest: CORNER })
  })

  describe('on a strip that scrolls, once at rest', () => {
    const open = () => {
      const h = createViews()
      const moveTo = scrollByHand(h.root.children[0]!)
      for (const id of FIVE) h.mount(addWayland(id, SIZE))
      moveTo(scrollingLayout(h))
      const inStrip = rectOf(h, 'wl-1')!.x
      const atRest = () => {
        const place = h.views.placeOf('wl-1')!
        expect(place.now.x).toBe(inStrip - h.root.children[0]!.scrollLeft)
        return place.atRest.x
      }
      h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-1' }])
      h.clock.tick()
      const target = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!
      const start = h.root.children[0]!.scrollLeft
      expect(target).toBeLessThan(start)
      return { h, moveTo, atRest, inStrip, target, start }
    }

    test('is where the strip brings it', () => {
      const { moveTo, atRest, inStrip, target, start } = open()
      expect(atRest()).toBe(inStrip - target)
      moveTo((start + target) / 2)
      expect(atRest()).toBe(inStrip - target)
      moveTo(target)
      expect(atRest()).toBe(inStrip - target)
      // From here on the strip goes where the user scrolls it.
      moveTo(target + 30)
      expect(atRest()).toBe(inStrip - target - 30)
    })

    test('follows a scroll that ends between presentations', () => {
      const { h, moveTo, atRest, inStrip, target } = open()
      const layer = h.root.children[0]!
      h.presentation.abort()
      moveTo(target + 50)
      expect(atRest()).toBe(inStrip - target)
      const { layoutApplied } = h
      layer.dispatchEvent(new FakeEvent('scrollend', { bubbles: false }))
      expect(atRest()).toBe(inStrip - target - 50)
      expect(h.layoutApplied).toBe(layoutApplied + 1)
      h.output.present(
        { ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h) },
        h.abort.signal,
      )
      // The strip can be used again, so it goes to the front window.
      expect(atRest()).toBe(inStrip - target)
      h.abort.abort()
      expect(h.views.placeOf('wl-1')).toBeNull()
    })

    test('keeps the keyboard destination when an earlier scrollend arrives mid-slide', () => {
      const { h, moveTo, atRest, inStrip, target } = open()
      moveTo(target + 50)
      const { layoutApplied } = h
      h.root.children[0]!.dispatchEvent(new FakeEvent('scrollend', { bubbles: false }))
      expect(atRest()).toBe(inStrip - target)
      h.doc.defaultView.runTimers()
      expect(atRest()).toBe(inStrip - target)
      expect(h.layoutApplied).toBe(layoutApplied + 1)
    })
  })
})
