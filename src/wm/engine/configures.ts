import {
  NO_CONFIGURE,
  WindowKind,
  WindowStateFlag,
  type ConfigureSerial,
  type WindowStateFlagValue,
} from '../contract'
import type { Size } from './geometry'
import { contentSize } from './layout-fill'
import type { Placement, WmWindow } from './model'

/** What a window's client is asked to be. It travels whole, so no step on the way can lose a part. */
export interface WindowConfigure {
  readonly id: string
  readonly size: Size
  readonly states: readonly WindowStateFlagValue[]
  /** A reply to a client state request: sent even when it repeats the last configure. */
  readonly force: boolean
  /** Grows with every configure; the client's commits report back which one they answer. */
  readonly serial: ConfigureSerial
}

/** What the client has to go by: the last configure, or the size it chose itself since. */
interface LastConfigure {
  readonly width: number
  readonly height: number
  readonly statesKey: string
  readonly serial: ConfigureSerial
}

/** What a configure says about its window besides the size. */
export interface ConfigureContext {
  readonly focused: boolean
  readonly resizing: boolean
  readonly titleBarHeightPx: number
}

function statesFor(
  win: WmWindow,
  base: readonly WindowStateFlagValue[],
  { focused, resizing }: ConfigureContext,
): WindowStateFlagValue[] {
  const states = base.slice()
  if (focused) states.push(WindowStateFlag.Activated)
  if (win.requested.maximized && !states.includes(WindowStateFlag.Maximized)) {
    states.push(WindowStateFlag.Maximized)
  }
  if (win.requested.fullscreen && !states.includes(WindowStateFlag.Fullscreen)) {
    states.push(WindowStateFlag.Fullscreen)
  }
  if (resizing) states.push(WindowStateFlag.Resizing)
  return states
}

/** What every client was asked to be last, so that each is asked only for what is new. */
export class Configures {
  readonly #last = new Map<string, LastConfigure>()
  #serial = NO_CONFIGURE

  fork(): Configures {
    const staged = new Configures()
    staged.#serial = this.#serial
    for (const [id, last] of this.#last) staged.#last.set(id, last)
    return staged
  }

  /** The configure that `win` needs to fill `placement`, or `null` when its client has it. */
  next(win: WmWindow, placement: Placement, context: ConfigureContext): WindowConfigure | null {
    if (win.kind !== WindowKind.Wayland) return null
    const states = statesFor(win, placement.baseStates, context)
    const size = contentSize(placement.requestedFrame ?? placement.rect, context.titleBarHeightPx)
    const width = Math.max(0, Math.round(size.width))
    const height = Math.max(0, Math.round(size.height))
    const statesKey = states.toSorted((a, b) => a - b).join(',')
    const prev = this.#last.get(win.id)
    const force = win.pendingStateReply
    const same =
      prev !== undefined &&
      prev.width === width &&
      prev.height === height &&
      prev.statesKey === statesKey
    if (same && !force) return null
    const serial = ++this.#serial as ConfigureSerial
    this.#last.set(win.id, { width, height, statesKey, serial })
    return { id: win.id, size: { width, height }, states, force, serial }
  }

  /** Whether a commit that answers `serial` answers the last configure of window `id`. */
  answered(id: string, serial: ConfigureSerial): boolean {
    const last = this.#last.get(id)
    return last !== undefined && serial >= last.serial
  }

  /** The client of window `id` chose `size` itself, so it is not asked for it. */
  chose(id: string, { width, height }: Size): void {
    const last = this.#last.get(id)
    if (last) this.#last.set(id, { ...last, width, height })
  }

  forget(id: string): void {
    this.#last.delete(id)
  }
}
