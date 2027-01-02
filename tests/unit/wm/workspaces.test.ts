import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DEFAULT_WORKSPACE,
  Direction,
  LayoutMode,
  MAIN_OUTPUT,
  Refusal,
  ResizeEdge,
  SplitAxis,
  WindowStateFlag,
  WindowStateKey,
  WmCommandKind as Cmd,
  type WmCommand,
} from '../../../src/wm'
import { FakeEvent } from './fake-dom'
import {
  addTerminal,
  addWayland,
  clearLog,
  createEngine,
  createViews,
  MOBILE_VIEWPORT,
  placeAt,
  rectOf,
  type EngineHarness,
} from './harness'
import { animatedOverview, batch, expectApp, focusOrder, settle, visible } from './phone-harness'

const SIDE = 'side'

function output(h: EngineHarness, id = MAIN_OUTPUT) {
  return h.engine.frame.get().outputs.get(id)!
}

function create(workspaceId: string, output = MAIN_OUTPUT): WmCommand {
  return { kind: Cmd.CreateWorkspace, output, workspaceId }
}

function select(workspaceId: string, output = MAIN_OUTPUT): WmCommand {
  return { kind: Cmd.SelectWorkspace, output, workspaceId }
}

function remove(workspaceId: string): WmCommand {
  return { kind: Cmd.RemoveWorkspace, output: MAIN_OUTPUT, workspaceId }
}

function move(windowId: string, workspaceId: string): WmCommand {
  return { kind: Cmd.MoveToWorkspace, workspaceId, windowId }
}

function minimize(id: string): WmCommand {
  return { kind: Cmd.ToggleState, id, state: WindowStateKey.Minimized }
}

function reorder(workspaceId: string, index: number): WmCommand {
  return { kind: Cmd.ReorderWorkspace, workspaceId, output: MAIN_OUTPUT, index }
}

describe('Workspace membership and focus', () => {
  test('selects an empty desktop and restores independent order and focus without losing live windows', () => {
    const h = createEngine()
    const { engine } = h
    engine.run([addTerminal('a'), addTerminal('b'), { kind: Cmd.Focus, id: 'a' }])
    const first = output(h)
    engine.run([create('two')])
    expect(engine.focusedId).toBeNull()
    expect(engine.frame.get().keysVisible).toBe(false)
    expect(output(h)).toMatchObject({
      activeWorkspaceId: 'two',
      activeId: null,
      liveWindowIds: ['a', 'b'],
      windowIds: [],
      recentIds: [],
    })
    expect(engine.frame.get().windows.get('a')).toMatchObject({ visible: false, focused: false })
    expect(first.workspaces).toEqual([{ id: DEFAULT_WORKSPACE, windowIds: ['a', 'b'] }])
    engine.run([addTerminal('c'), addTerminal('d'), { kind: Cmd.Focus, id: 'c' }])
    engine.run([select(DEFAULT_WORKSPACE)])
    expect(output(h).recentIds).toEqual(['a', 'b'])
    expect(engine.focusedId).toBe('a')
    engine.run([{ kind: Cmd.FocusAdjacent, delta: 1 }])
    expect(engine.focusedId).toBe('b')
    engine.run([select('two')])
    expect(engine.focusedId).toBe('c')
    expect(output(h).windowIds).toEqual(['c', 'd'])
    const ids = ['a', 'b', 'c', 'd']
    expect(engine.windowIds).toEqual(ids)
    expect(Array.from(engine.frame.get().windows.keys())).toEqual(ids)
  })

  test('switching between empty workspaces changes selection and reuses membership', () => {
    const h = createEngine()
    h.engine.run([create('two')])
    const before = output(h)
    h.engine.run([select(DEFAULT_WORKSPACE)])
    const after = output(h)
    expect(before.activeWorkspaceId).toBe('two')
    expect(after.activeWorkspaceId).toBe(DEFAULT_WORKSPACE)
    expect(after.workspaces).toBe(before.workspaces)
    expect(after.liveWindowIds).toBe(before.liveWindowIds)
  })

  test('an adjacent step in the same batch starts at the selected front', () => {
    const h = createEngine()
    h.engine.run([
      addTerminal('a'),
      addTerminal('b'),
      { kind: Cmd.Focus, id: 'a' },
      create('two'),
      addTerminal('c'),
    ])
    h.engine.run([select(DEFAULT_WORKSPACE), { kind: Cmd.FocusAdjacent, delta: 1 }])
    expect(h.engine.focusedId).toBe('b')
  })

  test('reorders by identity, removes only empty workspaces and keeps a final desktop', () => {
    const h = createEngine()
    const { engine } = h
    engine.run([addTerminal('a'), minimize('a'), create('two'), create('three')])
    const old = engine.frame.get()
    engine.run([reorder('three', 0)])
    expect(engine.frame.get().persistEpoch).toBeGreaterThan(old.persistEpoch)
    expect(output(h).workspaces.map(({ id }) => id)).toEqual(['three', DEFAULT_WORKSPACE, 'two'])
    expect(output(h).activeWorkspaceId).toBe('three')
    const before = engine.frame.get()
    engine.run([
      reorder('three', 0),
      reorder('three', -1),
      reorder('three', 3),
      reorder('three', 1.5),
      select('missing'),
      create('three'),
      create(''),
      remove(DEFAULT_WORKSPACE),
      remove('unknown'),
      move('a', 'unknown'),
    ])
    expect(engine.frame.get()).toBe(before)
    engine.run([remove('three'), remove('two')])
    expect(output(h).activeWorkspaceId).toBe(DEFAULT_WORKSPACE)
    engine.run([{ kind: Cmd.RemoveWindow, id: 'a' }, remove(DEFAULT_WORKSPACE)])
    expect(output(h).workspaces).toEqual([{ id: DEFAULT_WORKSPACE, windowIds: [] }])
  })

  test('moves a client once, preserves its floating position and cancels its resize', () => {
    const h = createEngine()
    const { engine } = h
    engine.run([addTerminal('a'), addTerminal('b')])
    engine.run([placeAt('b', 45, 64), create('two'), addTerminal('c'), select(DEFAULT_WORKSPACE)])
    const rect = rectOf(h, 'b')
    engine.run([{ kind: Cmd.BeginResize, id: 'b', edge: ResizeEdge.Right }])
    expect(engine.interacting).toBe(true)
    engine.run([move('b', 'two'), move('b', 'two'), { kind: Cmd.PointerDelta, dx: 80, dy: 0 }])
    expect(engine.interacting).toBe(false)
    expect(engine.focusedId).toBe('a')
    expect(output(h).workspaces).toEqual([
      { id: DEFAULT_WORKSPACE, windowIds: ['a'] },
      { id: 'two', windowIds: ['c', 'b'] },
    ])
    expect(engine.frame.get().windows.get('b')).toMatchObject({
      workspaceId: 'two',
      visible: false,
    })
    expect(engine.check(placeAt('b', 10, 10))).toBe(Refusal.Closed)
    expect(engine.check({ kind: Cmd.Swap, id: 'a', other: 'b' })).toBe(Refusal.Closed)
    expect(engine.previewFloating('b', MAIN_OUTPUT, { x: 0, y: 0 })).toBeNull()
    engine.run([
      { kind: Cmd.Focus, id: 'b' },
      { kind: Cmd.BeginResize, id: 'b', edge: ResizeEdge.Bottom },
    ])
    expect(engine.focusedId).toBe('a')
    expect(engine.interacting).toBe(false)
    engine.run([select('two')])
    expect(engine.focusedId).toBe('b')
    expect(rectOf(h, 'b')).toEqual(rect)
  })

  test('shares the output layout while preserving each tree and column width', () => {
    const h = createEngine({ layout: LayoutMode.Tiling })
    const { engine } = h
    engine.run([addTerminal('a'), addTerminal('b')])
    engine.run([{ kind: Cmd.Swap, id: 'a', other: 'b' }])
    const tile = rectOf(h, 'a')!
    engine.run([create('two'), addTerminal('c')])
    expect(rectOf(h, 'c')!.width).toBeGreaterThan(tile.width)
    engine.run([{ kind: Cmd.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Scrolling }])
    engine.run([{ kind: Cmd.Size, id: 'c', axis: SplitAxis.Horizontal, delta: 1 }])
    const column = rectOf(h, 'c')!
    engine.run([select(DEFAULT_WORKSPACE)])
    expect(output(h).layout).toBe(LayoutMode.Scrolling)
    expect(rectOf(h, 'a')!.width).toBeLessThan(column.width)
    engine.run([{ kind: Cmd.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling }])
    expect(rectOf(h, 'a')).toEqual(tile)
    engine.run([
      select('two'),
      { kind: Cmd.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Scrolling },
    ])
    expect(rectOf(h, 'c')).toEqual(column)
  })

  test('moves inactive clients across outputs and gathers every workspace on output loss', () => {
    const h = createEngine()
    const { engine } = h
    engine.run([
      addTerminal('main'),
      create('two'),
      addTerminal('other'),
      { kind: Cmd.AttachOutput, id: SIDE, viewport: DEFAULT_VIEWPORT },
      addTerminal('side-1', { output: SIDE }),
      addTerminal('small', { output: SIDE, requested: { minimized: true } }),
      create('two', SIDE),
      addTerminal('side-2', { output: SIDE }),
    ])
    expect(output(h).windowIds).toEqual(['other'])
    expect(output(h, SIDE).windowIds).toEqual(['side-2'])
    engine.run([{ kind: Cmd.MoveToOutput, windowId: 'side-1', output: MAIN_OUTPUT }])
    expect(output(h).windowIds).toEqual(['other', 'side-1'])
    expect(engine.focusedId).toBe('side-2')
    engine.run([{ kind: Cmd.DetachOutput, id: SIDE }])
    expect(engine.focusedId).toBe('side-2')
    expect(engine.windowIds).toEqual(['main', 'other', 'side-1', 'small', 'side-2'])
    expect(output(h).windowIds).toEqual(['other', 'side-1', 'side-2'])
    expect(engine.frame.get().windows.get('small')).toMatchObject({
      output: MAIN_OUTPUT,
      workspaceId: 'two',
      visible: false,
      minimized: true,
    })
    engine.run([{ kind: Cmd.Focus, id: 'small' }])
    expect(engine.focusedId).toBe('small')
    expect(output(h).windowIds).toEqual(['other', 'side-1', 'small', 'side-2'])
  })
})

describe('Hidden clients', () => {
  test('minimizing removes a tile, skips focus cycling, and only Focus brings it back', () => {
    const h = createEngine({ layout: LayoutMode.Tiling })
    const { engine } = h
    engine.run([addTerminal('a'), addTerminal('b')])
    const initial = rectOf(h, 'a')!
    engine.run([minimize('b')])
    expect(engine.focusedId).toBe('a')
    expect(rectOf(h, 'a')!.width).toBeGreaterThan(initial.width)
    expect(output(h).recentIds).toEqual(['a'])
    expect(engine.frame.get().windows.get('b')).toMatchObject({ minimized: true, visible: false })
    engine.run([
      minimize('b'),
      { kind: Cmd.FocusAdjacent, delta: 1 },
      create('two'),
      select(DEFAULT_WORKSPACE),
    ])
    expect(output(h).windowIds).toEqual(['a'])
    expect(engine.check(placeAt('b', 44, 33))).toBe(Refusal.Closed)
    engine.run([{ kind: Cmd.Focus, id: 'b' }])
    expect(rectOf(h, 'a')).toEqual(initial)
    expect(engine.frame.get().windows.get('b')).toMatchObject({
      minimized: false,
      visible: true,
      focused: true,
    })
  })

  test('preserves a minimized column in the live order through rearrangement', () => {
    const h = createEngine({ layout: LayoutMode.Scrolling })
    h.engine.run([addTerminal('a'), addTerminal('b'), addTerminal('c'), minimize('b')])
    h.engine.run([{ kind: Cmd.Step, id: 'c', direction: Direction.Left }])
    expect(output(h).windowIds).toEqual(['c', 'a'])
    expect(output(h).liveWindowIds).toEqual(['c', 'b', 'a'])
    h.engine.run([{ kind: Cmd.Focus, id: 'b' }])
    expect(output(h).windowIds).toEqual(['c', 'b', 'a'])
  })

  test('a phone app can take over the open keyboard before hidden focus is released', () => {
    const h = createViews({ viewport: MOBILE_VIEWPORT })
    const { mount } = h.mount(addTerminal('term'))
    const field = h.doc.createElement('textarea')
    const ime = h.doc.createElement('textarea')
    mount.append(field)
    h.doc.body.append(ime)
    field.focus()
    const flush = h.onEffect
    h.onEffect = (name) => {
      flush?.(name)
      if (name !== 'focusChanged') return
      expect(h.frameOf('term').hidden).toBe(true)
      if (h.doc.activeElement === field) ime.focus()
    }
    h.mount(addWayland('app', { width: 390, height: 500 }))
    expect(h.doc.activeElement).toBe(ime)
    h.abort.abort()
  })

  test('retains the mount across changes, rejects hidden hits, and closes an inactive owner', () => {
    const h = createViews()
    const { engine } = h
    const { mount, canvas } = h.mount(addTerminal('term'))
    const frame = h.frameOf('term')
    const body = mount.parentElement
    const close = h.part('term', 'wos-win-close')
    canvas.focus()
    batch(h, minimize('term'))
    expect(h.doc.activeElement).not.toBe(canvas)
    expect(h.frameOf('term')).toBe(frame)
    expect(frame.hidden).toBe(true)
    canvas.dispatchEvent(new FakeEvent('focusin', { bubbles: true }))
    close.dispatchEvent(new FakeEvent('click'))
    expect(engine.focusedId).toBeNull()
    expect(h.log.closes).toEqual([])
    batch(h, { kind: Cmd.Focus, id: 'term' })
    expect(frame.hidden).toBe(false)
    close.focus()
    batch(h, create('two'), addTerminal('other'))
    expect(h.doc.activeElement).not.toBe(close)
    expect(h.frameOf('term')).toBe(frame)
    expect(frame.hidden).toBe(true)
    expect(mount.parentElement).toBe(body)
    batch(h, { kind: Cmd.Close, id: 'term' })
    expect(h.log.closes).toEqual(['term'])
    expect(engine.windowCount).toBe(2)
    batch(h, { kind: Cmd.RemoveWindow, id: 'term' })
    expect(h.frameOf('term')).toBeNull()
    expect(engine.focusedId).toBe('other')
    expect(output(h).liveWindowIds).toEqual(['other'])
    h.abort.abort()
  })

  test('deactivates a background Wayland client and answers its requests without presenting it', () => {
    const h = createEngine()
    const { engine } = h
    const size = { width: 420, height: 300 }
    engine.run([addWayland('client', size)])
    clearLog(h.log)
    engine.run([create('next')])
    expect(h.log.configures).toEqual([{ id: 'client', ...size, states: [], force: false }])
    clearLog(h.log)
    engine.run([
      { kind: Cmd.StateRequest, id: 'client', state: WindowStateKey.Maximized, value: true },
    ])
    expect(h.log.configures).toEqual([
      { id: 'client', ...size, states: [WindowStateFlag.Maximized], force: true },
    ])
    expect(engine.frame.get().windows.get('client')!.visible).toBe(false)
    engine.run([select(DEFAULT_WORKSPACE)])
    expect(h.log.configures.at(-1)!.states).toContain(WindowStateFlag.Activated)
    expect(rectOf(h, 'client')!.width).toBe(DEFAULT_VIEWPORT.width)
  })

  test('a press between a minimize command and frame delivery cannot wake or close a client', () => {
    const h = createViews()
    const { canvas } = h.mount(addTerminal('back'))
    h.mount(addTerminal('front'))
    h.engine.run([minimize('back')])
    expect(h.frameOf('back').hidden).toBe(false)
    canvas.dispatchEvent(new FakeEvent('focusin', { bubbles: true }))
    h.part('back', 'wos-win-close').dispatchEvent(new FakeEvent('click'))
    h.engine.frame.flush()
    expect(h.log.closes).toEqual([])
    expect(h.engine.focusedId).toBe('front')
    expect(h.frameOf('back').hidden).toBe(true)
    h.abort.abort()
  })

  test('touch keys follow restored terminals when only hidden clients remain', () => {
    const h = createEngine()
    h.engine.run([addTerminal('a'), create('two'), addTerminal('b')])
    h.engine.run([minimize('b')])
    expect(h.engine.frame.get()).toMatchObject({ keysVisible: false, focusedId: null })
    h.engine.run([select(DEFAULT_WORKSPACE)])
    expect(h.engine.focusedId).toBe('a')
    expect(h.engine.frame.get().keysVisible).toBe(true)
    h.engine.run([select('two'), { kind: Cmd.Focus, id: 'b' }])
    expect(h.engine.frame.get()).toMatchObject({ keysVisible: true, focusedId: 'b' })
  })

  test('the phone deck releases hidden frames and only presents selected, unminimized cards', () => {
    const h = animatedOverview('a', 'b')
    const b = h.frameOf('b')
    batch(h, minimize('a'), create('two'))
    settle(h)
    expect(focusOrder(h)).toEqual(['+'])
    expect(visible(h)).toEqual([])
    expect(h.frameOf('b')).toBe(b)
    batch(h, select(DEFAULT_WORKSPACE))
    settle(h)
    expect(focusOrder(h)).toEqual(['b', '+'])
    h.views.toggleOverview()
    settle(h)
    expectApp(h, 'b')
    expect(b.inert).toBe(false)
    h.abort.abort()
  })
})

describe('Workspace session restore', () => {
  const add = (id: string, prefix = '') => addTerminal(prefix + id, { restoreKey: 'term:' + id })
  const attach: WmCommand = { kind: Cmd.AttachOutput, id: SIDE, viewport: DEFAULT_VIEWPORT }

  function session() {
    const h = createEngine()
    const { engine } = h
    engine.run([attach, add('a'), add('b'), add('c')])
    engine.run([placeAt('a', 35, 47), minimize('c'), { kind: Cmd.Focus, id: 'a' }])
    engine.run([{ kind: Cmd.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling }])
    engine.run([{ kind: Cmd.Swap, id: 'a', other: 'b' }])
    engine.run([create('empty'), create('two'), add('d'), add('e')])
    engine.run([reorder('two', 0), { kind: Cmd.Focus, id: 'd' }])
    engine.run([
      create('two', SIDE),
      add('f'),
      { kind: Cmd.MoveToOutput, windowId: 'f', output: SIDE },
    ])
    engine.run([{ kind: Cmd.Focus, id: 'd' }])
    return h
  }

  test('restores split trees, selected desktops, empty slots and minimized membership for late and live clients', () => {
    const expected = session().engine.serialize()
    const snapshot: unknown = JSON.parse(JSON.stringify(expected))
    const restore: WmCommand = { kind: Cmd.Restore, snapshot }
    for (const alreadyOpen of [true, false]) {
      const h = createEngine()
      h.engine.run([attach])
      if (!alreadyOpen) h.engine.run([restore])
      for (const id of ['e', 'c', 'f', 'b', 'd', 'a']) h.engine.run([add(id, 'new-')])
      if (alreadyOpen) h.engine.run([restore])
      expect(h.engine.serialize()).toEqual(expected)
      expect(output(h).windowIds).toEqual(['new-d', 'new-e'])
      expect(output(h, SIDE).windowIds).toEqual(['new-f'])
      expect(h.engine.focusedId).toBe('new-d')
      expect(h.engine.frame.get().windows.get('new-c')).toMatchObject({
        minimized: true,
        visible: false,
      })
      h.engine.run([select(DEFAULT_WORKSPACE)])
      expect(h.engine.focusedId).toBe('new-a')
      expect(output(h).windowIds).toEqual(['new-a', 'new-b'])
      expect(rectOf(h, 'new-a')!.x).toBeGreaterThan(rectOf(h, 'new-b')!.x)
      h.engine.run([{ kind: Cmd.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Floating }])
      expect(rectOf(h, 'new-a')).toMatchObject({ x: 35, y: 47 })
      h.engine.run([select('empty')])
      expect(output(h).activeId).toBeNull()
    }
  })

  test('a pending restore cannot populate a selected empty desktop from another workspace', () => {
    const source = createEngine()
    source.engine.run([add('late'), create('empty')])
    const h = createEngine()
    h.engine.run([{ kind: Cmd.Restore, snapshot: source.engine.serialize() }])
    h.engine.run([add('late')])
    expect(h.engine.focusedId).toBeNull()
    expect(output(h).windowIds).toEqual([])
    expect(output(h).liveWindowIds).toEqual(['late'])
    expect(h.engine.frame.get().windows.get('late')?.visible).toBe(false)
    h.engine.run([select(DEFAULT_WORKSPACE)])
    expect(h.engine.focusedId).toBe('late')
  })

  test('a snapshot without windows moves only clients whose workspace disappeared', () => {
    const source = createEngine({ layout: LayoutMode.Scrolling })
    source.engine.run([create('kept'), create('chosen'), remove(DEFAULT_WORKSPACE)])
    const h = createEngine()
    h.engine.run([addTerminal('moved'), create('kept'), addTerminal('stays')])
    h.engine.run([{ kind: Cmd.Restore, snapshot: source.engine.serialize() }])
    expect(output(h).layout).toBe(LayoutMode.Scrolling)
    expect(output(h).activeWorkspaceId).toBe('chosen')
    expect(output(h).workspaces).toEqual([
      { id: 'kept', windowIds: ['stays'] },
      { id: 'chosen', windowIds: ['moved'] },
    ])
    expect(h.engine.focusedId).toBe('moved')
  })

  test('restores a session that removed the default desktop without losing unrelated clients', () => {
    const source = createEngine()
    source.engine.run([create('chosen'), remove(DEFAULT_WORKSPACE), add('saved')])
    const h = createEngine()
    h.engine.run([addTerminal('unsaved'), create('extra'), add('saved')])
    h.engine.run([{ kind: Cmd.Restore, snapshot: source.engine.serialize() }])
    expect(output(h).workspaces).toEqual([{ id: 'chosen', windowIds: ['saved', 'unsaved'] }])
    expect(h.engine.focusedId).toBe('saved')
    expect(h.engine.windowCount).toBe(2)
  })
})
