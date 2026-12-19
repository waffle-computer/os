import { expect, test } from 'bun:test'
import {
  BatchedOutput,
  DEFAULT_VIEWPORT,
  LayerKind,
  MAIN_OUTPUT,
  ShellMode,
  parseSnapshot,
  WindowKind,
  WmCommandKind as Cmd,
  WmEngine,
  type FrameClock,
} from '../../../src/wm/core'

// The public entry runs under Bun. All delivery in these tests is by explicit flush.
const clock: FrameClock = { requestFrame: () => 1, cancelFrame: () => {} }

function engine(log: string[]) {
  return new WmEngine(
    {
      configure: ({ id }) => log.push(`configure ${id}`),
      focusChanged: (id, explicit) => log.push(`focus ${id} ${explicit}`),
      focusRefreshed: (id, explicit) => log.push(`refresh ${id} ${explicit}`),
      closeRequested: (id) => log.push(`close ${id}`),
      layerDismissed: ({ id }) => log.push(`dismiss ${id}`),
      arranged: ({ command }) => log.push(`arrange ${command.id}`),
    },
    { clock },
  )
}

test('the public engine keeps focus and placement without a browser', () => {
  const log: string[] = []
  const first = engine(log)
  const add = { kind: Cmd.AddWindow, windowKind: WindowKind.Wayland, id: 'a', restoreKey: 'notes' }
  first.run([add, { kind: Cmd.Close, id: add.id }])
  expect(log).toEqual(['configure a', 'focus a false', 'close a'])
  const frame = first.frame.get()
  first.run([add])
  expect(first.frame.get()).toBe(frame)
  const saved = first.serialize()
  expect(parseSnapshot(saved)).toEqual(saved)
  expect(parseSnapshot({ ...saved, windows: saved.windows.concat(saved.windows) })).toEqual(saved)
  const windows = Array.from({ length: 500 }, (_, i) => ({
    ...saved.windows[0],
    restoreKey: String(i),
  }))
  expect(parseSnapshot({ ...saved, windows })?.windows).toHaveLength(256)
  const next = engine([])
  next.run([
    { kind: Cmd.Restore, snapshot: saved },
    { ...add, id: 'b' },
  ])
  expect(next.focusedId).toBe('b')
  expect(next.frame.get().windows.get('b')?.rect).toEqual(frame.windows.get('a')?.rect)
  next.run([
    { kind: Cmd.AttachOutput, id: 'other', viewport: { ...DEFAULT_VIEWPORT, width: 800 } },
    { kind: Cmd.MoveToOutput, windowId: 'b', output: 'other' },
  ])
  expect(next.frame.get().outputs.get('other')?.windowIds).toEqual(['b'])
  next.run([{ kind: Cmd.DetachOutput, id: 'other' }])
  expect(next.frame.get().windows.get('b')?.output).toBe(MAIN_OUTPUT)
})

test('delivery skips retired registrations and never follows a nested flush with a stale frame', () => {
  const output = new BatchedOutput(0, clock)
  const lifetime = new AbortController()
  const retired = new AbortController()
  const received: number[] = []
  const draw = (value: number) => received.push(value)
  output.subscribe((value) => {
    if (value === 1) {
      retired.abort()
      output.subscribe(draw, lifetime.signal)
    }
    if (value !== 2) return
    output.set(3)
    output.flush()
  }, lifetime.signal)
  output.subscribe(draw, retired.signal)
  output.set(1)
  output.flush()
  expect(received).toEqual([])
  output.set(2)
  output.flush()
  expect(received).toEqual([3])
  lifetime.abort()
})

test('only a focus command for the current client requests DOM focus', () => {
  const log: string[] = []
  const wm = engine(log)
  const a = { kind: Cmd.AddWindow, windowKind: WindowKind.Terminal, id: 'a' }
  const b = { ...a, id: 'b' }
  const select = { kind: Cmd.Focus, id: 'a' }
  wm.run([a, b])
  wm.run([select])
  wm.run([select])
  wm.run([{ kind: Cmd.RemoveWindow, id: 'a' }])
  wm.run([{ ...a, focus: false }])
  wm.run([select, { kind: Cmd.RemoveWindow, id: 'a' }, a])
  expect(log.filter((entry) => !entry.startsWith('configure'))).toEqual([
    'focus b false',
    'focus a true',
    'refresh a true',
    'focus b false',
    'focus a false',
  ])
})

test('only an unobstructed step to the console requests keyboard focus', () => {
  const log: string[] = []
  const wm = engine(log)
  const add = { kind: Cmd.AddWindow, windowKind: WindowKind.Wayland, id: 'gui' }
  const step = { kind: Cmd.FocusAdjacent, delta: 1 } as const
  wm.run([{ kind: Cmd.SetShell, shell: ShellMode.Console }, add])
  wm.run([step])
  wm.run([step])
  wm.run([{ kind: Cmd.RemoveWindow, id: add.id }])
  wm.run([add])
  wm.run([
    step,
    { ...add, id: 'other' },
    { kind: Cmd.RemoveWindow, id: 'other' },
    { kind: Cmd.RemoveWindow, id: add.id },
  ])
  wm.run([add])
  const layer = {
    id: 'blocking',
    kind: LayerKind.Confirm,
    parentId: null,
    connectionGen: null,
    holdsFocus: true,
    dismissOnEscape: true,
    dismissOnOutside: false,
  }
  wm.run([step, { kind: Cmd.OpenLayer, layer }])
  expect(wm.layers).toContain(layer)
  expect(log.filter((entry) => entry.startsWith('focus '))).toEqual([
    'focus gui false',
    'focus null true',
    'focus gui true',
    'focus null false',
    'focus gui false',
    'focus null false',
    'focus gui false',
    'focus null false',
  ])
})
