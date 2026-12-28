import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_WORKSPACE,
  LayoutMode,
  MAIN_OUTPUT,
  parseSnapshot,
  SplitAxis,
  WindowKind,
  WindowStateKey,
  WM_SNAPSHOT_VERSION,
  WmCommandKind,
  type SerializedSplit,
  type WmCommand,
} from '../../../src/wm'
import { addTerminal, addWayland, clearLog, createEngine, moveBy, rectOf } from './harness'

const SIZE = { width: 400, height: 300 }

function populate(prefix: string): WmCommand[] {
  return [
    addTerminal(`${prefix}term-1`, { restoreKey: 'term:1' }),
    addTerminal(`${prefix}term-2`, { restoreKey: 'term:2' }),
    addWayland(`${prefix}wl-1`, SIZE, { restoreKey: 'wl:foot:0', appId: 'foot' }),
    addWayland(`${prefix}wl-2`, SIZE, { restoreKey: 'wl:weston:0', appId: 'weston' }),
  ]
}

function arrange() {
  const h = createEngine()
  h.engine.run(populate('a-'))
  h.engine.run([
    moveBy(h, 'a-wl-1', -60, 40),
    { kind: WmCommandKind.ToggleState, id: 'a-wl-2', state: WindowStateKey.Maximized },
    { kind: WmCommandKind.Focus, id: 'a-term-2' },
    { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
    { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Floating },
  ])
  return h
}

describe('WM snapshot', () => {
  test('round-trips through JSON onto windows with new per-boot ids', () => {
    const a = arrange()
    const snapshot = JSON.parse(JSON.stringify(a.engine.serialize())) as unknown
    expect(parseSnapshot(snapshot)).toEqual(a.engine.serialize())

    const b = createEngine()
    b.engine.run([{ kind: WmCommandKind.Restore, snapshot }])
    b.engine.run(populate('b-'))
    for (const id of ['term-2', 'wl-1', 'wl-2']) {
      expect(rectOf(b, `b-${id}`)).toEqual(rectOf(a, `a-${id}`)!)
    }
    expect(b.engine.get('b-wl-2')!.requested.maximized).toBe(true)
    expect(b.engine.focusedId).toBe('b-term-2')
    expect(b.engine.serialize()).toEqual(a.engine.serialize())
  })

  test('restores windows that were already open, and the tiling tree by restore key', () => {
    const a = arrange()
    a.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
    ])
    const snapshot = a.engine.serialize()

    const b = createEngine()
    b.engine.run(populate('b-').toReversed())
    b.engine.run([{ kind: WmCommandKind.Restore, snapshot }])
    expect(b.engine.layoutOf(MAIN_OUTPUT)).toBe(LayoutMode.Tiling)
    expect(b.engine.serialize().outputs).toEqual(snapshot.outputs)
    for (const id of ['term-1', 'term-2', 'wl-1', 'wl-2']) {
      expect(rectOf(b, `b-${id}`)).toEqual(rectOf(a, `a-${id}`)!)
    }
  })

  test('DiscardPendingRestore stops placing windows that arrive later', () => {
    const a = arrange()
    const b = createEngine()
    b.engine.run([
      { kind: WmCommandKind.Restore, snapshot: a.engine.serialize() },
      { kind: WmCommandKind.DiscardPendingRestore },
    ])
    b.engine.run(populate('b-'))
    expect(b.engine.get('b-wl-2')!.requested.maximized).toBe(false)
    expect(rectOf(b, 'b-wl-1')).not.toEqual(rectOf(a, 'a-wl-1')!)
  })

  test('windows without a restore key are left out', () => {
    const h = createEngine()
    h.engine.run([addWayland('wl-x', SIZE), addTerminal('t', { restoreKey: 'term:1' })])
    const snapshot = h.engine.serialize()
    expect(snapshot.windows.map((w) => w.restoreKey)).toEqual(['term:1'])
    expect(snapshot.focusOrder).toEqual(['term:1'])
  })

  test('persistEpoch moves with persisted state and stays put otherwise', () => {
    const h = createEngine()
    h.engine.run(populate(''))
    const epoch = () => h.engine.frame.get().persistEpoch
    const start = epoch()
    h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: 'wl-1', title: 'renamed' }])
    expect(epoch()).toBe(start)
    h.engine.run([moveBy(h, 'wl-1', 10, 10)])
    expect(epoch()).toBeGreaterThan(start)
    const moved = epoch()
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'term-2' }])
    expect(epoch()).toBeGreaterThan(moved)
  })
})

describe('parseSnapshot on untrusted input', () => {
  const output = <T>(tiling: T) => ({
    id: MAIN_OUTPUT,
    layout: LayoutMode.Tiling,
    activeWorkspaceId: DEFAULT_WORKSPACE,
    workspaces: [{ id: DEFAULT_WORKSPACE, tiling }],
  })
  const valid = {
    version: WM_SNAPSHOT_VERSION,
    outputs: [{ ...output(null), layout: LayoutMode.Floating }],
    windows: [
      {
        restoreKey: 'term:1',
        output: MAIN_OUTPUT,
        workspaceId: DEFAULT_WORKSPACE,
        kind: WindowKind.Terminal,
        rect: { x: 10, y: 20, width: 300, height: 200 },
        requested: { maximized: false, fullscreen: false, minimized: false },
        scrollFraction: null,
      },
    ],
    focusOrder: ['term:1'],
  }

  test('rejects the wrong version or shape outright', () => {
    const rejected: unknown[] = [
      null,
      undefined,
      0,
      'snapshot',
      [],
      {},
      { ...valid, version: WM_SNAPSHOT_VERSION + 1 },
    ]
    for (const input of rejected) expect(parseSnapshot(input)).toBeNull()
  })

  test('drops invalid entries, clamps nothing silently, and never trusts prototypes', () => {
    const win = valid.windows[0]!
    const parsed = parseSnapshot(
      JSON.parse(
        JSON.stringify({
          ...valid,
          __proto__: { polluted: true },
          extra: 'ignored',
          outputs: [
            ...valid.outputs,
            output(null),
            { ...output(null), id: 'bad', layout: 'spiral' },
            { ...output(null), id: '' },
          ],
          windows: [
            win,
            { ...win, kind: 'x11' },
            { ...win, restoreKey: 'term:1' },
            {
              ...win,
              restoreKey: 'term:2',
              rect: { x: Number.MAX_VALUE, y: 0, width: 1, height: 1 },
            },
            { ...win, restoreKey: 'term:3', rect: { x: 0, y: 0, width: 0, height: 10 } },
            { ...win, restoreKey: 'term:4', scrollFraction: 7 },
            { ...win, restoreKey: 'term:5', requested: { maximized: 1 } },
            { ...win, restoreKey: 'k'.repeat(257) },
          ],
          focusOrder: ['term:1', 'term:1', 42, null, 'term:9'],
        }),
      ),
    )
    expect(parsed).not.toBeNull()
    expect(Object.keys(parsed!).toSorted()).toEqual(Object.keys(valid).toSorted())
    expect(parsed!.outputs).toEqual(valid.outputs)
    expect(parsed!.windows.map((w) => [w.restoreKey, w.rect, w.scrollFraction])).toEqual([
      ['term:1', win.rect, null],
      ['term:2', null, null],
      ['term:3', null, null],
      ['term:4', win.rect, null],
    ])
    expect(parsed!.focusOrder).toEqual(['term:1', 'term:9'])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test('validates workspace identities and membership, bounds empty workspaces and repairs selection', () => {
    const win = valid.windows[0]!
    const workspace = { id: 'safe', tiling: null }
    const saved = {
      ...output(null),
      activeWorkspaceId: 'missing',
      workspaces: [null, { id: '' }, workspace, workspace, { id: 'k'.repeat(257) }],
    }
    const parsed = parseSnapshot({
      ...valid,
      outputs: [saved],
      windows: [win, { ...win, restoreKey: 'term:2', workspaceId: 'safe' }],
    })!
    expect(parsed.outputs[0]!.workspaces).toEqual([workspace])
    expect(parsed.outputs[0]!.activeWorkspaceId).toBe('safe')
    expect(parsed.windows.map((entry) => entry.restoreKey)).toEqual(['term:2'])
    const workspaces = Array.from({ length: 1000 }, (_, id) => ({ id: String(id), tiling: null }))
    const many = parseSnapshot({ ...valid, outputs: [{ ...saved, workspaces }] })!
    expect(many.outputs[0]!.workspaces).toHaveLength(64)
  })

  test('restore ignores shell preferences and keeps desktop windows visible', () => {
    const saved = arrange().engine.serialize()
    expect(saved).not.toHaveProperty('shell')
    const snapshot = { ...saved, shell: 'console' }
    for (const consoleOpen of [true, false, null, 'open'])
      expect(parseSnapshot({ ...snapshot, consoleOpen })).toEqual(saved)
    const { engine } = createEngine()
    engine.run([{ kind: WmCommandKind.Restore, snapshot }])
    engine.run(populate('b-'))
    expect(engine.serialize()).toEqual(saved)
    for (const win of engine.frame.get().windows.values()) expect(win.visible).toBe(true)
  })

  test('bounds list sizes and split-tree depth', () => {
    const win = valid.windows[0]!
    const many = Array.from({ length: 1000 }, (_, i) => ({ ...win, restoreKey: `term:${i}` }))
    let deep: unknown = { leaf: 'term:0' }
    for (let i = 0; i < 64; i++)
      deep = { axis: 'horizontal', ratio: 0.5, first: deep, second: { leaf: `x${i}` } }
    const parsed = parseSnapshot({
      ...valid,
      windows: many,
      outputs: [output(deep)],
    })
    expect(parsed!.windows.length).toBe(256)
    expect(parsed!.outputs[0]!.workspaces[0]!.tiling).toBeNull()
  })

  test('rejects split trees that repeat a leaf or exceed the window limit', () => {
    const split = (first: SerializedSplit, second: SerializedSplit): SerializedSplit => ({
      axis: SplitAxis.Horizontal,
      ratio: 0.5,
      first,
      second,
    })
    const balanced = (keys: readonly string[]): SerializedSplit => {
      if (keys.length === 1) return { leaf: keys[0]! }
      const half = keys.length / 2
      return split(balanced(keys.slice(0, half)), balanced(keys.slice(half)))
    }
    const keys = (count: number) => Array.from({ length: count }, (_, i) => `term:${i}`)
    const tilingOf = (tiling: unknown) =>
      parseSnapshot({
        ...valid,
        outputs: [output(tiling)],
      })!.outputs[0]!.workspaces[0]!.tiling

    expect(tilingOf(split({ leaf: 'term:1' }, { leaf: 'term:1' }))).toBeNull()
    expect(
      tilingOf(split({ leaf: 'term:1' }, split({ leaf: 'term:2' }, { leaf: 'term:1' }))),
    ).toBeNull()
    expect(tilingOf(balanced(keys(512)))).toBeNull()
    expect(tilingOf(balanced(keys(256)))).toEqual(balanced(keys(256)))
  })

  test('a hostile split tree is ignored: windows tile as if there were no snapshot', () => {
    const terminals = ['t1', 't2', 't3'].map((id, i) =>
      addTerminal(id, { restoreKey: `term:${i + 1}` }),
    )
    const plain = createEngine({ layout: LayoutMode.Tiling })
    plain.engine.run(terminals)
    const hostile = createEngine({ layout: LayoutMode.Tiling })
    hostile.engine.run([
      {
        kind: WmCommandKind.Restore,
        snapshot: {
          ...valid,
          outputs: [
            output({
              axis: SplitAxis.Horizontal,
              ratio: 0.5,
              first: { leaf: 'term:1' },
              second: { leaf: 'term:1' },
            }),
          ],
        },
      },
    ])
    hostile.engine.run(terminals)
    for (const id of ['t1', 't2', 't3']) expect(rectOf(hostile, id)).toEqual(rectOf(plain, id)!)
  })

  test('random garbage never throws and never changes a running engine', () => {
    let seed = 0x9e3779b9
    const random = () => {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      return (seed >>> 0) / 0x1_0000_0000
    }
    const leaves: unknown[] = [null, true, 0, -1, 1e308, Number.NaN, '', 'term:1', [], {}]
    const garbage = (depth: number): unknown => {
      const pick = random()
      if (depth > 4 || pick < 0.4) return leaves[Math.floor(random() * leaves.length)]
      if (pick < 0.6)
        return Array.from({ length: Math.floor(random() * 4) }, () => garbage(depth + 1))
      const keys = Object.keys(valid).concat('leaf', 'axis', 'ratio', 'first', 'second', 'rect')
      return Object.fromEntries(
        Array.from({ length: Math.floor(random() * 6) }, () => [
          keys[Math.floor(random() * keys.length)]!,
          garbage(depth + 1),
        ]),
      )
    }

    const h = createEngine()
    h.engine.run([addTerminal('term-1', { restoreKey: 'term:1' })])
    h.engine.frame.flush()
    clearLog(h.log)
    const frame = h.engine.frame.get()
    for (let i = 0; i < 500; i++) {
      const input = garbage(0)
      expect(() => parseSnapshot(input)).not.toThrow()
      const versioned = { ...valid, ...(input as object), version: WM_SNAPSHOT_VERSION }
      expect(() => parseSnapshot(versioned)).not.toThrow()
      if (parseSnapshot(input) !== null) continue
      h.engine.run([{ kind: WmCommandKind.Restore, snapshot: input }])
      expect(h.engine.frame.get()).toBe(frame)
    }
    expect(h.log.order).toEqual([])
  })
})
