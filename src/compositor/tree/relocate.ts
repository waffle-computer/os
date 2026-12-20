import type { SoftwareOutput } from '../../session/wayland'
import type { MoveRefusalValue } from '../../wm'
import { placeRoot, WAYLAND_CANVAS_CLASS } from '../mounted-surface'
import { FLEX_NO_SHRINK } from './host-helpers'
import type { FittedRoot, SurfaceTrees } from './surface-tree'

const VISIBLE: DocumentVisibilityState = 'visible'

export type { MoveRefusalValue }
export interface Registration {
  current(): boolean
  commit(): boolean
  discard(): void
}

export interface SurfaceDestination {
  readonly id: string
  readonly stage: HTMLElement
  readonly lifetime: AbortSignal
  current(): boolean
}
export interface Crossing {
  output(secondary: boolean): SurfaceDestination | undefined
  registered(key: string, host: HTMLElement): string | undefined
  reserve(
    fit: FittedRoot<HTMLElement>,
    from: HTMLElement,
    output: string,
    refuse?: MoveRefusalValue,
  ): Registration | null
  eligible(): boolean
  snapshot(): object
}
type Fit = FittedRoot<HTMLElement>
interface Plan {
  readonly fit: Fit
  readonly previous: Registration
  readonly destination: SurfaceDestination
  readonly trees: SurfaceTrees<HTMLElement>
  readonly route: Crossing
  readonly refuse?: MoveRefusalValue
  readonly signal: AbortSignal
  accept(fit: Fit, registration: Registration): void
  stop(error: unknown): void
}

function visible(output: SurfaceDestination) {
  const doc = output.stage.ownerDocument
  return (
    !output.lifetime.aborted &&
    doc.visibilityState === VISIBLE &&
    doc.defaultView?.document === doc &&
    doc.defaultView.devicePixelRatio === 1 &&
    output.current()
  )
}

function park(source: HTMLElement, fit: Fit) {
  const host = fit.value
  host.className = source.className
  host.tabIndex = -1
  host.dataset.connection = source.dataset.connection!
  host.dataset.toplevel = source.dataset.toplevel!
  host.dataset.surface = source.dataset.surface!
  host.hidden = true
  host.style.flexShrink = FLEX_NO_SHRINK
  placeRoot(fit)
  host.ownerDocument.body.append(host)
}

function cleanupUnconsumed(
  doc: Document,
  host: HTMLElement,
  discard: () => void,
  rollback: () => void,
) {
  discard()
  rollback()
  if (doc.defaultView?.document === doc) host.remove()
}

/** An attachment exports the last settled pixels. Never advance a guest sequence here. */
export async function relocate(output: SoftwareOutput, plan: Plan) {
  const { route, destination, fit, trees, previous } = plan
  const { key, value: source } = fit
  const id = route.registered(key, source)
  const from = [route.output(false), route.output(true)].find((o) => o && o.id === id)
  if (!from || from === destination || !route.eligible() || !previous.current()) return false
  if (!visible(from) || !visible(destination)) return false
  const doc = destination.stage.ownerDocument
  const host = doc.createElement('div')
  const next = { ...fit, value: host }
  const tree = trees.prepareHost(key, source, host)
  if (!tree) return false
  const focus = source.ownerDocument.activeElement
  const prior = doc.activeElement
  const signal = AbortSignal.any([plan.signal, destination.lifetime, from.lifetime])
  const valid = () =>
    !signal.aborted &&
    visible(from) &&
    visible(destination) &&
    source.ownerDocument.activeElement === focus &&
    doc.activeElement === prior &&
    tree.valid() &&
    previous.current() &&
    route.eligible() &&
    route.registered(key, source) === id
  let reservation: Registration | null = null
  const discard = () => reservation?.discard()
  let consumed = false
  let accepted = false
  const validate = () => {
    if (reservation || !valid()) return false
    reservation = route.reserve(next, source, destination.id, plan.refuse)
    return Boolean(reservation?.current())
  }
  const install = (canvas: HTMLCanvasElement) => {
    consumed = true
    if (!reservation || signal.aborted || !tree.promote())
      throw Error('Expired host at publication')
    canvas.className = WAYLAND_CANVAS_CLASS
    canvas.dataset.surface = source.dataset.surface!
    host.hidden = false
    if (!reservation.commit()) throw Error('Lost mount after publication')
    plan.accept(next, reservation)
    accepted = true
  }
  try {
    park(source, next)
    await output.attach({ host, signal, current: validate, installed: install })
    if (!accepted) throw Error('Attachment did not install')
    return true
  } catch (error) {
    if (consumed) plan.stop(error)
    return false
  } finally {
    if (!consumed) cleanupUnconsumed(doc, host, discard, () => tree.rollback())
  }
}
