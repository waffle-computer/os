import { beforeEach, describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  WlPointerButtonState,
  WlPointerEvent,
  WlTouchEvent,
  XdgPopupEvent,
  ZwpLockedPointerV1Event,
  ZwpPointerConstraintsV1Lifetime,
  ZwpPointerConstraintsV1Request,
} from '../../../src/compositor'
import { bindWaylandGlobal, encodeWaylandReq } from '../../wayland-helpers'
import { FakeEvent, type FakeElement } from '../wm/fake-dom'
import { clientGets } from './input-events'
import { installDrawnPage, layer, type Screen } from './page-harness'
import { eventsOf } from './popup-client'
import {
  ackConfigure,
  CLIENT,
  closePopup,
  commit,
  destroySurface,
  draw,
  getKeyboard,
  getPointer,
  getPopup,
  getTouch,
  grabPopup,
  Id,
  makeSubsurface,
  openOther,
  openPopup,
  setInputRegion,
  setup,
  SMALL,
  WIDE,
} from './worker-client'

const held = { pointerId: 1, buttons: 1 }
const left = 0x110
const right = 0x111
const pen = { pointerType: 'pen', pointerId: 2 }
const first = { pointerType: 'touch', pointerId: 5 }
const second = { ...first, pointerId: 6 }
const parent = { [Id.Parent]: [layer(Id.Parent, WIDE)] }
const key = (type: string, repeat = false) =>
  new FakeEvent(type, { key: 'a', code: 'KeyA', repeat }) as unknown as KeyboardEvent

describe('a presentation leaves a running client', () => {
  const page = installDrawnPage()
  const host = () => page().host.host
  const swap = () => {
    host().setInputEnabled(false)
    host().setInputEnabled(true)
  }
  const canvas = (id: number) =>
    Array.from(page().host.display.canvases.values()).find(
      (entry) => entry.dataset.surface === String(id),
    ) as unknown as FakeElement
  const press = () => page().pointer('pointerdown', Id.Parent, 1, 1, held)
  const release = () => page().pointer('pointerup', Id.Parent, 1, 1)
  const focus = () => host().handleWindowFocusChanged(page().host.engine.focusedId)

  beforeEach(async () => {
    await page().send(getPointer, getTouch, getKeyboard)
  })

  async function showNeighbor() {
    const { gate } = page()
    const other = 2
    gate.connect(other)
    await gate.send(other, setup.concat(openOther, getPointer))
    await ackConfigure(gate, Id.OtherXdg, other)
    await gate.send(other, draw(Id.Other, Id.WideBuffer))
    await page().shows({ ...parent, [Id.Other]: [layer(Id.Other, WIDE)] })
    const neighbor = canvas(Id.Other).parentElement!
    neighbor.getBoundingClientRect = () => ({ left: WIDE, top: 0, width: WIDE, height: WIDE })
    return other
  }

  async function showSubsurface(beside: Screen = {}) {
    await page().send(
      makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
      draw(Id.Child, Id.SmallBuffer),
      commit(Id.Parent),
    )
    await page().shows({
      [Id.Parent]: [layer(Id.Parent, WIDE), layer(Id.Child, SMALL)],
      ...beside,
    })
  }

  async function expectNeighborEnter(other: number) {
    const { gate } = page()
    await gate.send(other, [])
    const events = gate.events(other).filter(({ objectId }) => objectId === Id.Pointer)
    expect(events.map(({ opcode }) => opcode)).toEqual([WlPointerEvent.Enter, WlPointerEvent.Frame])
  }

  test('a drag releases on the pressed client before entering the window under it', async () => {
    const other = await showNeighbor()
    const drag = () => {
      press()
      // WebKit can report no buttons as capture shifts from the canvas to its root.
      page().pointer('pointerover', Id.Parent, 1, 1, { pointerId: held.pointerId })
      // The fake DOM records capture but leaves dispatch to the test.
      const captured = canvas(Id.Parent).parentElement!.hasPointerCapture(held.pointerId)
      const target = captured ? Id.Parent : Id.Other
      page().pointer('pointermove', target, WIDE + 2, 1, held)
      page().pointer('pointerup', target, WIDE + 2, 1, { pointerId: held.pointerId })
      page().pointer('pointerover', Id.Other, WIDE + 2, 1)
    }
    expect(await clientGets(page(), drag)).toEqual([
      'enter 10 at 1,1',
      'press',
      'motion to 18,1',
      'release',
      'leave 10',
    ])
    expect(canvas(Id.Parent).parentElement!.hasPointerCapture(held.pointerId)).toBe(false)
    await expectNeighborEnter(other)
  })

  test.each([held.buttons, 0])(
    'a wheel over another client with buttons=%i stays with the drag after capture loss',
    async (buttons) => {
      const other = await showNeighbor()
      const drag = () => {
        press()
        canvas(Id.Parent).parentElement!.releasePointerCapture(held.pointerId)
        page().pointer('pointermove', Id.Other, WIDE + 2, 1, held)
        page().pointer('wheel', Id.Other, WIDE + 2, 1, { buttons, deltaY: 3 })
        page().pointer('pointerup', Id.Other, WIDE + 2, 1)
      }
      expect(await clientGets(page(), drag)).toEqual([
        'enter 10 at 1,1',
        'press',
        'motion to 18,1',
        'scroll 3',
        'release',
        'leave 10',
      ])
      await expectNeighborEnter(other)
    },
  )

  test('a pen hovering over another client leaves the mouse drag alone', async () => {
    const other = await showNeighbor()
    const drag = () => {
      press()
      page().pointer('pointerover', Id.Other, WIDE + 2, 1, pen)
      page().pointer('pointermove', Id.Other, WIDE + 3, 1, pen)
      page().pointer('pointermove', Id.Parent, 5, 1, held)
      release()
      page().pointer('pointerover', Id.Other, WIDE + 3, 1, pen)
    }
    expect(await clientGets(page(), drag)).toEqual([
      'enter 10 at 1,1',
      'press',
      'motion to 5,1',
      'motion to 1,1',
      'release',
      'leave 10',
    ])
    await expectNeighborEnter(other)
  })

  const buttonChanges = () =>
    eventsOf(page(), Id.Pointer, WlPointerEvent.Button).map((args) => args.slice(2))
  const penDown = (x = 5) => page().pointer('pointerdown', Id.Parent, x, 1, { ...pen, buttons: 1 })
  const penUp = () => page().pointer('pointerup', Id.Parent, 5, 1, pen)
  const takenOver = ['enter 10 at 1,1', 'press', 'leave 10', 'enter 10 at 5,1', 'press', 'release']

  test('a pen that presses the window the mouse holds ends its press first', async () => {
    const drag = () => {
      press()
      penDown()
      release()
      penUp()
    }
    expect(await clientGets(page(), drag)).toEqual(takenOver)
    expect(canvas(Id.Parent).parentElement!.hasPointerCapture(held.pointerId)).toBe(false)
    expect(canvas(Id.Parent).parentElement!.hasPointerCapture(pen.pointerId)).toBe(false)
  })

  test('the mouse hears no second release if it comes up after the pen', async () => {
    const drag = () => {
      press()
      penDown()
      penUp()
      release()
    }
    expect(await clientGets(page(), drag)).toEqual(takenOver.concat('motion to 1,1'))
  })

  const blur = () =>
    canvas(Id.Parent).ownerDocument.defaultView.dispatchEvent(new FakeEvent('blur'))
  const moveUp = (x: number) => page().pointer('pointermove', Id.Parent, x, 1)
  const pressEnds = [
    { end: 'cancellation', act: () => page().pointer('pointercancel', Id.Parent, 1, 1) },
    { end: 'blur', act: blur },
    {
      end: 'a missed release',
      act: () => {
        moveUp(1)
        moveUp(1)
      },
    },
  ]

  test.each(pressEnds)('$end takes the pointer away and releases nothing', async ({ act }) => {
    const drag = () => {
      press()
      page().pointer('pointermove', Id.Parent, 1, 1, { button: 2, buttons: 3 })
      act()
      release()
      press()
      release()
    }
    const heard = await clientGets(page(), drag)
    expect(heard.filter((event) => !event.startsWith('motion'))).toEqual([
      'enter 10 at 1,1',
      'press',
      'press',
      'leave 10',
      'enter 10 at 1,1',
      'press',
      'release',
    ])
  })

  test('the last release takes the pointer away if another one was missed', async () => {
    const chord = () => {
      press()
      page().pointer('pointermove', Id.Parent, 1, 1, { button: 2, buttons: 3 })
      release()
    }
    expect((await clientGets(page(), chord)).slice(-3)).toEqual([
      'release',
      'leave 10',
      'enter 10 at 1,1',
    ])
  })

  test('a move with no button down before the release does not lose it', async () => {
    const drag = () => {
      press()
      moveUp(13)
      page().pointer('pointerup', Id.Parent, 13, 1)
      moveUp(14)
    }
    expect(await clientGets(page(), drag)).toEqual([
      'enter 10 at 1,1',
      'press',
      'motion to 13,1',
      'release',
      'motion to 14,1',
    ])
  })

  const pressRightOutside = () => {
    press()
    page().pointer('pointermove', Id.Parent, 1, 1, { button: -1, buttons: 3 })
  }
  const unheard = [
    { how: 'a pen presses', act: () => penDown(1) },
    {
      how: 'it comes up',
      act: () => page().pointer('pointermove', Id.Parent, 1, 1, { button: 2, buttons: 1 }),
    },
  ]

  test.each(unheard)(
    'a button pressed outside the page is not released when $how',
    async ({ act }) => {
      await clientGets(page(), pressRightOutside)
      await clientGets(page(), act)
      expect(buttonChanges().map(([code]) => code)).not.toContain(right)
    },
  )

  test('a press after a missed release ends the old one first', async () => {
    const again = () => {
      press()
      press()
      release()
    }
    expect(await clientGets(page(), again)).toEqual([
      'enter 10 at 1,1',
      'press',
      'leave 10',
      'enter 10 at 1,1',
      'press',
      'release',
    ])
  })

  test('another button of the mouse goes down in its own pointerdown', async () => {
    const drag = () => {
      pressBothAndReleaseRight('pointerup')
      page().pointer('pointerdown', Id.Parent, WIDE + 2, 1, { button: 2, buttons: 3 })
      page().pointer('pointerup', Id.Parent, WIDE + 2, 1, { button: 2, buttons: 1 })
      page().pointer('pointerup', Id.Parent, WIDE + 2, 1)
    }
    const heard = await clientGets(page(), drag)
    // The place outside the window shows that the drag goes on.
    expect(heard.slice(5)).toEqual(['motion to 18,1', 'press', 'release', 'release', 'leave 10'])
    expect(buttonChanges().slice(3)).toEqual([
      [right, WlPointerButtonState.Pressed],
      [right, WlPointerButtonState.Released],
      [left, WlPointerButtonState.Released],
    ])
  })

  test('a pen over a hole in the window still ends the press of the mouse', async () => {
    await page().send(setInputRegion(Id.Parent, [0, 0, 8, WIDE]), commit(Id.Parent))
    const root = canvas(Id.Parent).parentElement!
    await clientGets(page(), press)
    expect(await clientGets(page(), () => penDown(12))).toEqual(['leave 10'])
    expect(root.hasPointerCapture(held.pointerId)).toBe(false)
  })

  test('a pen that presses another client takes the pointer there', async () => {
    const other = await showNeighbor()
    const drag = () => {
      press()
      page().pointer('pointerdown', Id.Other, WIDE + 2, 1, { ...pen, buttons: 1 })
      release()
      page().pointer('pointerup', Id.Other, WIDE + 2, 1, pen)
    }
    expect(await clientGets(page(), drag)).toEqual(['enter 10 at 1,1', 'press', 'leave 10'])
    const { gate } = page()
    await gate.send(other, [])
    const states = gate
      .events(other)
      .filter(({ objectId, opcode }) => objectId === Id.Pointer && opcode === WlPointerEvent.Button)
      .map(({ args }) => args[3])
    expect(states).toEqual([WlPointerButtonState.Pressed, WlPointerButtonState.Released])
  })

  test('a wheel reporting no buttons on the pressed window does not end the drag', async () => {
    const scroll = () => {
      press()
      page().pointer('wheel', Id.Parent, 1, 1, { buttons: 0, deltaY: 3 })
      release()
    }
    expect(await clientGets(page(), scroll)).toEqual([
      'enter 10 at 1,1',
      'press',
      'scroll 3',
      'release',
    ])
  })

  function pressBothAndReleaseRight(firstRelease: string) {
    press()
    page().pointer('pointermove', Id.Parent, 1, 1, { button: 2, buttons: 3 })
    page().pointer(firstRelease, Id.Parent, 1, 1, { button: 2, buttons: 1 })
  }

  function expectRightClickDuringDrag() {
    expect(buttonChanges()).toEqual([
      [left, WlPointerButtonState.Pressed],
      [right, WlPointerButtonState.Pressed],
      [right, WlPointerButtonState.Released],
      [left, WlPointerButtonState.Released],
    ])
  }

  test.each(['pointerup', 'pointermove'])(
    'keeps the last release on the pressed client if a %s ends capture',
    async (firstRelease) => {
      const other = await showNeighbor()
      const drag = () => {
        pressBothAndReleaseRight(firstRelease)
        canvas(Id.Parent).parentElement!.releasePointerCapture(held.pointerId)
        page().pointer('pointerleave', Id.Parent, WIDE + 2, 1, held)
        page().pointer('pointerover', Id.Other, WIDE + 2, 1, held)
        page().pointer('pointermove', Id.Other, WIDE + 2, 1, held)
        page().pointer('pointerup', Id.Other, WIDE + 2, 1)
      }
      const heard = await clientGets(page(), drag)
      expect(heard.slice(-3)).toEqual(['motion to 18,1', 'release', 'leave 10'])
      expectRightClickDuringDrag()
      await expectNeighborEnter(other)
    },
  )

  test('a captured move naming the held button does not press it again', async () => {
    const other = await showNeighbor()
    const drag = () => {
      pressBothAndReleaseRight('pointermove')
      // WebKit can name the remaining button again on the first captured move.
      page().pointer('pointermove', Id.Parent, WIDE + 2, 1, { button: 0, buttons: 1 })
      page().pointer('pointerup', Id.Parent, WIDE + 2, 1)
      page().pointer('pointerover', Id.Other, WIDE + 2, 1)
    }
    await clientGets(page(), drag)
    expectRightClickDuringDrag()
    await expectNeighborEnter(other)
  })

  async function showMenu() {
    const screen = page().screen()
    const serial = eventsOf(page(), Id.Pointer, WlPointerEvent.Button).at(-1)![0]!
    await page().send(openPopup.slice(0, -1), grabPopup(Id.ChildRole, serial), commit(Id.Child))
    await ackConfigure(page().gate, Id.ChildXdg)
    await page().send(draw(Id.Child, Id.SmallBuffer))
    await page().shows({ ...screen, [Id.Child]: [layer(Id.Child, SMALL)] })
  }

  test('a drag enters the menu opened by the press and releases there', async () => {
    expect(await clientGets(page(), press)).toEqual(['enter 10 at 1,1', 'press'])
    await showMenu()
    const drag = () => {
      const captured = canvas(Id.Parent).parentElement!.hasPointerCapture(held.pointerId)
      const target = captured ? Id.Parent : Id.Child
      if (!captured) {
        page().pointer('pointerleave', Id.Parent, 2, 3, held)
        page().pointer('pointerover', Id.Child, 2, 3, held)
      }
      page().pointer('pointermove', target, 2, 3, held)
      page().pointer('pointerup', target, 2, 3)
    }
    expect(await clientGets(page(), drag)).toEqual([
      'leave 10',
      'enter 11 at 2,3',
      'motion to 2,3',
      'release',
    ])
  })

  test.each(['popup', 'client'])('closing the %s ends a drag in the menu', async (closed) => {
    const doc = canvas(Id.Parent).ownerDocument.body
    const before = doc.listenerCount('pointermove')
    await clientGets(page(), press)
    await showMenu()
    const enter = () => page().pointer('pointerover', Id.Child, 2, 3, held)
    expect(await clientGets(page(), enter)).toContain('enter 11 at 2,3')
    expect(doc.listenerCount('pointermove')).toBeGreaterThan(before)
    if (closed === 'client') await page().gate.disconnect(CLIENT)
    if (closed === 'popup') await page().send(closePopup)
    expect(host().popupCount).toBe(0)
    expect(doc.listenerCount('pointermove')).toBe(before)
    if (closed === 'popup') expect(await clientGets(page(), release)).not.toContain('release')
  })

  test('a menu reopened under another parent does not inherit the drag', async () => {
    await page().send(openOther)
    await ackConfigure(page().gate, Id.OtherXdg)
    await page().send(draw(Id.Other, Id.WideBuffer))
    const windows = { ...parent, [Id.Other]: [layer(Id.Other, WIDE)] }
    await page().shows(windows)
    await clientGets(page(), press)
    await showMenu()
    await page().send(closePopup)
    await page().shows(windows)
    await page().send(
      openPopup.slice(0, -2),
      getPopup(Id.ChildXdg, Id.ChildRole, Id.OtherXdg),
      commit(Id.Child),
    )
    await ackConfigure(page().gate, Id.ChildXdg)
    await page().send(draw(Id.Child, Id.SmallBuffer))
    await page().shows({ ...windows, [Id.Child]: [layer(Id.Child, SMALL)] })
    const cross = () => {
      page().pointer('pointerover', Id.Child, 2, 3, held)
      page().pointer('pointermove', Id.Child, 2, 3, held)
      page().pointer('pointerup', Id.Child, 2, 3)
    }
    const heard = await clientGets(page(), cross)
    expect(heard).toContain('release')
    expect(heard.indexOf('release')).toBeLessThan(heard.indexOf('enter 11 at 2,3'))
  })

  test('the menu keeps the drag across a client boundary after input resumes', async () => {
    const other = await showNeighbor()
    swap()
    await clientGets(page(), press)
    await showMenu()
    const drag = () => {
      page().pointer('pointerover', Id.Child, 2, 3, held)
      page().pointer('pointerleave', Id.Child, WIDE + 2, 1, held)
      page().pointer('pointerover', Id.Other, WIDE + 2, 1, held)
      page().pointer('pointermove', Id.Other, WIDE + 2, 1, held)
      page().pointer('wheel', Id.Other, WIDE + 2, 1, { ...held, deltaY: 3 })
      page().pointer('pointerup', Id.Other, WIDE + 2, 1)
      page().pointer('pointerover', Id.Other, WIDE + 2, 1)
    }
    expect(await clientGets(page(), drag)).toEqual([
      'leave 10',
      'enter 11 at 2,3',
      'motion to 18,1',
      'scroll 3',
      'release',
      'leave 11',
    ])
    await expectNeighborEnter(other)
  })

  test.each([
    { name: 'suspension', end: swap },
    { name: 'cancellation', end: () => page().pointer('pointercancel', Id.Parent, 1, 1) },
    {
      name: 'blur',
      end: () => canvas(Id.Parent).ownerDocument.defaultView.dispatchEvent(new FakeEvent('blur')),
    },
  ])('$name releases capture and stops following the pointer', ({ end }) => {
    const root = canvas(Id.Parent).parentElement!
    const doc = root.ownerDocument.body
    const before = doc.listenerCount('pointermove')
    press()
    expect(root.hasPointerCapture(held.pointerId)).toBe(true)
    end()
    expect(root.hasPointerCapture(held.pointerId)).toBe(false)
    expect(doc.listenerCount('pointermove')).toBe(before)
  })

  test('ends delivered input once, leaves a grabbed popup open and admits the next gesture', async () => {
    const down = () => {
      focus()
      host().handleKeyDown(key('keydown'))
      press()
    }
    expect(await clientGets(page(), down)).toEqual([
      'keys enter 10',
      'modifiers 0',
      'key 30 down',
      'enter 10 at 1,1',
      'press',
    ])
    await showMenu()
    const contacts = (type: string) => {
      page().pointer(type, Id.Parent, 2, 2, first)
      page().pointer(type, Id.Child, 3, 3, second)
    }
    const touch = () => contacts('pointerdown')
    const touches = ['touch 10 at 2,2', 'touch 11 at 3,3']
    expect(await clientGets(page(), touch)).toEqual(touches)
    const window = canvas(Id.Parent)
    const popup = canvas(Id.Child)
    expect(window.parentElement?.pointerCaptures).toEqual([first.pointerId])
    expect(popup.parentElement?.pointerCaptures).toEqual([second.pointerId])
    const layers = page().host.engine.layers
    expect(layers).toHaveLength(1)

    const replace = () => {
      host().setInputEnabled(false)
      host().setInputEnabled(false)
      press()
      touch()
      host().handleKeyDown(key('keydown'))
      host().setInputEnabled(true)
      host().setInputEnabled(true)
    }
    expect(await clientGets(page(), replace)).toEqual([
      'touches cancelled',
      'leave 10',
      'key 30 up',
      'modifiers 0',
    ])
    expect(window.parentElement?.pointerCaptures).toEqual([])
    expect(popup.parentElement?.pointerCaptures).toEqual([])
    expect(canvas(Id.Parent)).toBe(window)
    expect(canvas(Id.Child)).toBe(popup)
    expect(page().host.engine.layers).toEqual(layers)
    expect(eventsOf(page(), Id.ChildRole, XdgPopupEvent.PopupDone)).toEqual([])

    const tails = () => {
      contacts('pointermove')
      contacts('pointerup')
      page().pointer('pointermove', Id.Parent, 2, 2, held)
      page().pointer('pointerover', Id.Child, 2, 2, held)
      page().pointer('wheel', Id.Child, 2, 2, { ...held, deltaY: 2 })
      page().pointer('pointerup', Id.Child, 2, 2)
      release()
      window.dispatchEvent(new FakeEvent('click', { detail: 1 }))
      host().handleKeyDown(key('keydown', true))
      host().handleKeyUp(key('keyup'))
    }
    expect(await clientGets(page(), tails)).toEqual([])
    const fresh = () => {
      down()
      release()
      host().handleKeyUp(key('keyup'))
      touch()
      contacts('pointerup')
    }
    expect(await clientGets(page(), fresh)).toEqual([
      'modifiers 0',
      'key 30 down',
      'enter 10 at 1,1',
      'press',
      'release',
      'key 30 up',
      'modifiers 0',
      ...touches,
      'touch up',
      'touch up',
    ])
  })

  test('cancels each connection even when the first local contact never reached the client', async () => {
    const { gate } = page()
    const other = 2
    gate.connect(other)
    await gate.send(other, setup.concat(openOther, getTouch))
    await ackConfigure(gate, Id.OtherXdg, other)
    await gate.send(other, draw(Id.Other, Id.WideBuffer))
    await showSubsurface({ [Id.Other]: [layer(Id.Other, WIDE)] })
    const queue = () => {
      page().pointer('pointerdown', Id.Parent, 1, 1, first)
      page().pointer('pointerdown', Id.Parent, 9, 9, second)
      page().pointer('pointerdown', Id.Other, 1, 1, { ...first, pointerId: 7 })
      swap()
    }
    expect(await clientGets(page(), queue, [destroySurface(Id.Child)])).toEqual([
      'touch 10 at 9,9',
      'touches cancelled',
    ])
    await gate.send(other, [])
    const otherTouches = gate.events(other).filter(({ objectId }) => objectId === Id.Touch)
    expect(otherTouches.map(({ opcode }) => opcode)).toEqual([
      WlTouchEvent.Down,
      WlTouchEvent.Frame,
      WlTouchEvent.Cancel,
    ])
  })

  test('entering with the button down does not give a window an unmatched release', async () => {
    const cross = () => {
      page().pointer('pointerdown', Id.Parent, -1, 1, held)
      page().pointer('pointermove', Id.Parent, 2, 1, held)
      page().pointer('pointerup', Id.Parent, 3, 1)
    }
    expect(await clientGets(page(), cross)).toEqual([
      'enter 10 at 2,1',
      'motion to 2,1',
      'motion to 3,1',
    ])
    expect(eventsOf(page(), Id.Pointer, WlPointerEvent.Button)).toEqual([])
  })

  test('a press kept by the WM creates no button release, even after the pointer returns', async () => {
    const over = () => page().pointer('pointerover', Id.Parent, 2, 2)
    expect(await clientGets(page(), over)).toEqual(['enter 10 at 2,2'])
    expect(await clientGets(page(), swap)).toEqual(['leave 10'])
    expect(await clientGets(page(), over)).toEqual(['enter 10 at 2,2'])
    expect(await clientGets(page(), release)).toEqual([])
  })

  test('a persistent lock waits for a new press after a stale browser grant', async () => {
    const manager = 40
    const lock = 41
    const element = canvas(Id.Parent)
    const doc = element.ownerDocument
    const grant = Promise.withResolvers<void>()
    const requests: number[] = []
    Object.assign(element, {
      requestPointerLock: async () => {
        requests.push(lock)
        await grant.promise
        doc.pointerLockElement = element
      },
    })
    Object.assign(doc, {
      exitPointerLock: () => {
        doc.pointerLockElement = null
      },
    })
    await page().send(
      bindWaylandGlobal(14, InterfaceName.ZwpPointerConstraintsV1, 1, manager),
      encodeWaylandReq(
        manager,
        InterfaceName.ZwpPointerConstraintsV1,
        ZwpPointerConstraintsV1Request.LockPointer,
        [lock, Id.Parent, Id.Pointer, 0, ZwpPointerConstraintsV1Lifetime.Persistent],
      ),
    )
    const click = () => {
      press()
      release()
    }
    await clientGets(page(), focus)
    await clientGets(page(), click)
    expect(requests).toHaveLength(1)
    await clientGets(page(), swap)
    grant.resolve()
    await page().host.flush()
    expect(doc.pointerLockElement).toBeNull()
    await clientGets(page(), () => page().pointer('pointerover', Id.Parent, 1, 1))
    expect(requests).toHaveLength(1)
    expect(eventsOf(page(), lock, ZwpLockedPointerV1Event.Locked)).toEqual([])
    await clientGets(page(), click)
    await page().until(
      () => eventsOf(page(), lock, ZwpLockedPointerV1Event.Locked).length === 1,
      () => 'lock',
    )
    expect(doc.pointerLockElement).toBe(element)
    await clientGets(page(), swap)
    expect(doc.pointerLockElement).toBeNull()
    expect(eventsOf(page(), lock, ZwpLockedPointerV1Event.Unlocked)).toHaveLength(1)
  })
})
