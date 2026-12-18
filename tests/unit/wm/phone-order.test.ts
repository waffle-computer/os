import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  LayoutMode,
  MAIN_OUTPUT,
  ShellMode,
  WindowStateKey,
  WmCommandKind,
  type WmCommand,
} from '../../../src/wm'
import { FakeEvent } from './fake-dom'
import { addTerminal, type ViewHarness } from './harness'
import {
  HANDLE_Y,
  MID_X,
  APP_PITCH,
  phone,
  find,
  card,
  overviewOpen,
  pointer,
  swipe,
  escape,
  holdHandle,
  chord,
  settle,
  step,
  visible,
  offset,
  centred,
  focusOrder,
  swipeSideways,
  focus,
  remove,
  closeWhenAsked,
  expectApp,
  flick,
  animatedOverview,
  batch,
  expectDrawnAt,
  offsets,
  hold,
  lift,
  cardX,
} from './phone-harness'

/** Swipes the handle sideways by each `dx` in turn; each lands on its app. */
function swipeThrough(h: ViewHarness, steps: readonly (readonly [number, string])[]): void {
  for (const [dx, id] of steps) {
    swipeSideways(h, dx)
    settle(h)
    expectApp(h, id)
  }
}

/** Closes the windows `ids` one at a time, with `check` after each. */
function closeEach(h: ViewHarness, ids: readonly string[], check: () => void): void {
  for (const id of ids) {
    remove(h, id)
    check()
  }
}

describe('Phone window order', () => {
  test('opening a card never moves it, and the picker opens on the app in front', () => {
    const h = phone('t1', 't2', 't3')
    for (const id of ['t1', 't3', 't2', 't1']) {
      h.views.toggleOverview()
      card(h, id).click()
      expectApp(h, id)
      h.views.toggleOverview()
      expect(focusOrder(h)).toEqual(['t1', 't2', 't3', '+'])
      expect(visible(h)).toContain(id)
      const front = h.engine.windowIds.indexOf(id)
      const places = h.engine.windowIds.map((_, slot) => cardX(slot - front))
      for (const [slot, x] of places.entries()) expect(offset(h, `t${slot + 1}`)).toBeCloseTo(x, 6)
      expect(centred(h)).toBe(id)
      expect(h.doc.activeElement).toBe(card(h, id))
      h.views.toggleOverview()
    }
  })

  test('a new window goes to the right end, beside + Term', () => {
    const h = phone('t1', 't2')
    focus(h, 't1')
    h.mount(addTerminal('t3'))
    expectApp(h, 't3')
    h.views.toggleOverview()
    expect(focusOrder(h)).toEqual(['t1', 't2', 't3', '+'])
    expect(centred(h)).toBe('t3')
    // One that opens behind the open picker joins there too, and the strip stays where it was.
    h.mount(addTerminal('t4', { focus: false }))
    expect(focusOrder(h)).toEqual(['t1', 't2', 't3', 't4', '+'])
    expect(centred(h)).toBe('t3')
  })

  test('a window that comes back into the middle of the order takes focus there too', () => {
    const h = phone('t1', 't2')
    const move = (output: string): void => {
      h.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: 't1', output }])
      h.engine.frame.flush()
    }
    h.engine.run([{ kind: WmCommandKind.AttachOutput, id: 'side', viewport: DEFAULT_VIEWPORT }])
    move('side')
    expect(focusOrder(h)).toEqual(['t2', '+'])
    move(MAIN_OUTPUT)
    expect(focusOrder(h)).toEqual(['t1', 't2', '+'])
  })

  test('closing the front app falls back to the last used one, wherever its card is', () => {
    const h = phone('t1', 't2', 't3', 't4')
    focus(h, 't1')
    focus(h, 't3')
    remove(h, 't3')
    expectApp(h, 't1')
    remove(h, 't1')
    expectApp(h, 't4')
  })

  test('a card closed in the picker gives its place to the next one, or the one before it', () => {
    const closed = [
      { centre: 't1', flicked: 't1', rests: 't2' },
      { centre: 't2', flicked: 't2', rests: 't3' },
      { centre: 't3', flicked: 't3', rests: 't2' },
      // The centred card stays when another closes on either side of it.
      { centre: 't2', flicked: 't1', rests: 't2' },
      { centre: 't2', flicked: 't3', rests: 't2' },
    ]
    const runs = closed.flatMap((run) => [
      { ...run, reducedMotion: true },
      { ...run, reducedMotion: false },
    ])
    for (const { centre, flicked, rests, reducedMotion } of runs) {
      const h = phone('t1', 't2', 't3')
      h.doc.defaultView.prefersReducedMotion = reducedMotion
      closeWhenAsked(h)
      focus(h, centre)
      h.views.toggleOverview()
      settle(h)
      flick(h, flicked)
      settle(h)
      expect(h.engine.windowIds).not.toContain(flicked)
      expect(overviewOpen(h)).toBe(true)
      expect(centred(h)).toBe(rests)
    }
  })

  test('a strip pulled past the first card stays on it while another closes', () => {
    const h = phone('t1', 't2', 't3', 't4')
    h.doc.defaultView.prefersReducedMotion = false
    closeWhenAsked(h)
    focus(h, 't1')
    h.views.toggleOverview()
    settle(h)
    flick(h, 't2')
    hold(h, find(h, 'wos-overview'), { x: 25, y: 700 }, { x: 380, y: 700 })
    const pulled = offset(h, 't1')
    settle(h)
    expect(h.engine.windowIds).toEqual(['t1', 't3', 't4'])
    expect(offset(h, 't1')).toBeCloseTo(pulled, 6)
    lift(h, { x: 380, y: 700 })
    settle(h)
    expect(centred(h)).toBe('t1')
  })

  test('a strip pulled past + Term stays on it while another closes', () => {
    const h = animatedOverview('t1', 't2', 't3', 't4')
    closeWhenAsked(h)
    const overview = find(h, 'wos-overview')
    const plus = overview.children.find((el) => el.dataset.action !== undefined)!
    plus.dispatchEvent(new FakeEvent('focusin'))
    settle(h)
    expect(offset(h, 't4')).toBeCloseTo(cardX(-1), 6)
    flick(h, 't4')
    hold(h, overview, { x: 365, y: 700 }, { x: 10, y: 700 })
    const pulled = offset(h, 't4')
    settle(h)
    expect(h.engine.windowIds).toEqual(['t1', 't2', 't3'])
    expect(offset(h, 't3')).toBeCloseTo(pulled, 6)
    // The finger goes on from there.
    h.doc.body.dispatchEvent(pointer('pointermove', { x: 10, y: 700 }, 1000))
    expect(offset(h, 't3')).toBeCloseTo(pulled, 6)
    lift(h, { x: 10, y: 700 })
    settle(h)
    expect(offset(h, 't3')).toBeCloseTo(cardX(-1), 6)
  })

  test('cards that close in one frame leave the strip on the next one still there', () => {
    const batches = [
      { centre: 't3', closed: ['t1', 't3'], rests: 't4' },
      { centre: 't3', closed: ['t1', 't2', 't3', 't4'], rests: 't5' },
      { centre: 't4', closed: ['t1', 't4', 't5'], rests: 't3' },
      { centre: 't3', closed: ['t1', 't5'], rests: 't3' },
    ]
    const runs = batches.flatMap((run) => [
      { ...run, reducedMotion: true },
      { ...run, reducedMotion: false },
    ])
    for (const { centre, closed, rests, reducedMotion } of runs) {
      const h = phone('t1', 't2', 't3', 't4', 't5')
      h.doc.defaultView.prefersReducedMotion = reducedMotion
      focus(h, centre)
      h.views.toggleOverview()
      settle(h)
      const before = offsets(h)
      batch(h, ...closed.map((id) => ({ kind: WmCommandKind.RemoveWindow, id }) as const))
      // With motion, every card that is left slides from where it was drawn.
      if (!reducedMotion) expectDrawnAt(h, before)
      settle(h)
      expect(centred(h)).toBe(rests)
    }
  })

  test('a window that opens or closes while cards slide never makes one jump', () => {
    const h = phone('t1', 't2', 't3', 't4')
    h.doc.defaultView.prefersReducedMotion = false
    focus(h, 't3')
    h.views.toggleOverview()
    settle(h)
    const changes: readonly WmCommand[] = [
      { kind: WmCommandKind.RemoveWindow, id: 't2' },
      addTerminal('t5', { focus: false }),
      { kind: WmCommandKind.RemoveWindow, id: 't3' },
    ]
    for (const change of changes) {
      const before = offsets(h)
      batch(h, change)
      expectDrawnAt(h, before)
      step(h)
      step(h)
    }
    settle(h)
    expect(centred(h)).toBe('t4')
  })

  test('closing the front card leaves the last used app to return to', () => {
    const h = phone('t1', 't2', 't3', 't4')
    closeWhenAsked(h)
    focus(h, 't1')
    focus(h, 't3')
    h.views.toggleOverview()
    flick(h, 't3')
    expect(centred(h)).toBe('t4')
    find(h, 'wos-overview').click()
    expectApp(h, 't1')
  })

  test('closing the last window leaves + Term in the middle', () => {
    const h = phone('t1')
    closeWhenAsked(h)
    h.views.toggleOverview()
    flick(h, 't1')
    expect(overviewOpen(h)).toBe(true)
    const plus = find(h, 'wos-overview').findFirst((el) => el.dataset.action === 'new-terminal')!
    expect(plus.style.transform).toMatch(/^translate\(0px, /)
  })
})

describe('Phone handle switch', () => {
  test('a swipe right goes to the card on the left, a swipe left to the one on the right', () => {
    for (const reducedMotion of [true, false]) {
      const h = phone('t1', 't2', 't3')
      h.doc.defaultView.prefersReducedMotion = reducedMotion
      swipeThrough(h, [
        [240, 't2'],
        [240, 't1'],
        [-240, 't2'],
        [-240, 't3'],
      ])
    }
  })

  test('the app beside it follows the finger, on the side the finger leaves', () => {
    const h = phone('t1', 't2', 't3')
    focus(h, 't2')
    const handle = find(h, 'wos-home-handle')
    handle.dispatchEvent(pointer('pointerdown', { x: MID_X, y: HANDLE_Y }, 0))
    for (const dx of [40, 120, -30, -150]) {
      h.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X + dx, y: HANDLE_Y }, 100))
      const [beside, side] = dx > 0 ? ['t1', -1] : ['t3', 1]
      expect(visible(h).toSorted()).toEqual(['t2', beside].toSorted())
      expect(offset(h, 't2')).toBeCloseTo(dx, 6)
      expect(offset(h, beside)).toBeCloseTo(dx + side * APP_PITCH, 6)
    }
  })

  test('both ends rubberband, however many windows there are', () => {
    const ends: { ids: string[]; front: string; dx: number }[] = [
      { ids: ['t1'], front: 't1', dx: 300 },
      { ids: ['t1'], front: 't1', dx: -300 },
      { ids: ['t1', 't2'], front: 't1', dx: 300 },
      { ids: ['t1', 't2'], front: 't2', dx: -300 },
      { ids: ['t1', 't2', 't3'], front: 't1', dx: 300 },
      { ids: ['t1', 't2', 't3'], front: 't3', dx: -300 },
    ]
    for (const { ids, front, dx } of ends) {
      const h = phone(...ids)
      focus(h, front)
      const to = { x: MID_X + dx, y: HANDLE_Y }
      holdHandle(h, to)
      expect(visible(h)).toEqual([front])
      expect(offset(h, front) * Math.sign(dx)).toBeGreaterThan(0)
      expect(Math.abs(offset(h, front))).toBeLessThan(Math.abs(dx) / 1.2)
      h.doc.body.dispatchEvent(pointer('pointerup', to, 510))
      expectApp(h, front)
    }
  })

  test('a swipe that is cancelled returns to the app it started on, from either side', () => {
    for (const dx of [240, -240]) {
      const h = phone('t1', 't2', 't3')
      h.doc.defaultView.prefersReducedMotion = false
      focus(h, 't2')
      const to = { x: MID_X + dx, y: HANDLE_Y }
      holdHandle(h, to)
      h.doc.body.dispatchEvent(pointer('pointercancel', to, 510))
      settle(h)
      expectApp(h, 't2')
    }
  })

  test('a swipe that catches the last one goes on from the app it was heading to', () => {
    const h = phone('t1', 't2', 't3', 't4')
    h.doc.defaultView.prefersReducedMotion = false
    swipeSideways(h, 240)
    step(h)
    step(h)
    expect(h.engine.focusedId).toBe('t4')
    swipeSideways(h, 240, 200)
    settle(h)
    expectApp(h, 't2')
    // However hard it is thrown, one swipe goes one app.
    swipeSideways(h, -300, 50)
    settle(h)
    expectApp(h, 't3')
  })

  test('the engine solves nothing while the finger moves', () => {
    const h = phone('t1', 't2', 't3')
    const runs: unknown[] = []
    const run = h.engine.run.bind(h.engine)
    h.engine.run = (commands) => {
      runs.push(commands)
      return run(commands)
    }
    const frame = h.engine.frame.get()
    const handle = find(h, 'wos-home-handle')
    handle.dispatchEvent(pointer('pointerdown', { x: 60, y: HANDLE_Y }, 0))
    for (let x = 60; x <= 300; x += 20) {
      h.doc.body.dispatchEvent(pointer('pointermove', { x, y: HANDLE_Y - x / 4 }, x * 4))
    }
    expect(runs).toEqual([])
    expect(h.engine.frame.get()).toBe(frame)
    h.doc.body.dispatchEvent(pointer('pointerup', { x: 300, y: HANDLE_Y }, 1400))
    expect(runs).toHaveLength(1)
  })

  test('a swipe up opens the picker on the app it started on, however much it drifts', () => {
    for (const reducedMotion of [true, false]) {
      const h = phone('t1', 't2', 't3')
      h.doc.defaultView.prefersReducedMotion = reducedMotion
      focus(h, 't2')
      const from = { x: MID_X, y: HANDLE_Y }
      const to = { x: MID_X + 150, y: HANDLE_Y - 300 }
      swipe(h, find(h, 'wos-home-handle'), from, to, 100)
      settle(h)
      expect(overviewOpen(h)).toBe(true)
      expect(centred(h)).toBe('t2')
      expect(h.doc.activeElement).toBe(card(h, 't2'))
    }
  })

  test('the picker opened during a switch opens on the app the swipe was heading to', () => {
    for (const open of [
      (h: ViewHarness) => chord(h, 'KeyO'),
      (h: ViewHarness) =>
        swipe(
          h,
          find(h, 'wos-home-handle'),
          { x: MID_X, y: HANDLE_Y },
          { x: MID_X, y: HANDLE_Y - 300 },
          1000,
        ),
    ]) {
      const h = phone('t1', 't2', 't3')
      h.doc.defaultView.prefersReducedMotion = false
      swipeSideways(h, 240)
      step(h)
      open(h)
      settle(h)
      expect(overviewOpen(h)).toBe(true)
      expect(centred(h)).toBe('t2')
      expect(h.doc.activeElement).toBe(card(h, 't2'))
      escape(h)
      settle(h)
      expectApp(h, 't2')
    }
  })

  test('windows that come and go during a swipe leave it on the same app', () => {
    const h = phone('t1', 't2', 't3', 't4')
    focus(h, 't3')
    holdHandle(h, { x: MID_X + 100, y: HANDLE_Y })
    remove(h, 't1')
    h.mount(addTerminal('t5', { focus: false }))
    expect(offset(h, 't3')).toBeCloseTo(100, 6)
    h.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X + 120, y: HANDLE_Y }, 600))
    expect(offset(h, 't3')).toBeCloseTo(120, 6)
    expect(offset(h, 't2')).toBeCloseTo(120 - APP_PITCH, 6)
    h.doc.body.dispatchEvent(pointer('pointerup', { x: MID_X + 120, y: HANDLE_Y }, 1000))
    expectApp(h, 't3')
  })

  test('a swipe whose app opens in front of it, or closes, goes on from the app in front', () => {
    const opened = phone('t1', 't2', 't3')
    focus(opened, 't2')
    holdHandle(opened, { x: MID_X + 100, y: HANDLE_Y })
    opened.mount(addTerminal('t4'))
    expect(offset(opened, 't4')).toBeCloseTo(0, 6)
    opened.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X + 120, y: HANDLE_Y }, 600))
    expect(offset(opened, 't4')).toBeCloseTo(20, 6)
    opened.doc.body.dispatchEvent(pointer('pointerup', { x: MID_X + 120, y: HANDLE_Y }, 1000))
    expectApp(opened, 't4')

    const closed = phone('t1', 't2', 't3')
    focus(closed, 't1')
    focus(closed, 't2')
    holdHandle(closed, { x: MID_X - 100, y: HANDLE_Y })
    remove(closed, 't2')
    expect(offset(closed, 't1')).toBeCloseTo(0, 6)
    closed.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X - 120, y: HANDLE_Y }, 600))
    expect(offset(closed, 't1')).toBeCloseTo(-20, 6)
    closed.doc.body.dispatchEvent(pointer('pointerup', { x: MID_X - 120, y: HANDLE_Y }, 1000))
    expectApp(closed, 't1')
  })

  test('a window filling the screen or a new layout leaves a swipe under the finger', () => {
    const side = { ...DEFAULT_VIEWPORT, width: 1000 }
    const fill = { kind: WmCommandKind.StateRequest, id: 't3', value: true } as const
    const changes: readonly WmCommand[] = [
      { ...fill, state: WindowStateKey.Maximized },
      { ...fill, state: WindowStateKey.Fullscreen },
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
      { kind: WmCommandKind.SetLayout, output: 'side', layout: LayoutMode.Tiling },
      { kind: WmCommandKind.SetViewport, output: 'side', viewport: side },
    ]
    const h = phone('t1', 't2', 't3')
    h.engine.run([{ kind: WmCommandKind.AttachOutput, id: 'side', viewport: DEFAULT_VIEWPORT }])
    holdHandle(h, { x: MID_X + 240, y: HANDLE_Y })
    for (const change of changes) {
      h.engine.run([change])
      h.engine.frame.flush()
      expect(visible(h)).toEqual(['t2', 't3'])
      expect(offset(h, 't3')).toBeCloseTo(240, 6)
      expect(offset(h, 't2')).toBeCloseTo(240 - APP_PITCH, 6)
    }
    h.doc.body.dispatchEvent(pointer('pointerup', { x: MID_X + 240, y: HANDLE_Y }, 1000))
    expectApp(h, 't2')
  })

  test('a switch whose app closes on the way returns to the one in front', () => {
    const h = phone('t1', 't2', 't3', 't4')
    h.doc.defaultView.prefersReducedMotion = false
    focus(h, 't2')
    swipeSideways(h, -240)
    step(h)
    remove(h, 't3')
    settle(h)
    expectApp(h, 't2')
  })

  test('a window that opens as the front one closes keeps the front from a switch under way', () => {
    const replace = [{ kind: WmCommandKind.RemoveWindow, id: 't3' } as const, addTerminal('t4')]
    const settling = phone('t1', 't2', 't3')
    settling.doc.defaultView.prefersReducedMotion = false
    swipeSideways(settling, 240)
    step(settling)
    batch(settling, ...replace)
    settle(settling)
    expectApp(settling, 't4')

    // The same with a finger that caught the switch on its way.
    const caught = phone('t1', 't2', 't3')
    caught.doc.defaultView.prefersReducedMotion = false
    swipeSideways(caught, 240)
    step(caught)
    holdHandle(caught, { x: MID_X + 20, y: HANDLE_Y })
    batch(caught, ...replace)
    lift(caught, { x: MID_X + 20, y: HANDLE_Y })
    settle(caught)
    expectApp(caught, 't4')
  })

  test('a switch carries on when the front app closes behind it', () => {
    const h = phone('t1', 't2', 't3')
    h.doc.defaultView.prefersReducedMotion = false
    focus(h, 't1')
    focus(h, 't3')
    swipeSideways(h, 240)
    step(h)
    remove(h, 't3')
    settle(h)
    expectApp(h, 't2')
  })

  test('an app pulled past either end stays under the finger while others close', () => {
    const pulls = [
      { front: 't1', dx: 150, closed: ['t2', 't3'] },
      { front: 't4', dx: -150, closed: ['t1', 't3'] },
    ]
    for (const { front, dx, closed } of pulls) {
      const h = phone('t1', 't2', 't3', 't4')
      focus(h, front)
      const at = { x: MID_X + dx, y: HANDLE_Y }
      holdHandle(h, at)
      const pulled = offset(h, front)
      expect(Math.abs(pulled)).toBeGreaterThan(0)
      closeEach(h, closed, () => expect(offset(h, front)).toBeCloseTo(pulled, 6))
      lift(h, at)
      expectApp(h, front)
    }
  })

  test('a window that opens during a switch takes the front', () => {
    const h = phone('t1', 't2', 't3')
    h.doc.defaultView.prefersReducedMotion = false
    swipeSideways(h, 240)
    step(h)
    h.mount(addTerminal('t4'))
    settle(h)
    expectApp(h, 't4')
  })

  test('a layout that stops being a phone mid-swipe shows only what it should', () => {
    const wide = phone('t1', 't2', 't3')
    holdHandle(wide, { x: MID_X + 100, y: HANDLE_Y })
    expect(visible(wide)).toEqual(['t2', 't3'])
    wide.engine.run([
      { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: DEFAULT_VIEWPORT },
    ])
    wide.engine.frame.flush()
    expect(visible(wide)).toEqual(['t1', 't2', 't3'])

    const console = phone('t1', 't2', 't3')
    holdHandle(console, { x: MID_X + 100, y: HANDLE_Y })
    console.engine.run([{ kind: WmCommandKind.SetShell, shell: ShellMode.Console }])
    console.engine.frame.flush()
    expect(visible(console)).toEqual(['t3'])
  })
})
