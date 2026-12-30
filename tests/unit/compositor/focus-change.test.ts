import { beforeEach, describe, expect, test } from 'bun:test'
import { WlDataDeviceEvent, WlKeyboardEvent, WorkerInType } from '../../../src/compositor'
import { FakeEvent } from '../wm/fake-dom'
import { clientGets } from './input-events'
import { installDrawnPage, layer } from './page-harness'
import { eventsOf } from './popup-client'
import {
  ackConfigure,
  bindDataDevices,
  CLIENT,
  draw,
  getDataDevice,
  getKeyboard,
  Id,
  openOther,
  SMALL,
  WIDE,
} from './worker-client'

const page = installDrawnPage()
const SHIFT_LEFT = 42
const SHIFT_MASK = 1
const NO_OFFER = 0
const NO_KEYS = 0

const host = () => page().host.host
const focus = (id: string | null) => host().handleWindowFocusChanged(id)
const key = (type: string, code: string, shiftKey: boolean) =>
  new FakeEvent(type, { key: code, code, shiftKey }) as unknown as KeyboardEvent

describe('keys that are held while the focus goes to another window', () => {
  let first: string
  let second: string

  beforeEach(async () => {
    await page().send([getKeyboard], openOther)
    await ackConfigure(page().gate, Id.OtherXdg)
    await page().send(draw(Id.Other, Id.SmallBuffer))
    await page().shows({
      [Id.Parent]: [layer(Id.Parent, WIDE)],
      [Id.Other]: [layer(Id.Other, SMALL)],
    })
    ;[first, second] = Array.from(page().host.mounts.keys()) as [string, string]
    await clientGets(page(), () => focus(first))
  })

  const enteredKeys = () => eventsOf(page(), Id.Keyboard, WlKeyboardEvent.Enter).at(-1)!.slice(2)

  test('Shift counts in the next window, and ends there', async () => {
    await clientGets(page(), () => host().handleKeyDown(key('keydown', 'ShiftLeft', true)))
    expect(await clientGets(page(), () => focus(second))).toEqual([
      'key 42 up',
      'modifiers 0',
      'keys leave 10',
      'keys enter 28',
      `modifiers ${SHIFT_MASK}`,
    ])
    expect(enteredKeys()).toEqual([4, SHIFT_LEFT])
    const release = () => host().handleKeyUp(key('keyup', 'ShiftLeft', false))
    expect(await clientGets(page(), release)).toEqual(['key 42 up', 'modifiers 0'])
  })

  test('neither a letter nor a Shift from before the first press goes along', async () => {
    await clientGets(page(), () => host().handleKeyDown(key('keydown', 'KeyA', true)))
    expect((await clientGets(page(), () => focus(second))).at(-1)).toBe('modifiers 0')
    expect(enteredKeys()).toEqual([NO_KEYS])
  })

  test('Shift is let go when the page or every app loses the focus', async () => {
    const losses = [() => host().handleBlur(), () => focus(null)]
    for (const lose of losses) {
      await clientGets(page(), () => host().handleKeyDown(key('keydown', 'ShiftLeft', true)))
      await clientGets(page(), lose)
      expect((await clientGets(page(), () => focus(second))).slice(-2)).toEqual([
        'keys enter 28',
        'modifiers 0',
      ])
      expect(enteredKeys()).toEqual([NO_KEYS])
      await clientGets(page(), () => focus(first))
    }
  })
})

describe('the selection', () => {
  const copyOnPage = (text: string) =>
    page().gate.session.handleMessage({ type: WorkerInType.SetHostSelection, text })
  const selections = (device: number) =>
    eventsOf(page(), device, WlDataDeviceEvent.Selection).map(([offer]) => offer)
  const focused = () => page().host.engine.focusedId

  beforeEach(async () => {
    await page().send([getKeyboard, bindDataDevices, getDataDevice(Id.DataDevice)])
    copyOnPage('copied')
  })

  test('goes to a data device that is made while its client has the focus', async () => {
    await clientGets(page(), () => focus(focused()))
    await page().send([getDataDevice(Id.LateDataDevice)])
    const [offer] = eventsOf(page(), Id.LateDataDevice, WlDataDeviceEvent.DataOffer).at(0) ?? []
    expect(offer).toBeGreaterThan(NO_OFFER)
    expect(selections(Id.LateDataDevice)).toEqual([offer])
    expect(selections(Id.DataDevice)).toHaveLength(1)
  })

  test('does not go to a data device of a client without the focus', async () => {
    await page().send([getDataDevice(Id.LateDataDevice)])
    expect(selections(Id.LateDataDevice)).toEqual([])
  })

  test('comes before the keyboard enters', async () => {
    await clientGets(page(), () => focus(focused()))
    const events = page().gate.events(CLIENT)
    const at = (object: number, event: number) =>
      events.findIndex(({ objectId, opcode }) => objectId === object && opcode === event)
    const selection = at(Id.DataDevice, WlDataDeviceEvent.Selection)
    expect(selection).toBeGreaterThan(-1)
    expect(selection).toBeLessThan(at(Id.Keyboard, WlKeyboardEvent.Enter))
  })
})
