import { beforeEach, describe, expect, test } from 'bun:test'
import { WlDataDeviceEvent, WlKeyboardEvent, WorkerInType } from '../../../src/compositor'
import { WmCommandKind } from '../../../src/wm'
import { FakeDocument, FakeEvent, type FakeElement, type FakeEventInit } from '../wm/fake-dom'
import { System } from '../wm/keyboards'
import { SECOND_OUTPUT } from './desktop'
import { clientGets } from './input-events'
import { installDrawnPage, installPage, layer, type Page } from './page-harness'
import { eventsOf } from './popup-client'
import {
  ackConfigure,
  bindDataDevices,
  CLIENT,
  destroySurface,
  destroyToplevel,
  destroyXdgSurface,
  draw,
  getDataDevice,
  getKeyboard,
  Id,
  openOther,
  SMALL,
  WIDE,
} from './worker-client'

const CONTROL_LEFT = 29
const SHIFT_LEFT = 42
const ALT_LEFT = 56
const META_LEFT = 125
const SHIFT_MASK = 1
const CONTROL_MASK = 4
const ALT_MASK = 8
const COMMAND_MASK = 64
const NO_OFFER = 0
const NO_KEYS = 0

/** Opens another window of the client next to the first, both with something to show. */
async function openSecondWindow(page: Page): Promise<void> {
  await page.send(openOther)
  await ackConfigure(page.gate, Id.OtherXdg)
  await page.send(draw(Id.Other, Id.SmallBuffer))
  await page.shows({
    [Id.Parent]: [layer(Id.Parent, WIDE)],
    [Id.Other]: [layer(Id.Other, SMALL)],
  })
}

const enteredKeys = (page: Page) =>
  eventsOf(page, Id.Keyboard, WlKeyboardEvent.Enter).at(-1)!.slice(2)

describe('keys that are held while the focus goes to another window', () => {
  const page = installDrawnPage()
  const host = () => page().host.host
  const focus = (id: string | null) => host().handleWindowFocusChanged(id)
  const key = (type: string, code: string, shiftKey: boolean, init: FakeEventInit = {}) =>
    new FakeEvent(type, { ...init, key: code, code, shiftKey }) as unknown as KeyboardEvent
  let first: string
  let second: string

  beforeEach(async () => {
    await page().send([getKeyboard])
    await openSecondWindow(page())
    ;[first, second] = Array.from(page().host.mounts.keys()) as [string, string]
    await clientGets(page(), () => focus(first))
  })

  test('Shift counts in the next window, and ends there', async () => {
    await clientGets(page(), () => host().handleKeyDown(key('keydown', 'ShiftLeft', true)))
    expect(await clientGets(page(), () => focus(second))).toEqual([
      'key 42 up',
      'modifiers 0',
      'keys leave 10',
      'keys enter 28',
      `modifiers ${SHIFT_MASK}`,
    ])
    expect(enteredKeys(page())).toEqual([4, SHIFT_LEFT])
    const release = () => host().handleKeyUp(key('keyup', 'ShiftLeft', false))
    expect(await clientGets(page(), release)).toEqual(['key 42 up', 'modifiers 0'])
  })

  test('neither a letter nor a Shift from before the first press goes along', async () => {
    await clientGets(page(), () => host().handleKeyDown(key('keydown', 'KeyA', true)))
    expect((await clientGets(page(), () => focus(second))).at(-1)).toBe('modifiers 0')
    expect(enteredKeys(page())).toEqual([NO_KEYS])
  })

  test('a Shift from before the first press stays behind when another modifier goes along', async () => {
    const control = key('keydown', 'ControlLeft', true, { ctrlKey: true })
    await clientGets(page(), () => host().handleKeyDown(control))
    expect(host().handleKeyUp(key('keyup', 'ShiftLeft', false, { ctrlKey: true }))).toBe(false)
    expect((await clientGets(page(), () => focus(second))).at(-1)).toBe(`modifiers ${CONTROL_MASK}`)
    expect(enteredKeys(page())).toEqual([4, CONTROL_LEFT])
  })

  test.each([
    { codes: ['ControlLeft', 'ShiftLeft'], told: [[`key ${CONTROL_LEFT} up`, 'modifiers 0'], []] },
    { codes: ['ShiftLeft', 'ControlLeft'], told: [[], [`key ${CONTROL_LEFT} up`, 'modifiers 0']] },
  ])('a Shift that stayed behind does not come back: $codes let go', async ({ codes, told }) => {
    const control = key('keydown', 'ControlLeft', true, { ctrlKey: true })
    await clientGets(page(), () => host().handleKeyDown(control))
    await clientGets(page(), () => focus(second))
    const down = new Set(codes)
    const events: (readonly string[])[] = []
    for (const code of codes) {
      down.delete(code)
      const held = { ctrlKey: down.has('ControlLeft') }
      const release = key('keyup', code, down.has('ShiftLeft'), held)
      events.push(await clientGets(page(), () => host().handleKeyUp(release)))
    }
    expect(events).toEqual(Array.from(told))
  })

  test.each([
    { end: 'its release', letGo: () => host().handleKeyUp(key('keyup', 'ShiftLeft', false)) },
    { end: 'the page losing the focus', letGo: () => host().handleBlur() },
  ])('a Shift that only a press told of ends with $end', async ({ letGo }) => {
    const press = () => host().handleKeyDown(key('keydown', 'KeyA', true))
    expect(await clientGets(page(), press)).toEqual([`modifiers ${SHIFT_MASK}`, 'key 30 down'])
    const release = () => host().handleKeyUp(key('keyup', 'KeyA', true))
    expect(await clientGets(page(), release)).toEqual(['key 30 up', `modifiers ${SHIFT_MASK}`])
    expect(await clientGets(page(), letGo)).toEqual(['modifiers 0'])
  })

  test('a Shift that a press told of ends also while a paste key waits', async () => {
    const press = () => host().handleKeyDown(key('keydown', 'KeyA', true))
    await clientGets(page(), press)
    await clientGets(page(), () => host().handleKeyUp(key('keyup', 'KeyA', true)))
    const lose = () => {
      const paste = new FakeEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true })
      host().handleKeyDown(paste as unknown as KeyboardEvent)
      host().handleBlur()
    }
    expect(await clientGets(page(), lose)).toEqual(['modifiers 0'])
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
      expect(enteredKeys(page())).toEqual([NO_KEYS])
      await clientGets(page(), () => focus(first))
    }
  })
})

describe('a key that repeats with Command on a Mac while the focus moves', () => {
  const page = installPage({ platform: System.Mac })
  const host = () => page().host.host
  const press = (code: string, repeat = false) => {
    const event = new FakeEvent('keydown', { key: code, code, metaKey: true, repeat })
    return clientGets(page(), () => host().handleKeyDown(event as unknown as KeyboardEvent))
  }

  test('does not reach the next window until it is pressed there', async () => {
    await page().send([getKeyboard], draw(Id.Parent, Id.WideBuffer))
    await openSecondWindow(page())
    const [first, second] = Array.from(page().host.mounts.keys()) as [string, string]
    const focus = (id: string) => clientGets(page(), () => host().handleWindowFocusChanged(id))
    const once = [`modifiers ${COMMAND_MASK}`, 'key 17 down', 'key 17 up']
    await focus(first)
    await press('MetaLeft')
    expect(await press('KeyW')).toEqual(once)
    expect(await press('KeyW', true)).toEqual(once)

    expect((await focus(second)).slice(-2)).toEqual(['keys enter 28', `modifiers ${COMMAND_MASK}`])
    expect(enteredKeys(page())).toEqual([4, META_LEFT])
    expect(await press('KeyW', true)).toEqual([])
    expect(await press('KeyW')).toEqual(once)
    expect(await press('KeyW', true)).toEqual(once)
  })
})

describe('a window shortcut that moves the focus', () => {
  const page = installPage({
    hasDesktop: true,
    onFocusChanged: (id) => page().host.host.handleWindowFocusChanged(id),
  })
  const engine = () => page().host.engine
  const CHORD = { altKey: true, shiftKey: true }

  const mountOf = (id: string) => page().host.mounts.get(id) as unknown as FakeElement
  /** A key on the page that `id` is on, whichever window has the focus by then. */
  const key = (type: string, on: FakeElement, code: string, init: FakeEventInit = {}) =>
    on.dispatchEvent(
      Object.assign(new FakeEvent(type, { ...init, key: code, code }), { isTrusted: true }),
    )
  const holdChord = (on: FakeElement) => {
    key('keydown', on, 'AltLeft', { altKey: true })
    key('keydown', on, 'ShiftLeft', CHORD)
  }

  beforeEach(async () => {
    await page().send([getKeyboard], draw(Id.Parent, Id.WideBuffer))
    await openSecondWindow(page())
  })

  const ALT_UP = `key ${ALT_LEFT} up`
  const SHIFT_UP = `key ${SHIFT_LEFT} up`

  test.each([
    {
      codes: ['KeyL', 'ShiftLeft', 'AltLeft'],
      told: [SHIFT_UP, `modifiers ${ALT_MASK}`, ALT_UP, 'modifiers 0'],
    },
    {
      codes: ['AltLeft', 'ShiftLeft', 'KeyL'],
      told: [ALT_UP, `modifiers ${SHIFT_MASK}`, SHIFT_UP, 'modifiers 0'],
    },
  ])('gives the next window the modifiers and their release: $codes', async ({ codes, told }) => {
    const from = mountOf(engine().focusedId!)
    await clientGets(page(), () => holdChord(from))
    expect(await clientGets(page(), () => key('keydown', from, 'KeyL', CHORD))).toEqual([
      ALT_UP,
      SHIFT_UP,
      'modifiers 0',
      `keys leave ${Id.Other}`,
      `keys enter ${Id.Parent}`,
      `modifiers ${ALT_MASK | SHIFT_MASK}`,
    ])
    expect(enteredKeys(page())).toEqual([8, ALT_LEFT, SHIFT_LEFT])

    const next = mountOf(engine().focusedId!)
    const release = () => {
      const down = new Set(codes)
      for (const code of codes) {
        down.delete(code)
        const init = { altKey: down.has('AltLeft'), shiftKey: down.has('ShiftLeft') }
        key('keyup', next, code, init)
      }
    }
    expect(await clientGets(page(), release)).toEqual(told)
  })

  /** Moves the focused window to a second desktop. Returns its element there. */
  async function moveToSecondDesktop(): Promise<FakeElement> {
    const { host, desktop } = page().host
    const id = engine().focusedId!
    const mount = mountOf(id)
    const element = mount as unknown as HTMLElement
    const second = new FakeDocument()
    desktop!.openSecond(second)
    desktop!.views.unregisterMount(id, element)
    host.retireWindowSeat(id)
    second.adoptNode(mount)
    desktop!.run({ kind: WmCommandKind.MoveToOutput, windowId: id, output: SECOND_OUTPUT })
    desktop!.registerMount(id, element)
    expect(desktop!.views.refreshMount(id, element)).toBe(true)
    host.restoreWindowSeat(id, engine().focusedId === id)
    await clientGets(page(), () => {})
    expect(engine().focusedId).toBe(id)
    return mount
  }

  test('leaves the modifiers on the desktop whose last window it closes', async () => {
    const closed = await moveToSecondDesktop()
    const second = closed.ownerDocument
    expect((await clientGets(page(), () => holdChord(closed))).at(-1)).toBe(
      `key ${SHIFT_LEFT} down`,
    )
    const close = () => key('keydown', closed, 'KeyQ', CHORD)
    await clientGets(page(), close, [
      destroyToplevel(Id.OtherRole),
      destroyXdgSurface(Id.OtherXdg),
      destroySurface(Id.Other),
    ])
    const letGo = () => {
      for (const code of ['KeyQ', 'ShiftLeft', 'AltLeft']) key('keyup', second.body, code)
      second.defaultView.dispatchEvent(new FakeEvent('blur'))
    }
    expect(await clientGets(page(), letGo)).toEqual([])

    const next = mountOf(engine().focusedId!)
    expect(next.ownerDocument).not.toBe(second)
    expect(await clientGets(page(), () => key('keydown', next, 'KeyA'))).toEqual([
      'modifiers 0',
      'key 30 down',
    ])
    expect(enteredKeys(page())).toEqual([NO_KEYS])
  })
})

describe('the selection', () => {
  const page = installDrawnPage()
  const focus = (id: string | null) => page().host.host.handleWindowFocusChanged(id)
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

  test('does not go to a data device that is made after the surface with the focus is gone', async () => {
    await clientGets(page(), () => focus(focused()))
    await page().send(
      [destroyToplevel(Id.ParentRole), destroyXdgSurface(Id.ParentXdg), destroySurface(Id.Parent)],
      [getDataDevice(Id.LateDataDevice)],
    )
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
