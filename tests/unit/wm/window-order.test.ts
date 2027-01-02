import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DestinationKind,
  Direction,
  LayoutMode,
  MAIN_OUTPUT,
  Refusal,
  WmCommandKind,
  type ArrangeCommand,
  type DirectionValue,
  type WmCommand,
} from '../../../src/wm'
import { addTerminal, createEngine, MOBILE_VIEWPORT, type EngineHarness } from './harness'

function open(...ids: string[]): EngineHarness {
  const h = createEngine()
  h.engine.run(ids.map((id) => addTerminal(id, { restoreKey: `term:${id}` })))
  return h
}

/** The same in Scrolling, where windows stand in their order. */
function scrolling(...ids: string[]): EngineHarness {
  const h = open(...ids)
  h.engine.run([
    { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Scrolling },
  ])
  return h
}

function place(id: string, side: DirectionValue, windowId: string): WmCommand {
  return { kind: WmCommandKind.Place, id, to: { kind: DestinationKind.Beside, windowId, side } }
}

function focus(h: EngineHarness, id: string): void {
  h.engine.run([{ kind: WmCommandKind.Focus, id }])
}

function outputOf(h: EngineHarness, id = MAIN_OUTPUT) {
  return h.engine.frame.get().outputs.get(id)!
}

describe('Window order', () => {
  test('focusing never changes it, and a new window goes last', () => {
    const h = open('a', 'b', 'c')
    for (const id of ['a', 'c', 'b', 'a']) focus(h, id)
    expect(h.engine.windowIds).toEqual(['a', 'b', 'c'])
    h.engine.run([addTerminal('d')])
    expect(h.engine.windowIds).toEqual(['a', 'b', 'c', 'd'])
  })

  test('a move sends no window a new size, and is saved', () => {
    const h = scrolling('a', 'b', 'c')
    const epoch = h.engine.frame.get().persistEpoch
    const configures = h.log.configures.length
    h.engine.run([place('c', Direction.Left, 'a')])
    expect(outputOf(h).windowIds).toEqual(['c', 'a', 'b'])
    expect(h.log.configures.length).toBe(configures)
    expect(h.engine.frame.get().persistEpoch).not.toBe(epoch)
  })

  test('it survives a snapshot, however the windows come back', () => {
    const h = scrolling('a', 'b', 'c', 'd')
    h.engine.run([place('d', Direction.Left, 'b'), place('a', Direction.Right, 'c')])
    const order = ['d', 'b', 'c', 'a']
    expect(h.engine.windowIds).toEqual(order)
    const snapshot = JSON.parse(JSON.stringify(h.engine.serialize())) as unknown
    const restore: WmCommand = { kind: WmCommandKind.Restore, snapshot }

    const add = (id: string) => addTerminal(id, { restoreKey: `term:${id}` })
    const boots = [
      [restore, add('a'), add('b'), add('c'), add('d')],
      [restore, add('c'), add('d'), add('a'), add('b')],
      [add('a'), add('b'), add('c'), add('d'), restore],
      [add('b'), restore, add('a'), add('d'), add('c')],
    ]
    for (const boot of boots) {
      const next = createEngine()
      for (const command of boot) next.engine.run([command])
      expect(next.engine.windowIds).toEqual(order)
    }
  })

  test('a window the snapshot does not know goes last', () => {
    const h = scrolling('a', 'b')
    h.engine.run([place('b', Direction.Left, 'a')])
    const next = createEngine()
    next.engine.run([
      { kind: WmCommandKind.Restore, snapshot: h.engine.serialize() },
      addTerminal('a', { restoreKey: 'term:a' }),
      addTerminal('new'),
      addTerminal('b', { restoreKey: 'term:b' }),
    ])
    expect(next.engine.windowIds).toEqual(['b', 'a', 'new'])
  })
})

describe('Windows of two outputs', () => {
  const SIDE = 'side'

  /** `a`, `b` and `c` on the main output in Scrolling; `x`, `y` and `z`, focused last, beside it. */
  function two(): EngineHarness {
    const h = scrolling('a', 'b', 'c')
    h.engine.run([
      { kind: WmCommandKind.AttachOutput, id: SIDE, viewport: DEFAULT_VIEWPORT },
      { kind: WmCommandKind.SetLayout, output: SIDE, layout: LayoutMode.Scrolling },
      ...['x', 'y', 'z'].map((id) => addTerminal(id, { output: SIDE, restoreKey: `term:${id}` })),
    ])
    return h
  }

  test('each has its own order, and no window is moved beside one of the other', () => {
    const h = two()
    h.engine.run([place('a', Direction.Right, 'c'), place('z', Direction.Left, 'x')])
    expect(outputOf(h).windowIds).toEqual(['b', 'c', 'a'])
    expect(outputOf(h, SIDE).windowIds).toEqual(['z', 'x', 'y'])
    expect(h.engine.windowIds).toEqual(['b', 'c', 'a', 'z', 'x', 'y'])
    const across = place('a', Direction.Left, 'x') as ArrangeCommand
    expect(h.engine.check(across)).toBe(Refusal.Closed)
  })

  test('each has its own front window, which stays there when focus goes to the other', () => {
    const h = two()
    expect(h.engine.focusedId).toBe('z')
    expect(outputOf(h).activeId).toBe('c')
    focus(h, 'a')
    expect(outputOf(h).activeId).toBe('a')
    expect(outputOf(h, SIDE).activeId).toBe('z')
    focus(h, 'y')
    expect(outputOf(h).activeId).toBe('a')
    expect(outputOf(h).recentIds).toEqual(['a', 'c', 'b'])
    expect(outputOf(h, SIDE).recentIds).toEqual(['y', 'z', 'x'])
  })

  test('stepping through windows stays on the output with focus', () => {
    const h = two()
    const next = () => {
      h.engine.run([{ kind: WmCommandKind.FocusAdjacent, delta: 1 }])
      return h.engine.focusedId
    }
    expect([next(), next(), next()]).toEqual(['x', 'y', 'z'])
    focus(h, 'b')
    expect([next(), next(), next()]).toEqual(['c', 'a', 'b'])
  })

  test('closing the focused window focuses the last used beside it', () => {
    const h = two()
    focus(h, 'a')
    focus(h, 'x')
    const close = (id: string) => {
      h.engine.run([{ kind: WmCommandKind.RemoveWindow, id }])
      return h.engine.focusedId
    }
    expect([close('x'), close('z')]).toEqual(['z', 'y'])
    // With none left there, focus goes to the other output, and stays when one opens behind.
    expect(close('y')).toBe('a')
    h.engine.run([addTerminal('w', { output: SIDE, focus: false })])
    expect(h.engine.focusedId).toBe('a')
    expect(outputOf(h, SIDE).activeId).toBe('w')
  })

  test('a window that moves over goes last there, and takes focus along', () => {
    const h = two()
    focus(h, 'b')
    h.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: 'b', output: SIDE }])
    expect(outputOf(h).windowIds).toEqual(['a', 'c'])
    expect(outputOf(h, SIDE).windowIds).toEqual(['x', 'y', 'z', 'b'])
    expect(h.engine.focusedId).toBe('b')
    expect(outputOf(h, SIDE).activeId).toBe('b')
    // One without focus goes behind the others.
    h.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: 'x', output: MAIN_OUTPUT }])
    expect(h.engine.focusedId).toBe('b')
    expect(outputOf(h).activeId).toBe('c')
    expect(outputOf(h).windowIds).toEqual(['a', 'c', 'x'])
  })

  test('an output that goes leaves its windows after the others, in their order', () => {
    const h = two()
    h.engine.run([place('z', Direction.Left, 'x'), { kind: WmCommandKind.DetachOutput, id: SIDE }])
    expect(outputOf(h).windowIds).toEqual(['a', 'b', 'c', 'z', 'x', 'y'])
    expect(h.engine.focusedId).toBe('z')
    expect(outputOf(h).recentIds).toEqual(['z', 'y', 'x', 'c', 'b', 'a'])

    const unused = two()
    focus(unused, 'a')
    unused.engine.run([{ kind: WmCommandKind.DetachOutput, id: SIDE }])
    expect(unused.engine.focusedId).toBe('a')
    expect(outputOf(unused).recentIds).toEqual(['a', 'c', 'b', 'z', 'y', 'x'])
  })

  test('single-app outputs each show one window as focus wraps on the active output', () => {
    const h = two()
    focus(h, 'b')
    h.engine.run([
      { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT },
      { kind: WmCommandKind.SetViewport, output: SIDE, viewport: MOBILE_VIEWPORT },
    ])
    const shown = () =>
      h.engine.windowIds.filter((id) => h.engine.frame.get().windows.get(id)!.visible)
    expect(shown()).toEqual(['b', 'z'])
    h.engine.run([{ kind: WmCommandKind.FocusAdjacent, delta: 1 }])
    expect(h.engine.focusedId).toBe('c')
    expect(shown()).toEqual(['c', 'z'])
    h.engine.run([{ kind: WmCommandKind.FocusAdjacent, delta: 1 }])
    expect(h.engine.focusedId).toBe('a')
    expect(shown()).toEqual(['a', 'z'])
  })

  test('a snapshot brings back which window each had in front, and which had focus', () => {
    const h = two()
    focus(h, 'a')
    focus(h, 'x')
    const snapshot = JSON.parse(JSON.stringify(h.engine.serialize())) as unknown
    const next = createEngine()
    const ids = ['c', 'x', 'b', 'z', 'a', 'y']
    next.engine.run([
      { kind: WmCommandKind.AttachOutput, id: SIDE, viewport: DEFAULT_VIEWPORT },
      { kind: WmCommandKind.Restore, snapshot },
    ])
    for (const id of ids) next.engine.run([addTerminal(id, { restoreKey: `term:${id}` })])
    expect(next.engine.focusedId).toBe('x')
    expect(outputOf(next).windowIds).toEqual(['a', 'b', 'c'])
    expect(outputOf(next).recentIds).toEqual(['a', 'c', 'b'])
    expect(outputOf(next, SIDE).windowIds).toEqual(['x', 'y', 'z'])
    expect(outputOf(next, SIDE).recentIds).toEqual(['x', 'z', 'y'])
  })
})
