import { WlKeyboardEvent, WlPointerEvent, WlTouchEvent } from '../../../src/compositor/index'
import type { Page } from './page-harness'
import { CLIENT, Id } from './worker-client'

const FIXED_ONE = 256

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
    case WlPointerEvent.Axis:
      return [`scroll ${args[2]! / FIXED_ONE}`]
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

function describeKeyboard(opcode: number, args: readonly number[]): readonly string[] {
  switch (opcode) {
    case WlKeyboardEvent.Enter:
      return [`keys enter ${args[1]}`]
    case WlKeyboardEvent.Leave:
      return [`keys leave ${args[1]}`]
    default:
      return []
  }
}

/**
 * The input events the client gets for what the block does. A `leave` of a window that closed just
 * before may still be on its way, so that arrives first.
 */
export async function clientGets(page: Page, act: () => void): Promise<readonly string[]> {
  page.step()
  await page.send()
  const before = page.gate.events(CLIENT).length
  act()
  page.step()
  await page.send()
  return page.gate
    .events(CLIENT)
    .slice(before)
    .flatMap(({ objectId, opcode, args }) => {
      if (objectId === Id.Pointer) return describePointer(opcode, args)
      if (objectId === Id.Keyboard) return describeKeyboard(opcode, args)
      return objectId === Id.Touch ? describeTouch(opcode, args) : []
    })
}
