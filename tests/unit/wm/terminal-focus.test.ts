import { expect, test } from 'bun:test'
import { ShellWm } from '../../../src/ui/shell/wm'
import { LayerKind, MAIN_OUTPUT, WmCommandKind, type WmCommand } from '../../../src/wm'
import { addTerminal, clearLog, createEngine, createViews, MOBILE_VIEWPORT } from './harness'

const next: WmCommand = { kind: WmCommandKind.FocusAdjacent, delta: 1 }
const prev: WmCommand = { kind: WmCommandKind.FocusAdjacent, delta: -1 }

test('focus steps on an empty desktop or a lone terminal have no effects', () => {
  const { engine, log } = createEngine()
  const snapshot = engine.serialize()
  const empty = engine.frame.get()
  expect(empty).toMatchObject({ keysVisible: false, focusedId: null })
  engine.run([next])
  engine.run([prev])
  expect(engine.frame.get()).toBe(empty)
  expect(engine.serialize()).toEqual(snapshot)
  expect(log.order).toEqual([])

  engine.run([addTerminal('one', { focus: false })])
  expect(engine.frame.get()).toMatchObject({ focusedId: 'one', keysVisible: true })
  clearLog(log)
  engine.run([next])
  engine.run([prev])
  expect(log.order).toEqual([])
  engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'one' }])
  expect(engine.frame.get()).toMatchObject({ focusedId: null, keysVisible: false })
  expect(log.focusChanged).toEqual([null])
})

test('a phone cycles in open order after the front terminal closes', () => {
  const { engine, log } = createEngine({ viewport: MOBILE_VIEWPORT })
  engine.run([addTerminal('a'), addTerminal('b'), addTerminal('c'), addTerminal('d')])
  clearLog(log)
  engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'd' }])
  expect(engine.frame.get().windows.get('c')!.visible).toBe(true)
  expect(log.focusChanged).toEqual(['c'])
  for (const step of [next, next, next, prev, prev, prev]) engine.run([step])
  expect(log.focusChanged).toEqual(['c', 'a', 'b', 'c', 'b', 'a', 'c'])
})

test('a confirmation retains keyboard focus while one terminal replaces another', () => {
  const { engine, log } = createEngine()
  engine.run([
    addTerminal('one', { focus: false }),
    {
      kind: WmCommandKind.OpenLayer,
      layer: {
        id: 'confirm',
        kind: LayerKind.Confirm,
        holdsFocus: true,
        parentId: null,
        connectionGen: null,
        dismissOnEscape: true,
        dismissOnOutside: false,
      },
    },
  ])
  engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'one' }])
  expect(engine.frame.get().keysVisible).toBe(false)
  engine.run([addTerminal('two')])
  expect(engine.frame.get().windows.get('two')!.visible).toBe(true)
  expect(engine.focusedId).toBeNull()
  expect(log.focusChanged).toEqual([])
  engine.run([{ kind: WmCommandKind.LayerEscape }])
  expect(log.focusChanged).toEqual(['two'])
})

test('shell terminal admission preserves the mount and only takes focus by default', () => {
  const h = createViews()
  h.mount(addTerminal('front'))
  const mount = h.doc.createElement('div')
  ShellWm.prototype.addTerminal.call(h, {
    id: 'one',
    output: MAIN_OUTPUT,
    title: 'One',
    mount: mount as unknown as HTMLElement,
    focus: false,
  })
  expect(h.engine.focusedId).toBe('front')
  const body = h.part('one', 'wos-win-body')
  expect(mount.parentElement).toBe(body)
  h.engine.run([prev])
  h.engine.frame.flush()
  expect(h.engine.focusedId).toBe('one')
  expect(mount.parentElement).toBe(body)
  h.engine.run([next])
  expect(h.engine.focusedId).toBe('front')
  h.engine.frame.flush()
  expect(mount.parentElement).toBe(body)
  const second = h.doc.createElement('div') as unknown as HTMLElement
  ShellWm.prototype.addTerminal.call(h, {
    id: 'two',
    output: MAIN_OUTPUT,
    title: 'Two',
    mount: second,
  })
  expect(h.engine.focusedId).toBe('two')
  h.abort.abort()
})
