import { expect, test } from 'bun:test'
import { WlKeyboardEvent, WlPointerEvent } from '../../../src/compositor'
import { FakeEvent } from '../wm/fake-dom'
import { clientGets } from './input-events'
import { installDrawnPage } from './page-harness'
import { eventsOf } from './popup-client'
import { getKeyboard, getPointer, Id } from './worker-client'

const page = installDrawnPage()
const SHIFT_LEFT = 42
const SHIFT_MASK = 1

const shift = (type: string, shiftKey: boolean) =>
  new FakeEvent(type, { key: 'Shift', code: 'ShiftLeft', shiftKey }) as unknown as KeyboardEvent

test('a keyboard requested while Shift is held enters with the key and its modifier', async () => {
  const { host, engine } = page().host
  const before = () => {
    host.handleWindowFocusChanged(engine.focusedId)
    host.handleKeyDown(shift('keydown', true))
  }
  expect(await clientGets(page(), before)).toEqual([])
  expect(await clientGets(page(), () => {}, [getKeyboard])).toEqual([
    'keys enter 10',
    `modifiers ${SHIFT_MASK}`,
  ])
  const [enter] = eventsOf(page(), Id.Keyboard, WlKeyboardEvent.Enter)
  // The key array goes over the wire as its byte length and one word for each key.
  expect(enter!.slice(2)).toEqual([4, SHIFT_LEFT])
  expect(await clientGets(page(), () => host.handleKeyUp(shift('keyup', false)))).toEqual([
    'key 42 up',
    'modifiers 0',
  ])
})

test('a keyboard hears of no modifiers when it enters without any, late or not', async () => {
  const { host, engine } = page().host
  const entered = ['keys enter 10', 'modifiers 0']
  await clientGets(page(), () => host.handleWindowFocusChanged(engine.focusedId))
  expect(await clientGets(page(), () => {}, [getKeyboard])).toEqual(entered)
  await clientGets(page(), () => host.handleKeyDown(shift('keydown', true)))
  await clientGets(page(), () => host.handleWindowFocusChanged(null))
  expect(await clientGets(page(), () => host.handleWindowFocusChanged(engine.focusedId))).toEqual(
    entered,
  )
})

test('a pointer requested over the window of its client enters where the pointer last was', async () => {
  const hover = () => {
    page().pointer('pointerover', Id.Parent, 1, 1)
    page().pointer('pointermove', Id.Parent, 3, 2)
  }
  expect(await clientGets(page(), hover)).toEqual([])
  expect(await clientGets(page(), () => {}, [getPointer])).toEqual(['enter 10 at 3,2'])
  expect(eventsOf(page(), Id.Pointer, WlPointerEvent.Frame)).toHaveLength(1)
  expect(await clientGets(page(), () => page().pointer('pointermove', Id.Parent, 4, 2))).toEqual([
    'motion to 4,2',
  ])
})
