import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  InterfaceName,
  WlKeyboardEvent,
  WlPointerEvent,
  WlTouchEvent,
  XdgToplevelRequest,
  XdgToplevelResizeEdge,
} from '../../../src/compositor'
import { encodeWaylandReq } from '../../wayland-helpers'
import { FakeEvent, type FakeElement, type FakeEventInit } from '../wm/fake-dom'
import { WINDOW_ID } from './host-harness'
import { clientGets } from './input-events'
import { installPage, layer } from './page-harness'
import { eventsOf } from './popup-client'
import {
  ackConfigure,
  commit,
  draw,
  getKeyboard,
  getPointer,
  getTouch,
  grabPopup,
  Id,
  openOther,
  openPopup,
  SMALL,
  WIDE,
} from './worker-client'

const mouse = { pointerType: 'mouse', pointerId: 1 }
const touch = { pointerType: 'touch', pointerId: 5 }
const alone = { [Id.Parent]: [layer(Id.Parent, WIDE)] }
const { Move, Resize } = XdgToplevelRequest

describe('a window asks the WM to take its press', () => {
  const page = installPage({ hasDesktop: true })
  const desktop = () => page().host.desktop!
  const engine = () => page().host.engine
  const surface = () => page().host.mounts.get(WINDOW_ID) as unknown as FakeElement
  const capture = (device: typeof mouse) =>
    surface().ownerDocument.body.findFirst((el) => el.hasPointerCapture(device.pointerId))

  // The fake DOM records capture but leaves dispatch to the test.
  function point(type: string, x: number, device = mouse) {
    const { left, top } = surface().getBoundingClientRect()
    const buttons = type === 'pointerup' ? 0 : 1
    const target = type === 'pointerdown' ? surface() : (capture(device) ?? surface())
    target.dispatchEvent(
      new FakeEvent(type, { ...device, clientX: left + x, clientY: top + 1, buttons }),
    )
  }

  function request(opcode: number, device = mouse) {
    const presses =
      device === mouse
        ? eventsOf(page(), Id.Pointer, WlPointerEvent.Button)
        : eventsOf(page(), Id.Touch, WlTouchEvent.Down)
    return requestWith(presses.at(-1)![0]!, opcode)
  }

  function requestWith(serial: number, opcode: number) {
    const args = [Id.Seat, serial]
    if (opcode === Resize) args.push(XdgToplevelResizeEdge.Right)
    return encodeWaylandReq(Id.ParentRole, InterfaceName.XdgToplevel, opcode, args)
  }

  const press = (device = mouse) => clientGets(page(), () => point('pointerdown', 1, device))
  const ask = (message: Uint8Array) => clientGets(page(), () => {}, [message])
  const move = (device = mouse) => clientGets(page(), () => point('pointermove', 12, device))
  const finish = (device = mouse) =>
    clientGets(page(), () => {
      point('pointermove', 14, device)
      point('pointerup', 14, device)
    })

  beforeEach(async () => {
    await page().send(getPointer, getTouch, getKeyboard, draw(Id.Parent, Id.WideBuffer))
    await page().shows(alone)
    desktop().settle()
    page().host.host.handleWindowFocusChanged(engine().focusedId)
  })

  const gestures = [
    { name: 'mouse move', opcode: Move, device: mouse },
    { name: 'mouse resize', opcode: Resize, device: mouse },
    { name: 'touch move', opcode: Move, device: touch },
    { name: 'touch resize', opcode: Resize, device: touch },
  ]

  test.each(gestures)('the WM alone gets the rest of a $name', async ({ opcode, device }) => {
    const doc = surface().ownerDocument.body
    const before = doc.listenerCount('pointermove')
    const down = device === mouse ? ['enter 10 at 1,1', 'press'] : ['touch 10 at 1,1']
    expect(await press(device)).toEqual(down)
    expect(capture(device)).toBe(surface())
    const reply = await ask(request(opcode, device))
    const motion = await move(device)
    expect(opcode === Move ? desktop().isDragging : engine().interacting).toBe(true)
    const owner = capture(device)
    const end = await finish(device)
    expect(reply).toEqual([device === mouse ? 'leave 10' : 'touches cancelled'])
    expect(motion.concat(end)).toEqual([])
    expect(owner).not.toBe(surface())
    expect(owner?.hasPointerCapture(device.pointerId)).toBe(false)
    expect(doc.listenerCount('pointermove')).toBe(before)
    expect(desktop().isDragging || engine().interacting).toBe(false)
    expect(page().host.host.focusedWindowId).toBe(WINDOW_ID)
    expect(await press(device)).toEqual(down)
    expect(await finish(device)).toContain(device === mouse ? 'release' : 'touch up')
  })

  test.each(gestures)('a maximized window keeps its $name', async ({ opcode, device }) => {
    await page().maximize(true)
    desktop().settle()
    await press(device)
    expect(await ask(request(opcode, device))).toEqual([])
    expect(capture(device)).toBe(surface())
    const heard = await finish(device)
    expect(heard).toEqual(
      device === mouse ? ['motion to 14,1', 'release'] : ['touch to 14,1', 'touch up'],
    )
  })

  test('a move accepted after pickup distance keeps capture on the frame', async () => {
    await press()
    expect(await move()).toEqual(['motion to 12,1'])
    expect(await ask(request(Move))).toEqual(['leave 10'])
    expect(desktop().isDragging).toBe(true)
    expect(capture(mouse)?.tagName).toBe('SECTION')
    expect(await finish()).toEqual([])
    expect(desktop().isDragging).toBe(false)
  })

  test('a move released before pickup still belongs to the WM', async () => {
    await press()
    expect(await ask(request(Move))).toEqual(['leave 10'])
    expect(desktop().isDragging).toBe(false)
    expect(await clientGets(page(), () => point('pointerup', 2))).toEqual([])
    expect(capture(mouse)).toBeNull()
    expect(await press()).toContain('press')
  })

  test('a delayed request cannot take a new press with the same pointer id', async () => {
    await press()
    const delayed = request(Move)
    // The worker answers the first press before it hears of the second one.
    const replace = () => {
      point('pointerup', 1)
      point('pointerdown', 1)
    }
    expect(await clientGets(page(), replace, [delayed])).toEqual(['release', 'press'])
    expect(await finish()).toEqual(['motion to 14,1', 'release'])
  })

  /** Toolkits such as GTK and Qt ask with the newest serial they have, also a key's. */
  async function requestAfterKey(type: string, opcode: number) {
    const event = new FakeEvent(type, { key: 'Shift', code: 'ShiftLeft' })
    const { host } = page().host
    await clientGets(page(), () => {
      if (type === 'keydown') host.handleKeyDown(event as unknown as KeyboardEvent)
      else host.handleKeyUp(event as unknown as KeyboardEvent)
    })
    return requestWith(eventsOf(page(), Id.Keyboard, WlKeyboardEvent.Key).at(-1)![0]!, opcode)
  }

  const keyed = gestures.flatMap((gesture) =>
    ['keydown', 'keyup'].map((type) => ({ ...gesture, type })),
  )

  test.each(keyed)('a $type after the press still asks for a $name', async (asked) => {
    const { opcode, device, type } = asked
    if (type === 'keyup') await requestAfterKey('keydown', opcode)
    await press(device)
    const message = await requestAfterKey(type, opcode)
    expect(await ask(message)).toEqual([device === mouse ? 'leave 10' : 'touches cancelled'])
    await move(device)
    expect(desktop().isDragging || engine().interacting).toBe(true)
    expect(await finish(device)).toEqual([])
  })

  test('another button after the press still asks for the move', async () => {
    await press()
    const { left, top } = surface().getBoundingClientRect()
    const right = { ...mouse, clientX: left + 1, clientY: top + 1, button: 2, buttons: 3 }
    await clientGets(page(), () => surface().dispatchEvent(new FakeEvent('pointermove', right)))
    expect(eventsOf(page(), Id.Pointer, WlPointerEvent.Button)).toHaveLength(2)
    expect(await ask(request(Move))).toEqual(['leave 10'])
    expect(await finish()).toEqual([])
  })

  test('a key pressed before the button asks for nothing', async () => {
    const early = await requestAfterKey('keydown', Move)
    await press()
    expect(await ask(early)).toEqual([])
    expect(await finish()).toEqual(['motion to 14,1', 'release'])
  })

  test('a key of an earlier press cannot take a newer one', async () => {
    await press()
    const late = await requestAfterKey('keydown', Move)
    await finish()
    expect(await ask(late)).toEqual([])
    await press()
    expect(await ask(late)).toEqual([])
    const replace = () => {
      point('pointerup', 1)
      point('pointerdown', 1)
    }
    // The worker answers this key before it hears that its press was replaced.
    const stale = await requestAfterKey('keyup', Move)
    expect(await clientGets(page(), replace, [stale])).toEqual(['release', 'press'])
    expect(await finish()).toEqual(['motion to 14,1', 'release'])
  })

  test('a press that begins while the WM takes the old one stays with the client', async () => {
    const pen = { pointerType: 'pen', pointerId: 7 }
    await press()
    const { host } = page().host
    const configure = spyOn(host, 'handleWindowConfigure').mockImplementationOnce(() =>
      point('pointerdown', 2, pen),
    )
    const heard = await ask(request(Resize))
    configure.mockRestore()
    expect(heard.at(-1)).toBe('press')
    expect(engine().interacting).toBe(true)
    expect(capture(pen)).toBe(surface())
    expect(await clientGets(page(), () => point('pointerup', 2, pen))).toEqual(['release'])
  })

  function report(type: string, button: number, buttons: number) {
    const { left, top } = surface().getBoundingClientRect()
    const at = { clientX: left + 2, clientY: top + 1 }
    surface().dispatchEvent(new FakeEvent(type, { ...mouse, ...at, button, buttons }))
  }

  test('the left button asks for a move if it goes down again while the right one is', async () => {
    await press()
    const again = () => {
      report('pointermove', 2, 3)
      report('pointerup', 0, 2)
      report('pointerdown', 0, 3)
    }
    await clientGets(page(), again)
    expect(await ask(request(Move))).toContain('leave 10')
    await move()
    expect(desktop().isDragging).toBe(true)
    await finish()
    expect(desktop().isDragging).toBe(false)
  })

  test('a button that outlives the move brings no input back', async () => {
    await press()
    await ask(request(Move))
    await move()
    const chord = () => {
      report('pointermove', 2, 3)
      report('pointermove', 0, 2)
      // Browsers end the capture with the first button that comes up.
      report('pointerover', -1, 2)
    }
    expect(await clientGets(page(), chord)).toEqual([])
    expect(desktop().isDragging).toBe(false)
    expect(await clientGets(page(), () => report('pointerup', 2, 0))).toEqual([])
    expect(await clientGets(page(), () => report('pointerover', -1, 0))).toEqual([
      'enter 10 at 2,1',
    ])
  })

  test('a mouse resize leaves a finger on the same surface alone', async () => {
    await press(touch)
    await press()
    expect(await ask(request(Resize))).toEqual(['leave 10'])
    expect(await finish(touch)).toEqual(['touch to 14,1', 'touch up'])
    expect(await finish()).toEqual([])
  })

  const pen = { pointerType: 'pen', pointerId: 7 }
  const hovers = [
    { held: 'finger', device: touch, hovering: 'mouse', other: mouse },
    { held: 'mouse', device: mouse, hovering: 'pen', other: pen },
  ]

  function hoverWith(other: typeof pen) {
    const { left, top } = surface().getBoundingClientRect()
    const at = { clientX: left + 3, clientY: top + 1, buttons: 0 }
    surface().dispatchEvent(new FakeEvent('pointermove', { ...other, ...at }))
  }

  const losses = [
    {
      loss: 'a mouse that lost its capture',
      device: mouse,
      other: pen,
      lose: () => {
        report('pointermove', 2, 3)
        report('pointermove', 2, 1)
        surface().releasePointerCapture(mouse.pointerId)
      },
    },
    {
      loss: 'a finger that was down when the tab was hidden',
      device: touch,
      other: mouse,
      lose: () => {
        const doc = surface().ownerDocument
        doc.visibilityState = 'hidden'
        doc.body.dispatchEvent(new FakeEvent('visibilitychange'))
        doc.visibilityState = 'visible'
      },
    },
  ]

  test.each(losses)('$loss starts no late resize after a hover', async (asked) => {
    const { device, other, lose } = asked
    await press(device)
    const late = request(Resize, device)
    await clientGets(page(), lose)
    await clientGets(page(), () => hoverWith(other))
    expect(await ask(late)).toEqual([])
    expect(engine().interacting).toBe(false)
  })

  test.each(hovers)('a $hovering that hovers leaves the $held its move', async (asked) => {
    const { device, other } = asked
    await press(device)
    const message = request(Move, device)
    const hover = () => hoverWith(other)
    await clientGets(page(), hover)
    expect(await ask(message)).toContain(device === mouse ? 'leave 10' : 'touches cancelled')
    await clientGets(page(), hover)
    await move(device)
    expect(desktop().isDragging).toBe(true)
    await finish(device)
    expect(desktop().isDragging).toBe(false)
  })

  test('a touch move leaves the mouse pressed on the same surface', async () => {
    await press()
    await press(touch)
    expect(await ask(request(Move, touch))).toEqual(['touches cancelled'])
    expect(await finish()).toEqual(['motion to 14,1', 'release'])
    expect(await finish(touch)).toEqual([])
  })

  describe('with a second window or a menu', () => {
    const rootOf = (surfaceId: number) =>
      page()
        .host.display.canvases.values()
        .find(({ dataset }) => dataset.surface === String(surfaceId))!
        .parentElement as unknown as FakeElement
    // Browsers report no buttons with a wheel, even while one is down.
    const spinOver = (surfaceId: number) => send('wheel', surfaceId, 2, { buttons: 0, deltaY: 3 })
    const reports = (surfaceId: number, type: string, x: number, buttons = 1) =>
      send(type, surfaceId, x, { buttons })

    function send(type: string, surfaceId: number, x: number, init: FakeEventInit) {
      const root = rootOf(surfaceId)
      const { left, top } = root.getBoundingClientRect()
      const at = { clientX: left + x, clientY: top + 1 }
      root.dispatchEvent(new FakeEvent(type, { ...mouse, ...init, ...at }))
    }

    async function showOther() {
      await page().send(openOther)
      await ackConfigure(page().gate, Id.OtherXdg)
      await page().send(draw(Id.Other, Id.WideBuffer))
      await page().shows({ ...alone, [Id.Other]: [layer(Id.Other, WIDE)] })
      desktop().settle()
    }

    async function showMenu() {
      const [serial] = eventsOf(page(), Id.Pointer, WlPointerEvent.Button).at(-1)!
      await page().send(openPopup.slice(0, -1), grabPopup(Id.ChildRole, serial!), commit(Id.Child))
      await ackConfigure(page().gate, Id.ChildXdg)
      await page().send(draw(Id.Child, Id.SmallBuffer))
      await page().shows({ ...alone, [Id.Child]: [layer(Id.Child, SMALL)] })
    }

    const spins = [
      { name: 'move', opcode: Move },
      { name: 'resize', opcode: Resize },
    ]

    test.each(spins)('a wheel during an adopted $name reaches neither window', async (asked) => {
      await showOther()
      await press()
      expect(await ask(request(asked.opcode))).toEqual(['leave 10'])
      const spin = () => {
        spinOver(Id.Parent)
        spinOver(Id.Other)
      }
      expect(await clientGets(page(), spin)).toEqual([])
      expect(await move()).toEqual([])
      expect(await clientGets(page(), spin)).toEqual([])
      expect(await finish()).toEqual([])
      const hover = () => reports(Id.Other, 'pointermove', 2, 0)
      expect(await clientGets(page(), hover)).toEqual(['enter 28 at 2,1', 'motion to 2,1'])
      expect(await clientGets(page(), () => spinOver(Id.Other))).toEqual(['scroll 3'])
    })

    test('a refused move still gets its wheel and release over another window', async () => {
      await showOther()
      await press()
      // The newer window is in front, and the WM moves no window that is maximized.
      await page().maximize(true)
      desktop().settle()
      expect(await ask(request(Move))).toEqual([])
      const drag = () => {
        spinOver(Id.Parent)
        surface().releasePointerCapture(mouse.pointerId)
        spinOver(Id.Other)
        reports(Id.Other, 'pointerup', 2, 0)
        reports(Id.Other, 'pointerover', 2, 0)
      }
      const heard = await clientGets(page(), drag)
      expect(heard.filter((event) => !event.startsWith('motion'))).toEqual([
        'scroll 3',
        'scroll 3',
        'release',
        'leave 10',
        'enter 28 at 2,1',
      ])
    })

    test('a late request cannot take the press of another window', async () => {
      await showOther()
      await press()
      const late = request(Move)
      const replace = () => {
        point('pointerup', 1)
        reports(Id.Other, 'pointerdown', 2)
      }
      expect(await clientGets(page(), replace, [late])).toEqual([
        'release',
        'leave 10',
        'enter 28 at 2,1',
        'press',
      ])
      expect(desktop().isDragging || engine().interacting).toBe(false)
      expect(await clientGets(page(), () => reports(Id.Other, 'pointerup', 2, 0))).toEqual([
        'release',
      ])
    })

    test('a press in a menu is the menu’s until it comes back to the window', async () => {
      await press()
      await showMenu()
      const cross = () => reports(Id.Child, 'pointerover', 2)
      expect(await clientGets(page(), cross)).toEqual(['leave 10', 'enter 11 at 2,1'])
      expect(await ask(request(Move))).toEqual([])
      expect(await clientGets(page(), () => spinOver(Id.Parent))).toContain('scroll 3')
      const back = () => reports(Id.Parent, 'pointerover', 1)
      expect(await clientGets(page(), back)).toEqual(['leave 11', 'enter 10 at 1,1'])
      expect(await ask(request(Move))).toEqual(['leave 10'])
      expect(await clientGets(page(), () => spinOver(Id.Child))).toEqual([])
      expect(await finish()).toEqual([])
    })

    test('a menu gets the release after a refused move', async () => {
      await press()
      await showMenu()
      await clientGets(page(), () => reports(Id.Child, 'pointerover', 2))
      expect(await ask(request(Move))).toEqual([])
      const end = () => {
        spinOver(Id.Child)
        reports(Id.Child, 'pointerup', 2, 0)
      }
      expect(await clientGets(page(), end)).toEqual(['scroll 3', 'release'])
    })
  })

  test('a mouse request cannot take a finger that came later', async () => {
    await press()
    const late = request(Move)
    await press(touch)
    expect(await ask(late)).toEqual([])
    expect(capture(touch)).toBe(surface())
    expect(await finish(touch)).toEqual(['touch to 14,1', 'touch up'])
    expect(await finish()).toEqual(['motion to 14,1', 'release'])
  })
})
