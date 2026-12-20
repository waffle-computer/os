import { expect, test } from 'bun:test'
import { ShellWm } from '../../../src/ui/shell/wm'
import { LayerKind, MAIN_OUTPUT, ShellMode, WmCommandKind, type WmCommand } from '../../../src/wm'
import { addTerminal, clearLog, createEngine, createViews } from './harness'

const absent: WmCommand = { kind: WmCommandKind.SetConsoleAvailable, available: false }
const present: WmCommand = { kind: WmCommandKind.SetConsoleAvailable, available: true }
const next: WmCommand = { kind: WmCommandKind.FocusAdjacent, delta: 1 }
const prev: WmCommand = { kind: WmCommandKind.FocusAdjacent, delta: -1 }

test('an empty kiosk loses its keys until a terminal or the console arrives', () => {
  const { engine, log } = createEngine({ shell: ShellMode.Console })
  const snapshot = engine.serialize()
  const { persistEpoch } = engine.frame.get()
  engine.run([absent])
  const empty = engine.frame.get()
  expect(empty).toMatchObject({ consoleFocused: false, keysVisible: false, focusedId: null })
  expect(empty.persistEpoch).toBe(persistEpoch)
  expect(engine.serialize()).toEqual(snapshot)
  engine.run([next])
  engine.run([prev])
  expect(engine.frame.get()).toBe(empty)
  expect(log.order).toEqual([])

  engine.run([addTerminal('one', { focus: false })])
  expect(engine.frame.get()).toMatchObject({ focusedId: 'one', keysVisible: true })
  clearLog(log)
  engine.run([next])
  engine.run([prev])
  expect(log.order).toEqual([])
  engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'one' }])
  expect(engine.frame.get()).toMatchObject({ consoleFocused: false, keysVisible: false })
  expect(log.focusChanged).toEqual([null])

  engine.run([present])
  expect(engine.frame.get()).toMatchObject({ consoleFocused: true, keysVisible: true })
  engine.run([addTerminal('two', { focus: false }), present])
  expect(engine.frame.get().consoleFocused).toBe(true)
})

test('console loss reveals the front terminal and keeps open order both ways', () => {
  const { engine, log } = createEngine({ shell: ShellMode.Console })
  engine.run([addTerminal('a'), addTerminal('b'), addTerminal('c')])
  engine.run([next])
  expect(engine.frame.get().consoleFocused).toBe(true)
  clearLog(log)
  engine.run([absent])
  expect(engine.frame.get().windows.get('c')!.visible).toBe(true)
  expect(log.focusChanged).toEqual(['c'])
  for (const step of [next, next, next, prev, prev, prev]) engine.run([step])
  expect(log.focusChanged).toEqual(['c', 'a', 'b', 'c', 'b', 'a', 'c'])
  clearLog(log)
  engine.run([present])
  expect(engine.focusedId).toBe('c')
  expect(log.order).toEqual([])
  engine.run([next])
  expect(engine.frame.get().consoleFocused).toBe(true)
  engine.run([prev])
  expect(engine.focusedId).toBe('c')
})

test('a layer retains keyboard focus when the console leaves and returns', () => {
  const { engine, log } = createEngine({ shell: ShellMode.Console })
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
  engine.run([absent])
  expect(engine.frame.get().windows.get('one')!.visible).toBe(true)
  engine.run([present])
  expect(engine.focusedId).toBeNull()
  expect(log.focusChanged).toEqual([])
  engine.run([{ kind: WmCommandKind.LayerEscape }])
  expect(log.focusChanged).toEqual(['one'])
})

test('Desktop remembers availability for Console without changing its own focus cycle', () => {
  const { engine, log } = createEngine()
  engine.run([addTerminal('a'), addTerminal('b', { focus: false })])
  const desktop = engine.frame.get()
  engine.run([absent])
  expect(engine.frame.get()).toBe(desktop)
  engine.run([prev])
  expect(log.focusChanged).toEqual(['a', 'b'])
  engine.run([{ kind: WmCommandKind.SetShell, shell: ShellMode.Console }])
  engine.run([next])
  expect(engine.focusedId).toBe('a')
  engine.run([{ kind: WmCommandKind.SetShell, shell: ShellMode.Desktop }, present])
  engine.run([prev])
  expect(engine.focusedId).toBe('b')
  engine.run([{ kind: WmCommandKind.SetShell, shell: ShellMode.Console }])
  engine.run([next])
  expect(engine.frame.get().consoleFocused).toBe(true)
})

test('shell terminal admission preserves the mount and only takes focus by default', () => {
  const h = createViews({ shell: ShellMode.Console })
  const mount = h.doc.createElement('div')
  ShellWm.prototype.addTerminal.call(h, {
    id: 'one',
    output: MAIN_OUTPUT,
    title: 'One',
    mount: mount as unknown as HTMLElement,
    focus: false,
  })
  expect(h.engine.frame.get().consoleFocused).toBe(true)
  const body = h.part('one', 'wos-win-body')
  expect(mount.parentElement).toBe(body)
  ShellWm.prototype.setConsoleAvailable.call(h, false)
  expect(h.engine.focusedId).toBe('one')
  ShellWm.prototype.setConsoleAvailable.call(h, true)
  expect(h.engine.focusedId).toBe('one')
  h.engine.run([next])
  expect(h.engine.frame.get().consoleFocused).toBe(true)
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
