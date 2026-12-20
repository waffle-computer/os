import type { DisplayHost } from '../../session/wayland'
import {
  DEFAULT_WINDOW_STATE,
  sameSize,
  WindowKind,
  WmCommandKind,
  type AddWindowCommand,
  type ConfigureSerial,
  type Size,
  type WindowStateSet,
} from '../../wm'
import { placeRoot, type CompositorWmPort } from '../mounted-surface'
import type { ToplevelStateSnapshot } from '../ports'
import type { InputHit, SurfaceInput } from '../surface-input'
import type { SurfaceCommitPayload } from '../worker-protocol'
import { FLEX_NO_SHRINK, keyOf, toplevelTitle, toShmFrame, waylandRestoreKey } from './host-helpers'
import type { Crossing, MoveRefusalValue, Registration, SurfaceDestination } from './relocate'
import { Stationary } from './stationary'
import type { FittedRoot, SurfaceTrees } from './surface-tree'

const PROBE_POINTS: readonly (readonly [number, number])[] = [
  [11, 40],
  [13, 42],
  [39, 40],
  [30, 10],
]

export interface CrossingWindow {
  readonly windowId: string
  surfaceHost: HTMLElement
  committed: Size
  mapped: boolean
}

export interface ColdWindowTarget extends CrossingWindow {
  readonly snapshot: ToplevelStateSnapshot
  requested: WindowStateSet
  stateReply: boolean
  restoreKey: string | null
}

export interface HostCrossingPorts<W extends CrossingWindow> {
  readonly windowsBySurface: ReadonlyMap<string, W>
  readonly inputs: Map<HTMLElement, SurfaceInput>
  focusedWindow(): W | null
  focusedWindowId(): string | null
  eligible(): boolean
  output(secondary: boolean): SurfaceDestination | undefined
  registered(windowId: string, host: HTMLElement): string | undefined
  reserveMove(
    windowId: string,
    source: HTMLElement,
    output: string,
    target: HTMLElement,
    refuse?: MoveRefusalValue,
  ): Registration | null
  hitTest(key: string, x: number, y: number): InputHit | null
  rebindInput(win: W, key: string): void
}

export interface ColdWindowPorts<W extends ColdWindowTarget> {
  readonly windowsBySurface: ReadonlyMap<string, W>
  readonly windows: ReadonlyMap<string, W>
  parentWindowId(snapshot: ToplevelStateSnapshot): string | null
  mappedRestoreKeys(): ReadonlySet<string>
  reserveCold(command: AddWindowCommand, host: HTMLElement): Registration | null
}

/** Verifies the host's crop, offsets, size and flex shrink match the fitted root. */
export function samePlacement(
  host: HTMLElement,
  { surface, window: area }: FittedRoot<HTMLElement>,
  clip: string,
): boolean {
  const right = surface.width - area.x - area.width
  const bottom = surface.height - area.y - area.height
  const cropped = area.x !== 0 || area.y !== 0 || right !== 0 || bottom !== 0
  return (
    host.style.flexShrink === FLEX_NO_SHRINK &&
    host.style.clipPath === clip &&
    Boolean(clip) === cropped &&
    host.style.left === `${-area.x}px` &&
    host.style.top === `${-area.y}px` &&
    host.style.width === `${surface.width}px` &&
    host.style.height === `${surface.height}px`
  )
}

export function prepareColdHost(fitted: FittedRoot<HTMLElement>): string {
  placeRoot(fitted)
  fitted.value.style.flexShrink = FLEX_NO_SHRINK
  return fitted.value.style.clipPath
}

export function buildWindowCommand(
  win: ColdWindowTarget,
  parentId: string | null,
  restoreKey: string | null,
  committed: Size,
  focus: boolean,
  output?: string,
): AddWindowCommand {
  const snap = win.snapshot
  return {
    kind: WmCommandKind.AddWindow,
    id: win.windowId,
    windowKind: WindowKind.Wayland,
    ...(output === undefined ? {} : { output }),
    restoreKey,
    parentId,
    title: toplevelTitle(snap),
    appId: snap.appId,
    contentConstraints: snap,
    committed,
    requested: win.requested,
    stateReply: win.stateReply,
    focus,
  }
}

export function reserveColdWindow<W extends ColdWindowTarget>(
  ports: ColdWindowPorts<W>,
  fitted: FittedRoot<HTMLElement>,
): Registration | null {
  const { value: host, window: area } = fitted
  const win = ports.windowsBySurface.get(fitted.key)
  if (!win || win.mapped || host !== win.surfaceHost) return null
  const restoreKey = waylandRestoreKey(win.snapshot.appId, ports.mappedRestoreKeys())
  const clip = prepareColdHost(fitted)
  const focus = !Array.from(ports.windows.values()).some((open) => open.mapped)
  const command = buildWindowCommand(
    win,
    ports.parentWindowId(win.snapshot),
    restoreKey,
    area,
    focus,
  )
  const reservation = ports.reserveCold(command, host)
  if (!reservation) return null
  return {
    current: () =>
      reservation.current() &&
      ports.windowsBySurface.get(fitted.key) === win &&
      samePlacement(host, fitted, clip),
    discard: () => reservation.discard(),
    commit: () => {
      win.mapped = true
      win.restoreKey = restoreKey
      win.committed = area
      win.requested = DEFAULT_WINDOW_STATE
      win.stateReply = false
      return reservation.commit()
    },
  }
}

function reserveWindowMove<W extends CrossingWindow>(
  ports: HostCrossingPorts<W>,
  fitted: FittedRoot<HTMLElement>,
  source: HTMLElement,
  output: string,
  refuse?: MoveRefusalValue,
): Registration | null {
  const { key, value: target, window: area } = fitted
  const win = ports.windowsBySurface.get(key)
  const input = ports.inputs.get(source)
  if (
    !win ||
    !input ||
    win === ports.focusedWindow() ||
    source !== win.surfaceHost ||
    !sameSize(win.committed, area) ||
    !ports.eligible()
  )
    return null
  const clip = source.style.clipPath
  let committed = false
  const matches = () =>
    ports.windowsBySurface.get(key) === win &&
    win.surfaceHost === (committed ? target : source) &&
    samePlacement(target, fitted, clip)
  if (!samePlacement(source, fitted, clip) || !matches()) return null
  const plan = ports.reserveMove(win.windowId, source, output, target, refuse)
  if (!plan) return null
  const commit = () => {
    if (!matches()) return false
    committed = true
    input.retire()
    ports.inputs.delete(source)
    win.surfaceHost = target
    ports.rebindInput(win, key)
    return plan.commit()
  }
  return {
    current: () => plan.current() && matches(),
    discard: () => plan.discard(),
    commit,
  }
}

export function createHostCrossing<W extends CrossingWindow>(
  ports: HostCrossingPorts<W>,
): Crossing {
  const registered = (key: string, host: HTMLElement): string | undefined => {
    const win = ports.windowsBySurface.get(key)
    if (win?.surfaceHost !== host || !win.mapped) return undefined
    return ports.registered(win.windowId, host)
  }

  const probe = () => {
    const main = ports.output(false)?.id
    const secondary = ports.output(true)?.id ?? null
    const focused = ports.focusedWindowId()
    const currentFocus = ports.focusedWindow()
    const item = Array.from(ports.windowsBySurface.entries()).find(
      ([, win]) => win.mapped && win !== currentFocus,
    )
    if (!item) return { main, secondary, focused, marker: null }
    const [key, win] = item
    const output = registered(key, win.surfaceHost)
    const hits = PROBE_POINTS.map(([x, y]) => {
      const hit = ports.hitTest(key, x, y)
      return hit && { surfaceId: hit.surfaceId, x: hit.x, y: hit.y }
    })
    return {
      main,
      secondary,
      focused,
      marker: { id: win.windowId, output, registered: Boolean(output), hits },
    }
  }

  return {
    output: (secondary) => ports.output(secondary),
    registered,
    reserve: (fitted, source, output, refuse) =>
      reserveWindowMove(ports, fitted, source, output, refuse),
    eligible: () => ports.eligible(),
    snapshot: probe,
  }
}

export interface StationaryHostBridge<W extends ColdWindowTarget> {
  readonly trees: SurfaceTrees<HTMLElement>
  readonly wm: CompositorWmPort
  readonly windows: ReadonlyMap<string, W>
  readonly windowsBySurface: ReadonlyMap<string, W>
  readonly inputs: Map<HTMLElement, SurfaceInput>
  isDisposed(): boolean
  focusedWindow(): W | null
  focusedWindowId(): string | null
  canCross(): boolean
  hitTest(key: string, x: number, y: number): InputHit | null
  rebindInput(win: W, key: string): void
  parentWindowId(snapshot: ToplevelStateSnapshot): string | null
  mappedRestoreKeys(): ReadonlySet<string>
  ensureDisplay(): Promise<DisplayHost>
  commitSize(win: W, size: Size, answers: ConfigureSerial): void
  flushFrameTickNow(): void
  refresh(payload: SurfaceCommitPayload): void
  stop(error: unknown): void
  reportError(error: unknown): void
}

/** Wires the stationary SHM output owner to `CompositorHost` and the WM crossing port. */
export function createStationaryHost<W extends ColdWindowTarget>(
  bridge: StationaryHostBridge<W>,
): Stationary {
  const coldPorts: ColdWindowPorts<W> = {
    windowsBySurface: bridge.windowsBySurface,
    windows: bridge.windows,
    parentWindowId: (snapshot) => bridge.parentWindowId(snapshot),
    mappedRestoreKeys: () => bridge.mappedRestoreKeys(),
    reserveCold: (command, host) => bridge.wm.reserveCold?.(command, host) ?? null,
  }
  return new Stationary({
    trees: bridge.trees,
    crossing: createHostCrossing({
      windowsBySurface: bridge.windowsBySurface,
      inputs: bridge.inputs,
      focusedWindow: () => bridge.focusedWindow(),
      focusedWindowId: () => bridge.focusedWindowId(),
      eligible: () => bridge.canCross(),
      output: (secondary) => bridge.wm.output?.(secondary),
      registered: (windowId, host) => bridge.wm.registered?.(windowId, host),
      reserveMove: (windowId, source, output, target, refuse) =>
        bridge.wm.reserveMove?.(windowId, source, output, target, refuse) ?? null,
      hitTest: (key, x, y) => bridge.hitTest(key, x, y),
      rebindInput: (win, key) => bridge.rebindInput(win, key),
    }),
    presentation: () => bridge.wm.presentationSignal?.(),
    stop: (error) => bridge.stop(error),
    display: () => bridge.ensureDisplay(),
    frame: toShmFrame,
    mount: (key) => bridge.windowsBySurface.get(key)?.surfaceHost,
    register: (fit) => reserveColdWindow(coldPorts, fit),
    applied: (updates, fit) => {
      const win = bridge.windowsBySurface.get(fit.key)
      const answer = updates.find((p) => keyOf(p) === fit.key)
      if (win && answer) bridge.commitSize(win, fit.window, answer.answers)
    },
    coldFramePresented: () => bridge.flushFrameTickNow(),
    cancelled: (updates) => {
      if (bridge.isDisposed()) return
      for (const p of updates) bridge.refresh(p)
    },
    failed: (updates, error) => {
      if (bridge.isDisposed()) return
      for (const p of updates) bridge.refresh(p)
      bridge.reportError(error)
    },
  })
}
