import { beforeEach, describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  WlPointerEvent,
  WorkerInType,
  ZwpTextInputManagerV3Request,
  ZwpTextInputV3Event,
  ZwpTextInputV3Request,
  type WorkerInMessage,
} from '../../../src/compositor/index'
import { NO_MODIFIERS } from '../../../src/compositor/seat-output'
import { bindWaylandGlobal, encodeWaylandReq } from '../../wayland-helpers'
import { FakeEvent, type FakeEventInit } from '../wm/fake-dom'
import { clientGets } from './input-events'
import { installPage, layer } from './page-harness'
import { eventsOf } from './popup-client'
import {
  ackConfigure,
  commit,
  createSurface,
  destroySurface,
  destroyToplevel,
  destroyXdgSurface,
  draw,
  getKeyboard,
  getPointer,
  getTouch,
  hideWindow,
  Id,
  leave,
  makeSubsurface,
  openOther,
  openPopup,
  openWindow,
  place,
  setInputRegion,
  SMALL,
  TINY,
  unmap,
  WIDE,
} from './worker-client'
import { inputTarget } from './worker-harness'

const LEFT_HELD = { buttons: 1 }
const TOUCH = { pointerType: 'touch', pointerId: 5 }
const NOTHING: readonly Uint8Array[] = []
const keyEvent = (type: 'keydown' | 'keyup') =>
  Object.assign(new FakeEvent(type, { code: 'KeyA', key: 'a' }), {
    getModifierState: () => false,
  }) as unknown as KeyboardEvent

/** The child at (4, 2) in the window, and the grandchild at (2, 2) in the child. */
const drawAll = [
  makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
  place(Id.ChildSub, 4, 2),
  makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child),
  place(Id.GrandchildSub, 2, 2),
  ...draw(Id.Grandchild, Id.TinyBuffer),
  ...draw(Id.Child, Id.SmallBuffer),
  ...draw(Id.Parent, Id.WideBuffer),
]
const WINDOW_LAYER = layer(Id.Parent, WIDE)
const ALL_LAYERS = [WINDOW_LAYER, layer(Id.Child, SMALL, 4, 2), layer(Id.Grandchild, TINY, 6, 4)]

describe('input queued after the client got focus', () => {
  const page = installPage()
  const focus = () => {
    const { host, engine } = page().host
    host.handleWindowFocusChanged(engine.focusedId)
    page().pointer('pointerover', Id.Parent, 1, 1)
  }
  const typeAndClick = () => {
    const { host } = page().host
    host.handleKeyDown(keyEvent('keydown'))
    host.handleKeyUp(keyEvent('keyup'))
    page().pointer('pointermove', Id.Parent, 2, 3)
    page().pointer('wheel', Id.Parent, 2, 3, { deltaY: 3 })
    page().pointer('pointerdown', Id.Parent, 2, 3, LEFT_HELD)
    page().pointer('pointerup', Id.Parent, 2, 3)
  }

  beforeEach(async () => {
    await page().send(getKeyboard, getPointer, getTouch, draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
    expect(await clientGets(page(), focus)).toEqual([
      'keys enter 10',
      'modifiers 0',
      'enter 10 at 1,1',
    ])
  })

  test.each([
    { what: 'remaps the window', reopen: unmap(Id.Parent).concat(commit(Id.Parent)) },
    { what: 'replaces the role', reopen: hideWindow.concat(openWindow) },
  ])('stays behind when the client $what on the same surface', async ({ reopen }) => {
    expect(await clientGets(page(), typeAndClick, reopen)).toEqual(['leave 10'])
    await ackConfigure(page().gate, Id.ParentXdg)
    await page().send(draw(Id.Parent, Id.SmallBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, SMALL)] })
    expect(await clientGets(page(), focus)).toEqual([
      'keys leave 10',
      'keys enter 10',
      'modifiers 0',
      'enter 10 at 1,1',
    ])
    expect(await clientGets(page(), typeAndClick)).toEqual([
      'modifiers 0',
      'key 30 down',
      'key 30 up',
      'modifiers 0',
      'motion to 2,3',
      'scroll 3',
      'press',
      'release',
    ])
  })

  test('commits text only to the window that had the field', async () => {
    const manager = 40
    const field = 41
    await page().send(
      bindWaylandGlobal(11, InterfaceName.ZwpTextInputManagerV3, 1, manager),
      encodeWaylandReq(
        manager,
        InterfaceName.ZwpTextInputManagerV3,
        ZwpTextInputManagerV3Request.GetTextInput,
        [field, Id.Seat],
      ),
      encodeWaylandReq(field, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Request.Enable),
      encodeWaylandReq(field, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Request.Commit),
    )
    const compose = () => {
      document.activeElement!.dispatchEvent(new FakeEvent('compositionstart') as unknown as Event)
      const event = Object.assign(new FakeEvent('compositionend'), { data: 'à' })
      document.activeElement!.dispatchEvent(event as unknown as Event)
    }
    const commits = () => eventsOf(page(), field, ZwpTextInputV3Event.CommitString)
    await clientGets(page(), compose)
    expect(commits()).toHaveLength(1)
    await clientGets(page(), compose, hideWindow.concat(openWindow))
    expect(commits()).toHaveLength(1)
  })

  test('ends an existing touch without moving it over a reopened window', async () => {
    const touch = (type: string, x: number) => page().pointer(type, Id.Parent, x, 1, TOUCH)
    expect(await clientGets(page(), () => touch('pointerdown', 1))).toEqual(['touch 10 at 1,1'])
    const drag = () => {
      touch('pointermove', 2)
      touch('pointerup', 2)
    }
    expect(await clientGets(page(), drag, hideWindow.concat(openWindow))).toEqual([
      'touch up',
      'leave 10',
    ])
  })
})

describe('input of a window with subsurfaces', () => {
  const page = installPage()
  const move = (x: number, y: number, init = {}) =>
    clientGets(page(), () => page().pointer('pointermove', Id.Parent, x, y, init))

  async function showAll(): Promise<void> {
    await page().send([getPointer, getTouch], drawAll)
    await page().shows({ [Id.Parent]: ALL_LAYERS })
  }

  test('a scaled window maps a pointer back into its subsurfaces', async () => {
    await showAll()
    const [host] = page().host.mounts.values()
    Object.assign(host!, {
      offsetWidth: 20,
      offsetHeight: 20,
      getBoundingClientRect: () => ({ left: 5, top: 4, width: 10, height: 15 }),
    })
    expect(await move(9, 8.5)).toEqual(['enter 12 at 2,2', 'motion to 2,2'])
  })

  /** Let the client replace a role between the press and the rest of the queued input. */
  function splitAfterPress(act: () => void) {
    let later: WorkerInMessage[] = []
    const queue = () => {
      act()
      const { posted } = page().host
      expect(posted[0]?.type).toBe(WorkerInType.PointerButton)
      later = posted.splice(1)
      expect(later.at(-1)?.type).toBe(WorkerInType.PointerButton)
    }
    const finish = () => page().host.posted.push(...later)
    return { queue, finish }
  }

  describe('when the child leaves and rejoins with its grandchild', () => {
    const detach = [leave(Id.ChildSub)]
    const over = () => page().pointer('pointerover', Id.Parent, 7, 6)
    const down = () => page().pointer('pointerdown', Id.Parent, 7, 6, LEFT_HELD)
    const up = () => page().pointer('pointerup', Id.Parent, 7, 6)
    const click = () => {
      down()
      up()
    }
    const drag = () => {
      page().pointer('pointermove', Id.Parent, 8, 6, LEFT_HELD)
      page().pointer('pointerover', Id.Parent, 1, 1, LEFT_HELD)
      page().pointer('wheel', Id.Parent, 1, 1, { ...LEFT_HELD, deltaY: 3 })
    }
    const attach = [
      makeSubsurface(Id.InnerSub, Id.Child, Id.Parent),
      place(Id.InnerSub, 4, 2),
      commit(Id.Parent),
    ]
    const rejoin = async () => {
      await page().send(attach)
      await page().shows({ [Id.Parent]: ALL_LAYERS })
    }

    beforeEach(showAll)

    test('a click without a move enters again after a rejected enter', async () => {
      expect(await clientGets(page(), over, detach)).toEqual([])
      await rejoin()
      expect(await clientGets(page(), click)).toEqual(['enter 12 at 1,2', 'press', 'release'])
      expect(await clientGets(page(), click)).toEqual(['press', 'release'])
    })

    test('a click ends the old focus first if the client received the enter', async () => {
      expect(await clientGets(page(), over)).toEqual(['enter 12 at 1,2'])
      await page().send(detach)
      await rejoin()
      expect(await clientGets(page(), click)).toEqual([
        'leave 12',
        'enter 12 at 1,2',
        'press',
        'release',
      ])
    })

    test('a rejected press cannot drag, scroll or release after reattachment', async () => {
      expect(await clientGets(page(), over)).toEqual(['enter 12 at 1,2'])
      expect(await clientGets(page(), down, detach)).toEqual([])
      await rejoin()
      expect(await clientGets(page(), drag)).toEqual(['leave 12'])
      expect(await clientGets(page(), up)).toEqual(['enter 12 at 1,2'])
      expect(await clientGets(page(), click)).toEqual(['press', 'release'])
    })

    test('a rejected enter and press leave no release on the next surface', async () => {
      expect(await clientGets(page(), down, detach)).toEqual([])
      await rejoin()
      expect(await clientGets(page(), up)).toEqual(['enter 12 at 1,2'])
      expect(await clientGets(page(), click)).toEqual(['press', 'release'])
    })

    test('ends a held press with a leave when the subtree returns before button up', async () => {
      expect(await clientGets(page(), down)).toEqual(['enter 12 at 1,2', 'press'])
      await page().send(detach)
      await rejoin()
      expect(await clientGets(page(), up)).toEqual(['leave 12', 'enter 12 at 1,2'])
      expect(await clientGets(page(), click)).toEqual(['press', 'release'])
    })

    const dragAndRelease = () => {
      down()
      drag()
      up()
    }

    test.each([
      { name: 'release', act: click },
      { name: 'motion, wheel and release', act: dragAndRelease },
    ])('drops the queued $name of a press rejected during detach', async ({ act }) => {
      expect(await clientGets(page(), over)).toEqual(['enter 12 at 1,2'])
      const { queue, finish } = splitAfterPress(act)
      expect(await clientGets(page(), queue, detach)).toEqual([])
      await rejoin()
      expect(await clientGets(page(), finish)).toEqual([])
      expect(await clientGets(page(), click)).toEqual([
        'leave 12',
        'enter 12 at 1,2',
        'press',
        'release',
      ])
    })

    test('drops an entire click queued before the ancestor rejoined, including its enter', async () => {
      expect(await clientGets(page(), click, detach.concat(attach))).toEqual([])
      await page().shows({ [Id.Parent]: ALL_LAYERS })
      expect(await clientGets(page(), click)).toEqual(['enter 12 at 1,2', 'press', 'release'])
    })

    test('drops a queued press even if the old enter succeeded', async () => {
      expect(await clientGets(page(), over)).toEqual(['enter 12 at 1,2'])
      expect(await clientGets(page(), dragAndRelease, detach.concat(attach))).toEqual([])
      await page().shows({ [Id.Parent]: ALL_LAYERS })
      expect(await clientGets(page(), click)).toEqual([
        'leave 12',
        'enter 12 at 1,2',
        'press',
        'release',
      ])
    })

    const touch = () => page().pointer('pointerdown', Id.Parent, 7, 6, TOUCH)
    const finishTouch = () => {
      page().pointer('pointermove', Id.Parent, 8, 6, TOUCH)
      page().pointer('pointerup', Id.Parent, 8, 6, TOUCH)
    }

    test('ends an admitted touch without moving it on the new attachment', async () => {
      expect(await clientGets(page(), touch)).toEqual(['touch 12 at 1,2'])
      expect(await clientGets(page(), finishTouch, detach.concat(attach))).toEqual(['touch up'])
    })

    test('drops a queued touch down and lets the next touch use the same id', async () => {
      expect(await clientGets(page(), touch, detach.concat(attach))).toEqual([])
      await page().shows({ [Id.Parent]: ALL_LAYERS })
      expect(await clientGets(page(), finishTouch)).toEqual([])
      expect(await clientGets(page(), touch)).toEqual(['touch 12 at 1,2'])
      expect(await clientGets(page(), finishTouch)).toEqual(['touch to 2,2', 'touch up'])
    })

    test('a held pointer on a sibling survives the change of role', async () => {
      await page().send(
        makeSubsurface(Id.ParentSub, Id.Inner, Id.Parent),
        draw(Id.Inner, Id.TinyBuffer),
        commit(Id.Parent),
      )
      await page().shows({ [Id.Parent]: ALL_LAYERS.concat(layer(Id.Inner, TINY)) })
      const press = () => page().pointer('pointerdown', Id.Parent, 1, 1, LEFT_HELD)
      const release = () => page().pointer('pointerup', Id.Parent, 2, 1)
      expect(await clientGets(page(), press)).toEqual(['enter 26 at 1,1', 'press'])
      expect(await clientGets(page(), release, detach.concat(attach))).toEqual([
        'motion to 2,1',
        'release',
      ])
      expect(await clientGets(page(), press)).toEqual(['motion to 1,1', 'press'])
    })
  })

  test('does not enter or press a surviving child through its old window', async () => {
    await showAll()
    const press = () => {
      page().pointer('pointerdown', Id.Parent, 7, 6, LEFT_HELD)
      page().pointer('pointerdown', Id.Parent, 7, 6, TOUCH)
    }
    expect(await clientGets(page(), press, hideWindow.concat(openWindow))).toEqual([])
    await ackConfigure(page().gate, Id.ParentXdg)
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: ALL_LAYERS })
    expect(await clientGets(page(), press)).toEqual(['enter 12 at 1,2', 'press', 'touch 12 at 1,2'])
  })

  test('goes to the topmost surface, in its own coordinates', async () => {
    await showAll()
    expect(await move(1, 1)).toEqual(['enter 10 at 1,1', 'motion to 1,1'])
    expect(await move(7, 6)).toEqual(['leave 10', 'enter 12 at 1,2', 'motion to 1,2'])
    expect(await move(5, 3)).toEqual(['leave 12', 'enter 11 at 1,1', 'motion to 1,1'])
  })

  test('passes through where a surface takes none', async () => {
    await showAll()
    await page().send(
      setInputRegion(Id.Grandchild, [0, 0, 1, 1]),
      commit(Id.Grandchild),
      commit(Id.Child),
      commit(Id.Parent),
    )
    await page().shows({ [Id.Parent]: ALL_LAYERS })
    expect(await move(6, 4)).toEqual(['enter 12 at 0,0', 'motion to 0,0'])
    expect(await move(7, 6)).toEqual(['leave 12', 'enter 11 at 3,4', 'motion to 3,4'])
  })

  test('that no surface takes reaches nobody', async () => {
    await showAll()
    await page().send(setInputRegion(Id.Parent, [0, 0, 2, 2]), commit(Id.Parent))
    expect(await move(15, 15)).toEqual([])
    const press = () => {
      page().pointer('wheel', Id.Parent, 15, 15, { deltaY: 3 })
      page().pointer('pointerdown', Id.Parent, 15, 15, LEFT_HELD)
      page().pointer('pointerup', Id.Parent, 15, 15)
      page().pointer('pointerdown', Id.Parent, 15, 15, TOUCH)
      page().pointer('pointerup', Id.Parent, 15, 15, TOUCH)
    }
    expect(await clientGets(page(), press)).toEqual([])
  })

  test('of a wheel goes to the topmost surface, also before the pointer moves there', async () => {
    await showAll()
    const scroll = (x: number, y: number, init = {}) =>
      clientGets(page(), () => page().pointer('wheel', Id.Parent, x, y, { deltaY: 3, ...init }))
    expect(await scroll(7, 6)).toEqual(['enter 12 at 1,2', 'scroll 3'])
    expect(await scroll(1, 1, LEFT_HELD)).toEqual(['motion to -5,-3', 'scroll 3'])
    expect(await scroll(1, 1)).toEqual(['leave 12', 'enter 10 at 1,1', 'scroll 3'])
  })

  test('does not go to surfaces whose parent is hidden', async () => {
    await showAll()
    await page().send(unmap(Id.Child), commit(Id.Parent))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
    expect(await move(7, 6)).toEqual(['enter 10 at 7,6', 'motion to 7,6'])
  })

  test('a touch does not claim mouse buttons from a drag started outside', async () => {
    await showAll()
    const cross = () => {
      page().pointer('pointerdown', Id.Parent, 1, 1, TOUCH)
      page().pointer('pointerover', Id.Parent, 7, 6, LEFT_HELD)
      page().pointer('pointermove', Id.Parent, 7, 6, { button: 2, buttons: 3 })
      page().pointer('pointermove', Id.Parent, 7, 6, { button: 2, buttons: 1 })
      page().pointer('pointerup', Id.Parent, 1, 1, TOUCH)
    }
    const heard = await clientGets(page(), cross)
    expect(heard).toContain('touch 10 at 1,1')
    expect(heard).toContain('touch up')
    expect(eventsOf(page(), Id.Pointer, WlPointerEvent.Button)).toEqual([])
  })

  test.each(['pointermove', 'pointerup'])(
    'delivers both buttons when the first release arrives as %s',
    async (release) => {
      await showAll()
      const chord = () => {
        page().pointer('pointerdown', Id.Parent, 7, 6, LEFT_HELD)
        page().pointer('pointermove', Id.Parent, 7, 6, { button: 2, buttons: 3 })
        page().pointer('pointermove', Id.Parent, 1, 1, { buttons: 3 })
        page().pointer(release, Id.Parent, 1, 1, { button: 0, buttons: 2 })
        page().pointer('pointerup', Id.Parent, 1, 1, { button: 2 })
      }
      await clientGets(page(), chord)
      const buttons = eventsOf(page(), Id.Pointer, WlPointerEvent.Button)
      expect(buttons.map((args) => args.slice(2))).toEqual([
        [0x110, 1],
        [0x111, 1],
        [0x110, 0],
        [0x111, 0],
      ])
    },
  )

  test('stays with the pressed surface until the button is up', async () => {
    await showAll()
    await move(7, 6)
    const drag = () => {
      page().pointer('pointerdown', Id.Parent, 7, 6, LEFT_HELD)
      page().pointer('pointerover', Id.Parent, 1, 1, LEFT_HELD)
      page().pointer('pointermove', Id.Parent, 1, 1, LEFT_HELD)
      page().pointer('pointerup', Id.Parent, 1, 1)
    }
    expect(await clientGets(page(), drag)).toEqual([
      'press',
      'motion to -5,-3',
      'release',
      'leave 12',
      'enter 10 at 1,1',
    ])
  })

  describe('on a surface that moved under a still pointer', () => {
    beforeEach(async () => {
      await showAll()
      expect(await move(7, 6)).toEqual(['enter 12 at 1,2', 'motion to 1,2'])
      await page().send(place(Id.ChildSub, 3, 1), commit(Id.Parent))
      await page().shows({
        [Id.Parent]: [WINDOW_LAYER, layer(Id.Child, SMALL, 3, 1), layer(Id.Grandchild, TINY, 5, 3)],
      })
    })

    for (const [type, event] of [
      ['pointerdown', 'press'],
      ['wheel', 'scroll 3'],
    ] as const) {
      test(`first says where the pointer is now: ${event}`, async () => {
        const act = () => page().pointer(type, Id.Parent, 7, 6, { deltaY: 3 })
        const heard = await clientGets(page(), () => {
          page().pointer('pointerover', Id.Parent, 7, 6)
          act()
        })
        expect(heard).toEqual(['motion to 2,3', event])
        expect(await clientGets(page(), act)).toEqual([event])
      })
    }
  })

  test('of a touch stays with the surface it began on', async () => {
    await showAll()
    const drag = () => {
      page().pointer('pointerdown', Id.Parent, 7, 6, TOUCH)
      page().pointer('pointermove', Id.Parent, 1, 1, TOUCH)
      page().pointer('pointerup', Id.Parent, 1, 1, TOUCH)
    }
    expect(await clientGets(page(), drag)).toEqual([
      'touch 12 at 1,2',
      'touch to -5,-3',
      'touch up',
    ])
  })

  test('moves on from a destroyed surface without naming it again', async () => {
    await showAll()
    await move(7, 6)
    await page().send(destroySurface(Id.Grandchild))
    await page().shows({ [Id.Parent]: ALL_LAYERS.slice(0, 2) })
    const over = () => page().pointer('pointerover', Id.Parent, 7, 6)
    expect(await clientGets(page(), over)).toEqual(['enter 11 at 3,4'])
  })

  test('does not leave a new surface that has the id of the one it was in', async () => {
    await showAll()
    await move(7, 6)
    await page().send(destroySurface(Id.Grandchild), createSurface(Id.Grandchild))
    await page().shows({ [Id.Parent]: ALL_LAYERS.slice(0, 2) })
    expect(await move(7, 6)).toEqual(['enter 11 at 3,4', 'motion to 3,4'])
  })

  describe('from the keyboard', () => {
    const keys = (type: 'KeyboardEnter' | 'KeyboardLeave', surfaceId: number) =>
      clientGets(page(), () => {
        const target = inputTarget(page().gate.emitted, surfaceId)
        if (type === 'KeyboardEnter') {
          page().gate.session.handleMessage({
            type: WorkerInType.KeyboardEnter,
            ...target,
            keys: [],
            modifiers: NO_MODIFIERS,
            focusGen: 1,
          })
          return
        }
        page().gate.session.handleMessage({
          type: WorkerInType.KeyboardLeave,
          connectionGen: target.connectionGen,
          surfaceId: target.surfaceId,
        })
      })

    beforeEach(async () => {
      await page().send([getKeyboard])
      await showAll()
      expect(await keys('KeyboardEnter', Id.Grandchild)).toEqual(['keys enter 12', 'modifiers 0'])
    })

    test('leaves only the surface that has it', async () => {
      expect(await keys('KeyboardLeave', Id.Parent)).toEqual([])
      expect(await keys('KeyboardLeave', Id.Grandchild)).toEqual(['keys leave 12'])
      expect(await keys('KeyboardLeave', Id.Grandchild)).toEqual([])
    })

    test('does not leave a new surface that has the id of the one it was in', async () => {
      await page().send(destroySurface(Id.Grandchild), createSurface(Id.Grandchild))
      expect(await keys('KeyboardLeave', Id.Grandchild)).toEqual([])
    })
  })

  describe('for a surface that is gone by the time it arrives', () => {
    const ends = [
      { how: 'is destroyed', requests: [destroySurface(Id.Grandchild)] },
      {
        how: 'has given its id to a new one',
        requests: [destroySurface(Id.Grandchild), createSurface(Id.Grandchild)],
      },
    ]

    test.each(ends)('is dropped when that $how', async ({ requests }) => {
      await showAll()
      await page().send([getKeyboard])
      const use = () => {
        page().pointer('pointermove', Id.Parent, 7, 6)
        page().pointer('pointerdown', Id.Parent, 7, 6, LEFT_HELD)
        page().pointer('pointermove', Id.Parent, 8, 6, LEFT_HELD)
        page().pointer('wheel', Id.Parent, 8, 6, { deltaY: 3, ...LEFT_HELD })
        page().pointer('pointerup', Id.Parent, 8, 6, LEFT_HELD)
        page().pointer('pointerdown', Id.Parent, 7, 6, TOUCH)
        page().pointer('pointermove', Id.Parent, 8, 6, TOUCH)
        page().pointer('pointerup', Id.Parent, 8, 6, TOUCH)
      }
      expect(await clientGets(page(), use, requests)).toEqual([])
    })

    test.each(ends)('ends no other touch when that $how', async ({ requests }) => {
      await showAll()
      const other = { ...TOUCH, pointerId: 6 }
      const gets = (type: string, x: number, y: number, init: FakeEventInit, meanwhile = NOTHING) =>
        clientGets(page(), () => page().pointer(type, Id.Parent, x, y, init), meanwhile)
      expect(await gets('pointerdown', 5, 3, TOUCH)).toEqual(['touch 11 at 1,1'])
      expect(await gets('pointerdown', 7, 6, other, requests)).toEqual([])
      expect(await gets('pointercancel', 7, 6, other)).toEqual([])
      expect(await gets('pointermove', 6, 3, TOUCH)).toEqual(['touch to 2,1'])
      expect(await gets('pointerup', 6, 3, TOUCH)).toEqual(['touch up'])
    })

    test('is dropped when it comes from the keyboard', async () => {
      await showAll()
      await page().send([getKeyboard])
      const [windowId] = page().host.mounts.keys()
      const press = () => {
        const { host } = page().host
        host.handleWindowFocusChanged(windowId!)
        host.handleKeyDown(keyEvent('keydown'))
        host.handleKeyUp(keyEvent('keyup'))
      }
      const again = [destroyToplevel(Id.ParentRole), destroyXdgSurface(Id.ParentXdg)].concat(
        destroySurface(Id.Parent),
        createSurface(Id.Parent),
      )
      expect(await clientGets(page(), press, again)).toEqual([])
    })
  })

  test('of a touch that nobody took ends no other touch', async () => {
    await showAll()
    await page().send(setInputRegion(Id.Parent, [0, 0, 2, 2]), commit(Id.Parent))
    const other = { ...TOUCH, pointerId: 6 }
    const gets = (type: string, x: number, y: number, init: FakeEventInit) =>
      clientGets(page(), () => page().pointer(type, Id.Parent, x, y, init))
    expect(await gets('pointerdown', 7, 6, TOUCH)).toEqual(['touch 12 at 1,2'])
    expect(await gets('pointerdown', 15, 15, other)).toEqual([])
    expect(await gets('pointercancel', 15, 15, other)).toEqual([])
    expect(await gets('pointermove', 8, 6, TOUCH)).toEqual(['touch to 2,2'])
    expect(await gets('pointercancel', 8, 6, TOUCH)).toEqual(['touches cancelled'])
    expect(await gets('pointerup', 8, 6, TOUCH)).toEqual([])
  })
})

/** What takes the grandchild off the window it is in while its `wl_surface` lives on. */
const LOSSES = [
  { what: 'is a subsurface no more', requests: [leave(Id.GrandchildSub)], other: [] },
  {
    what: 'is unmapped',
    requests: [unmap(Id.Grandchild), commit(Id.Child), commit(Id.Parent)].flat(),
    other: [],
  },
  {
    what: 'moves to another window',
    requests: [
      leave(Id.GrandchildSub),
      makeSubsurface(Id.InnerSub, Id.Grandchild, Id.Other),
      place(Id.InnerSub, 9, 9),
      commit(Id.Other),
    ],
    other: [layer(Id.Grandchild, TINY, 9, 9)],
  },
]

describe('input held on a surface that goes away', () => {
  const page = installPage()
  const gets = (type: string, x: number, y: number, init = {}) =>
    clientGets(page(), () => page().pointer(type, Id.Parent, x, y, init))

  async function showBothWindows(): Promise<void> {
    await page().send([getPointer, getTouch], drawAll, openOther)
    await ackConfigure(page().gate, Id.OtherXdg)
    await page().send(draw(Id.Other, Id.WideBuffer))
    await page().shows({ [Id.Parent]: ALL_LAYERS, [Id.Other]: [layer(Id.Other, WIDE)] })
  }

  for (const { what, requests, other } of LOSSES) {
    const after = {
      [Id.Parent]: ALL_LAYERS.slice(0, 2),
      [Id.Other]: [layer(Id.Other, WIDE)].concat(other),
    }

    async function loseIt(): Promise<void> {
      await page().send(requests)
      await page().shows(after)
    }

    test(`leaves one that ${what}, and enters no other before the button is up`, async () => {
      await showBothWindows()
      await gets('pointermove', 7, 6)
      expect(await gets('pointerdown', 7, 6, LEFT_HELD)).toEqual(['press'])
      await loseIt()
      expect(await gets('pointermove', 5, 5, LEFT_HELD)).toEqual(['leave 12'])
      expect(await gets('pointerover', 1, 1, LEFT_HELD)).toEqual([])
      expect(await gets('wheel', 1, 1, { deltaY: 3, ...LEFT_HELD })).toEqual([])
      expect(await gets('pointerup', 1, 1)).toEqual(['enter 10 at 1,1'])
      expect(await gets('pointerdown', 1, 1, LEFT_HELD)).toEqual(['press'])
    })

    test(`releases no button on one that ${what}`, async () => {
      await showBothWindows()
      await gets('pointermove', 7, 6)
      await gets('pointerdown', 7, 6, LEFT_HELD)
      await loseIt()
      expect(await gets('pointerup', 1, 1)).toEqual(['leave 12', 'enter 10 at 1,1'])
    })

    test(`moves no touch on one that ${what}, but ends it`, async () => {
      await showBothWindows()
      expect(await gets('pointerdown', 7, 6, TOUCH)).toEqual(['touch 12 at 1,2'])
      await loseIt()
      expect(await gets('pointermove', 5, 5, TOUCH)).toEqual([])
      expect(await gets('pointerup', 5, 5, TOUCH)).toEqual(['touch up'])
    })
  }

  test('is free again when the button went up outside the window', async () => {
    await showBothWindows()
    await gets('pointermove', 7, 6)
    await gets('pointerdown', 7, 6, LEFT_HELD)
    await page().send(leave(Id.GrandchildSub))
    expect(await gets('pointermove', 7, 6, LEFT_HELD)).toEqual(['leave 12'])
    expect(await gets('pointerleave', 20, 20, LEFT_HELD)).toEqual([])
    expect(await gets('pointermove', 1, 1)).toEqual(['enter 10 at 1,1', 'motion to 1,1'])
  })
})

describe('input of a popup with subsurfaces', () => {
  const page = installPage()

  test('goes to the topmost surface of the popup', async () => {
    await page().send([getPointer], draw(Id.Parent, Id.WideBuffer), openPopup)
    await ackConfigure(page().gate, Id.ChildXdg)
    await page().send(
      makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child),
      place(Id.GrandchildSub, 2, 2),
      draw(Id.Grandchild, Id.TinyBuffer),
      draw(Id.Child, Id.WideBuffer),
    )
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER],
      [Id.Child]: [layer(Id.Child, WIDE), layer(Id.Grandchild, TINY, 2, 2)],
    })
    const move = () => page().pointer('pointermove', Id.Child, 3, 4)
    expect(await clientGets(page(), move)).toEqual(['enter 12 at 1,2', 'motion to 1,2'])
  })
})
