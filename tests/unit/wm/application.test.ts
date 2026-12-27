import { expect, test } from 'bun:test'
import { MAIN_OUTPUT, WindowKind, WindowStateKey, WmCommandKind } from '../../../src/wm'
import { addTerminal, createEngine, rectOf } from './harness'

test('app windows take the assigned frame without a Wayland handshake or terminal keys', () => {
  const h = createEngine()
  const id = 'files'
  h.engine.run([
    addTerminal('shell'),
    {
      kind: WmCommandKind.AddWindow,
      id,
      windowKind: WindowKind.App,
      restoreKey: id,
      committed: { width: 320, height: 240 },
    },
  ])
  expect(h.engine.frame.get().keysVisible).toBe(false)
  h.engine.run([{ kind: WmCommandKind.ToggleState, id, state: WindowStateKey.Maximized }])
  const out = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!
  expect(rectOf(h, id)).toEqual({
    x: 0,
    y: 0,
    width: out.viewport.width,
    height: out.viewport.height,
  })
  expect(h.log.configures).toEqual([])
  h.engine.run([{ kind: WmCommandKind.RemoveWindow, id }])
  expect(h.engine.frame.get().keysVisible).toBe(true)
})
