import { describe, expect, test } from 'bun:test'
import { MAIN_OUTPUT, WmCommandKind, type WmCommand } from '../../../src/wm'
import { addTerminal, createEngine, type EngineHarness } from './harness'

function open(...ids: string[]): EngineHarness {
  const h = createEngine()
  h.engine.run(ids.map((id) => addTerminal(id, { restoreKey: `term:${id}` })))
  return h
}

function reorder(id: string, before: string | null): WmCommand {
  return { kind: WmCommandKind.Reorder, id, before }
}

function outputOrder(h: EngineHarness): readonly string[] {
  return h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.windowIds
}

describe('Window order', () => {
  test('focusing never changes it, and a new window goes last', () => {
    const h = open('a', 'b', 'c')
    for (const id of ['a', 'c', 'b', 'a']) h.engine.run([{ kind: WmCommandKind.Focus, id }])
    expect(h.engine.windowIds).toEqual(['a', 'b', 'c'])
    h.engine.run([addTerminal('d')])
    expect(h.engine.windowIds).toEqual(['a', 'b', 'c', 'd'])
  })

  test('a window moves before another, or to the end', () => {
    const moves = [
      { id: 'a', before: 'c', order: ['b', 'a', 'c', 'd'] },
      { id: 'a', before: null, order: ['b', 'c', 'd', 'a'] },
      { id: 'd', before: 'a', order: ['d', 'a', 'b', 'c'] },
      { id: 'c', before: 'b', order: ['a', 'c', 'b', 'd'] },
    ]
    for (const { id, before, order } of moves) {
      const h = open('a', 'b', 'c', 'd')
      h.engine.run([reorder(id, before)])
      expect(h.engine.windowIds).toEqual(order)
      expect(outputOrder(h)).toEqual(order)
    }
  })

  test('a move to where a window is, or beside one that is not there, changes nothing', () => {
    const h = open('a', 'b', 'c')
    const frame = h.engine.frame.get()
    const epoch = h.engine.frame.get().persistEpoch
    for (const [id, before] of [
      ['a', 'a'],
      ['a', 'b'],
      ['c', null],
      ['a', 'gone'],
      ['gone', 'a'],
    ] as const) {
      h.engine.run([reorder(id, before)])
    }
    expect(h.engine.windowIds).toEqual(['a', 'b', 'c'])
    expect(h.engine.frame.get()).toBe(frame)
    expect(h.engine.frame.get().persistEpoch).toBe(epoch)
  })

  test('a move keeps focus, sends no window a new size, and is saved', () => {
    const h = open('a', 'b', 'c')
    const epoch = h.engine.frame.get().persistEpoch
    const before = h.log.order.length
    h.engine.run([reorder('c', 'a')])
    expect(h.engine.focusedId).toBe('c')
    expect(h.log.order.length).toBe(before)
    expect(h.engine.frame.get().persistEpoch).not.toBe(epoch)
  })

  test('it survives a snapshot, however the windows come back', () => {
    const h = open('a', 'b', 'c', 'd')
    h.engine.run([reorder('d', 'b'), reorder('a', null)])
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
    const h = open('a', 'b')
    h.engine.run([reorder('b', 'a')])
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
