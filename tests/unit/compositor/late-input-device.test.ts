import { expect, test } from 'bun:test'
import { WlKeyboardEvent, WlPointerEvent } from '../../../src/compositor'
import { FakeEvent } from '../wm/fake-dom'
import { clientGets } from './input-events'
import { installDrawnPage } from './page-harness'
import { eventsOf } from './popup-client'
import { getKeyboard, getPointer, Id } from './worker-client'

const page = installDrawnPage()
const KEY_A = 30
const key = (type: string) =>
  new FakeEvent(type, { key: 'a', code: 'KeyA' }) as unknown as KeyboardEvent

test('a keyboard requested after its window has the focus enters it with the held keys', async () => {
  const { host, engine } = page().host
  const before = () => {
    host.handleWindowFocusChanged(engine.focusedId)
    host.handleKeyDown(key('keydown'))
  }
  expect(await clientGets(page(), before)).toEqual([])
  expect(await clientGets(page(), () => {}, [getKeyboard])).toEqual(['keys enter 10'])
  const [enter] = eventsOf(page(), Id.Keyboard, WlKeyboardEvent.Enter)
  // The key array goes over the wire as its byte length and one word for each key.
  expect(enter!.slice(2)).toEqual([4, KEY_A])
  expect(await clientGets(page(), () => host.handleKeyUp(key('keyup')))).toEqual([
    'key 30 up',
    'modifiers 0',
  ])
})

test('a pointer requested over the window of its client enters where the pointer last was', async () => {
  const hover = () => {
    page().pointer('pointerover', Id.Parent, 1, 1)
    page().pointer('pointermove', Id.Parent, 3, 2)
  }
  expect(await clientGets(page(), hover)).toEqual([])
  expect(await clientGets(page(), () => {}, [getPointer])).toEqual(['enter 10 at 3,2'])
  expect(eventsOf(page(), Id.Pointer, WlPointerEvent.Frame)).toHaveLength(1)
  expect(
    await clientGets(page(), () => page().pointer('pointermove', Id.Parent, 4, 2)),
  ).toEqual(['motion to 4,2'])
})
