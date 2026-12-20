import type { WindowView } from '../engine/frame'
import type { WmPartView } from './decoration'

export const PickerMotion = {
  System: 'system',
  Instant: 'instant',
} as const

export type PickerMotionValue = (typeof PickerMotion)[keyof typeof PickerMotion]

/** The deck positions and names the button. Only its non-interactive contents belong to the part. */
export interface PickerTarget {
  readonly button: HTMLButtonElement
  readonly signal: AbortSignal
}

/** The title and icon stay above the live window while the button follows its hit box. */
export interface PickerCardSlots extends PickerTarget {
  readonly icon: HTMLElement
  readonly name: HTMLElement
}

export interface PickerActions {
  newTerminal(): void
}

/** Capabilities supplied by the current presentation. */
export interface PickerAvailability {
  readonly newTerminal: boolean
}

export interface PickerAction {
  /** A pure predicate. An independent action stays enabled when omitted. */
  available?(capabilities: PickerAvailability): boolean
  readonly label: string
  mount(target: PickerTarget): WmPartView<string>
  /** Invoked for an accepted activation, before the overview is dismissed. */
  activate(actions: PickerActions): void
}

export interface PickerParts {
  card(slots: PickerCardSlots): WmPartView<WindowView>
  readonly action: PickerAction
  /** The open strip's gap, if it fits the current look and screen. */
  readonly gapPx?: number
  /** The system preference for reduced motion always takes priority. */
  readonly motion?: PickerMotionValue
}
