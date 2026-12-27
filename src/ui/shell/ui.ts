import { modeEditor } from './controls'
import type { ModeParts, ShellAvailability } from './parts'
import type { MirrorSet, Session } from '../../session/session'
import type { ShellReadiness } from '../../session/shell-startup'
import type { CardLookValue, LayerEntry } from '../../wm'
import type { ConfirmBar } from '../confirm-bar'
import type { ShellParts, TerminalAppearance } from '../host'
import type { Terminals } from '../terminals'
import type { WaylandTransfers } from '../wayland-transfer'
import type { ShellWm } from './wm'

type SessionPowerMode = Parameters<Session['requestPowerAction']>[0]

/** Power requests the shell sends to the guest's PID 1. */
export const PowerMode = {
  PowerOff: 'poweroff',
  Reboot: 'reboot',
} as const satisfies Record<string, SessionPowerMode>

export type PowerModeValue = (typeof PowerMode)[keyof typeof PowerMode]

/** PageHost presents the output once, then lends the mounted stage to these controls. */
export interface DesktopPresentation {
  readonly titleBarHeightPx: number
  parts(wm: ShellWm, main: HTMLElement): Partial<ShellParts>
  mount(ctx: ShellUiContext): ShellUi
}

/** What a shell mode gets from the shared wiring in `page-host.ts`. */
export interface ShellUiContext {
  readonly parts: ModeParts
  readonly readiness?: ShellReadiness
  readonly following?: { readonly mirrors: MirrorSet | undefined }
  readonly status?: string
  readonly pendingClipboard?: boolean
  onCardLookChange?(look: CardLookValue): void
  active(): boolean
  fail(error: unknown): void
  readonly main: HTMLElement
  readonly stage: HTMLElement
  /** Holds what the system writes. Desktop mode hides it while terminals are on stage. */
  readonly console: HTMLElement
  /** The row of touch keys under the stage. */
  readonly touchKeys: HTMLElement
  readonly wm: ShellWm
  readonly terminals: Terminals
  readonly waylandTransfers: Pick<WaylandTransfers, 'choice'>
  readonly bar: ConfirmBar
  readonly signal: AbortSignal
  /** The current local boot only. Detached presenters and followers have no workspace. */
  session(): Session | undefined
  setTerminalAppearance(appearance?: TerminalAppearance): void
  restoreFocus(): void
  /** Opens a terminal window on the live boot; its id, or `null` when none opened. */
  newTerminal(output?: string): Promise<string | null>
  confirmClipboard(): void
  discardClipboard(): void
  /** With `confirm`, asks first when GUI clients would be closed. */
  power(mode: PowerModeValue, confirm: boolean): void
}

/** The parts of the shell that differ between Console mode and Desktop mode. */
export interface ShellUi {
  /** Route app windows through their presenter. The host owns terminal and Wayland clients. */
  closeRequested?(id: string): void
  focusChanged?(id: string | null, takeFocus: boolean): void
  /** A new boot is live, and its first terminal's shell is `Starting`. */
  booted(admit: () => void): void
  /** Reconcile presentation without requesting a boot or a local terminal. */
  following(mirrors: MirrorSet | undefined): void
  /** The shell in view changed its startup state. Local typing is accepted while it starts. */
  shellChanged(readiness: ShellReadiness): void
  /** No shell is live: booting, stopping or recovering. */
  stopped(): void
  /** The session status changed. */
  status(text: string): void
  /** The window manager asked for a new terminal (its chord or the phone overview). */
  newTerminal(output?: string): void
  /** The overview chord: opens or closes the phone overview; `false` leaves the key alone. */
  toggleOverview(): boolean
  /** A layer this mode owns closed; `false` when it is not one of its own. */
  layerDismissed(layer: LayerEntry): boolean
  /** No window has focus any more. */
  focusCleared(takeFocus: boolean): void
  /** Whether what the system writes is what the user is looking at. */
  consoleInFront(): boolean
  setPendingClipboard(pending: boolean): void
}

export const LOCAL_BOOT: ShellAvailability = { live: true, following: false }
export const STOPPED: ShellAvailability = { ...LOCAL_BOOT, live: false }

export function sharedTerminals(mirrors: MirrorSet | undefined): ShellAvailability {
  return { live: Boolean(mirrors), following: true }
}

export function initialAvailability(ctx: ShellUiContext): ShellAvailability {
  if (ctx.following) return sharedTerminals(ctx.following.mirrors)
  return ctx.readiness === undefined ? STOPPED : LOCAL_BOOT
}

export function localBoot(state: ShellAvailability): boolean {
  return state.live && !state.following
}

/** Only the layer opened by this binding may be dismissed by its deferred cleanup. */
export function bindModeLayer(wm: ShellWm, template: LayerEntry, signal: AbortSignal): LayerEntry {
  signal.throwIfAborted()
  const layer = { ...template }
  const close = () => {
    if (wm.engine.layers.includes(layer)) wm.closeLayer(layer.id)
  }
  signal.addEventListener('abort', () => wm.engine.afterRun(close), { once: true })
  return layer
}

/** Automatic focus handoffs leave host editors and controls outside the shell alone. */
export function mayTakeFocus(
  { main, console }: Pick<ShellUiContext, 'main' | 'console'>,
  doc = main.ownerDocument,
): boolean {
  if (modeEditor(doc)) return false
  // Only the opener shares its document with controls outside the desktop.
  if (doc !== main.ownerDocument) return true
  const { activeElement, body } = doc
  return (
    !activeElement ||
    activeElement === body ||
    main.contains(activeElement) ||
    console.contains(activeElement)
  )
}
