import type { ModifierMasks } from '../wm'
import type { OutputConfig } from './ports'
import {
  WlDataDeviceManagerDndAction,
  WlDataSourceError,
  WlOutputMode,
  WlOutputSubpixel,
  WlOutputTransform,
  WlSeatCapability,
} from './protocol/enums'
import { ProtocolError } from './wire'

export interface BoundOutput {
  readonly id: number
  readonly version: number
}

export interface BoundSeat {
  readonly id: number
  readonly version: number
  readonly pointers: Set<number>
  readonly keyboards: Set<number>
  readonly touches: Set<number>
}

export interface DataSourceState {
  readonly id: number
  readonly version: number
  destroyed: boolean
  readonly mimeTypes: string[]
  dndActions: number
  actionsSet: boolean
}

export interface DataOfferState {
  readonly id: number
  readonly version: number
  readonly source: DataSourceState | null
  readonly sourceConnectionGen: number | null
  readonly hostOwned: boolean
  readonly mimeTypes: readonly string[]
  destroyed: boolean
  acceptedMime: string | null
  finished: boolean
}

export interface DataDeviceState {
  readonly id: number
  readonly version: number
  readonly seatId: number
  destroyed: boolean
  activeSelectionOfferId: number | null
}

export const NO_MODIFIERS: ModifierMasks = { depressed: 0, latched: 0, locked: 0, group: 0 }

export interface InputFocusState {
  pointerSurfaceId: number | null
  pointerEnterSerial: number | null
  readonly buttons: Set<number>
  keyboardSurfaceId: number | null
  keyboardEnterSerial: number | null
  /** The keys that the client was told are down. */
  readonly keys: Set<number>
  /** The modifiers and layout group that go with them. */
  modifiers: ModifierMasks
  /** The touches that clients were told of and that have not ended. */
  readonly touchIds: Set<number>
  /** The page's number of the newest primary press that the client was told of. */
  lastPressId: number | undefined
  /** The press that a move or resize with each serial would take. The page knows if it is over. */
  readonly validInputSerials: Map<number, number | undefined>
}

export function createInputFocusState(): InputFocusState {
  return {
    pointerSurfaceId: null,
    pointerEnterSerial: null,
    buttons: new Set(),
    keyboardSurfaceId: null,
    keyboardEnterSerial: null,
    keys: new Set(),
    modifiers: NO_MODIFIERS,
    touchIds: new Set(),
    lastPressId: undefined,
    validInputSerials: new Map(),
  }
}

/** Toolkits ask for a move with their newest serial, so a key's stands for the press before it. */
export function recordInputSerial(
  focus: InputFocusState,
  serial: number,
  pressId = focus.lastPressId,
): void {
  focus.lastPressId = pressId
  focus.validInputSerials.set(serial, pressId)
  if (focus.validInputSerials.size > 64) {
    const oldest = focus.validInputSerials.keys().next().value
    if (oldest !== undefined) focus.validInputSerials.delete(oldest)
  }
}

export function hasValidInputSerial(focus: InputFocusState, serial: number): boolean {
  return focus.validInputSerials.has(serial)
}

export const DEFAULT_SEAT_CAPABILITIES =
  WlSeatCapability.Pointer | WlSeatCapability.Keyboard | WlSeatCapability.Touch

export const OUTPUT_DEFAULTS = {
  PhysicalWidthMm: 340,
  PhysicalHeightMm: 190,
  Subpixel: WlOutputSubpixel.Unknown,
  Make: 'Waffle',
  Model: 'Browser Display',
  Transform: WlOutputTransform.Normal,
  ModeFlags: WlOutputMode.Current | WlOutputMode.Preferred,
} as const

export function setDataSourceActions(source: DataSourceState, dndActions: number): void {
  if (source.actionsSet) {
    throw new ProtocolError(
      source.id,
      WlDataSourceError.InvalidActionMask,
      'wl_data_source.set_actions already called',
    )
  }
  const validMask =
    WlDataDeviceManagerDndAction.Copy |
    WlDataDeviceManagerDndAction.Move |
    WlDataDeviceManagerDndAction.Ask
  if ((dndActions & ~validMask) !== 0) {
    throw new ProtocolError(
      source.id,
      WlDataSourceError.InvalidActionMask,
      `invalid dnd action mask ${dndActions}`,
    )
  }
  source.actionsSet = true
  source.dndActions = dndActions
}

export const FRACTIONAL_SCALE_DENOMINATOR = 120
const MIN_OUTPUT_SCALE = 1

export function encodeIntegerOutputScale(scale: number): number {
  return Math.max(MIN_OUTPUT_SCALE, Math.ceil(scale))
}

export function encodeFractionalScale(scale: number): number {
  return Math.max(FRACTIONAL_SCALE_DENOMINATOR, Math.round(scale * FRACTIONAL_SCALE_DENOMINATOR))
}

export function formatOutputModeArgs(
  config: OutputConfig,
): readonly [number, number, number, number] {
  return [OUTPUT_DEFAULTS.ModeFlags, config.width, config.height, config.refreshMilliHz]
}
