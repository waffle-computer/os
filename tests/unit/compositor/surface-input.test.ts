import { describe, expect, test } from 'bun:test'
import { WlPointerEvent, WlTouchEvent, WorkerInType } from '../../../src/compositor/index'
import { installPage, layer, type Page } from './page-harness'
import {
  ackConfigure,
  CLIENT,
  commit,
  destroySurface,
  draw,
  getPointer,
  getTouch,
  Id,
  makeSubsurface,
  openPopup,
  place,
  setInputRegion,
  SMALL,
  TINY,
  unmap,
  WIDE,
} from './worker-client'

const FIXED_ONE = 256
const LEFT_HELD = { buttons: 1 }
const TOUCH = { pointerType: 'touch', pointerId: 5 }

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

function describePointer(opcode: number, args: readonly number[]): readonly string[] {
  const at = (from: number) => `${args[from]! / FIXED_ONE},${args[from + 1]! / FIXED_ONE}`
  switch (opcode) {
    case WlPointerEvent.Enter:
      return [`enter ${args[1]} at ${at(2)}`]
    case WlPointerEvent.Leave:
      return [`leave ${args[1]}`]
    case WlPointerEvent.Motion:
      return [`motion to ${(args[1]! | 0) / FIXED_ONE},${(args[2]! | 0) / FIXED_ONE}`]
    case WlPointerEvent.Button:
      return [args[3] ? 'press' : 'release']
    default:
      return []
  }
}

function describeTouch(opcode: number, args: readonly number[]): readonly string[] {
  switch (opcode) {
    case WlTouchEvent.Down:
      return [`touch ${args[2]} at ${args[4]! / FIXED_ONE},${args[5]! / FIXED_ONE}`]
    case WlTouchEvent.Motion:
      return [`touch to ${(args[2]! | 0) / FIXED_ONE},${(args[3]! | 0) / FIXED_ONE}`]
    case WlTouchEvent.Up:
      return ['touch up']
    default:
      return []
  }
}

/** The input events the client gets for what the block does. */
async function clientGets(page: Page, act: () => void): Promise<readonly string[]> {
  const before = page.gate.events(CLIENT).length
  act()
  page.step()
  await page.send()
  return page.gate
    .events(CLIENT)
    .slice(before)
    .flatMap(({ objectId, opcode, args }) => {
      if (objectId === Id.Pointer) return describePointer(opcode, args)
      return objectId === Id.Touch ? describeTouch(opcode, args) : []
    })
}

describe('input of a window with subsurfaces', () => {
  const page = installPage()
  const move = (x: number, y: number, init = {}) =>
    clientGets(page(), () => page().pointer('pointermove', Id.Parent, x, y, init))

  async function showAll(): Promise<void> {
    await page().send([getPointer, getTouch], drawAll)
    await page().shows({ [Id.Parent]: ALL_LAYERS })
  }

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
      page().pointer('pointerdown', Id.Parent, 15, 15, LEFT_HELD)
      page().pointer('pointerup', Id.Parent, 15, 15)
      page().pointer('pointerdown', Id.Parent, 15, 15, TOUCH)
      page().pointer('pointerup', Id.Parent, 15, 15, TOUCH)
    }
    expect(await clientGets(page(), press)).toEqual([])
  })

  test('does not go to surfaces whose parent is hidden', async () => {
    await showAll()
    await page().send(unmap(Id.Child), commit(Id.Parent))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
    expect(await move(7, 6)).toEqual(['enter 10 at 7,6', 'motion to 7,6'])
  })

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

  test('for a surface that is gone by the time it arrives is dropped', async () => {
    await showAll()
    await page().send(destroySurface(Id.Grandchild))
    const target = { connectionGen: CLIENT, surfaceId: Id.Grandchild }
    const late = () => {
      const { session } = page().gate
      session.handleMessage({ type: WorkerInType.PointerEnter, ...target, x: 0, y: 0 })
      session.handleMessage({ type: WorkerInType.PointerLeave, ...target })
      const touch = { timeMs: 0, touchId: 1, x: 0, y: 0 }
      session.handleMessage({ type: WorkerInType.TouchDown, ...target, ...touch })
    }
    expect(await clientGets(page(), late)).toEqual([])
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
